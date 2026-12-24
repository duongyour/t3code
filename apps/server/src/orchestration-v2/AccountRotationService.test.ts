import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ApiQuotaService from "../apiQuota/ApiQuotaService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as AccountRotationService from "./AccountRotationService.ts";
import * as AccountRotationWorker from "./AccountRotationWorker.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const PRO_1 = ProviderInstanceId.make("pro-1");
const PRO_2 = ProviderInstanceId.make("pro-2");
const PRO_3 = ProviderInstanceId.make("pro-3");

const CLAUDE_MODEL = "claude-sonnet-4-6";
const GEMINI_MODEL = "gemini-2.5-pro";
const DEFAULT_MODELS: ReadonlyArray<ServerProvider["models"][number]> = [
  { slug: CLAUDE_MODEL, name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
  { slug: GEMINI_MODEL, name: "Gemini 2.5 Pro", isCustom: false, capabilities: null },
];

const BASE_MS = Date.parse("2026-07-01T10:00:00.000Z");

function makeProvider(
  instanceId: ProviderInstanceId,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId,
    driver: ANTIGRAVITY_DRIVER,
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS)),
    models: DEFAULT_MODELS,
    slashCommands: [],
    skills: [],
    continuation: { groupKey: "default" },
    ...overrides,
  };
}

function makeRun(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly instanceId: ProviderInstanceId;
  readonly model?: string;
  readonly status?: OrchestrationV2Run["status"];
  readonly accountRotationOfRunId?: RunId;
}): OrchestrationV2Run {
  const runId = RunId.make(input.id);
  const now = DateTime.makeUnsafe(BASE_MS + input.ordinal * 1_000);
  return {
    id: runId,
    threadId: ThreadId.make("thread:rotation-unit"),
    ordinal: input.ordinal,
    providerInstanceId: input.instanceId,
    modelSelection: {
      instanceId: input.instanceId,
      model: input.model ?? CLAUDE_MODEL,
    },
    providerThreadId: ProviderThreadId.make(`provider-thread:${input.instanceId}`),
    userMessageId: MessageId.make(`msg:${input.ordinal}`),
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make(`attempt:${input.ordinal}`),
    status: input.status ?? "failed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.accountRotationOfRunId === undefined
      ? {}
      : { accountRotationOfRunId: input.accountRotationOfRunId }),
  };
}

function makeRotationSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [PRO_1]: { driver: ANTIGRAVITY_DRIVER, enabled: true },
      [PRO_2]: { driver: ANTIGRAVITY_DRIVER, enabled: true },
      [PRO_3]: { driver: ANTIGRAVITY_DRIVER, enabled: true },
    },
    accountRotationEnabled: true,
    accountRotationInstanceIds: [],
    ...overrides,
  };
}

function makeDynamicProviderRegistry(
  providersRef: Ref.Ref<ReadonlyArray<ServerProvider>>,
): ProviderRegistry.ProviderRegistry["Service"] {
  const read = Ref.get(providersRef);
  return {
    getProviders: read,
    refresh: () => read,
    refreshInstance: () => read,
    reloadSecretsAndRefresh: () => read,
    rebuildMissingAndRefresh: read,
    applySecretAndRefresh: () => read,
    prepareUpdate: () => Effect.void,
    refreshAfterUpdate: () => read,
    refreshWorkspaceSnapshot: () => read,
    preloadAdapter: () => Effect.void,
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
      ),
    setProviderMaintenanceActionState: () => read,
    streamChanges: Stream.empty,
  };
}

function makeEmptyRegistryLayer(providers: ReadonlyArray<ServerProvider> = []) {
  return Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(Ref.make(providers), (ref) => makeDynamicProviderRegistry(ref)),
  );
}

function layerAccountRotationUnit(providers: ReadonlyArray<ServerProvider> = []) {
  return AccountRotationService.AccountRotationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettingsModule.layerTest({ accountRotationEnabled: true }),
        makeEmptyRegistryLayer(providers),
      ),
    ),
  );
}

function descriptorOf(environmentId: string, label: string): ExecutionEnvironmentDescriptor {
  return {
    environmentId: EnvironmentId.make(environmentId),
    label,
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: false },
  };
}

