import {
  DEFAULT_MODEL_BY_PROVIDER,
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
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

/**
 * Fallback cooldown when a `usage_limit` failure lacks a future `resetAt`, preventing
 * immediate retry loops while still failing open if another account resets sooner.
 */
export const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 5 * 60_000;

interface CooldownRecord {
  readonly untilMs: number;
  readonly knownResetAtMs: number | null;
}

interface RotationState {
  readonly cooldowns: Map<string, CooldownRecord>;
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
}

function cooldownKey(instanceId: ProviderInstanceId, poolKey: string): string {
  return `${instanceId}\0${poolKey}`;
}

export function resolvePoolKey(driver: ProviderDriverKind, model: string): string {
  if (driver !== "antigravity") return "default";
  const normalized = model.trim().toLowerCase();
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

function resolveEligiblePool(input: {
  readonly sourceDriver: ProviderDriverKind;
  readonly sourceInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly settings: ServerSettings;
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
  const allowlist = input.settings.accountRotationInstanceIds;
  if (allowlist.length === 0) {
    return eligible;
  }
  if (!allowlist.includes(input.sourceInstanceId)) {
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

export class AccountRotationService extends Context.Service<
  AccountRotationService,
  {
    readonly recordUsageLimitFailure: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly model: string;
      readonly resetAt: string | null | undefined;
      readonly nowMs: number;
    }) => Effect.Effect<void>;
    readonly setCycleAnchor: (
      threadId: ThreadId,
      boundaryParentRunId: RunId,
    ) => Effect.Effect<void>;
    readonly clearCycleAnchor: (threadId: ThreadId) => Effect.Effect<void>;
    readonly planRotation: (input: PlanRotationInput) => Effect.Effect<RotationPlan>;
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
      const stateRef = yield* Ref.make<RotationState>({
        cooldowns: new Map(),
        cycleAnchorsByThread: new Map(),
      });

      const getProviders = Option.match(providerRegistryOption, {
        onNone: () => Effect.succeed([] as ReadonlyArray<ServerProvider>),
        onSome: (registry) => registry.getProviders,
      });

      const recordUsageLimitFailure = Effect.fn("AccountRotationService.recordUsageLimitFailure")(
        function* (input: {
          readonly instanceId: ProviderInstanceId;
          readonly driver: ProviderDriverKind;
          readonly model: string;
          readonly resetAt: string | null | undefined;
          readonly nowMs: number;
        }) {
          const poolKey = resolvePoolKey(input.driver, input.model);
          const key = cooldownKey(input.instanceId, poolKey);
          const knownReset = parseFutureMs(input.resetAt, input.nowMs);
          const untilMs = knownReset ?? input.nowMs + DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
          yield* Ref.update(stateRef, (state) => {
            const nextCooldowns = new Map<string, CooldownRecord>();
            for (const [entryKey, record] of state.cooldowns) {
              if (record.untilMs > input.nowMs) {
                nextCooldowns.set(entryKey, record);
              }
            }
            const previous = nextCooldowns.get(key);
            const nextKnownReset =
              knownReset !== null
                ? Math.max(previous?.knownResetAtMs ?? 0, knownReset)
                : (previous?.knownResetAtMs ?? null);
            nextCooldowns.set(key, {
              untilMs: Math.max(previous?.untilMs ?? 0, untilMs),
              knownResetAtMs:
                nextKnownReset !== null && nextKnownReset > input.nowMs ? nextKnownReset : null,
            });
            return { ...state, cooldowns: nextCooldowns };
          });
        },
      );

      const setCycleAnchor = Effect.fnUntraced(function* (
        threadId: ThreadId,
        boundaryParentRunId: RunId,
      ) {
        yield* Ref.update(stateRef, (state) => {
          const nextAnchors = new Map(state.cycleAnchorsByThread);
          nextAnchors.set(threadId, boundaryParentRunId);
          return { ...state, cycleAnchorsByThread: nextAnchors };
        });
      });

      const clearCycleAnchor = Effect.fnUntraced(function* (threadId: ThreadId) {
        yield* Ref.update(stateRef, (state) => {
          if (!state.cycleAnchorsByThread.has(threadId)) return state;
          const nextAnchors = new Map(state.cycleAnchorsByThread);
          nextAnchors.delete(threadId);
          return { ...state, cycleAnchorsByThread: nextAnchors };
        });
      });

      const computePlan = (state: RotationState, input: PlanRotationInput): RotationPlan => {
        if (!input.settings.accountRotationEnabled || input.failure.class !== "usage_limit") {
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
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.threadWorktreePath !== undefined ? { cwd: input.threadWorktreePath } : {}),
          providers: input.providers,
        });
        const isWake = input.isPostResetWake === true;
        if (pool.length < 2 && !(isWake && pool.length === 1)) {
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

        const poolKey = resolvePoolKey(sourceDriver, input.failedRun.modelSelection.model);
        const boundaryParentRunId = state.cycleAnchorsByThread.get(input.threadId);
        const { chainRuns, attemptedInstanceIds } = isWake
          ? { chainRuns: [], attemptedInstanceIds: [] }
          : extractRotationChain(input.runs, input.failedRun, boundaryParentRunId);
        const attemptedSet = new Set(attemptedInstanceIds);
        const chainLimitReached = !isWake && chainRuns.length >= pool.length;

        const searchOrder = isWake
          ? orderForPostResetWake(
              pool,
              input.preferredInstanceId,
              input.failedRun.providerInstanceId,
            )
          : orderRoundRobin(pool, input.failedRun.providerInstanceId, false);

        const isHealthyCandidate = (candidate: ServerProvider): string | null => {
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
          const memCooldown = state.cooldowns.get(cooldownKey(candidate.instanceId, poolKey));
          if (memCooldown !== undefined && memCooldown.untilMs > input.nowMs) {
            return null;
          }
          if (exhaustedUsageWindow(candidate, input.nowMs, compatibleModel) !== undefined) {
            return null;
          }
          return compatibleModel;
        };

        let nextInstanceId: ProviderInstanceId | null = null;
        let nextModelSelection: ModelSelection | null = null;

        if (!chainLimitReached) {
          for (const candidate of searchOrder) {
            if (!isWake && attemptedSet.has(candidate.instanceId)) continue;
            const compatibleModel = isHealthyCandidate(candidate);
            if (compatibleModel === null) continue;
            nextInstanceId = candidate.instanceId;
            nextModelSelection = {
              instanceId: candidate.instanceId,
              model: compatibleModel,
              ...(input.failedRun.modelSelection.options === undefined
                ? {}
                : { options: input.failedRun.modelSelection.options }),
            };
            break;
          }
        }

        let earliestResetAtMs: number | null = null;
        let earliestResetInstanceId: ProviderInstanceId | null = null;

        if (nextInstanceId === null) {
          const resetOrder = orderRoundRobin(pool, input.failedRun.providerInstanceId, true);
          for (const member of resetOrder) {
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
            const memRecord = state.cooldowns.get(cooldownKey(member.instanceId, poolKey));
            const memResetMs =
              memRecord !== undefined &&
              memRecord.knownResetAtMs !== null &&
              memRecord.knownResetAtMs > input.nowMs
                ? memRecord.knownResetAtMs
                : null;
            const window = exhaustedUsageWindow(member, input.nowMs, compatibleModel);
            const windowResetMs = parseFutureMs(window?.resetsAt, input.nowMs);
            const failureResetMs =
              member.instanceId === input.failedRun.providerInstanceId
                ? parseFutureMs(input.failure.resetAt, input.nowMs)
                : null;

            const candidateResetMs = [memResetMs, windowResetMs, failureResetMs]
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

      const planRotation = Effect.fn("AccountRotationService.planRotation")(function* (
        input: PlanRotationInput,
      ) {
        const state = yield* Ref.get(stateRef);
        return computePlan(state, input);
      });

      const shouldDeferLimitRecovery = Effect.fnUntraced(function* (
        projection: Pick<
          OrchestrationV2ThreadProjection,
          "thread" | "runs" | "turnItems" | "providerThreads"
        >,
      ) {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings === null || !settings.accountRotationEnabled) return false;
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
        const plan = computePlan(state, {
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
        });
        if (!plan.managed) return false;
        // Decouple rotation from auto-resume when a healthy account exists; when exhausted,
        // yield to AccountRotationWorker only while auto-resume will handle the reset wake.
        return plan.nextInstanceId !== null || settings.autoResumeLimitedThreads;
      });

      return {
        recordUsageLimitFailure,
        setCycleAnchor,
        clearCycleAnchor,
        planRotation,
        shouldDeferLimitRecovery,
      };
    }),
  );
}

export const layer = AccountRotationService.layer;
