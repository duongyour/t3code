import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_completion_batches (
      batch_key TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      sender_project_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      entries_json TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;
});
