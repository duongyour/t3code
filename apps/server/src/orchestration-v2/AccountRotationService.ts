import {
  DEFAULT_MODEL_BY_PROVIDER,
  normalizeApiQuotaModelKey,
  type ApiQuotaUpdateUsageInput,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  exhaustedUsageWindow,
  planUsageWindows,
  remainingPercent,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as ApiQuotaService from "../apiQuota/ApiQuotaService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";

/**
 * Fallback cooldown when a `usage_limit` failure lacks a future `resetAt`, preventing
 * immediate retry loops while still failing open if another account resets sooner.
 */
export const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 5 * 60_000;
/** Proactively rotate before starting a new turn once an account reaches 95% used (<= 5% left). */
export const PRE_TURN_ROTATION_REMAINING_THRESHOLD = 5;

type QuotaReset = Extract<ApiQuotaUpdateUsageInput, { action: "reset" }>;

interface CooldownRecord {
  readonly scope: ApiQuotaService.QuotaUsageScope | null;
  readonly untilMs: number;
  readonly knownResetAtMs: number | null;
}

interface RotationState {
  readonly cooldowns: Map<string, ReadonlyArray<CooldownRecord>>;
  readonly cycleAnchorsByThread: Map<ThreadId, RunId>;
}

export interface RotationPlan {
  readonly managed: boolean;
  readonly poolInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly attemptedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly nextInstanceId: ProviderInstanceId | null;
  readonly nextModelSelection: ModelSelection | null;
  readonly earliestResetAtMs: number | null;
  readonly earliestResetInstanceId: ProviderInstanceId | null;
}

export interface PlanRotationInput {
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId | null;
  readonly threadWorktreePath?: string | null;
  readonly failedRun: OrchestrationV2Run;
  readonly failure: Pick<OrchestrationV2ProviderFailure, "class" | "resetAt">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
  readonly fallbackDriver?: ProviderDriverKind;
  readonly nowMs: number;
  readonly isPostResetWake?: boolean;
  readonly preferredInstanceId?: ProviderInstanceId | null;
  readonly hasNativeSession?: boolean;
}

function cooldownKey(instanceId: ProviderInstanceId, poolKey: string): string {
  return `${instanceId}\0${poolKey}`;
}

function poolCooldown(state: RotationState, key: string, tier?: "free" | "paid") {
  const records = state.cooldowns.get(key);
  if (!records?.length) return undefined;
  let untilMs = 0;
  let knownResetAtMs: number | null = null;
  for (const record of records) {
    if (tier !== undefined && record.scope !== null && record.scope.tier !== tier) {
      continue;
    }
    untilMs = Math.max(untilMs, record.untilMs);
    if (record.knownResetAtMs !== null) {
      knownResetAtMs = Math.max(knownResetAtMs ?? 0, record.knownResetAtMs);
    }
  }
  return untilMs > 0 ? { untilMs, knownResetAtMs } : undefined;
}

export function resolvePoolKey(
  driver: ProviderDriverKind,
  model: string,
  models?: ServerProvider["models"],
): string {
  if (driver === "opencode") {
    return model.trim().toLowerCase().startsWith("opencode-go/") ? "opencode-go" : "default";
  }
  if (driver !== "antigravity") return "default";
  const resolved = models?.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
  const normalized = resolved.trim().toLowerCase();
  if (
    normalized.startsWith("3p") ||
    normalized.includes("claude") ||
    normalized.includes("opus") ||
    normalized.includes("sonnet") ||
    normalized.includes("haiku") ||
    normalized.includes("gpt") ||
    normalized.includes("openai")
  ) {
    return "3p";
  }
  if (normalized.includes("gemini") || normalized === DEFAULT_MODEL_BY_PROVIDER[driver]) {
    return "gemini";
  }
  return "default";
}

function candidateRemainingQuotaPercent(
  provider: ServerProvider,
  model: string,
  nowMs: number,
): number | null {
  const limits = provider.usageLimits;
  if (!limits || limits.windows.length === 0) return null;
  const scoped = planUsageWindows(provider.driver, limits.windows);
  const hasClaudePlanWindows =
    provider.driver === "claudeAgent" &&
    scoped.some((window) => window.id === "five_hour" || window.id === "seven_day");
  const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
  const antigravityFamily =
    provider.driver === "antigravity"
      ? slug.toLowerCase().match(/^(gemini|claude|gpt)-/)?.[1]
      : undefined;
  const relevant = scoped.filter((window) => {
    if (window.resetsAt) {
      const resetMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
    }
    if (hasClaudePlanWindows && window.id === "monthly_spend") return false;
    if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
    if (
      window.providerIds !== undefined &&
      !window.providerIds.includes(model.split("/")[0] ?? "")
    ) {
      return false;
    }
    if (provider.driver === "claudeAgent") return windowLimitsModel(window, model);
    if (provider.driver === "cursor") {
      if (window.id !== "apiPercentUsed" && window.id !== "autoPercentUsed") return true;
      return /^(auto|default|grok|composer)/.test(model)
        ? window.id === "autoPercentUsed" || window.id === "apiPercentUsed"
        : window.id === "apiPercentUsed";
    }
    if (provider.driver === "opencode") {
      return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
    }
    if (provider.driver !== "antigravity" || antigravityFamily === undefined) return true;
    const pool = window.id.toLowerCase().match(/^(gemini|3p)-/)?.[1];
    return pool === undefined || (pool === "gemini") === (antigravityFamily === "gemini");
  });
  if (relevant.length === 0) return null;
  if (provider.driver === "cursor" && /^(auto|default|grok|composer)/.test(model)) {
    const autoWin = relevant.find((window) => window.id === "autoPercentUsed");
    const apiWin = relevant.find((window) => window.id === "apiPercentUsed");
    const otherPcts = relevant
      .filter((window) => window.id !== "autoPercentUsed" && window.id !== "apiPercentUsed")
      .map((window) => remainingPercent(window));
    if (autoWin !== undefined && apiWin !== undefined) {
      const combinedCursorPct = Math.max(remainingPercent(autoWin), remainingPercent(apiWin));
      return Math.min(combinedCursorPct, ...otherPcts);
    }
    if (autoWin === undefined && apiWin !== undefined) {
      return otherPcts.length > 0 ? Math.min(...otherPcts) : null;
    }
  }
  return Math.min(...relevant.map((window) => remainingPercent(window)));
}

export function resolveCompatibleModel(
  provider: ServerProvider,
  model: string,
  cwd?: string | null,
): string | null {
  const snapshot =
    cwd != null ? provider.workspaceSnapshots?.find((entry) => entry.cwd === cwd) : undefined;
  const catalog =
    snapshot?.models !== undefined && snapshot.models.length > 0
      ? snapshot.models
      : provider.models;
  if (catalog.length > 0) {
    return resolveSelectableModel(provider.driver, model, catalog);
  }
  if (
    provider.modelsIncomplete === true ||
    model === DEFAULT_MODEL_BY_PROVIDER[provider.driver] ||
    provider.driver !== "antigravity"
  ) {
    return model;
  }
  return null;
}

export function extractRotationChain(
  runs: ReadonlyArray<OrchestrationV2Run>,
  failedRun: OrchestrationV2Run,
  cycleBoundaryParentRunId?: RunId,
): {
  readonly chainRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly attemptedInstanceIds: ReadonlyArray<ProviderInstanceId>;
} {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const chainRuns: Array<OrchestrationV2Run> = [];
  const visitedRuns = new Set<RunId>();
  const attemptedSet = new Set<ProviderInstanceId>();
  const attemptedInstanceIds: Array<ProviderInstanceId> = [];

  let cursor: OrchestrationV2Run | undefined = failedRun;
  while (cursor !== undefined && !visitedRuns.has(cursor.id)) {
    visitedRuns.add(cursor.id);
    chainRuns.push(cursor);
    if (!attemptedSet.has(cursor.providerInstanceId)) {
      attemptedSet.add(cursor.providerInstanceId);
      attemptedInstanceIds.push(cursor.providerInstanceId);
    }
    const parentId = cursor.accountRotationOfRunId;
    if (parentId === undefined || parentId === cycleBoundaryParentRunId) {
      break;
    }
    cursor = runsById.get(parentId);
  }

  return { chainRuns, attemptedInstanceIds };
}

function isEligiblePoolProvider(
  provider: ServerProvider,
  sourceDriver: ProviderDriverKind,
  sourceInstanceId: ProviderInstanceId,
  model: string,
  settings: ServerSettings,
  projectId: ProjectId | null | undefined,
  cwd: string | null | undefined,
): boolean {
  const projectOverride =
    projectId != null
      ? settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]
          ?.enabled
      : undefined;
  const enabledInSettings =
    projectOverride !== undefined
      ? projectOverride
      : Object.hasOwn(settings.providerInstances, provider.instanceId)
        ? resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId)
        : provider.enabled;
  return (
    provider.driver === sourceDriver &&
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.status !== "disabled" &&
    provider.auth.status === "authenticated" &&
    enabledInSettings &&
    (provider.instanceId === sourceInstanceId ||
      resolveCompatibleModel(provider, model, cwd) !== null)
  );
}

