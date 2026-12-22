import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_completion_batches_next (
      batch_id TEXT PRIMARY KEY,
      batch_key TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      sender_project_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      entries_json TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    INSERT OR REPLACE INTO thread_completion_batches_next (
      batch_id,
      batch_key,
      sender_thread_id,
      sender_project_id,
      created_at_ms,
      entries_json,
      updated_at_ms
    )
    SELECT
      batch_id,
      batch_key,
      sender_thread_id,
      sender_project_id,
      created_at_ms,
      entries_json,
      updated_at_ms
    FROM thread_completion_batches
  `;
  yield* sql`DROP TABLE thread_completion_batches`;
  yield* sql`ALTER TABLE thread_completion_batches_next RENAME TO thread_completion_batches`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_completion_batches_key
    ON thread_completion_batches (batch_key)
  `;
});
