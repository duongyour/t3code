import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { WITHHELD } from "../scheduledTasks/webhookUrlToken.ts";
import { createThreadExportStream, threadExportFileName } from "./ThreadExportService.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-export-1");
const PROJECT_ID = ProjectId.make("proj-export-1");
const SECRET_URL = "https://connect.t3.codes/api/hooks/hook-1/secret-token-123";
const REDACTED_MARKER = WITHHELD;

it("produces a well-formed filename when slicing a surrogate pair at 80 chars", () => {
  const input = `${"a".repeat(79)}😀rest`;
  const name = threadExportFileName(input, THREAD_ID, "md");
  assert.isTrue(name.endsWith(".md"));
  const base = name.slice(0, -3);
  assert.equal(base, base.toWellFormed());
  assert.notInclude(base, "\uFFFD");
  assert.isAtMost(Array.from(base).length, 80);
});

it("redacts webhook tokens in exported filenames", () => {
  const name = threadExportFileName(`Hook ${SECRET_URL}`, THREAD_ID, "md");
  assert.notInclude(name, "secret-token-123");
});

it.effect("redacts webhook tokens in shell.title and item.title for md and json exports", () =>
  Effect.gen(function* () {
    const md = yield* createThreadExportStream({ threadId: THREAD_ID, format: "md" });
    assert.isNotNull(md);
    const mdText = new TextDecoder().decode(
      new Uint8Array((yield* Stream.runCollect(md!.stream)).flatMap((chunk) => Array.from(chunk))),
    );
    assert.notInclude(mdText, "secret-token-123");
    assert.include(mdText, REDACTED_MARKER);

    const json = yield* createThreadExportStream({ threadId: THREAD_ID, format: "json" });
    assert.isNotNull(json);
    const jsonText = new TextDecoder().decode(
      new Uint8Array(
        (yield* Stream.runCollect(json!.stream)).flatMap((chunk) => Array.from(chunk)),
      ),
    );
    assert.notInclude(jsonText, "secret-token-123");
    const parsed = JSON.parse(jsonText) as {
      thread: { title: string };
      items: Array<{ title: string | null }>;
    };
    assert.notInclude(parsed.thread.title, "secret-token-123");
    assert.notInclude(parsed.items[0]?.title ?? "", "secret-token-123");
  }).pipe(
    Effect.provideService(ThreadManagementService.ThreadManagementService, {
      getThreadShell: () =>
        Effect.succeed({
          id: THREAD_ID,
          projectId: PROJECT_ID,
          title: `Hook ${SECRET_URL}`,
          deletedAt: null,
        }),
      getTimelinePage: () =>
        Effect.succeed({
          items: [
            {
              position: 0,
              sourceItemId: "item-1",
              sourceThreadId: THREAD_ID,
              item: {
                type: "assistant_message",
                runId: RunId.make("run-1"),
                messageId: MessageId.make("msg-1"),
                status: "completed",
                title: `Title ${SECRET_URL}`,
                text: `Body ${SECRET_URL}`,
                updatedAt: EPOCH,
              },
            },
          ],
          hasMore: false,
        }),
    } as never),
  ),
);

it.effect("returns null when thread is missing or deleted", () =>
  Effect.gen(function* () {
    const missing = yield* createThreadExportStream({ threadId: THREAD_ID, format: "md" });
    assert.isNull(missing);
  }).pipe(
    Effect.provideService(ThreadManagementService.ThreadManagementService, {
      getThreadShell: () =>
        Effect.succeed({
          id: THREAD_ID,
          projectId: PROJECT_ID,
          title: "Deleted thread",
          deletedAt: EPOCH,
        }),
    } as never),
  ),
);
