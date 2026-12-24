import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

export type ThreadExportFormat = "md" | "json";

const EXPORT_PAGE_LIMIT = 100;
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*\p{Cc}]+/gu;
const textEncoder = new TextEncoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export function threadExportFileName(
  title: string,
  threadId: ThreadId,
  format: ThreadExportFormat,
): string {
  const cleaned = withoutWebhookUrlToken(title)
    .toWellFormed()
    .trim()
    .replace(INVALID_FILENAME_CHARS, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  const sliced = Array.from(cleaned).slice(0, 80).join("");
  const base = sliced.length > 0 ? sliced : threadId.slice(0, 12);
  return `${base}.${format}`;
}

export function threadExportMimeType(format: ThreadExportFormat): string {
  return format === "md" ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8";
}

function redactText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return withoutWebhookUrlToken(value);
}

function exportItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return redactText(item.text);
    case "notification":
      return redactText(
        [item.summary, item.detail].filter((part) => part !== undefined).join("\n"),
      );
    case "proposed_plan":
      return redactText(item.markdown);
    case "todo_list":
      return redactText(
        [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
          .filter((line): line is string => line !== undefined)
          .join("\n"),
      );
    case "command_execution":
      return redactText(
        [`$ ${item.input}`, item.output].filter((part) => part !== undefined).join("\n"),
      );
    case "file_change":
      return redactText(
        [
          item.fileName,
          item.additions === undefined && item.deletions === undefined
            ? undefined
            : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
          item.diffStr ?? item.newStr,
        ]
          .filter((part) => part !== undefined)
          .join("\n"),
      );
    case "error":
      return redactText(item.failure?.message ?? item.title);
    default:
      return redactText(item.title);
  }
}

/** Streams a thread transcript page-by-page so large threads never buffer fully in server RAM. */
export const createThreadExportStream = Effect.fn("ThreadExport.createStream")(function* (input: {
  readonly threadId: ThreadId;
  readonly format: ThreadExportFormat;
}) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threadManagement.getThreadShell(input.threadId);
  if (!shell || shell.deletedAt !== null) return null;

  const exportedAt = DateTime.formatIso(yield* DateTime.now);
  const fileName = threadExportFileName(shell.title, shell.id, input.format);
  const view = input.format === "md" ? "messages" : "activity";

  const seenItemIds = new Set<string>();
  interface CursorState {
    readonly afterPosition: number;
    readonly emittedAny: boolean;
  }

  const pageStream = Stream.paginate(
    { afterPosition: -1, emittedAny: false } as CursorState,
    (state) =>
      Effect.gen(function* () {
        const page = yield* threadManagement.getTimelinePage(shell.id, {
          afterPosition: state.afterPosition,
          limit: EXPORT_PAGE_LIMIT,
          view,
        });
        const chunks: Array<string> = [];
        let emittedAny: boolean = state.emittedAny;

        for (const row of page.items) {
          if (seenItemIds.has(row.sourceItemId)) continue;
          seenItemIds.add(row.sourceItemId);
          const item = row.item;
          if (input.format === "md") {
            if (item.type !== "user_message" && item.type !== "assistant_message") continue;
            const role = item.type === "user_message" ? "User" : "Assistant";
            const updatedAt = DateTime.formatIso(item.updatedAt);
            const text = redactText(item.text) ?? "";
            const separator = emittedAny ? "\n\n---\n\n" : "\n";
            chunks.push(`${separator}## ${role} · ${updatedAt}\n\n${text}`);
            emittedAny = true;
          } else {
            const record = {
              position: row.position,
              itemId: row.sourceItemId,
              sourceThreadId: row.sourceThreadId,
              runId: item.runId,
              messageId:
                item.type === "user_message" || item.type === "assistant_message"
                  ? item.messageId
                  : null,
              type: item.type,
              status: item.status,
              title: redactText(item.title),
              updatedAt: DateTime.formatIso(item.updatedAt),
              text: exportItemText(item),
            };
            const prefix = emittedAny ? ",\n  " : "  ";
            chunks.push(`${prefix}${encodeJson(record)}`);
            emittedAny = true;
          }
        }

        const lastPosition = page.items.at(-1)?.position;
        const hasNext =
          page.hasMore && lastPosition !== undefined && lastPosition > state.afterPosition;
        const next: Option.Option<CursorState> = hasNext
          ? Option.some({ afterPosition: lastPosition, emittedAny })
          : Option.none();
        return [chunks, next] as const;
      }),
  );

  const redactedTitle = redactText(shell.title) ?? "";
  const header =
    input.format === "md"
      ? `# ${redactedTitle}\n\n- Thread ID: \`${shell.id}\`\n- Exported: ${exportedAt}\n\n---\n`
      : `{\n  "thread": ${encodeJson({
          threadId: shell.id,
          title: redactedTitle,
          projectId: shell.projectId,
          exportedAt,
        })},\n  "items": [\n`;
  const footer = input.format === "md" ? "\n" : "\n  ]\n}\n";

  const stream = Stream.concat(
    Stream.make(header),
    Stream.concat(pageStream, Stream.make(footer)),
  ).pipe(Stream.map((chunk) => textEncoder.encode(chunk)));

  return {
    fileName,
    mimeType: threadExportMimeType(input.format),
    stream,
  };
});
