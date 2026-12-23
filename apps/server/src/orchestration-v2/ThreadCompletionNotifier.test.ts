import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import {
  deferCompletionNotifyForBackgroundWork,
  getDeferredCompletionTargetIds,
  hasPendingCompletionTarget,
  markBatchDelivered,
  registerCompletionNotify,
  restoreCompletionNotifyBatches,
  setCompletionNotificationDispatcher,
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

    // Follow-up run 7 completes -> fires notifyOnDone once; duplicate trigger is a no-op.
    triggerCompletionNotify({
      targetThreadId,
      runId: run7,
      status: "completed",
      finalMessage: "All done",
      nowMs: 1_200,
    });
    triggerCompletionNotify({
      targetThreadId,
      runId: run7,
      status: "completed",
      finalMessage: "All done",
      nowMs: 1_300,
    });

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.reports[0]?.status).toBe("completed");
    expect(hasPendingCompletionTarget(targetThreadId)).toBe(false);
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
      10_000,
    );
    expect(restored).toHaveLength(1);
    expect(getDeferredCompletionTargetIds()).toContain(targetThreadId);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Trigger eviction past 6h TTL (5_000 + 6h + 1).
      registerCompletionNotify({
        batchKey: "bg-evict-trigger",
        senderThreadId,
        senderProjectId,
        targetThreadId: ThreadId.make("thread:other-evict"),
        targetTitle: "Other",
        nowMs: 5_000 + 6 * 60 * 60 * 1000 + 1,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        "Evicting expired incomplete completion batch",
        expect.objectContaining({ batchId: "batch:deferred-restore" }),
      );
      expect(getDeferredCompletionTargetIds()).not.toContain(targetThreadId);
    } finally {
      warnSpy.mockRestore();
      unregisterCompletionNotify({
        senderThreadId,
        targetThreadId: ThreadId.make("thread:other-evict"),
      });
    }
  });
});
