import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS api_quota_limits_next (
      tier TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'google',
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
      PRIMARY KEY (tier, provider, model_key)
    )
  `;
  yield* sql`
    INSERT OR REPLACE INTO api_quota_limits_next (
      tier,
      provider,
      model_key,
      display_name,
      category,
      rpm_limit,
      tpm_limit,
      rpd_limit,
      is_tool_limit,
      input_price_usd,
      output_price_usd,
      sort_order,
      updated_at_ms
    )
    SELECT
      tier,
      LOWER(COALESCE(NULLIF(TRIM(provider), ''), 'google')),
      model_key,
      display_name,
      category,
      rpm_limit,
      tpm_limit,
      rpd_limit,
      is_tool_limit,
      input_price_usd,
      output_price_usd,
      sort_order,
      updated_at_ms
    FROM api_quota_limits
  `;
  yield* sql`DROP TABLE api_quota_limits`;
  yield* sql`ALTER TABLE api_quota_limits_next RENAME TO api_quota_limits`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS api_quota_usage_next (
      instance_id TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'free',
      model_key TEXT NOT NULL,
      day_bucket TEXT NOT NULL,
      requests_today INTEGER NOT NULL DEFAULT 0,
      input_tokens_today INTEGER NOT NULL DEFAULT 0,
      output_tokens_today INTEGER NOT NULL DEFAULT 0,
      cooldown_until_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (instance_id, tier, model_key, day_bucket)
    )
  `;
  yield* sql`
    INSERT OR REPLACE INTO api_quota_usage_next (
      instance_id,
      tier,
      model_key,
      day_bucket,
      requests_today,
      input_tokens_today,
      output_tokens_today,
      cooldown_until_ms,
      updated_at_ms
    )
    SELECT
      u.instance_id,
      COALESCE(t.tier, 'free'),
      u.model_key,
      u.day_bucket,
      u.requests_today,
      u.input_tokens_today,
      u.output_tokens_today,
      u.cooldown_until_ms,
      u.updated_at_ms
    FROM api_quota_usage u
    LEFT JOIN api_quota_instance_tiers t ON t.instance_id = u.instance_id
  `;
  yield* sql`DROP TABLE api_quota_usage`;
  yield* sql`ALTER TABLE api_quota_usage_next RENAME TO api_quota_usage`;
});
