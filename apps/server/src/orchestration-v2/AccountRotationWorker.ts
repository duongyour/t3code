import { MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";
import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountRotationService from "./AccountRotationService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

interface WaitingRotationEntry {
  readonly threadId: ThreadId;
  readonly failedRunId: RunId;
  readonly wakeAtMs: number;
  readonly targetInstanceId: ProviderInstanceId;
  readonly kind: "reset-wake" | "retry-dispatch";
  readonly wasPostResetWake?: boolean;
}

const MAX_RECORDED_RUNS = 1_000;

export class AccountRotationWorker extends Context.Service<
  AccountRotationWorker,
  {
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/AccountRotationWorker") {
  static readonly layer = Layer.effect(
    AccountRotationWorker,
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const rotationService = yield* AccountRotationService.AccountRotationService;
      const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

      const getProviders = Option.match(providerRegistryOption, {
        onNone: () => Effect.succeed([] as ReadonlyArray<ServerProvider>),
        onSome: (registry) => registry.getProviders,
      });

      const due = DueHint.make();
      const gate = yield* Semaphore.make(1);
      const waitingRef = yield* Ref.make(new Map<ThreadId, WaitingRotationEntry>());
      const needsScanRef = yield* Ref.make(true);
      const evalQueue = yield* Queue.unbounded<ThreadId>();
      const recordedFailureRuns = new Set<RunId>();

      // Track in-flight queued evaluations so tests can drain deterministically without sleeps.
      interface TrackerState {
        readonly pending: number;
        readonly waiters: ReadonlyArray<Deferred.Deferred<void>>;
      }
      const trackerRef = yield* Ref.make<TrackerState>({ pending: 0, waiters: [] });

      const incrementPending = Ref.update(trackerRef, (state) => ({
        ...state,
        pending: state.pending + 1,
      }));

      const decrementPending = Effect.gen(function* () {
        const toResolve = yield* Ref.modify(
          trackerRef,
          (state): readonly [ReadonlyArray<Deferred.Deferred<void>>, TrackerState] => {
            const nextPending = Math.max(0, state.pending - 1);
            if (nextPending === 0 && state.waiters.length > 0) {
              return [state.waiters, { pending: 0, waiters: [] }];
            }
            return [[], { ...state, pending: nextPending }];
          },
        );
        for (const waiter of toResolve) {
          yield* Deferred.succeed(waiter, undefined);
        }
      });

      const deleteWaitingEntry = (threadId: ThreadId) =>
        Ref.modify(waitingRef, (map) => {
          if (!map.has(threadId)) return [false, map] as const;
          const next = new Map(map);
          next.delete(threadId);
          return [true, next] as const;
        });

      const markRunRecorded = (runId: RunId): boolean => {
        if (recordedFailureRuns.has(runId)) return false;
        if (recordedFailureRuns.size >= MAX_RECORDED_RUNS) {
          const oldest = recordedFailureRuns.values().next().value;
          if (oldest !== undefined) recordedFailureRuns.delete(oldest);
        }
        recordedFailureRuns.add(runId);
        return true;
      };

      const evaluateThreadUnsafe = Effect.fn("AccountRotationWorker.evaluateThread")(function* (
        threadId: ThreadId,
        options?: { readonly isPostResetWake?: boolean; readonly scan?: boolean },
      ) {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const settings = yield* serverSettings.getSettings;
        if (!AccountRotationService.hasAnyRotationEnabled(settings)) {
          yield* deleteWaitingEntry(threadId);
          return;
        }
        if (!AccountRotationService.resolveThreadRotationPolicy(settings, threadId).enabled) {
          yield* deleteWaitingEntry(threadId);
          return;
        }

        const projection = yield* orchestrator
          .getThreadRecords(threadId, ["runs", "providerThreads", "turnItems", "runtimeRequests"], {
            turnItemTypes: ["error", "run_interrupt_request"],
            runtimeRequestStatuses: ["pending"],
          })
          .pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("account rotation failed to read thread projection", {
                  threadId,
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as(null)),
            ),
          );
        if (projection === null) {
          yield* deleteWaitingEntry(threadId);
          return;
        }

        const latestRun = latestExecutedRun(projection.runs);
        if (latestRun !== null && latestRun.accountRotationOfRunId === undefined) {
          yield* rotationService.clearCycleAnchor(threadId);
        }

        const hasBusyRun = projection.runs.some(
          (run) =>
            run.status === "preparing" || run.status === "starting" || run.status === "running",
        );
        const isSnoozed =
          projection.thread.snoozedUntil != null &&
          DateTime.toEpochMillis(projection.thread.snoozedUntil) > nowMs;
        const hasPendingRuntimeRequest = projection.runtimeRequests.some(
          (request) => request.status === "pending",
        );
        const wasStopped =
          latestRun !== null &&
          projection.turnItems.some(
            (item) => item.runId === latestRun.id && item.type === "run_interrupt_request",
          );

        if (
          projection.thread.archivedAt !== null ||
          projection.thread.deletedAt !== null ||
          projection.thread.settledOverride === "settled" ||
          isSnoozed ||
          hasPendingRuntimeRequest ||
          hasBusyRun ||
          latestRun === null ||
          latestRun.status !== "failed" ||
          wasStopped
        ) {
          yield* deleteWaitingEntry(threadId);
          return;
        }

        const failure = latestRootProviderFailure(latestRun, projection.turnItems);
        if (failure?.class !== "usage_limit") {
          yield* deleteWaitingEntry(threadId);
          return;
        }

        const providers = yield* getProviders;
        const failedProvider = providers.find(
          (provider) => provider.instanceId === latestRun.providerInstanceId,
        );
        const driver =
          failedProvider?.driver ??
          projection.providerThreads.find((thread) => thread.id === latestRun.providerThreadId)
            ?.driver;

        const runCompletedAtMs =
          latestRun.completedAt !== null ? DateTime.toEpochMillis(latestRun.completedAt) : nowMs;
        const resetMs = Date.parse(failure.resetAt ?? "");
        const resetPassed = resetMs > runCompletedAtMs && resetMs <= nowMs;
        const isFreshNullReset =
          failure.resetAt != null ||
          nowMs - runCompletedAtMs <= AccountRotationService.DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
        if (
          driver !== undefined &&
          !resetPassed &&
          isFreshNullReset &&
          markRunRecorded(latestRun.id)
        ) {
          yield* rotationService.recordUsageLimitFailure({
            instanceId: latestRun.providerInstanceId,
            driver,
            model: latestRun.modelSelection.model,
            ...(failedProvider?.models === undefined ? {} : { models: failedProvider.models }),
            resetAt: failure.resetAt,
            nowMs,
          });
        }

        const existingWait = (yield* Ref.get(waitingRef)).get(threadId);
        const dueWait =
          options?.isPostResetWake === true &&
          (existingWait?.kind === "reset-wake" ||
            (existingWait?.kind === "retry-dispatch" && existingWait.wasPostResetWake === true)) &&
          existingWait.failedRunId === latestRun.id &&
          existingWait.wakeAtMs <= nowMs;
        // A restart clears waitingRef. Reconstruct only a real, recent reset for this failed run.
        const isPostResetWake =
          dueWait ||
          (options?.scan === true &&
            existingWait === undefined &&
            settings.autoResumeLimitedThreads &&
            resetPassed &&
            nowMs - resetMs <= MAX_OVERDUE_ARM_MS);
        const isDispatchRetry =
          existingWait?.kind === "retry-dispatch" && existingWait.failedRunId === latestRun.id;

        const plan = yield* rotationService.planRotation({
          threadId,
          projectId: projection.thread.projectId,
          threadWorktreePath: projection.thread.worktreePath,
          failedRun: latestRun,
          failure,
          runs: projection.runs,
          providers,
          settings,
          ...(driver !== undefined ? { fallbackDriver: driver } : {}),
          nowMs,
          isPostResetWake,
          preferredInstanceId: dueWait ? existingWait.targetInstanceId : null,
        });

        if (!plan.managed) {
          yield* deleteWaitingEntry(threadId);
          return;
        }

        if (plan.nextModelSelection !== null && plan.nextInstanceId !== null) {
          yield* deleteWaitingEntry(threadId);
          const targetInstanceId = plan.nextInstanceId;
          let dispatchFailed = false;
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`account-rotation:${latestRun.id}:${targetInstanceId}`),
              threadId,
              messageId: MessageId.make(`account-rotation:${latestRun.id}:${targetInstanceId}`),
              text: "Continue where you left off.",
              attachments: [],
              modelSelection: plan.nextModelSelection,
              accountRotationOfRunId: latestRun.id,
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => {
                  dispatchFailed = true;
                  return Effect.logWarning("account rotation dispatch skipped", {
                    threadId,
                    failedRunId: latestRun.id,
                    targetInstanceId,
                    cause: Cause.pretty(cause),
                  });
                },
              ),
            );
          // Start a fresh chain budget on a post-reset wake only after dispatch succeeds.
          if (isPostResetWake && !dispatchFailed) {
            yield* rotationService.setCycleAnchor(threadId, latestRun.id);
          }
          if (dispatchFailed && !isDispatchRetry) {
            yield* Ref.update(waitingRef, (map) => {
              const next = new Map(map);
              next.set(threadId, {
                threadId,
                failedRunId: latestRun.id,
                wakeAtMs: nowMs + 60_000,
                targetInstanceId,
                kind: "retry-dispatch",
                ...(isPostResetWake ? { wasPostResetWake: true } : {}),
              });
              return next;
            });
          }
          yield* due.invalidate;
          return;
        }

        if (
          settings.autoResumeLimitedThreads &&
          plan.earliestResetAtMs !== null &&
          plan.earliestResetInstanceId !== null
        ) {
          const nextEntry: WaitingRotationEntry = {
            threadId,
            failedRunId: latestRun.id,
            wakeAtMs: plan.earliestResetAtMs,
            targetInstanceId: plan.earliestResetInstanceId,
            kind: "reset-wake",
          };
          yield* Ref.update(waitingRef, (map) => {
            const next = new Map(map);
            next.set(threadId, nextEntry);
            return next;
          });
          yield* due.invalidate;
          return;
        }

        yield* deleteWaitingEntry(threadId);
      });

      const sweep = Effect.fn("AccountRotationWorker.sweep", { attributes: routineSpan })(
        function* () {
          yield* gate.withPermits(1)(
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const nowMs = DateTime.toEpochMillis(now);
              const needsScan = yield* Ref.get(needsScanRef);
              if (!needsScan && (yield* due.isIdle(nowMs))) return;

              const readVersion = yield* due.version;
              const settings = yield* serverSettings.getSettings;
              if (!AccountRotationService.hasAnyRotationEnabled(settings)) {
                yield* Ref.set(waitingRef, new Map());
                yield* Ref.set(needsScanRef, false);
                yield* due.record(readVersion, Infinity, nowMs);
                return;
              }

              if (needsScan) {
                yield* Ref.set(needsScanRef, false);
                const candidates = yield* projections.getLimitRecoveryCandidates({
                  now,
                  autoResume: true,
                  snooze: false,
                  includeRotationCandidates: true,
                });
                for (const candidate of candidates) {
                  yield* evaluateThreadUnsafe(candidate.id, { scan: true });
                }
              }

              const waitingSnapshot = Array.from((yield* Ref.get(waitingRef)).values());
              for (const entry of waitingSnapshot) {
                if (entry.wakeAtMs <= nowMs) {
                  yield* evaluateThreadUnsafe(entry.threadId, {
                    isPostResetWake:
                      entry.kind === "reset-wake" ||
                      (entry.kind === "retry-dispatch" && entry.wasPostResetWake === true),
                  });
                }
              }

              const remaining = Array.from((yield* Ref.get(waitingRef)).values());
              let nextWakeAtMs = Infinity;
              for (const entry of remaining) {
                if (entry.wakeAtMs < nextWakeAtMs) {
                  nextWakeAtMs = entry.wakeAtMs;
                }
              }
              yield* due.record(readVersion, nextWakeAtMs, nowMs);
            }),
          );
        },
      );

      const pendingThreadIds = new Set<ThreadId>();
      const enqueueThread = (threadId: ThreadId) =>
        Effect.suspend(() => {
          if (pendingThreadIds.has(threadId)) return Effect.void;
          pendingThreadIds.add(threadId);
          return incrementPending.pipe(
            Effect.andThen(Queue.offer(evalQueue, threadId)),
            Effect.asVoid,
          );
        });

      const handleDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
        switch (event.type) {
          case "run.updated":
            if (event.payload.status === "failed") {
              yield* enqueueThread(event.threadId);
            }
            return;
          case "turn-item.updated":
            if (event.payload.status === "failed" && event.payload.type === "error") {
              yield* enqueueThread(event.threadId);
            }
            return;
          case "thread.unsnoozed":
          case "thread.unsettled":
          case "thread.unarchived":
            yield* enqueueThread(event.threadId);
            return;
          case "run.created":
            // A queued report has not superseded the failed run or its pending reset wake.
            if (event.payload.status === "queued") return;
            if (event.payload.accountRotationOfRunId === undefined) {
              yield* rotationService.clearCycleAnchor(event.threadId);
            }
            if (yield* deleteWaitingEntry(event.threadId)) {
              yield* due.invalidate;
            }
            return;
          case "thread.archived":
          case "thread.deleted":
            yield* rotationService.clearCycleAnchor(event.threadId);
            if (yield* deleteWaitingEntry(event.threadId)) {
              yield* due.invalidate;
            }
            return;
          case "thread.settled":
          case "thread.snoozed":
            if (yield* deleteWaitingEntry(event.threadId)) {
              yield* due.invalidate;
            }
            return;
          default:
            return;
        }
      });

      yield* scheduler.register("account-rotation", sweep());

      yield* forkParked(
        Stream.fromQueue(evalQueue).pipe(
          Stream.runForEach((threadId) => {
            pendingThreadIds.delete(threadId);
            return gate
              .withPermits(1)(evaluateThreadUnsafe(threadId))
              .pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning("account rotation evaluation failed", {
                      threadId,
                      cause: Cause.pretty(cause),
                    }),
                ),
                Effect.ensuring(decrementPending),
              );
          }),
        ),
      );

      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) => handleDomainEvent(event)),
      );

      let lastSettingsFingerprint: string | null = null;
      const rotationSettingsFingerprint = (current: ServerSettingsValue) =>
        JSON.stringify([
          current.accountRotationEnabled,
          current.accountRotationInstanceIds,
          current.accountRotationGroups,
          current.accountRotationByThread,
          current.autoResumeLimitedThreads,
          current.snoozeLimitedThreads,
          current.providerInstances,
          current.projectSettingsOverrides,
        ]);
      yield* forkParked(
        Stream.runForEach(serverSettings.streamChanges, (nextSettings) => {
          const fingerprint = rotationSettingsFingerprint(nextSettings);
          if (fingerprint === lastSettingsFingerprint) return Effect.void;
          lastSettingsFingerprint = fingerprint;
          return Ref.set(needsScanRef, true).pipe(Effect.andThen(due.invalidate));
        }),
      );

      const drain = Effect.gen(function* () {
        const waiter = yield* Deferred.make<void>();
        const queued = yield* Ref.modify(trackerRef, (state): readonly [boolean, TrackerState] => {
          if (state.pending === 0) return [false, state];
          return [true, { ...state, waiters: [...state.waiters, waiter] }];
        });
        if (queued) {
          yield* Deferred.await(waiter);
        }
      });

      return { drain };
    }),
  );
}

export const layer = AccountRotationWorker.layer;
