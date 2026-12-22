import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS api_quota_limits (
      tier TEXT NOT NULL,
      model_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      category TEXT NOT NULL,
      rpm_limit INTEGER,
      tpm_limit INTEGER,
      rpd_limit INTEGER,
      is_tool_limit INTEGER NOT NULL DEFAULT 0,
      input_price_usd REAL,
      output_price_usd REAL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (tier, model_key)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS api_quota_instance_tiers (
      instance_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS api_quota_usage (
      instance_id TEXT NOT NULL,
      model_key TEXT NOT NULL,
      day_bucket TEXT NOT NULL,
      requests_today INTEGER NOT NULL DEFAULT 0,
      input_tokens_today INTEGER NOT NULL DEFAULT 0,
      output_tokens_today INTEGER NOT NULL DEFAULT 0,
      cooldown_until_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (instance_id, model_key, day_bucket)
    )
  `;
});
