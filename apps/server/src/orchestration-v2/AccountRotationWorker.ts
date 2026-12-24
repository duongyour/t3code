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
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountRotationService from "./AccountRotationService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { triggerCompletionNotify } from "./ThreadCompletionNotifier.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const MAX_DISPATCH_RETRIES = 3;

interface WaitingRotationEntry {
  readonly threadId: ThreadId;
  readonly failedRunId: RunId;
  readonly wakeAtMs: number;
  readonly targetInstanceId: ProviderInstanceId;
  readonly kind: "reset-wake" | "retry-dispatch";
  readonly wasPostResetWake?: boolean;
  readonly generation?: number;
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
      const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);

      const getProviders = Option.match(providerRegistryOption, {
        onNone: () => Effect.succeed([] as ReadonlyArray<ServerProvider>),
        onSome: (registry) => registry.getProviders,
      });

      const due = DueHint.make();
      const gate = yield* Semaphore.make(1);
      const waitingRef = yield* Ref.make(new Map<ThreadId, WaitingRotationEntry>());
      if (Option.isSome(sqlOption)) {
        const sql = sqlOption.value;
        yield* sql`
          CREATE TABLE IF NOT EXISTS account_rotation_waiting (
            thread_id TEXT PRIMARY KEY,
            failed_run_id TEXT NOT NULL,
            wake_at_ms INTEGER NOT NULL,
            target_instance_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            was_post_reset_wake INTEGER NOT NULL DEFAULT 0,
            generation INTEGER NOT NULL DEFAULT 0
          )
        `.pipe(Effect.ignore);
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly failed_run_id: string;
          readonly wake_at_ms: number;
          readonly target_instance_id: string;
          readonly kind: string;
          readonly was_post_reset_wake: number;
          readonly generation: number;
        }>`SELECT * FROM account_rotation_waiting`.pipe(Effect.orElseSucceed(() => []));
        if (rows.length > 0) {
          yield* Ref.update(waitingRef, (map) => {
            const next = new Map(map);
            for (const row of rows) {
              const kind = row.kind === "retry-dispatch" ? "retry-dispatch" : "reset-wake";
              next.set(row.thread_id as ThreadId, {
                threadId: row.thread_id as ThreadId,
                failedRunId: row.failed_run_id as RunId,
                wakeAtMs: Number(row.wake_at_ms),
                targetInstanceId: row.target_instance_id as ProviderInstanceId,
                kind,
                ...(Number(row.was_post_reset_wake) !== 0 ? { wasPostResetWake: true } : {}),
                ...(Number(row.generation) > 0 ? { generation: Number(row.generation) } : {}),
              });
            }
            return next;
          });
        }
      }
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

      const setWaitingEntry = (entry: WaitingRotationEntry) =>
        Ref.update(waitingRef, (map) => {
          const next = new Map(map);
          next.set(entry.threadId, entry);
          return next;
        }).pipe(
          Effect.andThen(
            Option.isSome(sqlOption)
              ? sqlOption.value`
                  INSERT INTO account_rotation_waiting (
                    thread_id,
                    failed_run_id,
                    wake_at_ms,
                    target_instance_id,
                    kind,
                    was_post_reset_wake,
                    generation
                  ) VALUES (
                    ${entry.threadId},
                    ${entry.failedRunId},
                    ${entry.wakeAtMs},
                    ${entry.targetInstanceId},
                    ${entry.kind},
                    ${entry.wasPostResetWake === true ? 1 : 0},
                    ${entry.generation ?? 0}
                  )
                  ON CONFLICT(thread_id) DO UPDATE SET
                    failed_run_id = excluded.failed_run_id,
                    wake_at_ms = excluded.wake_at_ms,
                    target_instance_id = excluded.target_instance_id,
                    kind = excluded.kind,
                    was_post_reset_wake = excluded.was_post_reset_wake,
                    generation = excluded.generation
                `.pipe(Effect.ignore)
              : Effect.void,
          ),
        );

      const deleteWaitingEntry = (threadId: ThreadId) =>
        Ref.modify(waitingRef, (map) => {
          if (!map.has(threadId)) return [false, map] as const;
          const next = new Map(map);
          next.delete(threadId);
          return [true, next] as const;
        }).pipe(
          Effect.tap((removed) =>
            removed && Option.isSome(sqlOption)
              ? sqlOption.value`
                  DELETE FROM account_rotation_waiting WHERE thread_id = ${threadId}
                `.pipe(Effect.ignore)
              : Effect.void,
          ),
        );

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

        let plan = yield* rotationService.planRotation({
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

        // After restart, also detect a recently elapsed pool reset (not just failure.resetAt).
        let effectivePostResetWake = isPostResetWake;
        if (
          options?.scan === true &&
          existingWait === undefined &&
          !isPostResetWake &&
          settings.autoResumeLimitedThreads &&
          plan.managed &&
          plan.nextInstanceId === null &&
          plan.earliestResetAtMs !== null &&
          plan.earliestResetAtMs <= nowMs &&
          nowMs - plan.earliestResetAtMs <= MAX_OVERDUE_ARM_MS
        ) {
          effectivePostResetWake = true;
          plan = yield* rotationService.planRotation({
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
            isPostResetWake: true,
            preferredInstanceId: plan.earliestResetInstanceId,
          });
        }

        if (!plan.managed) {
          yield* deleteWaitingEntry(threadId);
          triggerCompletionNotify({
            targetThreadId: threadId,
            runId: latestRun.id,
            status: "failed",
            finalMessage: null,
            nowMs,
          });
          return;
        }

        if (plan.nextModelSelection !== null && plan.nextInstanceId !== null) {
          const targetInstanceId = plan.nextInstanceId;
          const retryGeneration =
            existingWait?.kind === "retry-dispatch" && existingWait.failedRunId === latestRun.id
              ? (existingWait.generation ?? 0)
              : 0;
          const suffix = retryGeneration > 0 ? `:g${retryGeneration}` : "";
          let dispatchFailed = false;
          const dispatchResult = yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(
                `account-rotation:${latestRun.id}:${targetInstanceId}${suffix}`,
              ),
              threadId,
              messageId: MessageId.make(
                `account-rotation:${latestRun.id}:${targetInstanceId}${suffix}`,
              ),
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
                  }).pipe(Effect.as(null));
                },
              ),
            );
          const createdRotationRun =
            dispatchResult !== null &&
            dispatchResult.storedEvents.some(
              ({ event }) =>
                (event.type === "run.created" || event.type === "run.updated") &&
                (event.payload as { readonly accountRotationOfRunId?: string | null })
                  .accountRotationOfRunId === latestRun.id,
            );
          if (createdRotationRun) {
            yield* deleteWaitingEntry(threadId);
            // Start a fresh chain budget on a post-reset wake only after a new rotation run exists.
            if (effectivePostResetWake && !dispatchFailed) {
              yield* rotationService.setCycleAnchor(threadId, latestRun.id);
            }
          } else if (retryGeneration < MAX_DISPATCH_RETRIES) {
            yield* setWaitingEntry({
              threadId,
              failedRunId: latestRun.id,
              wakeAtMs: nowMs + 60_000,
              targetInstanceId,
              kind: "retry-dispatch",
              generation: retryGeneration + 1,
              ...(effectivePostResetWake ? { wasPostResetWake: true } : {}),
            });
          } else {
            yield* deleteWaitingEntry(threadId);
            triggerCompletionNotify({
              targetThreadId: threadId,
              runId: latestRun.id,
              status: "failed",
              finalMessage: null,
              nowMs,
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
          yield* setWaitingEntry({
            threadId,
            failedRunId: latestRun.id,
            wakeAtMs: plan.earliestResetAtMs,
            targetInstanceId: plan.earliestResetInstanceId,
            kind: "reset-wake",
          });
          yield* due.invalidate;
          return;
        }

        yield* deleteWaitingEntry(threadId);
        triggerCompletionNotify({
          targetThreadId: threadId,
          runId: latestRun.id,
          status: "failed",
          finalMessage: null,
          nowMs,
        });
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

              // Skip every thread with a waiting entry (including future retry-dispatch) during scan.
              const handledWaitingThreadIds = new Set<ThreadId>();
              const waitingSnapshot = Array.from((yield* Ref.get(waitingRef)).values());
              for (const entry of waitingSnapshot) {
                handledWaitingThreadIds.add(entry.threadId);
                if (entry.wakeAtMs <= nowMs) {
                  yield* evaluateThreadUnsafe(entry.threadId, {
                    isPostResetWake:
                      entry.kind === "reset-wake" ||
                      (entry.kind === "retry-dispatch" && entry.wasPostResetWake === true),
                  });
                }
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
                  if (handledWaitingThreadIds.has(candidate.id)) continue;
                  yield* evaluateThreadUnsafe(candidate.id, { scan: true });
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
