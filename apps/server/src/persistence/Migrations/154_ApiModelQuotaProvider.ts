import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE api_quota_limits
    ADD COLUMN provider TEXT NOT NULL DEFAULT 'google'
  `;
});
