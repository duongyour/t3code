import * as Schema from "effect/Schema";
import type {
  OrchestratorMcpContextUsage,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { summarizeThreadContext } from "@t3tools/shared/threadContextUsage";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

// One read for the permitted page, independent of timeline pagination and runLimit.
// Look up only the current provider's last measurement and completed compaction.
export const readThreadContexts = Effect.fn("mcp.readThreadContexts")(function* (
  sql: SqlClient.SqlClient | undefined,
  shells: readonly Pick<
    OrchestrationV2ThreadShell,
    "id" | "activeProviderThreadId" | "modelSelection"
  >[],
) {
  const summaries = new Map<ThreadId, OrchestratorMcpContextUsage>();
  const ids = shells.filter((s) => s.activeProviderThreadId !== null).map((s) => s.id);
  if (!sql || !ids.length) return summaries;
  const pageIds = yield* encodeIds(ids);
  const rows = yield* sql<{
    threadId: ThreadId;
    activeId: string;
    instanceId: string;
    model: string | null;
    usedTokens: number | null;
    maxTokens: number | null;
    autoCompactThreshold: number | null;
    reportedAt: string | null;
    compactedAt: string | null;
    afterTokenCount: number | null;
  }>`
    SELECT t.thread_id AS threadId, p.provider_thread_id AS activeId,
      p.provider_instance_id AS instanceId,
      json_extract(r.payload_json,'$.modelSelection.model') AS model,
      CASE WHEN v.provider_turn_id IS NOT NULL THEN json_extract(v.payload_json,'$.tokenUsage.usedTokens')
        ELSE json_extract(p.payload_json,'$.contextUsage.usedTokens') END AS usedTokens,
      CASE WHEN v.provider_turn_id IS NOT NULL THEN json_extract(v.payload_json,'$.tokenUsage.maxTokens')
        ELSE json_extract(p.payload_json,'$.contextUsage.maxTokens') END AS maxTokens,
      CASE WHEN v.provider_turn_id IS NOT NULL THEN json_extract(v.payload_json,'$.tokenUsage.autoCompactThreshold')
        ELSE json_extract(p.payload_json,'$.contextUsage.autoCompactThreshold') END AS autoCompactThreshold,
      CASE WHEN v.provider_turn_id IS NOT NULL THEN json_extract(v.payload_json,'$.tokenUsage.updatedAt')
        WHEN json_extract(p.payload_json,'$.contextUsage') IS NOT NULL THEN p.updated_at END AS reportedAt,
      COALESCE(json_extract(c.payload_json,'$.completedAt'),c.updated_at) AS compactedAt,
      json_extract(c.payload_json,'$.afterTokenCount') AS afterTokenCount
    FROM json_each(${pageIds}) page
    JOIN orchestration_v2_projection_threads t ON t.thread_id = page.value
    JOIN orchestration_v2_projection_provider_threads p ON p.provider_thread_id = t.active_provider_thread_id
    LEFT JOIN orchestration_v2_projection_provider_turns v ON v.provider_turn_id = (
      SELECT turn.provider_turn_id FROM orchestration_v2_projection_provider_turns turn
      JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = turn.run_attempt_id
      JOIN orchestration_v2_projection_runs run ON run.run_id = a.run_id
      WHERE turn.provider_thread_id = p.provider_thread_id AND turn.thread_id = t.thread_id
        AND a.root_node_id = turn.node_id AND a.provider_thread_id = p.provider_thread_id
        AND run.status <> 'rolled_back' AND json_extract(turn.payload_json,'$.tokenUsage') IS NOT NULL
        AND (json_extract(p.payload_json,'$.nativeThreadRef.nativeId') IS NULL OR
          COALESCE(json_extract(turn.payload_json,'$.nativeThreadRef.nativeId'),
            json_extract(a.payload_json,'$.nativeThreadId'),json_extract(p.payload_json,'$.nativeThreadRef.nativeId'))
          = json_extract(p.payload_json,'$.nativeThreadRef.nativeId'))
      ORDER BY julianday(json_extract(turn.payload_json,'$.tokenUsage.updatedAt')) DESC, turn.ordinal DESC LIMIT 1
    )
    LEFT JOIN orchestration_v2_projection_run_attempts attempt ON attempt.attempt_id = v.run_attempt_id
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = COALESCE(attempt.run_id, (
      SELECT source.run_id FROM orchestration_v2_projection_runs source
      WHERE source.thread_id = t.thread_id AND source.provider_thread_id = p.provider_thread_id
        AND source.status <> 'rolled_back' AND json_extract(source.payload_json, '$.startedAt') IS NOT NULL
      ORDER BY source.ordinal DESC LIMIT 1
    ))
    LEFT JOIN orchestration_v2_projection_turn_items c ON c.turn_item_id = (
      SELECT item.turn_item_id FROM orchestration_v2_projection_turn_items item
      LEFT JOIN orchestration_v2_projection_runs cr ON cr.run_id = item.run_id
      WHERE item.thread_id = t.thread_id AND item.type = 'compaction' AND item.status = 'completed'
        AND COALESCE(item.provider_thread_id,cr.provider_thread_id) = p.provider_thread_id
        AND (cr.ordinal IS NULL OR p.first_run_ordinal IS NULL OR cr.ordinal >= p.first_run_ordinal)
        AND cr.status IS NOT 'rolled_back'
      ORDER BY item.ordinal DESC LIMIT 1
    )
    WHERE t.deleted_at IS NULL
  `.pipe(NodeSqliteClient.readOnly);
  const page = new Map(shells.map((s) => [s.id, s]));
  for (const row of rows) {
    const shell = page.get(row.threadId);
    if (
      !shell ||
      shell.activeProviderThreadId !== row.activeId ||
      shell.modelSelection.instanceId !== row.instanceId
    )
      continue;
    const summary = summarizeThreadContext(
      row.model && row.model !== shell.modelSelection.model
        ? { ...row, maxTokens: null, autoCompactThreshold: null }
        : row,
    );
    if (summary) summaries.set(row.threadId, summary);
  }
  return summaries;
});