export function resolveThreadRotationPolicy(
  settings: ServerSettings,
  threadId: ThreadId,
): {
  readonly enabled: boolean;
  /** `null` means unrestricted default pool; an array (even empty) is an explicit allowlist. */
  readonly allowlist: ReadonlyArray<ProviderInstanceId> | null;
} {
  const override = settings.accountRotationByThread?.[threadId];
  const enabled = override !== undefined ? override.enabled : settings.accountRotationEnabled;
  if (!enabled) {
    return { enabled: false, allowlist: [] };
  }
  const groupId = override?.groupId ?? null;
  if (groupId !== null && groupId.length > 0) {
    const group = settings.accountRotationGroups?.find((candidate) => candidate.id === groupId);
    if (group === undefined || group.instanceIds.length === 0) {
      return { enabled: false, allowlist: [] };
    }
    return { enabled: true, allowlist: group.instanceIds };
  }
  return {
    enabled: true,
    allowlist:
      settings.accountRotationInstanceIds.length > 0 ? settings.accountRotationInstanceIds : null,
  };
}

export function hasAnyRotationEnabled(settings: ServerSettings): boolean {
  if (settings.accountRotationEnabled) return true;
  return Object.values(settings.accountRotationByThread ?? {}).some((entry) => entry.enabled);
}

