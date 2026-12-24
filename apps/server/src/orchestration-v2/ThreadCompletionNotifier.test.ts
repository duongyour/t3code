import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import {
  collectContinuationLineage,
  deferCompletionNotifyForBackgroundWork,
  getDeferredCompletionTargetIds,
  hasPendingCompletionTarget,
  isUrgentCompletionMessageText,
  markBatchDelivered,
  recordBufferedBatchReport,
  registerCompletionNotify,
  restoreCompletionNotifyBatches,
  retargetCompletionNotify,
  setCompletionNotificationDispatcher,
  setCompletionNotificationPersistence,
  triggerCompletionNotify,
  unregisterCompletionNotify,
  type ReadyCompletionNotification,
} from "./ThreadCompletionNotifier.ts";

describe("ThreadCompletionNotifier background work deferral", () => {
  const senderThreadId = ThreadId.make("thread:sender-bg");
  const senderProjectId = ProjectId.make("project:sender-bg");
  const targetThreadId = ThreadId.make("thread:target-bg");
  const run6 = RunId.make("run:6");
  const run7 = RunId.make("run:7");

  afterEach(() => {
    setCompletionNotificationDispatcher(null);
    unregisterCompletionNotify({
      senderThreadId,
      targetThreadId,
      expectedRunId: run6,
    });
  });

  it("defers notifyOnDone for awaited: true and fires exactly once after follow-up run settles", () => {
    const dispatched: ReadyCompletionNotification[] = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
      markBatchDelivered(notification.batchId);
    });

    registerCompletionNotify({
      batchKey: "bg-defer-test",
      senderThreadId,
      senderProjectId,
      targetThreadId,
      targetTitle: "Worker",
      expectedRunId: run6,
      nowMs: 1_000,
    });

    expect(hasPendingCompletionTarget(targetThreadId)).toBe(true);
    expect(backgroundWorkHoldsCompletion([{ kind: "command", awaited: true }])).toBe(true);
    expect(backgroundWorkHoldsCompletion([{ kind: "command" }])).toBe(false);

    // Run 6 completes while awaited background task is still running -> defer.
    deferCompletionNotifyForBackgroundWork({
      targetThreadId,
      runId: run6,
      nowMs: 1_100,
    });
    expect(dispatched).toHaveLength(0);
    expect(hasPendingCompletionTarget(targetThreadId)).toBe(true);

    // An unrelated run (e.g. run 8 cancelled) must NOT close deferred run 6.
    const run8 = RunId.make("run:8");
    triggerCompletionNotify({
      targetThreadId,
      runId: run8,
      status: "cancelled",
      finalMessage: null,
      nowMs: 1_150,
    });
    expect(dispatched).toHaveLength(0);
    expect(hasPendingCompletionTarget(targetThreadId)).toBe(true);

    // Follow-up run 7 with continuation lineage settles deferred run 6 once and records resultRunId.
    triggerCompletionNotify({
      targetThreadId,
      runId: run7,
      status: "completed",
      finalMessage: null,
      nowMs: 1_200,
      continuationOfRunIds: new Set([run6, run7]),
    });
    triggerCompletionNotify({
      targetThreadId,
      runId: run7,
      status: "completed",
      finalMessage: null,
      nowMs: 1_300,
      continuationOfRunIds: new Set([run6, run7]),
    });

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.reports[0]?.status).toBe("completed");
    expect(dispatched[0]?.reports[0]?.expectedRunId).toBe(run6);
    expect(dispatched[0]?.reports[0]?.resultRunId).toBe(run7);
    expect(dispatched[0]?.reports[0]?.finalMessage).toBeNull();
    expect(hasPendingCompletionTarget(targetThreadId)).toBe(false);
  });

  it("retargets completion notification when a queued run is promoted to steer into an active run", () => {
    const dispatched: ReadyCompletionNotification[] = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
      markBatchDelivered(notification.batchId);
    });
    const runQueued = RunId.make("run:queued");
    const runActive = RunId.make("run:active");

    registerCompletionNotify({
      batchKey: "retarget-steer-test",
      senderThreadId,
      senderProjectId,
      targetThreadId,
      targetTitle: "Worker",
      expectedRunId: runQueued,
      nowMs: 3_000,
    });

    retargetCompletionNotify({
      targetThreadId,
      fromRunId: runQueued,
      toRunId: runActive,
      nowMs: 3_050,
    });

    // The promoted queued run emits cancelled — must NOT fire notifyOnDone.
    triggerCompletionNotify({
      targetThreadId,
      runId: runQueued,
      status: "cancelled",
      finalMessage: null,
      nowMs: 3_100,
    });
    expect(dispatched).toHaveLength(0);

    // Active run completes — fires notifyOnDone once with resultRunId = runActive.
    triggerCompletionNotify({
      targetThreadId,
      runId: runActive,
      status: "completed",
      finalMessage: null,
      nowMs: 3_200,
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.reports[0]?.expectedRunId).toBe(runActive);
    expect(dispatched[0]?.reports[0]?.resultRunId).toBe(runActive);
  });

  it("fires immediately when no awaited background task holds completion", () => {
    const dispatched: ReadyCompletionNotification[] = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
      markBatchDelivered(notification.batchId);
    });

    registerCompletionNotify({
      batchKey: "bg-immediate-test",
      senderThreadId,
      senderProjectId,
      targetThreadId,
      targetTitle: "Worker",
      expectedRunId: run6,
      nowMs: 2_000,
    });

    triggerCompletionNotify({
      targetThreadId,
      runId: run6,
      status: "completed",
      finalMessage: "Immediate",
      nowMs: 2_100,
    });

    expect(dispatched).toHaveLength(1);
    expect(hasPendingCompletionTarget(targetThreadId)).toBe(false);
  });

  it("awaits finalizeBatchIfReady persistence promise in unregisterCompletionNotify", async () => {
    let resolveUpsert: (() => void) | undefined;
    let upsertCalls = 0;
    setCompletionNotificationPersistence({
      upsert: () => {
        upsertCalls += 1;
        return new Promise<void>((resolve) => {
          resolveUpsert = resolve;
        });
      },
      remove: () => Promise.resolve(),
    });
    const dispatched: Array<ReadyCompletionNotification> = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
    });
    const targetB = ThreadId.make("thread:unregister-finalize-b");
    const runB = RunId.make("run:unregister-finalize-b");
    void registerCompletionNotify({
      batchKey: "m6-await-finalize",
      senderThreadId,
      senderProjectId,
      targetThreadId,
      targetTitle: "WorkerA",
      expectedRunId: run6,
      nowMs: 10_000,
    });
    void registerCompletionNotify({
      batchKey: "m6-await-finalize",
      senderThreadId,
      senderProjectId,
      targetThreadId: targetB,
      targetTitle: "WorkerB",
      expectedRunId: runB,
      nowMs: 10_000,
    });
    triggerCompletionNotify({
      targetThreadId,
      runId: run6,
      status: "completed",
      finalMessage: "Done A",
      nowMs: 10_100,
    });
    upsertCalls = 0;
    let settled = false;
    const unregisterPromise = unregisterCompletionNotify({
      senderThreadId,
      targetThreadId: targetB,
      expectedRunId: runB,
      nowMs: 10_200,
    }).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(upsertCalls).toBe(1);
    expect(settled).toBe(false);
    resolveUpsert?.();
    await unregisterPromise;
    expect(settled).toBe(true);
    expect(dispatched).toHaveLength(1);
    setCompletionNotificationPersistence(null);
  });

  it("exposes deferred targets after restore and warns when evicting expired incomplete batches", () => {
    const restored = restoreCompletionNotifyBatches(
      [
        {
          batchId: "batch:deferred-restore",
          batchKey: "bg-restore-test",
          senderThreadId,
          senderProjectId,
          createdAtMs: 5_000,
          entries: [
            {
              targetThreadId,
              targetTitle: "Worker",
              expectedRunId: run6,
              forcedByCaller: true,
              done: false,
              deferredForBackgroundWork: true,
              status: "completed",
              finalMessage: null,
              bufferedMessages: [],
            },
          ],
        },
      ],
      5_000 + 7 * 60 * 60 * 1000,
    );
    expect(restored).toHaveLength(1);
    expect(getDeferredCompletionTargetIds()).toContain(targetThreadId);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Pending work batches survive 6h and expire after 24h TTL (5_000 + 24h + 1).
      registerCompletionNotify({
        batchKey: "bg-evict-keep-6h",
        senderThreadId,
        senderProjectId,
        targetThreadId: ThreadId.make("thread:other-keep-6h"),
        targetTitle: "Other6h",
        nowMs: 5_000 + 6 * 60 * 60 * 1000 + 1,
      });
      expect(getDeferredCompletionTargetIds()).toContain(targetThreadId);

      registerCompletionNotify({
        batchKey: "bg-evict-trigger",
        senderThreadId,
        senderProjectId,
        targetThreadId: ThreadId.make("thread:other-evict"),
        targetTitle: "Other",
        nowMs: 5_000 + 24 * 60 * 60 * 1000 + 1,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        "Completion batch expired before completion",
        expect.objectContaining({ batchId: "batch:deferred-restore" }),
      );
      expect(getDeferredCompletionTargetIds()).not.toContain(targetThreadId);
    } finally {
      warnSpy.mockRestore();
      unregisterCompletionNotify({
        senderThreadId,
        targetThreadId: ThreadId.make("thread:other-keep-6h"),
      });
      unregisterCompletionNotify({
        senderThreadId,
        targetThreadId: ThreadId.make("thread:other-evict"),
      });
    }
  });

  it("skips done entries during lookup and caps bufferedMessages at 20 items / 32k chars", () => {
    const dispatched: Array<ReadyCompletionNotification> = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
    });

    const firstRun = RunId.make("run:done-first");
    const secondRun = RunId.make("run:pending-second");
    registerCompletionNotify({
      batchKey: "h03-l08-batch",
      senderThreadId,
      senderProjectId,
      targetThreadId,
      targetTitle: "Worker",
      expectedRunId: firstRun,
      forcedByCaller: true,
      nowMs: 1_000,
    });
    triggerCompletionNotify({
      targetThreadId,
      runId: firstRun,
      status: "completed",
      finalMessage: "First done",
      nowMs: 1_100,
    });
    expect(dispatched).toHaveLength(1);

    registerCompletionNotify({
      batchKey: "h03-l08-batch-2",
      senderThreadId,
      senderProjectId,
      targetThreadId,
      targetTitle: "Worker",
      expectedRunId: secondRun,
      forcedByCaller: true,
      nowMs: 1_200,
    });
    for (let i = 1; i <= 25; i++) {
      expect(
        recordBufferedBatchReport({
          senderThreadId,
          targetThreadId,
          activeRunId: secondRun,
          message: `Progress update ${i}: ${"x".repeat(1_500)}`,
          nowMs: 1_200 + i,
        }),
      ).toBe(true);
    }
    triggerCompletionNotify({
      targetThreadId,
      runId: secondRun,
      status: "completed",
      finalMessage: "Final answer",
      nowMs: 1_300,
    });
    expect(dispatched).toHaveLength(2);
    const report = dispatched[1]!.reports[0]!;
    expect(report.finalMessage).toBe("Final answer");
    expect(report.bufferedMessages).toBeDefined();
    expect(report.bufferedMessages!.length).toBeLessThanOrEqual(20);
    expect(report.bufferedMessages![0]).toBe("[Earlier progress updates truncated]");
    const totalChars = report.bufferedMessages!.reduce((sum, item) => sum + item.length, 0);
    expect(totalChars).toBeLessThanOrEqual(32_000);
  });

  it("caps oversized bufferedMessages when restoring persisted batches", () => {
    const oversized = Array.from(
      { length: 25 },
      (_, index) => `Old ${index}: ${"y".repeat(1_500)}`,
    );
    const restored = restoreCompletionNotifyBatches(
      [
        {
          batchId: "batch:restore-cap",
          batchKey: "restore-cap-key",
          senderThreadId,
          senderProjectId,
          createdAtMs: 2_000,
          entries: [
            {
              targetThreadId,
              targetTitle: "Worker",
              expectedRunId: run6,
              forcedByCaller: true,
              done: false,
              status: "completed",
              finalMessage: null,
              bufferedMessages: oversized,
            },
          ],
        },
      ],
      3_000,
    );
    expect(restored).toHaveLength(1);
    const restoredEntry = Array.from(restored[0]!.entries.values())[0]!;
    expect(restoredEntry.bufferedMessages.length).toBeLessThanOrEqual(20);
    expect(restoredEntry.bufferedMessages[0]).toBe("[Earlier progress updates truncated]");
    const totalChars = restoredEntry.bufferedMessages.reduce((sum, item) => sum + item.length, 0);
    expect(totalChars).toBeLessThanOrEqual(32_000);
  });

  it("preserves deliveryStartedAtMs across restore and settles notifyGroup deferred workers via continuation lineage", () => {
    const dispatched: Array<ReadyCompletionNotification> = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
    });

    const w1 = ThreadId.make("thread:holistic-w1");
    const w2 = ThreadId.make("thread:holistic-w2");
    const w1Run25 = RunId.make("run:w1-25");
    const w1Run26 = RunId.make("run:w1-26");
    const w2Run22 = RunId.make("run:w2-22");
    const w2Run25 = RunId.make("run:w2-25");

    registerCompletionNotify({
      batchKey: `smart:${senderThreadId}:turn:group:holistic-checks`,
      senderThreadId,
      senderProjectId,
      targetThreadId: w1,
      targetTitle: "Worker-1",
      expectedRunId: w1Run25,
      forcedByCaller: true,
      nowMs: 1_000,
    });
    registerCompletionNotify({
      batchKey: `smart:${senderThreadId}:turn:group:holistic-checks`,
      senderThreadId,
      senderProjectId,
      targetThreadId: w2,
      targetTitle: "Worker-2",
      expectedRunId: w2Run22,
      forcedByCaller: true,
      nowMs: 1_010,
    });
    deferCompletionNotifyForBackgroundWork({ targetThreadId: w1, runId: w1Run25, nowMs: 2_000 });
    deferCompletionNotifyForBackgroundWork({ targetThreadId: w2, runId: w2Run22, nowMs: 2_010 });

    triggerCompletionNotify({
      targetThreadId: w1,
      runId: w1Run26,
      status: "completed",
      finalMessage: "W1 done",
      nowMs: 3_000,
      continuationOfRunIds: new Set([w1Run26, w1Run25]),
    });
    expect(dispatched).toHaveLength(0);

    triggerCompletionNotify({
      targetThreadId: w2,
      runId: w2Run25,
      status: "completed",
      finalMessage: "W2 done",
      nowMs: 3_100,
      continuationOfRunIds: new Set([w2Run25, w2Run22]),
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.reports.map((r) => r.resultRunId)).toEqual([w1Run26, w2Run25]);

    // M01: deliveryStartedAtMs survives restore for undelivered batches.
    const restoredUndelivered = restoreCompletionNotifyBatches(
      [
        {
          batchId: "batch:m01-restore",
          batchKey: "m01-restore-key",
          senderThreadId,
          senderProjectId,
          createdAtMs: 5_000,
          entries: [
            {
              targetThreadId: w1,
              targetTitle: "Worker-1",
              expectedRunId: w1Run25,
              forcedByCaller: true,
              done: true,
              deliveryStartedAtMs: 9_000,
              status: "completed",
              finalMessage: "Ready",
              bufferedMessages: [],
            },
          ],
        },
      ],
      10_000,
    );
    expect(restoredUndelivered).toHaveLength(0);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.deliveryStartedAtMs).toBe(9_000);
    markBatchDelivered("batch:m01-restore");
    unregisterCompletionNotify({ senderThreadId, targetThreadId: w1 });
    unregisterCompletionNotify({ senderThreadId, targetThreadId: w2 });
  });

  it("M6/M7: no-op unregister does not inherit prior persistence error and phase-aware TTL preserves 23h50m+15m delivery", async () => {
    const dispatched: Array<ReadyCompletionNotification> = [];
    setCompletionNotificationDispatcher((notification) => {
      dispatched.push(notification);
    });
    setCompletionNotificationPersistence({
      upsert: () => Promise.reject(new Error("boom")),
      remove: () => Promise.resolve(),
    });
    try {
      const regPromise = registerCompletionNotify({
        batchKey: "m6-fail",
        senderThreadId,
        senderProjectId,
        targetThreadId,
        targetTitle: "Worker",
        expectedRunId: run6,
        forcedByCaller: true,
        nowMs: 1_000,
      });
      await expect(regPromise).rejects.toThrow("boom");
      // No-op unregister on a non-existent target must resolve cleanly, not inherit regPromise's error.
      await expect(
        unregisterCompletionNotify({
          senderThreadId,
          targetThreadId: ThreadId.make("thread:never-registered"),
        }),
      ).resolves.toBeUndefined();
    } finally {
      setCompletionNotificationPersistence(null);
      await unregisterCompletionNotify({ senderThreadId, targetThreadId });
    }

    // M7: 23h50m work + 15m delivery retry (total 24h05m > 24h, but delivery age 15m < 6h) must survive restore.
    const hourMs = 60 * 60 * 1000;
    const minMs = 60 * 1000;
    const createdAtMs = 1_000;
    const deliveryStartedAtMs = createdAtMs + 23 * hourMs + 50 * minMs;
    const restoreNowMs = deliveryStartedAtMs + 15 * minMs;
    const restored = restoreCompletionNotifyBatches(
      [
        {
          batchId: "batch:m7-phase-ttl",
          batchKey: "m7-phase-ttl-key",
          senderThreadId,
          senderProjectId,
          createdAtMs,
          entries: [
            {
              targetThreadId,
              targetTitle: "Worker",
              expectedRunId: run6,
              forcedByCaller: true,
              done: true,
              deliveryStartedAtMs,
              status: "completed",
              finalMessage: "Done after 23h50m",
              bufferedMessages: [],
            },
          ],
        },
      ],
      restoreNowMs,
    );
    expect(restored).toHaveLength(0);
    expect(dispatched.some((item) => item.batchId === "batch:m7-phase-ttl")).toBe(true);
    markBatchDelivered("batch:m7-phase-ttl");
  });

  it("collectContinuationLineage walks notification.sourceRunId and accountRotationOfRunId", () => {
    const runA = RunId.make("run:lin-a");
    const runB = RunId.make("run:lin-b");
    const runC = RunId.make("run:lin-c");
    const runD = RunId.make("run:lin-d");
    const lineage = collectContinuationLineage(
      [
        { id: runA },
        { id: runB },
        { id: runC, accountRotationOfRunId: runB },
        { id: runD, steerFollowUpOfRunId: runC },
      ],
      [{ runId: runB, notification: { sourceRunId: runA } }],
      runD,
    );
    expect([...lineage]).toEqual(expect.arrayContaining([runA, runB, runC, runD]));
  });

  it("isUrgentCompletionMessageText detects urgent markers after notification headers", () => {
    expect(isUrgentCompletionMessageText("[P0] crash")).toBe(true);
    expect(
      isUrgentCompletionMessageText(
        "@Worker-1 (completed):\n\n### Worker-1 (`abc`, completed)\n[urgent] need action",
      ),
    ).toBe(true);
    expect(
      isUrgentCompletionMessageText(
        "Threads completed (@A, @B):\n\n### A (`a`, completed)\nAll good\n\n### B (`b`, completed)\n[critical] regression",
      ),
    ).toBe(true);
    expect(
      isUrgentCompletionMessageText(
        "@Worker-1 (completed):\n\n### Worker-1 (`abc`, completed)\nFixed [P0] bug cleanly",
      ),
    ).toBe(false);
    expect(
      isUrgentCompletionMessageText(
        "@Worker-1 (completed):\r\n\r\n### Worker-1 (`abc`, completed)\r\n### Risk\r\n[P0] crash",
      ),
    ).toBe(true);
    expect(
      isUrgentCompletionMessageText(
        "@Worker-1 (completed):\r\n\r\n### Worker-1 (`abc`, completed)\r\nAll good\r\n\r\n---\r\n\r\n[critical] boom",
      ),
    ).toBe(true);
    expect(
      isUrgentCompletionMessageText(
        "@Worker-1 (completed):\n\n### Worker-1 (`abc`, completed)\n```md\n[P0] example in code fence\n```",
      ),
    ).toBe(false);
    expect(
      isUrgentCompletionMessageText(
        "@Worker-1 (completed):\n\n### Worker-1 (`abc`, completed)\n~~~text\n[urgent] example in tilde fence\n~~~",
      ),
    ).toBe(false);
  });
});