function makeMultiInstanceAdapter(options: {
  readonly sharedNative: boolean;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly cwd: string;
  readonly turns: Array<McpToolkitSupport.ScriptedStartedTurn>;
}): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: options.instanceId,
    driver: options.driver,
    getCapabilities: () =>
      Effect.succeed(
        options.driver === "codex" ? CodexProviderCapabilities : AntigravityProviderCapabilities,
      ),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId: options.instanceId,
          driver: options.driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver: options.driver,
            providerInstanceId: options.instanceId,
            status: "ready",
            cwd: options.cwd,
            model: options.model,
            capabilities: AntigravityProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${options.instanceId}:${threadId}`),
              driver: options.driver,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: options.sharedNative
                ? {
                    driver: options.driver,
                    nativeId: "native:" + options.instanceId,
                    strength: "strong" as const,
                  }
                : null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              options.turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver: options.driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
}

function failTurnWithUsageLimit(
  turn: McpToolkitSupport.ScriptedStartedTurn,
  projectionTurn: OrchestrationV2ProviderTurn,
  resetAtIso: string | null,
  completedAt: DateTime.Utc,
  retainedRuntimeRequestIds?: ReadonlyArray<RuntimeRequestId>,
) {
  if (projectionTurn.nodeId === null || projectionTurn.runAttemptId === null) {
    return Effect.die("Expected running turn with non-null nodeId and runAttemptId");
  }
  const driver = turn.turn.providerThread.driver;
  const nodeId = projectionTurn.nodeId;
  const runAttemptId = projectionTurn.runAttemptId;
  return Effect.forEach(
    [
      {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          id: projectionTurn.id,
          providerThreadId: projectionTurn.providerThreadId,
          nodeId,
          runAttemptId,
          nativeTurnRef: null,
          ordinal: projectionTurn.ordinal,
          status: "failed",
          startedAt: projectionTurn.startedAt,
          completedAt,
        },
      },
      {
        type: "turn.terminal",
        driver,
        providerThreadId: projectionTurn.providerThreadId,
        providerTurnId: projectionTurn.id,
        runOrdinal: turn.turn.runOrdinal,
        failureItemOrdinal: 1,
        status: "failed",
        ...(retainedRuntimeRequestIds === undefined ? {} : { retainedRuntimeRequestIds }),
        failure: {
          class: "usage_limit",
          message:
            driver === "codex"
              ? "Your workspace is out of credits. Add credits to continue."
              : "Quota exhausted.",
          code: driver === "codex" ? "usageLimitExceeded" : "RESOURCE_EXHAUSTED",
          retryable: null,
          resetAt: resetAtIso,
        },
        threadDisposition: "reusable",
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    (event) => Queue.offer(turn.events, event),
    { discard: true },
  );
}

describe("AccountRotationService unit behavior", () => {
  it.effect("rotates round-robin Pro 1 -> Pro 2 -> Pro 3 and wraps cleanly", () =>
    Effect.gen(function* () {
      const rotation = yield* AccountRotationService.AccountRotationService;
      const providers = [makeProvider(PRO_1), makeProvider(PRO_2), makeProvider(PRO_3)];
      const settings = makeRotationSettings();
      const threadId = ThreadId.make("thread:unit-rr");

      const run1 = makeRun({ id: "run:1", ordinal: 1, instanceId: PRO_1 });
      yield* rotation.recordUsageLimitFailure({
        instanceId: PRO_1,
        driver: ANTIGRAVITY_DRIVER,
        model: CLAUDE_MODEL,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 30 * 60_000)),
        nowMs: BASE_MS,
      });

      const plan1 = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers,
        settings,
        nowMs: BASE_MS,
      });
      assert.equal(plan1.nextInstanceId, PRO_2);
      assert.deepEqual(plan1.attemptedInstanceIds, [PRO_1]);
      const shared = { groupKey: "shared" };
      const sameStore = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers: [
          makeProvider(PRO_1, { continuation: shared }),
          makeProvider(PRO_2, { continuation: { groupKey: "other" } }),
          makeProvider(PRO_3, { continuation: shared }),
        ],
        settings,
        nowMs: BASE_MS,
      });
      assert.equal(sameStore.nextInstanceId, PRO_3);

      const noCrossStoreFallback = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers: [
          makeProvider(PRO_1, { continuation: shared }),
          makeProvider(PRO_2, { continuation: { groupKey: "other" } }),
        ],
        settings,
        nowMs: BASE_MS,
        hasNativeSession: true,
      });
      assert.isNull(noCrossStoreFallback.nextInstanceId);
      assert.equal(noCrossStoreFallback.earliestResetInstanceId, PRO_1);

      const missingSourceContinuation = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers: [
          makeProvider(PRO_1, { continuation: undefined }),
          makeProvider(PRO_2, { continuation: shared }),
        ],
        settings,
        nowMs: BASE_MS,
        hasNativeSession: true,
      });
      assert.isNull(missingSourceContinuation.nextInstanceId);
      assert.equal(missingSourceContinuation.earliestResetInstanceId, PRO_1);

      const run2 = makeRun({
        id: "run:2",
        ordinal: 2,
        instanceId: PRO_2,
        accountRotationOfRunId: run1.id,
      });
      yield* rotation.recordUsageLimitFailure({
        instanceId: PRO_2,
        driver: ANTIGRAVITY_DRIVER,
        model: CLAUDE_MODEL,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 20 * 60_000)),
        nowMs: BASE_MS + 1_000,
      });

      const plan2 = yield* rotation.planRotation({
        threadId,
        failedRun: run2,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1, run2],
        providers,
        settings,
        nowMs: BASE_MS + 1_000,
      });
      assert.equal(plan2.nextInstanceId, PRO_3);
      assert.deepEqual(plan2.attemptedInstanceIds, [PRO_2, PRO_1]);
      const shrunk = yield* rotation.planRotation({
        threadId,
        failedRun: run2,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1, run2],
        providers: [makeProvider(PRO_2), makeProvider(PRO_3)],
        settings,
        nowMs: BASE_MS + 1000,
        fallbackDriver: ANTIGRAVITY_DRIVER,
      });
      assert.equal(shrunk.nextInstanceId, PRO_3);
      const missingSource = yield* rotation.planRotation({
        threadId,
        failedRun: run2,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1, run2],
        providers: [makeProvider(PRO_3)],
        settings,
        nowMs: BASE_MS + 1000,
        fallbackDriver: ANTIGRAVITY_DRIVER,
      });
      assert.isNull(missingSource.nextInstanceId);

      // On the exhausted Claude pool (Pro 1 & Pro 2 cooled down), Pro 3 cannot rotate;
      // on the isolated Gemini pool, Pro 3 wraps around cleanly to Pro 1.
      const freshRunOn3 = makeRun({ id: "run:fresh-3", ordinal: 10, instanceId: PRO_3 });
      const wrapPlan = yield* rotation.planRotation({
        threadId: ThreadId.make("thread:unit-wrap"),
        failedRun: freshRunOn3,
        failure: { class: "usage_limit", resetAt: null },
        runs: [freshRunOn3],
        providers,
        settings,
        nowMs: BASE_MS + 2_000,
      });
      assert.isNull(wrapPlan.nextInstanceId);

      const geminiRunOn3 = makeRun({
        id: "run:gemini-3",
        ordinal: 11,
        instanceId: PRO_3,
        model: GEMINI_MODEL,
      });
      const geminiWrap = yield* rotation.planRotation({
        threadId: ThreadId.make("thread:unit-wrap-gemini"),
        failedRun: geminiRunOn3,
        failure: { class: "usage_limit", resetAt: null },
        runs: [geminiRunOn3],
        providers,
        settings,
        nowMs: BASE_MS + 2_000,
      });
      assert.equal(geminiWrap.nextInstanceId, PRO_1);
    }).pipe(Effect.provide(layerAccountRotationUnit())),
  );

  it.effect("skips cooled-down, unauthenticated, disabled, and model-incompatible instances", () =>
    Effect.gen(function* () {
      const rotation = yield* AccountRotationService.AccountRotationService;
      const threadId = ThreadId.make("thread:unit-skips");
      const settings = makeRotationSettings();
      const run1 = makeRun({ id: "run:1", ordinal: 1, instanceId: PRO_1, model: CLAUDE_MODEL });

      // Pro 2 unauthenticated -> picks Pro 3.
      const planUnauth = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers: [
          makeProvider(PRO_1),
          makeProvider(PRO_2, { auth: { status: "unauthenticated" } }),
          makeProvider(PRO_3),
        ],
        settings,
        nowMs: BASE_MS,
      });
      assert.equal(planUnauth.nextInstanceId, PRO_3);

      // Pro 2 model catalog supports only Gemini, not Claude -> skips Pro 2 and picks Pro 3.
      const planIncompat = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers: [
          makeProvider(PRO_1),
          makeProvider(PRO_2, {
            models: [
              {
                slug: GEMINI_MODEL,
                name: "Gemini 2.5 Pro",
                isCustom: false,
                capabilities: null,
              },
            ],
          }),
          makeProvider(PRO_3),
        ],
        settings,
        nowMs: BASE_MS,
      });
      assert.equal(planIncompat.nextInstanceId, PRO_3);

      // Pro 2 is in-memory cooled down -> skips Pro 2 and picks Pro 3.
      yield* rotation.recordUsageLimitFailure({
        instanceId: PRO_2,
        driver: ANTIGRAVITY_DRIVER,
        model: CLAUDE_MODEL,
        resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 60_000)),
        nowMs: BASE_MS,
      });
      const planCooldown = yield* rotation.planRotation({
        threadId,
        failedRun: run1,
        failure: { class: "usage_limit", resetAt: null },
        runs: [run1],
        providers: [makeProvider(PRO_1), makeProvider(PRO_2), makeProvider(PRO_3)],
        settings,
        nowMs: BASE_MS + 10_000,
      });
      assert.equal(planCooldown.nextInstanceId, PRO_3);
    }).pipe(Effect.provide(layerAccountRotationUnit())),
  );

  it.effect(
    "resets only the matching quota sources across accounts, including shared pools and RAM-only limits",
    () =>
      Effect.gen(function* () {
        const rotation = yield* AccountRotationService.AccountRotationService;
        const quota = yield* ApiQuotaService.ApiQuotaService;
        const providers = [makeProvider(PRO_1), makeProvider(PRO_2), makeProvider(PRO_3)];
        const next = (model: string) => {
          const failedRun = makeRun({ id: "run:quota", ordinal: 1, instanceId: PRO_1, model });
          return rotation
            .planRotation({
              threadId: ThreadId.make("thread:quota-reset"),
              failedRun,
              failure: { class: "usage_limit", resetAt: null },
              runs: [failedRun],
              providers,
              settings: makeRotationSettings(),
              nowMs: BASE_MS + 1000,
            })
            .pipe(Effect.map((plan) => plan.nextInstanceId));
        };
        for (const instanceId of [PRO_2, PRO_3]) {
          yield* quota.updateLimit({ action: "set-tier", instanceId, tier: "free" });
          for (const model of [`anthropic/${CLAUDE_MODEL}`, `google/${GEMINI_MODEL}`]) {
            yield* rotation.recordUsageLimitFailure({
              instanceId,
              driver: ANTIGRAVITY_DRIVER,
              model,
              resetAt: null,
              nowMs: BASE_MS,
            });
          }
        }
        yield* rotation.recordUsageLimitFailure({
          instanceId: PRO_2,
          driver: ANTIGRAVITY_DRIVER,
          model: `alt/${CLAUDE_MODEL}`,
          resetAt: null,
          nowMs: BASE_MS,
        });
        assert.isNull(yield* next(CLAUDE_MODEL));
        yield* rotation.clearQuotaCooldowns({
          action: "reset",
          provider: "anthropic",
          tier: "paid",
        });
        assert.isNull(yield* next(CLAUDE_MODEL));
        yield* rotation.clearQuotaCooldowns({
          action: "reset",
          provider: "anthropic",
          tier: "free",
        });
        assert.equal(yield* next(CLAUDE_MODEL), PRO_3);
        assert.isNull(yield* next(GEMINI_MODEL));
        yield* rotation.clearQuotaCooldowns({
          action: "reset",
          instanceId: PRO_2,
          provider: "alt",
          modelKey: CLAUDE_MODEL,
        });
        assert.equal(yield* next(CLAUDE_MODEL), PRO_2);
        yield* rotation.clearQuotaCooldowns({
          action: "reset",
          provider: "google",
          modelKey: GEMINI_MODEL,
        });
        assert.equal(yield* next(GEMINI_MODEL), PRO_2);

        // M07: switching PRO_2 from free tier to paid tier ignores stale free-tier memory cooldown.
        yield* quota.updateLimit({ action: "set-tier", instanceId: PRO_2, tier: "free" });
        yield* rotation.recordUsageLimitFailure({
          instanceId: PRO_2,
          driver: ANTIGRAVITY_DRIVER,
          model: GEMINI_MODEL,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 60_000)),
          nowMs: BASE_MS,
        });
        yield* quota.updateLimit({ action: "set-tier", instanceId: PRO_2, tier: "paid" });
        assert.equal(yield* next(GEMINI_MODEL), PRO_2);

        // M1: explicit failure-time tier records cooldown on free, never poisoning paid.
        yield* rotation.recordUsageLimitFailure({
          instanceId: PRO_2,
          driver: ANTIGRAVITY_DRIVER,
          model: GEMINI_MODEL,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 120_000)),
          nowMs: BASE_MS,
          tier: "free",
        });
        const paidStatus = yield* quota.getRotationStatus({
          instanceId: PRO_2,
          model: GEMINI_MODEL,
          nowMs: BASE_MS + 10_000,
        });
        assert.isFalse(paidStatus.exhausted);
      }).pipe(
        Effect.provide(
          layerAccountRotationUnit().pipe(
            Layer.provideMerge(
              ApiQuotaService.layer.pipe(
                Layer.provide(SqlitePersistence.layerMemory),
                Layer.provide(NodeServices.layer),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect("stops infinite loops across a rotation chain even if earlier cooldowns expire", () =>
    Effect.gen(function* () {
      const rotation = yield* AccountRotationService.AccountRotationService;
      const providers = [makeProvider(PRO_1), makeProvider(PRO_2), makeProvider(PRO_3)];
      const settings = makeRotationSettings();
      const threadId = ThreadId.make("thread:unit-loop-guard");

      const run1 = makeRun({ id: "run:1", ordinal: 1, instanceId: PRO_1 });
      const run2 = makeRun({
        id: "run:2",
        ordinal: 2,
        instanceId: PRO_2,
        accountRotationOfRunId: run1.id,
      });
      const run3 = makeRun({
        id: "run:3",
        ordinal: 3,
        instanceId: PRO_3,
        accountRotationOfRunId: run2.id,
      });

      // No cooldowns recorded on Pro 1, yet chain length 3 === pool size 3 must refuse looping.
      const plan = yield* rotation.planRotation({
        threadId,
        failedRun: run3,
        failure: {
          class: "usage_limit",
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 15 * 60_000)),
        },
        runs: [run1, run2, run3],
        providers,
        settings,
        nowMs: BASE_MS,
      });
      assert.isNull(plan.nextInstanceId);
      assert.isNull(plan.nextModelSelection);
      assert.deepEqual(plan.attemptedInstanceIds, [PRO_3, PRO_2, PRO_1]);
      assert.equal(plan.earliestResetAtMs, BASE_MS + 15 * 60_000);
      assert.equal(plan.earliestResetInstanceId, PRO_3);
    }).pipe(Effect.provide(layerAccountRotationUnit())),
  );

  it.effect(
    "picks earliestResetAt from a different instance when all pool accounts are exhausted",
    () =>
      Effect.gen(function* () {
        const rotation = yield* AccountRotationService.AccountRotationService;
        const providers = [
          makeProvider(PRO_1, {
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS)),
              windows: [
                {
                  id: "3p-session",
                  kind: "session",
                  label: "Claude and GPT",
                  usedPercent: 100,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 45 * 60_000)),
                },
              ],
            },
          }),
          makeProvider(PRO_2, {
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS)),
              windows: [
                {
                  id: "3p-session",
                  kind: "session",
                  label: "Claude and GPT",
                  usedPercent: 100,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 10 * 60_000)),
                },
              ],
            },
          }),
          makeProvider(PRO_3),
        ];
        const settings = makeRotationSettings();
        const threadId = ThreadId.make("thread:unit-earliest-reset");

        const run1 = makeRun({ id: "run:1", ordinal: 1, instanceId: PRO_3 });
        const plan = yield* rotation.planRotation({
          threadId,
          failedRun: run1,
          failure: {
            class: "usage_limit",
            resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + 60 * 60_000)),
          },
          runs: [run1],
          providers,
          settings,
          nowMs: BASE_MS,
        });

        assert.isNull(plan.nextInstanceId);
        assert.equal(plan.earliestResetAtMs, BASE_MS + 10 * 60_000);
        assert.equal(plan.earliestResetInstanceId, PRO_2);
      }).pipe(Effect.provide(layerAccountRotationUnit())),
  );

  it.effect(
    "respects allowlist order and falls back to skip cooldown on missing or past resetAt",
    () =>
      Effect.gen(function* () {
        const rotation = yield* AccountRotationService.AccountRotationService;
        const providers = [makeProvider(PRO_1), makeProvider(PRO_2), makeProvider(PRO_3)];

        // Non-pool instance stays unmanaged when allowlist excludes it.
        const excludedRun = makeRun({ id: "run:ex", ordinal: 1, instanceId: PRO_2 });
        const excludedPlan = yield* rotation.planRotation({
          threadId: ThreadId.make("thread:unit-allowlist-exclude"),
          failedRun: excludedRun,
          failure: { class: "usage_limit", resetAt: null },
          runs: [excludedRun],
          providers,
          settings: makeRotationSettings({ accountRotationInstanceIds: [PRO_3, PRO_1] }),
          nowMs: BASE_MS,
        });
        assert.isFalse(excludedPlan.managed);
        assert.isNull(excludedPlan.nextInstanceId);

        // Record failure with expired resetAt: skips Pro 1 for fallback cooldown, no fake wake time.
        yield* rotation.recordUsageLimitFailure({
          instanceId: PRO_1,
          driver: ANTIGRAVITY_DRIVER,
          model: CLAUDE_MODEL,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(BASE_MS - 5_000)),
          nowMs: BASE_MS,
        });
        const allowlistRun = makeRun({ id: "run:allow", ordinal: 2, instanceId: PRO_3 });
        const allowlistPlan = yield* rotation.planRotation({
          threadId: ThreadId.make("thread:unit-allowlist-order"),
          failedRun: allowlistRun,
          failure: { class: "usage_limit", resetAt: null },
          runs: [allowlistRun],
          providers,
          settings: makeRotationSettings({ accountRotationInstanceIds: [PRO_3, PRO_1] }),
          nowMs: BASE_MS + 1_000,
        });
        assert.isNull(allowlistPlan.nextInstanceId);
        assert.isNull(allowlistPlan.earliestResetAtMs);
      }).pipe(Effect.provide(layerAccountRotationUnit())),
  );
});

describe("AccountRotationWorker + Orchestrator integration", () => {
  const buildIntegrationLayer = (input: {
    readonly cwd: string;
    readonly settings: Partial<ServerSettings>;
    readonly providersRef: Ref.Ref<ReadonlyArray<ServerProvider>>;
    readonly turns: Array<McpToolkitSupport.ScriptedStartedTurn>;
    readonly sweeps: Map<string, Effect.Effect<void>>;
    readonly codexModel?: string;
    readonly sharedNative?: boolean;
  }) => {
    const driver = input.codexModel ? ProviderDriverKind.make("codex") : ANTIGRAVITY_DRIVER;
    const adapters = [PRO_1, PRO_2, PRO_3].map((instanceId) =>
      makeMultiInstanceAdapter({
        sharedNative: !!input.codexModel || input.sharedNative === true,
        instanceId,
        driver,
        model: input.codexModel ?? CLAUDE_MODEL,
        cwd: input.cwd,
        turns: input.turns,
      }),
    );
    const providerInstances = Object.fromEntries(
      [PRO_1, PRO_2, PRO_3].map((id) => [id, { driver, displayName: id, enabled: true }]),
    );
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-account-rotation-",
      name: "account-rotation",
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(adapters, {
        continuationKeys: {
          [PRO_1]: `${driver}:instance:pro-1`,
          [PRO_2]: input.sharedNative ? `${driver}:instance:pro-1` : `${driver}:instance:pro-2`,
          [PRO_3]:
            input.codexModel || input.sharedNative
              ? `${driver}:instance:pro-1`
              : `${driver}:instance:pro-3`,
        },
      }),
      providerRegistry: Layer.succeed(
        ProviderRegistry.ProviderRegistry,
        makeDynamicProviderRegistry(input.providersRef),
      ),
      settings: {
        providerInstances,
        accountRotationEnabled: true,
        ...input.settings,
      },
      environmentDescriptor: descriptorOf("environment:account-rotation", "Account Rotation"),
    });

    const schedulerLayer = Layer.succeed(Scheduler.Scheduler, {
      register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<R>();
          input.sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
        }),
    });

    const rotationServiceLayer = AccountRotationService.AccountRotationService.layer;
    const workersLayer = Layer.mergeAll(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(Layer.mergeAll(schedulerLayer, rotationServiceLayer)),
      ),
      AccountRotationWorker.AccountRotationWorker.layer.pipe(
        Layer.provide(Layer.mergeAll(schedulerLayer, rotationServiceLayer)),
      ),
      rotationServiceLayer,
    );

    return workersLayer.pipe(Layer.provideMerge(base));
  };

  it.effect.each(["live failure", "startup sweep"] as const)(
    "rotates a credit-limited Codex MAIN before draining queued reports exactly once (%s)",
    (trigger) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("rotation-queued-reports");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const threadId = ThreadId.make("thread:main-queued");
        const driver = ProviderDriverKind.make("codex");
        const model = "gpt-5.4";
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
          [PRO_1, PRO_2, PRO_3].map((id) =>
            makeProvider(id, {
              driver,
              models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
            }),
          ),
        );
        const layer = buildIntegrationLayer({
          cwd,
          turns,
          providersRef,
          sweeps,
          codexModel: model,
          settings: {
            accountRotationEnabled: false,
            autoResumeLimitedThreads: false,
            accountRotationGroups: [{ id: "gpt", name: "GPT", instanceIds: [PRO_1, PRO_3] }],
            accountRotationByThread: { [threadId]: { enabled: true, groupId: "gpt" } },
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const rotation = yield* AccountRotationWorker.AccountRotationWorker;
          const watch = (status: "failed" | "running", count: number) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  ((status === "running" &&
                    event.type === "provider-turn.updated" &&
                    event.payload.status === "running") ||
                    (status === "failed" &&
                      event.type === "run.updated" &&
                      event.payload.status === "failed")) &&
                  turns.length === count,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          const read = () => orchestrator.getThreadProjection(threadId);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-main"),
            threadId,
            projectId: ProjectId.make("project:queue"),
            title: "MAIN",
            modelSelection: { instanceId: PRO_1, model },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const started = yield* watch("running", 1);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("main-start"),
            threadId,
            messageId: MessageId.make("main-start"),
            text: "Work on task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(started);
          const initial = yield* read();
          const reports = [MessageId.make("notify-done:a"), MessageId.make("notify-done:b")];
          for (const id of reports) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: id,
              text: "Worker report " + id,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              explicitQueue: true,
              createdBy: "agent",
              creationSource: "mcp",
            });
          }
          const queued = (yield* read()).runs.filter((run) => run.status === "queued");
          assert.deepEqual(
            queued.map((run) => run.userMessageId),
            reports,
          );
          const mergedText = "Worker report A with additional results";
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("notify-done-merge:extra"),
            threadId,
            runId: queued[0]!.id,
            text: mergedText,
          });
          const catalog = yield* Ref.get(providersRef);
          if (trigger === "startup sweep") yield* Ref.set(providersRef, [catalog[0]!]);
          const failed = yield* watch("failed", 1);
          const rotated = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.created" &&
                event.payload.accountRotationOfRunId === initial.runs[0]!.id,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const resumed = yield* watch("running", 2);
          yield* failTurnWithUsageLimit(
            turns[0]!,
            initial.providerTurns[0]!,
            null,
            yield* DateTime.now,
          );
          yield* Fiber.join(failed);
          yield* rotation.drain;
          if (trigger === "startup sweep") {
            yield* worker.drain();
            yield* rotation.drain;
            assert.lengthOf((yield* read()).runs, 3);
            yield* Ref.set(providersRef, catalog);
            yield* TestClock.adjust("50 minutes");
            yield* sweeps.get("account-rotation")!;
          }
          yield* Fiber.join(rotated);
          yield* worker.drain();
          const after = yield* read();
          const continuations = after.runs.filter(
            (run) => run.accountRotationOfRunId === initial.runs[0]!.id,
          );
          assert.lengthOf(continuations, 1);
          assert.equal(continuations[0]!.providerInstanceId, PRO_3);
          yield* Fiber.join(resumed);
          for (const [index, report] of queued.entries()) {
            const current = yield* read();
            const turn = turns[index + 1]!;
            const pt = current.providerTurns.find(
              (item) => item.runAttemptId === turn.turn.attemptId,
            )!;
            const running = yield* watch("running", index + 3);
            const completed = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.activeAttemptId === turn.turn.attemptId &&
                  event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            const released = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === report.id &&
                  event.payload.status !== "queued",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* Queue.offer(turn.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...pt, status: "completed", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(turn.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: pt.providerThreadId,
              providerTurnId: pt.id,
              runOrdinal: turn.turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(completed);
            yield* worker.drain();
            yield* Fiber.join(released);
            yield* worker.drain();
            yield* Fiber.join(running);
            const next = yield* read();
            const active = next.runs.find((run) => run.status === "running");
            assert.equal(active?.id, report.id);
            assert.equal(active?.providerInstanceId, PRO_3);
            assert.lengthOf(
              next.messages.filter((message) => message.id === report.userMessageId),
              1,
            );
          }
          assert.lengthOf(turns, 4);
          const final = yield* read();
          assert.lengthOf(final.runs, 4);
          assert.deepEqual(
            final.attempts.map((attempt) => attempt.nativeThreadId),
            Array(4).fill("native:" + PRO_1),
          );
          assert.isFalse(final.turnItems.some((item) => item.type === "handoff"));
          assert.equal(
            final.messages.find((message) => message.id === reports[0])?.text,
            mergedText,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "rotates Pro 1 -> Pro 2 -> Pro 3 with autoResumeLimitedThreads false and stops when pool is exhausted",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("account-rotation-decoupled");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider(PRO_1),
          makeProvider(PRO_2),
          makeProvider(PRO_3),
        ]);

        const layer = buildIntegrationLayer({
          cwd,
          settings: { autoResumeLimitedThreads: false },
          providersRef,
          turns,
          sweeps,
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const rotationWorker = yield* AccountRotationWorker.AccountRotationWorker;
          const threadId = ThreadId.make("thread:rotation-decoupled");

          const watchRunning = (expectedLength: number) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider-turn.updated" &&
                  event.payload.status === "running" &&
                  turns.length >= expectedLength,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const watchFailedRun = (runId: RunId) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === runId &&
                  event.payload.status === "failed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const watchRotatedRun = (parentRunId: RunId) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.created" &&
                  event.payload.accountRotationOfRunId === parentRunId,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:rotation"),
            title: "Rotation Test",
            modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const turn1Running = yield* watchRunning(1);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("user-msg-1"),
            threadId,
            messageId: MessageId.make("msg:user-1"),
            text: "Fix the failing test",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turn1Running);

          // Fail Pro 1 with usage_limit -> should auto-rotate immediately to Pro 2 despite autoResumeLimitedThreads = false.
          const now1 = yield* DateTime.now;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const pt1 = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.at(-1)!;
          const run1Failed = yield* watchFailedRun(run1.id);
          const run2Rotated = yield* watchRotatedRun(run1.id);
          const turn2Running = yield* watchRunning(2);

          yield* failTurnWithUsageLimit(
            turns[0]!,
            pt1,
            DateTime.formatIso(DateTime.add(now1, { minutes: 30 })),
            now1,
          );
          yield* Fiber.join(run1Failed);
          yield* Fiber.join(run2Rotated);
          yield* rotationWorker.drain;
          yield* worker.drain();
          yield* Fiber.join(turn2Running);

          const afterRotate1 = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterRotate1.thread.providerInstanceId, PRO_2);
          const run2 = afterRotate1.runs.at(-1)!;
          assert.equal(run2.providerInstanceId, PRO_2);
          assert.equal(run2.accountRotationOfRunId, run1.id);
          assert.isTrue(afterRotate1.turnItems.some((item) => item.type === "handoff"));

          // Fail Pro 2 -> should immediately rotate to Pro 3.
          const now2 = yield* DateTime.now;
          const pt2 = afterRotate1.providerTurns.find(
            (t) => t.runAttemptId === run2.activeAttemptId,
          )!;
          const run2Failed = yield* watchFailedRun(run2.id);
          const run3Rotated = yield* watchRotatedRun(run2.id);
          const turn3Running = yield* watchRunning(3);

          yield* failTurnWithUsageLimit(
            turns[1]!,
            pt2,
            DateTime.formatIso(DateTime.add(now2, { minutes: 20 })),
            now2,
          );
          yield* Fiber.join(run2Failed);
          yield* Fiber.join(run3Rotated);
          yield* rotationWorker.drain;
          yield* worker.drain();
          yield* Fiber.join(turn3Running);

          const afterRotate2 = yield* orchestrator.getThreadProjection(threadId);
          const run3 = afterRotate2.runs.at(-1)!;
          assert.equal(run3.providerInstanceId, PRO_3);
          assert.equal(run3.accountRotationOfRunId, run2.id);

          // Fail Pro 3 -> pool exhausted and autoResumeLimitedThreads = false -> must NOT wake even after 60m.
          const now3 = yield* DateTime.now;
          const pt3 = afterRotate2.providerTurns.find(
            (t) => t.runAttemptId === run3.activeAttemptId,
          )!;
          const run3Failed = yield* watchFailedRun(run3.id);

          yield* failTurnWithUsageLimit(
            turns[2]!,
            pt3,
            DateTime.formatIso(DateTime.add(now3, { minutes: 60 })),
            now3,
          );
          yield* Fiber.join(run3Failed);
          yield* rotationWorker.drain;
          yield* worker.drain();

          yield* TestClock.adjust("60 minutes");
          yield* sweeps.get("account-rotation")!;
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();

          assert.lengthOf(turns, 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "wakes at earliestResetAt onto a different recovered instance when pool is exhausted and autoResumeLimitedThreads is true",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("account-rotation-wake");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider(PRO_1),
          makeProvider(PRO_2),
          makeProvider(PRO_3),
        ]);

        const layer = buildIntegrationLayer({
          cwd,
          settings: { autoResumeLimitedThreads: true },
          sharedNative: true,
          providersRef,
          turns,
          sweeps,
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const rotationWorker = yield* AccountRotationWorker.AccountRotationWorker;
          const threadId = ThreadId.make("thread:rotation-wake");

          const watchRunning = (expectedLength: number) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider-turn.updated" &&
                  event.payload.status === "running" &&
                  turns.length >= expectedLength,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const watchFailedRun = (runId: RunId) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === runId &&
                  event.payload.status === "failed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const watchRotatedRun = (parentRunId: RunId) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.created" &&
                  event.payload.accountRotationOfRunId === parentRunId,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-wake"),
            threadId,
            projectId: ProjectId.make("project:rotation-wake"),
            title: "Rotation Wake Test",
            modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const turn1Running = yield* watchRunning(1);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake-user-1"),
            threadId,
            messageId: MessageId.make("msg:wake-user-1"),
            text: "Implement feature",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turn1Running);

          // Pro 1 fails (+30m) -> Pro 2 starts
          const t0 = yield* DateTime.now;
          const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const pt1 = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.at(-1)!;
          const run1Failed = yield* watchFailedRun(run1.id);
          const run2Rotated = yield* watchRotatedRun(run1.id);
          const turn2Running = yield* watchRunning(2);
          yield* failTurnWithUsageLimit(
            turns[0]!,
            pt1,
            DateTime.formatIso(DateTime.add(t0, { minutes: 30 })),
            t0,
          );
          yield* Fiber.join(run1Failed);
          yield* Fiber.join(run2Rotated);
          yield* rotationWorker.drain;
          yield* worker.drain();
          yield* Fiber.join(turn2Running);

          // Pro 2 fails (+10m, earliest reset!) -> Pro 3 starts
          const proj2 = yield* orchestrator.getThreadProjection(threadId);
          const run2 = proj2.runs.at(-1)!;
          const pt2 = proj2.providerTurns.find((t) => t.runAttemptId === run2.activeAttemptId)!;
          const run2Failed = yield* watchFailedRun(run2.id);
          const run3Rotated = yield* watchRotatedRun(run2.id);
          const turn3Running = yield* watchRunning(3);
          yield* failTurnWithUsageLimit(
            turns[1]!,
            pt2,
            DateTime.formatIso(DateTime.add(t0, { minutes: 10 })),
            t0,
          );
          yield* Fiber.join(run2Failed);
          yield* Fiber.join(run3Rotated);
          yield* rotationWorker.drain;
          yield* worker.drain();
          yield* Fiber.join(turn3Running);

          // Pro 3 fails (+60m) -> whole pool exhausted. Thread stays attached to Pro 3 while waiting.
          const proj3 = yield* orchestrator.getThreadProjection(threadId);
          const run3 = proj3.runs.at(-1)!;
          const pt3 = proj3.providerTurns.find((t) => t.runAttemptId === run3.activeAttemptId)!;
          const run3Failed = yield* watchFailedRun(run3.id);
          yield* failTurnWithUsageLimit(
            turns[2]!,
            pt3,
            DateTime.formatIso(DateTime.add(t0, { minutes: 60 })),
            t0,
          );
          yield* Fiber.join(run3Failed);
          yield* rotationWorker.drain;
          yield* worker.drain();

          // Before 10m reset: neither worker dispatches anything.
          yield* TestClock.adjust("9 minutes");
          yield* sweeps.get("account-rotation")!;
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();
          assert.lengthOf(turns, 3);

          // At 10m reset: Pro 2 recovered while Pro 3 & Pro 1 are still exhausted -> wakes onto Pro 2 directly.
          const turn4Running = yield* watchRunning(4);
          yield* TestClock.adjust("1 minute");
          yield* sweeps.get("account-rotation")!;
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();
          yield* Fiber.join(turn4Running);

          const proj4 = yield* orchestrator.getThreadProjection(threadId);
          const run4 = proj4.runs.at(-1)!;
          assert.equal(run4.providerInstanceId, PRO_2);
          assert.equal(run4.accountRotationOfRunId, run3.id);
          assert.equal(proj4.thread.providerInstanceId, PRO_2);
          assert.deepEqual(
            proj4.attempts.map((a) => a.nativeThreadId),
            Array(4).fill("native:" + PRO_1),
          );
          assert.lengthOf(turns, 4);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "Orchestrator accountRotationOfRunId blocks duplicates, archived threads, and newer user messages",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("account-rotation-guards");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider(PRO_1),
          makeProvider(PRO_2),
          makeProvider(PRO_3),
        ]);

        const layer = buildIntegrationLayer({
          cwd,
          settings: { autoResumeLimitedThreads: false },
          providersRef,
          turns,
          sweeps,
        });

        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettingsModule.ServerSettingsService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const rotationWorker = yield* AccountRotationWorker.AccountRotationWorker;

          const watchRunning = (runId?: RunId) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider-turn.updated" &&
                  event.payload.status === "running" &&
                  (runId === undefined || event.runId === runId),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          const watchFailedRun = (runId: RunId) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === runId &&
                  event.payload.status === "failed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          // Case A: duplicate dispatch after rotation already moved past run1 is ignored cleanly.
          const threadIdA = ThreadId.make("thread:guard-dup");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-guard-a"),
            threadId: threadIdA,
            projectId: ProjectId.make("project:guards"),
            title: "Guard Dup",
            modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const turnA1Running = yield* watchRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("guard-a-msg-1"),
            threadId: threadIdA,
            messageId: MessageId.make("msg:guard-a-1"),
            text: "Start task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnA1Running);
          const projA1 = yield* orchestrator.getThreadProjection(threadIdA);
          const runA1 = projA1.runs[0]!;
          const ptA1 = projA1.providerTurns[0]!;
          const tNow = yield* DateTime.now;
          const runA1Failed = yield* watchFailedRun(runA1.id);
          const runA2Rotated = orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.created" && event.payload.accountRotationOfRunId === runA1.id,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const turnA2Running = yield* watchRunning();
          const runA2Created = yield* runA2Rotated;
          yield* failTurnWithUsageLimit(turns.at(-1)!, ptA1, null, tNow);
          yield* Fiber.join(runA1Failed);
          yield* Fiber.join(runA2Created);
          yield* rotationWorker.drain;
          yield* worker.drain();
          yield* Fiber.join(turnA2Running);

          const runsBeforeDup = (yield* orchestrator.getThreadProjection(threadIdA)).runs.length;
          assert.equal(runsBeforeDup, 2);

          // Dispatching stale accountRotationOfRunId targeting runA1 with a new commandId must be a no-op.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stale-dup-command"),
            threadId: threadIdA,
            messageId: MessageId.make("msg:stale-dup"),
            text: "Continue where you left off.",
            attachments: [],
            modelSelection: { instanceId: PRO_3, model: CLAUDE_MODEL },
            accountRotationOfRunId: runA1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadIdA)).runs, 2);

          // Disable automatic worker rotation for B & C so we test Orchestrator's lock guards directly.
          yield* settingsService.updateSettings({ accountRotationEnabled: false });

          // Case B: archived thread blocks accountRotationOfRunId.
          const threadIdB = ThreadId.make("thread:guard-archive");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-guard-b"),
            threadId: threadIdB,
            projectId: ProjectId.make("project:guards"),
            title: "Guard Archive",
            modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const turnB1Running = yield* watchRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("guard-b-msg-1"),
            threadId: threadIdB,
            messageId: MessageId.make("msg:guard-b-1"),
            text: "Run and fail",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnB1Running);

          const projB1 = yield* orchestrator.getThreadProjection(threadIdB);
          const runB1 = projB1.runs[0]!;
          const ptB1 = projB1.providerTurns[0]!;
          const runB1Failed = yield* watchFailedRun(runB1.id);
          yield* failTurnWithUsageLimit(turns.at(-1)!, ptB1, null, tNow);
          yield* Fiber.join(runB1Failed);
          yield* worker.drain();
          // Archive before manually dispatching accountRotationOfRunId.
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive-b"),
            threadId: threadIdB,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("rotate-archived-b"),
            threadId: threadIdB,
            messageId: MessageId.make("msg:rotate-archived-b"),
            text: "Continue where you left off.",
            attachments: [],
            modelSelection: { instanceId: PRO_2, model: CLAUDE_MODEL },
            accountRotationOfRunId: runB1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadIdB)).runs, 1);

          // Case C: newer user message after run failure blocks stale accountRotationOfRunId.
          const threadIdC = ThreadId.make("thread:guard-user-msg");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-guard-c"),
            threadId: threadIdC,
            projectId: ProjectId.make("project:guards"),
            title: "Guard User Msg",
            modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const turnC1Running = yield* watchRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("guard-c-msg-1"),
            threadId: threadIdC,
            messageId: MessageId.make("msg:guard-c-1"),
            text: "First request",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnC1Running);
          const projC1 = yield* orchestrator.getThreadProjection(threadIdC);
          const runC1 = projC1.runs[0]!;
          const ptC1 = projC1.providerTurns[0]!;
          const runC1Failed = yield* watchFailedRun(runC1.id);
          yield* failTurnWithUsageLimit(turns.at(-1)!, ptC1, null, tNow);
          yield* Fiber.join(runC1Failed);
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("guard-c-msg-2"),
            threadId: threadIdC,
            messageId: MessageId.make("msg:guard-c-2"),
            text: "Actually switch to something else",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();

          const runsBeforeC = (yield* orchestrator.getThreadProjection(threadIdC)).runs.length;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("rotate-stale-c"),
            threadId: threadIdC,
            messageId: MessageId.make("msg:rotate-stale-c"),
            text: "Continue where you left off.",
            attachments: [],
            modelSelection: { instanceId: PRO_2, model: CLAUDE_MODEL },
            accountRotationOfRunId: runC1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadIdC)).runs, runsBeforeC);

          // Case D: pending runtimeRequest blocks accountRotationOfRunId.
          const threadIdD = ThreadId.make("thread:guard-runtime-request");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-guard-d"),
            threadId: threadIdD,
            projectId: ProjectId.make("project:guards"),
            title: "Guard Runtime Request",
            modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const turnD1Running = yield* watchRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("guard-d-msg-1"),
            threadId: threadIdD,
            messageId: MessageId.make("msg:guard-d-1"),
            text: "Ask before editing",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnD1Running);

          const projD1 = yield* orchestrator.getThreadProjection(threadIdD);
          const runD1 = projD1.runs[0]!;
          const ptD1 = projD1.providerTurns[0]!;
          const requestIdD = RuntimeRequestId.make("req:guard-d");
          const requestRecorded = orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "runtime-request.updated" &&
                event.threadId === threadIdD &&
                event.payload.id === requestIdD &&
                event.payload.status === "pending",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const requestSubscribed = yield* requestRecorded;
          yield* Queue.offer(turns.at(-1)!.events, {
            type: "runtime_request.updated",
            driver: ANTIGRAVITY_DRIVER,
            runtimeRequest: {
              id: requestIdD,
              nodeId: ptD1.nodeId!,
              providerTurnId: ptD1.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: tNow,
              resolvedAt: null,
            },
          });
          yield* Fiber.join(requestSubscribed);

          const runD1Failed = yield* watchFailedRun(runD1.id);
          yield* failTurnWithUsageLimit(turns.at(-1)!, ptD1, null, tNow, [requestIdD]);
          yield* Fiber.join(runD1Failed);
          yield* worker.drain();

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("rotate-pending-req-d"),
            threadId: threadIdD,
            messageId: MessageId.make("msg:rotate-pending-req-d"),
            text: "Continue where you left off.",
            attachments: [],
            modelSelection: { instanceId: PRO_2, model: CLAUDE_MODEL },
            accountRotationOfRunId: runD1.id,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadIdD)).runs, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "persists cycleAnchorsByThread across AccountRotationService restarts sharing SQLite",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:persist-anchor");
        const run1 = makeRun({ id: "run:p1", ordinal: 1, instanceId: PRO_1 });
        const run2 = makeRun({
          id: "run:p2",
          ordinal: 2,
          instanceId: PRO_2,
          accountRotationOfRunId: run1.id,
        });
        const run3 = makeRun({
          id: "run:p3",
          ordinal: 3,
          instanceId: PRO_3,
          accountRotationOfRunId: run2.id,
        });
        const settings = makeRotationSettings();
        const providers = [makeProvider(PRO_1), makeProvider(PRO_2), makeProvider(PRO_3)];

        // First instance writes cycleAnchor at run2 (so only run3 is after anchor -> PRO_1 is eligible again).
        yield* Effect.gen(function* () {
          const rotation = yield* AccountRotationService.AccountRotationService;
          yield* rotation.setCycleAnchor(threadId, run2.id);
        }).pipe(Effect.provide(layerAccountRotationUnit()));

        // Fresh service instance sharing the same SQLite memory database restores the anchor.
        yield* Effect.gen(function* () {
          const rotation = yield* AccountRotationService.AccountRotationService;
          const plan = yield* rotation.planRotation({
            threadId,
            failedRun: run3,
            failure: { class: "usage_limit", resetAt: null },
            runs: [run1, run2, run3],
            providers,
            settings,
            nowMs: BASE_MS + 10_000,
          });
          assert.equal(plan.nextInstanceId, PRO_1);
        }).pipe(Effect.provide(layerAccountRotationUnit()));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("processes overdue restored waitingRef reset-wake before general startup scan", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("t3-rotation-restored-wake-");
      const threadId = ThreadId.make("thread:restored-wake");
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(PRO_1),
        makeProvider(PRO_2),
        makeProvider(PRO_3),
      ]);
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const sweeps = new Map<string, Effect.Effect<void>>();
      const layer = buildIntegrationLayer({
        cwd,
        settings: { autoResumeLimitedThreads: true },
        providersRef,
        turns,
        sweeps,
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const rotationWorker = yield* AccountRotationWorker.AccountRotationWorker;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-restored-wake"),
          threadId,
          projectId: ProjectId.make("project:restored-wake"),
          title: "Restored Wake Test",
          modelSelection: { instanceId: PRO_1, model: CLAUDE_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });

        const running = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turnRunning = yield* running;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restored-wake-msg-1"),
          threadId,
          messageId: MessageId.make("msg:restored-wake-1"),
          text: "Start work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(turnRunning);

        const t0 = yield* DateTime.now;
        const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const pt1 = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.at(-1)!;
        const failed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === run1.id &&
              event.payload.status === "failed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const rotated = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.created" && event.payload.accountRotationOfRunId === run1.id,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* failTurnWithUsageLimit(
          turns[0]!,
          pt1,
          DateTime.formatIso(DateTime.add(t0, { minutes: 10 })),
          t0,
        );
        yield* Fiber.join(failed);
        yield* Fiber.join(rotated);
        yield* rotationWorker.drain;
        yield* worker.drain();

        const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM account_rotation_waiting WHERE thread_id = ${threadId}
        `;
        assert.equal(Number(rows[0]?.count ?? 0), 0);
        const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.isTrue(runs.some((run) => run.accountRotationOfRunId === run1.id));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("restores overdue reset-wake and skips future retry-dispatch during startup scan", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("t3-rotation-h04-m07-");
      const threadOverdue = ThreadId.make("thread:seed-overdue");
      const threadFutureRetry = ThreadId.make("thread:seed-future-retry");
      const failedRunOverdue = RunId.make("run:seed-overdue-1");
      const failedRunRetry = RunId.make("run:seed-retry-1");
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(PRO_1),
        makeProvider(PRO_2),
        makeProvider(PRO_3),
      ]);
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const sweeps = new Map<string, Effect.Effect<void>>();
      const layer = buildIntegrationLayer({
        cwd,
        settings: { autoResumeLimitedThreads: true },
        providersRef,
        turns,
        sweeps,
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const rotationWorker = yield* AccountRotationWorker.AccountRotationWorker;

        yield* sql`
            INSERT OR REPLACE INTO account_rotation_waiting (
              thread_id, failed_run_id, wake_at_ms, target_instance_id, kind, was_post_reset_wake, generation
            ) VALUES
              (${threadOverdue}, ${failedRunOverdue}, ${nowMs - 60_000}, ${PRO_2}, 'reset-wake', 0, 0),
              (${threadFutureRetry}, ${failedRunRetry}, ${nowMs + 300_000}, ${PRO_3}, 'retry-dispatch', 0, 1)
          `;
        yield* sql`
            INSERT OR REPLACE INTO account_rotation_cycle_anchors (
              thread_id, boundary_run_id, updated_at_ms
            ) VALUES (
              ${threadOverdue}, ${failedRunOverdue}, ${nowMs - 120_000}
            )
          `;
        const beforeFuture = yield* sql<{
          readonly wake_at_ms: number;
          readonly generation: number;
        }>`
            SELECT wake_at_ms, generation FROM account_rotation_waiting WHERE thread_id = ${threadFutureRetry}
          `;
        assert.equal(Number(beforeFuture[0]?.generation), 1);

        // Startup sweep runs against restored rows; future retry-dispatch must remain untouched.
        yield* rotationWorker.drain;
        const afterFuture = yield* sql<{
          readonly wake_at_ms: number;
          readonly generation: number;
        }>`
            SELECT wake_at_ms, generation FROM account_rotation_waiting WHERE thread_id = ${threadFutureRetry}
          `;
        assert.equal(Number(afterFuture[0]?.generation), 1);
        assert.equal(Number(afterFuture[0]?.wake_at_ms), Number(beforeFuture[0]?.wake_at_ms));
        void orchestrator;
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not arm an overdue reset older than 24 hours", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:stale-reset");
      const staleRun = makeRun({ id: "run:stale-1", ordinal: 1, instanceId: PRO_1 });
      const staleResetIso = DateTime.formatIso(DateTime.makeUnsafe(BASE_MS - 25 * 60 * 60_000));
      const settings = makeRotationSettings({ autoResumeLimitedThreads: true });
      const providers = [makeProvider(PRO_1)];
      const plan = yield* Effect.gen(function* () {
        const rotation = yield* AccountRotationService.AccountRotationService;
        return yield* rotation.planRotation({
          threadId,
          failedRun: staleRun,
          failure: { class: "usage_limit", resetAt: staleResetIso },
          runs: [staleRun],
          providers,
          settings,
          nowMs: BASE_MS,
        });
      }).pipe(Effect.provide(layerAccountRotationUnit()));
      assert.isNull(plan.earliestResetAtMs);
      assert.isNull(plan.earliestResetInstanceId);
    }),
  );
});