function resolveEligiblePool(input: {
  readonly sourceDriver: ProviderDriverKind;
  readonly sourceInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly settings: ServerSettings;
  readonly allowlist: ReadonlyArray<ProviderInstanceId> | null;
  readonly projectId?: ProjectId | null;
  readonly cwd?: string | null;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ReadonlyArray<ServerProvider> {
  const eligible = input.providers.filter((provider) =>
    isEligiblePoolProvider(
      provider,
      input.sourceDriver,
      input.sourceInstanceId,
      input.model,
      input.settings,
      input.projectId,
      input.cwd,
    ),
  );
  const allowlist = input.allowlist;
  if (allowlist === null) {
    return eligible;
  }
  if (allowlist.length === 0 || !allowlist.includes(input.sourceInstanceId)) {
    return [];
  }
  const byId = new Map(eligible.map((provider) => [provider.instanceId, provider]));
  const ordered: Array<ServerProvider> = [];
  const seen = new Set<ProviderInstanceId>();
  for (const instanceId of allowlist) {
    if (seen.has(instanceId)) continue;
    const match = byId.get(instanceId);
    if (match === undefined) continue;
    seen.add(instanceId);
    ordered.push(match);
  }
  return ordered;
}

function orderRoundRobin(
  pool: ReadonlyArray<ServerProvider>,
  pivotInstanceId: ProviderInstanceId,
  includePivotLast: boolean,
): ReadonlyArray<ServerProvider> {
  const pivotIndex = pool.findIndex((provider) => provider.instanceId === pivotInstanceId);
  if (pivotIndex === -1) return pool;
  const tail = pool.slice(pivotIndex + 1);
  const head = pool.slice(0, pivotIndex);
  return includePivotLast ? [...tail, ...head, pool[pivotIndex]!] : [...tail, ...head];
}

export function sharesSessionStore(source: ServerProvider | undefined, target: ServerProvider) {
  return (
    source?.continuation !== undefined &&
    source.driver === target.driver &&
    source.continuation.groupKey === target.continuation?.groupKey
  );
}

function orderForPostResetWake(
  pool: ReadonlyArray<ServerProvider>,
  preferredInstanceId: ProviderInstanceId | null | undefined,
  failedInstanceId: ProviderInstanceId,
): ReadonlyArray<ServerProvider> {
  if (preferredInstanceId != null) {
    const preferredIdx = pool.findIndex((provider) => provider.instanceId === preferredInstanceId);
    if (preferredIdx !== -1) {
      return [...pool.slice(preferredIdx), ...pool.slice(0, preferredIdx)];
    }
  }
  return orderRoundRobin(pool, failedInstanceId, true);
}

function parseFutureMs(iso: string | null | undefined, nowMs: number): number | null {
  if (iso == null) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > nowMs ? parsed : null;
}

function parseRecentOrFutureMs(iso: string | null | undefined, minMs: number): number | null {
  if (iso == null) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed >= minMs ? parsed : null;
}

export class AccountRotationService extends Context.Service<
  AccountRotationService,
  {
    readonly recordUsageLimitFailure: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly model: string;
      readonly models?: ServerProvider["models"];
      readonly resetAt: string | null | undefined;
      readonly nowMs: number;
      readonly tier?: "free" | "paid";
    }) => Effect.Effect<void>;
    readonly clearQuotaCooldowns: (input: QuotaReset) => Effect.Effect<void>;
    readonly clearCooldown: (
      instanceId: ProviderInstanceId,
      options?: { readonly clearApiQuota?: boolean; readonly poolKey?: string },
    ) => Effect.Effect<void>;
    readonly setCycleAnchor: (
      threadId: ThreadId,
      boundaryParentRunId: RunId,
    ) => Effect.Effect<void>;
    readonly clearCycleAnchor: (threadId: ThreadId) => Effect.Effect<void>;
    readonly planRotation: (input: PlanRotationInput) => Effect.Effect<RotationPlan>;
    readonly selectPreTurnSelection: (input: {
      readonly threadId: ThreadId;
      readonly projectId?: ProjectId | null;
      readonly threadWorktreePath?: string | null;
      readonly modelSelection: ModelSelection;
      readonly fallbackDriver?: ProviderDriverKind;
      readonly rotationGroupIdOverride?: string | null;
      readonly hasNativeSession?: boolean;
    }) => Effect.Effect<ModelSelection | null>;
    readonly shouldDeferLimitRecovery: (
      projection: Pick<
        OrchestrationV2ThreadProjection,
        "thread" | "runs" | "turnItems" | "providerThreads"
      >,
    ) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/AccountRotationService") {
  static readonly layer = Layer.effect(
    AccountRotationService,
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
      const apiQuotaOption = yield* Effect.serviceOption(ApiQuotaService.ApiQuotaService);
      const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
      const stateRef = yield* Ref.make<RotationState>({
        cooldowns: new Map(),
        cycleAnchorsByThread: new Map(),
      });
      if (Option.isSome(sqlOption)) {
        const sql = sqlOption.value;
        yield* sql`
          CREATE TABLE IF NOT EXISTS account_rotation_cycle_anchors (
            thread_id TEXT PRIMARY KEY,
            boundary_run_id TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL
          )
        `.pipe(Effect.ignore);
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly boundary_run_id: string;
        }>`SELECT thread_id, boundary_run_id FROM account_rotation_cycle_anchors`.pipe(
          Effect.orElseSucceed(() => []),
        );
        if (rows.length > 0) {
          yield* Ref.update(stateRef, (state) => {
            const nextAnchors = new Map(state.cycleAnchorsByThread);
            for (const row of rows) {
              nextAnchors.set(row.thread_id as ThreadId, row.boundary_run_id as RunId);
            }
            return { ...state, cycleAnchorsByThread: nextAnchors };
          });
        }
      }

      const getProviders = Option.match(providerRegistryOption, {
        onNone: () => Effect.succeed([] as ReadonlyArray<ServerProvider>),
        onSome: (registry) => registry.getProviders,
      });

      const recordUsageLimitFailure = Effect.fn("AccountRotationService.recordUsageLimitFailure")(
        function* (input: {
          readonly instanceId: ProviderInstanceId;
          readonly driver: ProviderDriverKind;
          readonly model: string;
          readonly models?: ServerProvider["models"];
          readonly resetAt: string | null | undefined;
          readonly nowMs: number;
          readonly tier?: "free" | "paid";
        }) {
          const poolKey = resolvePoolKey(input.driver, input.model, input.models);
          const key = cooldownKey(input.instanceId, poolKey);
          const knownReset = parseFutureMs(input.resetAt, input.nowMs);
          const untilMs = knownReset ?? input.nowMs + DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
          // A pool can be shared by several providers or models. Keep each source until
          // expiry so resetting one quota cannot unlock another, even without a resetAt.
          const rawScope = Option.isSome(apiQuotaOption)
            ? yield* apiQuotaOption.value.getUsageScope(input.instanceId, input.model)
            : null;
          const scope =
            rawScope !== null && input.tier !== undefined
              ? { ...rawScope, tier: input.tier }
              : rawScope;
          yield* Ref.update(stateRef, (state) => {
            const cooldowns: RotationState["cooldowns"] = new Map();
            for (const [entryKey, records] of state.cooldowns) {
              const active = records.filter((record) => record.untilMs > input.nowMs);
              if (active.length) cooldowns.set(entryKey, active);
            }
            const records = cooldowns.get(key) ?? [];
            const previous = records.find(
              (record) =>
                record.scope?.tier === scope?.tier &&
                record.scope?.provider === scope?.provider &&
                record.scope?.modelKey === scope?.modelKey,
            );
            const knownResetAtMs = Math.max(previous?.knownResetAtMs ?? 0, knownReset ?? 0);
            cooldowns.set(key, [
              ...records.filter((record) => record !== previous),
              {
                scope,
                untilMs: Math.max(previous?.untilMs ?? 0, untilMs),
                knownResetAtMs: knownResetAtMs > input.nowMs ? knownResetAtMs : null,
              },
            ]);
            return { ...state, cooldowns };
          });
          if (scope !== null && Option.isSome(apiQuotaOption) && knownReset !== null) {
            yield* apiQuotaOption.value.recordRateLimitCooldown({
              instanceId: input.instanceId,
              model: input.model,
              resetAtMs: knownReset,
              nowMs: input.nowMs,
              tier: scope.tier,
            });
          }
        },
      );

      const clearQuotaCooldowns = Effect.fnUntraced(function* (input: QuotaReset) {
        const provider = input.provider?.trim().toLowerCase();
        const modelKey =
          input.modelKey === undefined ? undefined : normalizeApiQuotaModelKey(input.modelKey);
        yield* Ref.update(stateRef, (state) => {
          const cooldowns = new Map(state.cooldowns);
          for (const [key, records] of cooldowns) {
            if (input.instanceId !== undefined && !key.startsWith(`${input.instanceId}\0`))
              continue;
            const remaining = records.filter(
              ({ scope }) =>
                scope === null ||
                (input.tier !== undefined && scope.tier !== input.tier) ||
                (provider !== undefined && scope.provider !== provider) ||
                (modelKey !== undefined && scope.modelKey !== modelKey),
            );
            if (remaining.length) cooldowns.set(key, remaining);
            else cooldowns.delete(key);
          }
          return { ...state, cooldowns };
        });
      });

      const clearCooldown = Effect.fnUntraced(function* (
        instanceId: ProviderInstanceId,
        options?: { readonly clearApiQuota?: boolean; readonly poolKey?: string },
      ) {
        const prefix = `${instanceId}\0`;
        const exactKey =
          options?.poolKey !== undefined ? cooldownKey(instanceId, options.poolKey) : undefined;
        yield* Ref.update(stateRef, (state) => {
          let changed = false;
          const nextCooldowns = new Map(state.cooldowns);
          if (exactKey !== undefined) {
            if (nextCooldowns.delete(exactKey)) changed = true;
          } else {
            for (const key of nextCooldowns.keys()) {
              if (key.startsWith(prefix)) {
                nextCooldowns.delete(key);
                changed = true;
              }
            }
          }
          return changed ? { ...state, cooldowns: nextCooldowns } : state;
        });
        if (options?.clearApiQuota !== false && Option.isSome(apiQuotaOption)) {
          yield* apiQuotaOption.value.clearInstanceCooldown(instanceId);
        }
      });

      const setCycleAnchor = Effect.fnUntraced(function* (
        threadId: ThreadId,
        boundaryParentRunId: RunId,
      ) {
        yield* Ref.update(stateRef, (state) => {
          const nextAnchors = new Map(state.cycleAnchorsByThread);
          nextAnchors.set(threadId, boundaryParentRunId);
          return { ...state, cycleAnchorsByThread: nextAnchors };
        });
        if (Option.isSome(sqlOption)) {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* sqlOption.value`
            INSERT INTO account_rotation_cycle_anchors (thread_id, boundary_run_id, updated_at_ms)
            VALUES (${threadId}, ${boundaryParentRunId}, ${nowMs})
            ON CONFLICT(thread_id) DO UPDATE SET
              boundary_run_id = excluded.boundary_run_id,
              updated_at_ms = excluded.updated_at_ms
          `.pipe(Effect.ignore);
        }
      });

      const clearCycleAnchor = Effect.fnUntraced(function* (threadId: ThreadId) {
        const removed = yield* Ref.modify(stateRef, (state) => {
          if (!state.cycleAnchorsByThread.has(threadId)) return [false, state] as const;
          const nextAnchors = new Map(state.cycleAnchorsByThread);
          nextAnchors.delete(threadId);
          return [true, { ...state, cycleAnchorsByThread: nextAnchors }] as const;
        });
        if (removed && Option.isSome(sqlOption)) {
          yield* sqlOption.value`
            DELETE FROM account_rotation_cycle_anchors WHERE thread_id = ${threadId}
          `.pipe(Effect.ignore);
        }
      });

      const computePlan = (
        state: RotationState,
        input: PlanRotationInput,
        apiQuotaStatuses?: ReadonlyMap<string, ApiQuotaService.ApiQuotaRotationStatus>,
        apiQuotaTiers?: ReadonlyMap<string, "free" | "paid">,
      ): RotationPlan => {
        const policy = resolveThreadRotationPolicy(input.settings, input.threadId);
        if (!policy.enabled || input.failure.class !== "usage_limit") {
          return {
            managed: false,
            poolInstanceIds: [],
            attemptedInstanceIds: [],
            nextInstanceId: null,
            nextModelSelection: null,
            earliestResetAtMs: null,
            earliestResetInstanceId: null,
          };
        }

        const sourceProvider = input.providers.find(
          (provider) => provider.instanceId === input.failedRun.providerInstanceId,
        );
        const sourceDriver = sourceProvider?.driver ?? input.fallbackDriver;
        if (sourceDriver === undefined) {
          return {
            managed: false,
            poolInstanceIds: [],
            attemptedInstanceIds: [],
            nextInstanceId: null,
            nextModelSelection: null,
            earliestResetAtMs: null,
            earliestResetInstanceId: null,
          };
        }

        const pool = resolveEligiblePool({
          sourceDriver,
          sourceInstanceId: input.failedRun.providerInstanceId,
          model: input.failedRun.modelSelection.model,
          settings: input.settings,
          allowlist: policy.allowlist,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.threadWorktreePath !== undefined ? { cwd: input.threadWorktreePath } : {}),
          providers: input.providers,
        });
        const isWake = input.isPostResetWake === true;
        if (
          pool.length === 0 ||
          (!isWake && pool.every((p) => p.instanceId === input.failedRun.providerInstanceId))
        ) {
          return {
            managed: false,
            poolInstanceIds: pool.map((provider) => provider.instanceId),
            attemptedInstanceIds: [],
            nextInstanceId: null,
            nextModelSelection: null,
            earliestResetAtMs: null,
            earliestResetInstanceId: null,
          };
        }

        const poolKey = resolvePoolKey(
          sourceDriver,
          input.failedRun.modelSelection.model,
          sourceProvider?.models,
        );
        const boundaryParentRunId = state.cycleAnchorsByThread.get(input.threadId);
        const { attemptedInstanceIds } = isWake
          ? { attemptedInstanceIds: [] }
          : extractRotationChain(input.runs, input.failedRun, boundaryParentRunId);
        const attemptedSet = new Set(attemptedInstanceIds);
        const chainLimitReached = pool.every((p) => attemptedSet.has(p.instanceId));

        const searchOrder = isWake
          ? orderForPostResetWake(
              pool,
              input.preferredInstanceId,
              input.failedRun.providerInstanceId,
            )
          : orderRoundRobin(pool, input.failedRun.providerInstanceId, false);

        const requireSameSessionStore =
          input.hasNativeSession !== false &&
          (sourceDriver === "codex" || sourceDriver === "antigravity");
        const isHealthyCandidate = (candidate: ServerProvider): string | null => {
          if (
            requireSameSessionStore &&
            candidate.instanceId !== input.failedRun.providerInstanceId &&
            !sharesSessionStore(sourceProvider, candidate)
          ) {
            return null;
          }
          const compatibleModel =
            resolveCompatibleModel(
              candidate,
              input.failedRun.modelSelection.model,
              input.threadWorktreePath,
            ) ??
            (isWake && candidate.instanceId === input.failedRun.providerInstanceId
              ? input.failedRun.modelSelection.model
              : null);
          if (compatibleModel === null) return null;
          const memCooldown = poolCooldown(
            state,
            cooldownKey(candidate.instanceId, poolKey),
            apiQuotaTiers?.get(candidate.instanceId),
          );
          if (memCooldown !== undefined && memCooldown.untilMs > input.nowMs) {
            return null;
          }
          if (exhaustedUsageWindow(candidate, input.nowMs, compatibleModel) !== undefined) {
            return null;
          }
          const apiStatus = apiQuotaStatuses?.get(candidate.instanceId);
          if (apiStatus?.managed && apiStatus.exhausted) {
            return null;
          }
          return compatibleModel;
        };

        let nextInstanceId: ProviderInstanceId | null = null;
        let nextModelSelection: ModelSelection | null = null;

        if (!chainLimitReached) {
          let bestScore = -1;
          let bestShared = false;
          for (const candidate of searchOrder) {
            if (!isWake && attemptedSet.has(candidate.instanceId)) continue;
            const compatibleModel = isHealthyCandidate(candidate);
            if (compatibleModel === null) continue;
            const providerPct = candidateRemainingQuotaPercent(
              candidate,
              compatibleModel,
              input.nowMs,
            );
            const apiStatus = apiQuotaStatuses?.get(candidate.instanceId);
            const apiPct = apiStatus?.managed ? apiStatus.remainingPercent : null;
            const remaining =
              providerPct !== null && apiPct !== null
                ? Math.min(providerPct, apiPct)
                : (providerPct ?? apiPct);
            // Prefer candidates with higher known remaining quota; unknown stays neutral (50) and round-robin breaks ties.
            const score = remaining ?? 50;
            const shared = sharesSessionStore(sourceProvider, candidate);
            if (
              nextInstanceId === null ||
              (shared && !bestShared) ||
              (shared === bestShared && !isWake && score > bestScore)
            ) {
              bestShared = shared;
              bestScore = score;
              nextInstanceId = candidate.instanceId;
              nextModelSelection = {
                instanceId: candidate.instanceId,
                model: compatibleModel,
                ...(input.failedRun.modelSelection.options === undefined
                  ? {}
                  : { options: input.failedRun.modelSelection.options }),
              };
            }
            if (isWake && shared) break;
          }
        }

        let earliestResetAtMs: number | null = null;
        let earliestResetInstanceId: ProviderInstanceId | null = null;

        if (nextInstanceId === null) {
          const resetOrder = orderRoundRobin(pool, input.failedRun.providerInstanceId, true);
          for (const member of resetOrder) {
            if (
              requireSameSessionStore &&
              member.instanceId !== input.failedRun.providerInstanceId &&
              !sharesSessionStore(sourceProvider, member)
            ) {
              continue;
            }
            const compatibleModel =
              resolveCompatibleModel(
                member,
                input.failedRun.modelSelection.model,
                input.threadWorktreePath,
              ) ??
              (member.instanceId === input.failedRun.providerInstanceId
                ? input.failedRun.modelSelection.model
                : null);
            if (compatibleModel === null) continue;
            const memRecord = poolCooldown(
              state,
              cooldownKey(member.instanceId, poolKey),
              apiQuotaTiers?.get(member.instanceId),
            );
            const memResetMs =
              memRecord !== undefined &&
              memRecord.knownResetAtMs !== null &&
              memRecord.knownResetAtMs >= input.nowMs - MAX_OVERDUE_ARM_MS
                ? memRecord.knownResetAtMs
                : null;
            const window = exhaustedUsageWindow(member, input.nowMs, compatibleModel);
            const windowResetMs = parseFutureMs(window?.resetsAt, input.nowMs);
            const failedRunCompletedAtMs =
              input.failedRun.completedAt !== null
                ? DateTime.toEpochMillis(input.failedRun.completedAt)
                : input.nowMs;
            const failureResetMs =
              member.instanceId === input.failedRun.providerInstanceId
                ? parseRecentOrFutureMs(
                    input.failure.resetAt,
                    Math.max(failedRunCompletedAtMs, input.nowMs - MAX_OVERDUE_ARM_MS),
                  )
                : null;

            const candidateResetMs = [
              memResetMs,
              windowResetMs,
              failureResetMs,
              apiQuotaStatuses?.get(member.instanceId)?.resetAtMs ?? null,
            ]
              .filter((value): value is number => value !== null)
              .reduce<number | null>(
                (max, value) => (max === null || value > max ? value : max),
                null,
              );

            if (
              candidateResetMs !== null &&
              (earliestResetAtMs === null || candidateResetMs < earliestResetAtMs)
            ) {
              earliestResetAtMs = candidateResetMs;
              earliestResetInstanceId = member.instanceId;
            }
          }
        }

        return {
          managed: true,
          poolInstanceIds: pool.map((provider) => provider.instanceId),
          attemptedInstanceIds,
          nextInstanceId,
          nextModelSelection,
          earliestResetAtMs,
          earliestResetInstanceId,
        };
      };

      const loadApiQuotaTiers = (
        providers: ReadonlyArray<ServerProvider>,
        model: string,
        threadWorktreePath: string | null | undefined,
      ) =>
        Option.isNone(apiQuotaOption)
          ? Effect.undefined
          : Effect.gen(function* () {
              const tiers = new Map<string, "free" | "paid">();
              for (const provider of providers) {
                const candidateModel =
                  resolveCompatibleModel(provider, model, threadWorktreePath) ?? model;
                const scope = yield* apiQuotaOption.value.getUsageScope(
                  provider.instanceId,
                  candidateModel,
                );
                if (scope !== null) {
                  tiers.set(provider.instanceId, scope.tier);
                }
              }
              return tiers;
            });

      const loadApiQuotaStatuses = (
        providers: ReadonlyArray<ServerProvider>,
        model: string,
        threadWorktreePath: string | null | undefined,
        nowMs: number,
      ) =>
        Option.isNone(apiQuotaOption)
          ? Effect.undefined
          : Effect.gen(function* () {
              const statuses = new Map<string, ApiQuotaService.ApiQuotaRotationStatus>();
              for (const provider of providers) {
                const candidateModel =
                  resolveCompatibleModel(provider, model, threadWorktreePath) ?? model;
                const status = yield* apiQuotaOption.value.getRotationStatus({
                  instanceId: provider.instanceId,
                  model: candidateModel,
                  nowMs,
                });
                if (status.managed) {
                  statuses.set(provider.instanceId, status);
                }
              }
              return statuses;
            });

      const pruneExpiredCooldowns = (nowMs: number) =>
        Ref.modify(stateRef, (state) => {
          let changed = false;
          const nextCooldowns: RotationState["cooldowns"] = new Map();
          for (const [key, records] of state.cooldowns) {
            const active = records.filter((record) => record.untilMs > nowMs);
            if (active.length !== records.length) changed = true;
            if (active.length > 0) nextCooldowns.set(key, active);
          }
          if (!changed) return [state, state] as const;
          const nextState = { ...state, cooldowns: nextCooldowns };
          return [nextState, nextState] as const;
        });

      const planRotation = Effect.fn("AccountRotationService.planRotation")(function* (
        input: PlanRotationInput,
      ) {
        const state = yield* pruneExpiredCooldowns(input.nowMs);
        const apiQuotaStatuses = yield* loadApiQuotaStatuses(
          input.providers,
          input.failedRun.modelSelection.model,
          input.threadWorktreePath,
          input.nowMs,
        );
        const apiQuotaTiers = yield* loadApiQuotaTiers(
          input.providers,
          input.failedRun.modelSelection.model,
          input.threadWorktreePath,
        );
        return computePlan(state, input, apiQuotaStatuses, apiQuotaTiers);
      });

      const shouldDeferLimitRecovery = Effect.fnUntraced(function* (
        projection: Pick<
          OrchestrationV2ThreadProjection,
          "thread" | "runs" | "turnItems" | "providerThreads"
        >,
      ) {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (
          settings === null ||
          !resolveThreadRotationPolicy(settings, projection.thread.id).enabled
        )
          return false;
        const failedRun = latestExecutedRun(projection.runs);
        if (failedRun === null || failedRun.status !== "failed") return false;
        const failure = latestRootProviderFailure(failedRun, projection.turnItems);
        if (failure?.class !== "usage_limit") return false;
        const providers = yield* getProviders;
        const state = yield* Ref.get(stateRef);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const fallbackDriver = projection.providerThreads.find(
          (thread) => thread.id === failedRun.providerThreadId,
        )?.driver;
        const apiQuotaStatuses = yield* loadApiQuotaStatuses(
          providers,
          failedRun.modelSelection.model,
          projection.thread.worktreePath,
          nowMs,
        );
        const apiQuotaTiers = yield* loadApiQuotaTiers(
          providers,
          failedRun.modelSelection.model,
          projection.thread.worktreePath,
        );
        const plan = computePlan(
          state,
          {
            threadId: projection.thread.id,
            projectId: projection.thread.projectId,
            threadWorktreePath: projection.thread.worktreePath,
            failedRun,
            failure,
            runs: projection.runs,
            providers,
            settings,
            ...(fallbackDriver !== undefined ? { fallbackDriver } : {}),
            nowMs,
          },
          apiQuotaStatuses,
          apiQuotaTiers,
        );
        if (!plan.managed) return false;
        // Decouple rotation from auto-resume when a healthy account exists; when exhausted,
        // yield to AccountRotationWorker only when it has a concrete reset wake to schedule.
        return (
          plan.nextInstanceId !== null ||
          (settings.autoResumeLimitedThreads &&
            plan.earliestResetAtMs !== null &&
            plan.earliestResetInstanceId !== null)
        );
      });

      const selectPreTurnSelection = Effect.fn("AccountRotationService.selectPreTurnSelection")(
        function* (input: {
          readonly threadId: ThreadId;
          readonly projectId?: ProjectId | null;
          readonly threadWorktreePath?: string | null;
          readonly modelSelection: ModelSelection;
          readonly fallbackDriver?: ProviderDriverKind;
          readonly rotationGroupIdOverride?: string | null;
        }) {
          const baseSettings = yield* serverSettings.getSettings.pipe(
            Effect.orElseSucceed(() => null),
          );
          if (baseSettings === null) return null;
          const settings =
            input.rotationGroupIdOverride === undefined
              ? baseSettings
              : {
                  ...baseSettings,
                  accountRotationByThread: {
                    ...baseSettings.accountRotationByThread,
                    [input.threadId]: {
                      enabled: input.rotationGroupIdOverride !== null,
                      groupId: input.rotationGroupIdOverride,
                    },
                  },
                };
          const policy = resolveThreadRotationPolicy(settings, input.threadId);
          if (!policy.enabled) return null;
          const providers = yield* getProviders;
          const sourceProvider = providers.find(
            (provider) => provider.instanceId === input.modelSelection.instanceId,
          );
          const sourceDriver = sourceProvider?.driver ?? input.fallbackDriver;
          if (sourceDriver === undefined) return null;

          const pool = resolveEligiblePool({
            sourceDriver,
            sourceInstanceId: input.modelSelection.instanceId,
            model: input.modelSelection.model,
            settings,
            allowlist: policy.allowlist,
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.threadWorktreePath !== undefined ? { cwd: input.threadWorktreePath } : {}),
            providers,
          });
          if (!pool.some((p) => p.instanceId !== input.modelSelection.instanceId)) return null;

          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const state = yield* pruneExpiredCooldowns(nowMs);
          const poolKey = resolvePoolKey(
            sourceDriver,
            input.modelSelection.model,
            sourceProvider?.models,
          );
          const apiQuotaStatuses = yield* loadApiQuotaStatuses(
            pool,
            input.modelSelection.model,
            input.threadWorktreePath,
            nowMs,
          );
          const apiQuotaTiers = yield* loadApiQuotaTiers(
            pool,
            input.modelSelection.model,
            input.threadWorktreePath,
          );

          const activeCounts = new Map<string, number>();
          if (Option.isSome(sqlOption)) {
            const rows = yield* sqlOption.value<{
              readonly provider_instance_id: string | null;
              readonly cnt: number;
            }>`
              SELECT provider_instance_id, COUNT(*) AS cnt
              FROM orchestration_v2_projection_runs
              WHERE status IN ('preparing', 'starting', 'running')
              GROUP BY provider_instance_id
            `.pipe(Effect.orElseSucceed(() => []));
            for (const row of rows) {
              if (row.provider_instance_id) {
                activeCounts.set(row.provider_instance_id, Number(row.cnt));
              }
            }
          }

          const remainingOf = (candidate: ServerProvider, model: string): number | null => {
            const providerPct = candidateRemainingQuotaPercent(candidate, model, nowMs);
            const apiStatus = apiQuotaStatuses?.get(candidate.instanceId);
            const apiPct = apiStatus?.managed ? apiStatus.remainingPercent : null;
            if (providerPct !== null && apiPct !== null) return Math.min(providerPct, apiPct);
            return providerPct ?? apiPct;
          };

          const isBlocked = (candidate: ServerProvider, model: string): boolean => {
            const memCooldown = poolCooldown(
              state,
              cooldownKey(candidate.instanceId, poolKey),
              apiQuotaTiers?.get(candidate.instanceId),
            );
            if (memCooldown !== undefined && memCooldown.untilMs > nowMs) return true;
            if (exhaustedUsageWindow(candidate, nowMs, model) !== undefined) return true;
            const apiStatus = apiQuotaStatuses?.get(candidate.instanceId);
            return apiStatus?.managed === true && apiStatus.exhausted;
          };

          const currentProvider = pool.find(
            (candidate) => candidate.instanceId === input.modelSelection.instanceId,
          );
          const currentRemaining = currentProvider
            ? remainingOf(currentProvider, input.modelSelection.model)
            : null;
          const currentBlocked = currentProvider
            ? isBlocked(currentProvider, input.modelSelection.model)
            : false;
          const currentActive = activeCounts.get(input.modelSelection.instanceId) ?? 0;
          const currentIneligible = currentProvider === undefined;
          const needsQuotaSwitch =
            currentIneligible ||
            currentBlocked ||
            (currentRemaining !== null &&
              currentRemaining <= PRE_TURN_ROTATION_REMAINING_THRESHOLD);
          // Stay put when the current account is healthy and not already busy on another turn.
          if (!needsQuotaSwitch && currentActive === 0) return null;

          const searchOrder = orderRoundRobin(pool, input.modelSelection.instanceId, false);
          let bestSelection: ModelSelection | null = null;
          let bestScore = -Infinity;
          let bestShared = false;
          for (const candidate of searchOrder) {
            if (candidate.instanceId === input.modelSelection.instanceId) continue;
            const compatibleModel = resolveCompatibleModel(
              candidate,
              input.modelSelection.model,
              input.threadWorktreePath,
            );
            if (compatibleModel === null) continue;
            if (isBlocked(candidate, compatibleModel)) continue;
            const remaining = remainingOf(candidate, compatibleModel);
            if (remaining !== null && remaining <= PRE_TURN_ROTATION_REMAINING_THRESHOLD) continue;
            const active = activeCounts.get(candidate.instanceId) ?? 0;
            // For parallel load-balancing (when current isn't low on quota), only move to a less-busy healthy peer.
            if (
              !needsQuotaSwitch &&
              (active >= currentActive || (remaining !== null && remaining < 20))
            ) {
              continue;
            }
            const score = (remaining ?? 50) - active * 20;
            const shared = sharesSessionStore(sourceProvider, candidate);
            // Keep Codex/Antigravity on the same session store so rotation preserves native context.
            if (
              !shared &&
              ((sourceProvider?.continuation !== undefined && !needsQuotaSwitch) ||
                sourceDriver === "codex" ||
                sourceDriver === "antigravity")
            ) {
              continue;
            }
            if ((shared && !bestShared) || (shared === bestShared && score > bestScore)) {
              bestShared = shared;
              bestScore = score;
              bestSelection = {
                instanceId: candidate.instanceId,
                model: compatibleModel,
                ...(input.modelSelection.options === undefined
                  ? {}
                  : { options: input.modelSelection.options }),
              };
            }
          }
          return bestSelection;
        },
      );

      return {
        recordUsageLimitFailure,
        clearQuotaCooldowns,
        clearCooldown,
        setCycleAnchor,
        clearCycleAnchor,
        planRotation,
        selectPreTurnSelection,
        shouldDeferLimitRecovery,
      };
    }),
  );
}

export const layer = AccountRotationService.layer;
