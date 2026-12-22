import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS api_quota_usage_v3 (
      instance_id TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'free',
      provider TEXT NOT NULL DEFAULT 'google',
      model_key TEXT NOT NULL,
      day_bucket TEXT NOT NULL,
      requests_today INTEGER NOT NULL DEFAULT 0,
      input_tokens_today INTEGER NOT NULL DEFAULT 0,
      output_tokens_today INTEGER NOT NULL DEFAULT 0,
      cooldown_until_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (instance_id, tier, provider, model_key, day_bucket)
    )
  `;
  yield* sql`
    INSERT OR REPLACE INTO api_quota_usage_v3 (
      instance_id,
      tier,
      provider,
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
      u.tier,
      CASE
        WHEN (
          SELECT COUNT(DISTINCT LOWER(l.provider))
          FROM api_quota_limits l
          WHERE l.tier = u.tier AND l.model_key = u.model_key
        ) = 1 THEN (
          SELECT LOWER(l.provider)
          FROM api_quota_limits l
          WHERE l.tier = u.tier AND l.model_key = u.model_key
          LIMIT 1
        )
        ELSE 'unknown'
      END,
      u.model_key,
      u.day_bucket,
      u.requests_today,
      u.input_tokens_today,
      u.output_tokens_today,
      u.cooldown_until_ms,
      u.updated_at_ms
    FROM api_quota_usage u
  `;
  yield* sql`DROP TABLE api_quota_usage`;
  yield* sql`ALTER TABLE api_quota_usage_v3 RENAME TO api_quota_usage`;
});
