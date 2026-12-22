import {
  ApiQuotaError,
  type ApiQuotaCategory,
  type ApiQuotaLimitRule,
  type ApiQuotaSnapshot,
  type ApiQuotaTier,
  type ApiQuotaUpdateLimitInput,
  type ApiQuotaUpdateUsageInput,
  type ApiQuotaUsageRow,
  DEFAULT_GEMINI_FREE_QUOTA_RULES,
  DEFAULT_GEMINI_PAID_QUOTA_RULES,
  normalizeApiQuotaModelKey,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

const MINUTE_MS = 60_000;
const PACIFIC_TZ = "America/Los_Angeles";

const pacificFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: PACIFIC_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function apiQuotaDayBucket(nowMs: number): string {
  const parts = pacificFormatter.formatToParts(nowMs);
  const year = parts.find((part) => part.type === "year")?.value ?? "1970";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/** Finds the next midnight in America/Los_Angeles (Google AI Studio RPD reset boundary). */
export function nextApiQuotaResetAtIso(nowMs: number): string {
  const currentBucket = apiQuotaDayBucket(nowMs);
  let probeMs = nowMs + 60_000;
  // Advance in 30-minute steps to safely cross DST transitions without fixed 24h drift.
  const limitMs = nowMs + 26 * 60 * 60_000;
  while (probeMs < limitMs && apiQuotaDayBucket(probeMs) === currentBucket) {
    probeMs += 30 * 60_000;
  }
  let lo = probeMs - 30 * 60_000;
  let hi = probeMs;
  while (hi - lo > 1_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (apiQuotaDayBucket(mid) === currentBucket) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const rounded = Math.floor(hi / 60_000) * 60_000;
  return DateTime.formatIso(DateTime.makeUnsafe(rounded));
}

interface MinuteEntry {
  readonly atMs: number;
  readonly tokens: number;
  readonly requests: number;
}

export interface ApiQuotaRotationStatus {
  readonly managed: boolean;
  readonly exhausted: boolean;
  readonly remainingPercent: number | null;
  readonly resetAtMs: number | null;
}

interface CachedLimitRow {
  readonly tier: string;
  readonly provider: string;
  readonly model_key: string;
  readonly display_name: string;
  readonly category: string;
  readonly rpm_limit: number | null;
  readonly tpm_limit: number | null;
  readonly rpd_limit: number | null;
  readonly is_tool_limit: number;
  readonly input_price_usd: number | null;
  readonly output_price_usd: number | null;
  readonly sort_order: number;
}

interface CachedUsageRow {
  readonly instance_id: string;
  readonly tier: string;
  readonly model_key: string;
  readonly day_bucket: string;
  readonly requests_today: number;
  readonly input_tokens_today: number;
  readonly output_tokens_today: number;
  readonly cooldown_until_ms: number | null;
}

const normalizeProvider = (provider: string | undefined): string =>
  provider?.trim().toLowerCase() || "google";

const extractModelProvider = (rawModel: string): string | undefined => {
  const match = rawModel
    .trim()
    .toLowerCase()
    .match(/^([a-z0-9_-]+)\//);
  return match?.[1];
};

const toLimitRule = (row: CachedLimitRow): ApiQuotaLimitRule => ({
  tier: row.tier === "paid" ? "paid" : "free",
  provider: normalizeProvider(row.provider),
  modelKey: row.model_key,
  displayName: row.display_name,
  category: row.category as ApiQuotaCategory,
  rpmLimit: row.rpm_limit,
  tpmLimit: row.tpm_limit,
  rpdLimit: row.rpd_limit,
  isToolLimit: row.is_tool_limit === 1,
  inputPricePerMillionUsd: row.input_price_usd,
  outputPricePerMillionUsd: row.output_price_usd,
  sortOrder: row.sort_order,
});

const usageKey = (instanceId: string, tier: ApiQuotaTier, modelKey: string) =>
  `${instanceId}\0${tier}\0${modelKey}`;

const parseUsageKey = (
  key: string,
): {
  readonly instanceId: string;
  readonly tier: ApiQuotaTier;
  readonly modelKey: string;
} | null => {
  const firstSep = key.indexOf("\0");
  if (firstSep === -1) return null;
  const secondSep = key.indexOf("\0", firstSep + 1);
  if (secondSep === -1) return null;
  const instanceId = key.slice(0, firstSep);
  const rawTier = key.slice(firstSep + 1, secondSep);
  const modelKey = key.slice(secondSep + 1);
  return { instanceId, tier: rawTier === "paid" ? "paid" : "free", modelKey };
};

const fail = (message: string, cause?: unknown) => new ApiQuotaError({ message, cause });

export class ApiQuotaService extends Context.Service<
  ApiQuotaService,
  {
    readonly getSnapshot: () => Effect.Effect<ApiQuotaSnapshot, ApiQuotaError>;
    readonly updateLimit: (
      input: ApiQuotaUpdateLimitInput,
    ) => Effect.Effect<ApiQuotaSnapshot, ApiQuotaError>;
    readonly updateUsage: (
      input: ApiQuotaUpdateUsageInput,
    ) => Effect.Effect<ApiQuotaSnapshot, ApiQuotaError>;
    readonly recordTurnUsage: (input: {
      readonly instanceId: string;
      readonly model: string;
      readonly requestCount?: number;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly totalTokens?: number;
      readonly nowMs?: number;
    }) => Effect.Effect<void>;
    readonly recordRateLimitCooldown: (input: {
      readonly instanceId: string;
      readonly model: string;
      readonly resetAtMs: number;
      readonly nowMs?: number;
    }) => Effect.Effect<void>;
    readonly clearInstanceCooldown: (instanceId: string) => Effect.Effect<void>;
    readonly getRotationStatus: (input: {
      readonly instanceId: string;
      readonly model: string;
      readonly nowMs: number;
    }) => Effect.Effect<ApiQuotaRotationStatus>;
  }
>()("t3/apiQuota/ApiQuotaService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const minuteWindows = new Map<string, MinuteEntry[]>();
  const limitsCache = new Map<string, ApiQuotaLimitRule>();
  const tierCache = new Map<string, ApiQuotaTier>();
  const usageCache = new Map<
    string,
    {
      dayBucket: string;
      requestsToday: number;
      inputTokensToday: number;
      outputTokensToday: number;
      cooldownUntilMs: number | null;
    }
  >();
  let seeded = false;

  const limitCacheKey = (tier: ApiQuotaTier, provider: string, modelKey: string) =>
    `${tier}\0${normalizeProvider(provider)}\0${modelKey}`;

  const findRule = (
    tier: ApiQuotaTier,
    rawModel: string,
    modelKey: string,
  ): ApiQuotaLimitRule | undefined => {
    const providerHint = extractModelProvider(rawModel);
    if (providerHint !== undefined) {
      const exact = limitsCache.get(limitCacheKey(tier, providerHint, modelKey));
      if (exact !== undefined) return exact;
    }
    const googleRule = limitsCache.get(limitCacheKey(tier, "google", modelKey));
    if (googleRule !== undefined) return googleRule;
    for (const rule of limitsCache.values()) {
      if (rule.tier === tier && rule.modelKey === modelKey) return rule;
    }
    return undefined;
  };

  const pruneMinuteWindow = (key: string, nowMs: number): MinuteEntry[] => {
    const entries = minuteWindows.get(key);
    if (!entries || entries.length === 0) return [];
    const cutoff = nowMs - MINUTE_MS;
    const kept = entries.filter((entry) => entry.atMs > cutoff);
    if (kept.length === 0) {
      minuteWindows.delete(key);
    } else if (kept.length !== entries.length) {
      minuteWindows.set(key, kept);
    }
    return kept;
  };

  const insertPresetRules = (rules: ReadonlyArray<ApiQuotaLimitRule>, nowMs: number) =>
    Effect.forEach(
      rules,
      (rule) => sql`
        INSERT OR IGNORE INTO api_quota_limits (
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
        ) VALUES (
          ${rule.tier},
          ${rule.provider},
          ${rule.modelKey},
          ${rule.displayName},
          ${rule.category},
          ${rule.rpmLimit},
          ${rule.tpmLimit},
          ${rule.rpdLimit},
          ${rule.isToolLimit ? 1 : 0},
          ${rule.inputPricePerMillionUsd},
          ${rule.outputPricePerMillionUsd},
          ${rule.sortOrder},
          ${nowMs}
        )
      `,
      { discard: true },
    );

  const reloadCaches = Effect.fn("ApiQuotaService.reloadCaches")(function* (nowMs: number) {
    const dayBucket = apiQuotaDayBucket(nowMs);
    const limitRows = yield* sql<CachedLimitRow>`
        SELECT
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
          sort_order
        FROM api_quota_limits
        ORDER BY tier, sort_order, display_name
      `;
    limitsCache.clear();
    for (const row of limitRows) {
      const rule = toLimitRule(row);
      limitsCache.set(limitCacheKey(rule.tier, rule.provider, rule.modelKey), rule);
    }

    const tierRows = yield* sql<{ readonly instance_id: string; readonly tier: string }>`
        SELECT instance_id, tier FROM api_quota_instance_tiers
      `;
    tierCache.clear();
    for (const row of tierRows) {
      tierCache.set(row.instance_id, row.tier === "paid" ? "paid" : "free");
    }

    const usageRows = yield* sql<CachedUsageRow>`
        SELECT
          instance_id,
          tier,
          model_key,
          day_bucket,
          requests_today,
          input_tokens_today,
          output_tokens_today,
          cooldown_until_ms
        FROM api_quota_usage
        WHERE day_bucket = ${dayBucket} OR cooldown_until_ms > ${nowMs}
      `;
    usageCache.clear();
    for (const row of usageRows) {
      const isToday = row.day_bucket === dayBucket;
      const tier: ApiQuotaTier = row.tier === "paid" ? "paid" : "free";
      const cacheKey = usageKey(row.instance_id, tier, row.model_key);
      const prev = usageCache.get(cacheKey);
      const cooldownMs = row.cooldown_until_ms === null ? null : Number(row.cooldown_until_ms);
      const mergedCooldown =
        cooldownMs !== null && cooldownMs > nowMs
          ? Math.max(prev?.cooldownUntilMs ?? 0, cooldownMs)
          : (prev?.cooldownUntilMs ?? null);
      usageCache.set(cacheKey, {
        dayBucket,
        requestsToday: isToday ? Number(row.requests_today) : (prev?.requestsToday ?? 0),
        inputTokensToday: isToday ? Number(row.input_tokens_today) : (prev?.inputTokensToday ?? 0),
        outputTokensToday: isToday
          ? Number(row.output_tokens_today)
          : (prev?.outputTokensToday ?? 0),
        cooldownUntilMs: mergedCooldown,
      });
    }
  });

  const ensureInitialized = Effect.fn("ApiQuotaService.ensureInitialized")(
    function* (nowMs: number) {
      if (seeded) return;
      const existing = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM api_quota_limits WHERE tier = 'free'
        `;
      if (Number(existing[0]?.count ?? 0) === 0) {
        yield* insertPresetRules(DEFAULT_GEMINI_FREE_QUOTA_RULES, nowMs);
      }
      const existingPaid = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM api_quota_limits WHERE tier = 'paid'
        `;
      if (Number(existingPaid[0]?.count ?? 0) === 0) {
        yield* insertPresetRules(DEFAULT_GEMINI_PAID_QUOTA_RULES, nowMs);
      }
      yield* reloadCaches(nowMs);
      seeded = true;
    },
    Effect.mapError((cause) => fail("Failed to initialize API quota tables.", cause)),
  );

  const startupNowMs = DateTime.toEpochMillis(yield* DateTime.now);
  yield* ensureInitialized(startupNowMs).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to initialize API quota service at startup", { cause }),
    ),
  );

  const buildSnapshot = Effect.fn("ApiQuotaService.buildSnapshot")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    yield* ensureInitialized(nowMs);
    yield* reloadCaches(nowMs).pipe(
      Effect.mapError((cause) => fail("Failed to load API quota snapshot.", cause)),
    );
    const dayBucket = apiQuotaDayBucket(nowMs);
    const tierByInstance: Record<string, ApiQuotaTier> = {};
    for (const [instanceId, tier] of tierCache) {
      tierByInstance[instanceId] = tier;
    }
    const limits = Array.from(limitsCache.values()).toSorted(
      (left, right) =>
        left.tier.localeCompare(right.tier) ||
        left.sortOrder - right.sortOrder ||
        left.displayName.localeCompare(right.displayName),
    );
    const usage: ApiQuotaUsageRow[] = [];
    for (const [key, entry] of usageCache) {
      const parsed = parseUsageKey(key);
      if (parsed === null) continue;
      const recent = pruneMinuteWindow(key, nowMs);
      const rpmUsed = recent.reduce((sum, item) => sum + item.requests, 0);
      const tpmUsed = recent.reduce((sum, item) => sum + item.tokens, 0);
      usage.push({
        instanceId: parsed.instanceId,
        tier: parsed.tier,
        modelKey: parsed.modelKey,
        dayBucket,
        requestsToday: entry.requestsToday,
        inputTokensToday: entry.inputTokensToday,
        outputTokensToday: entry.outputTokensToday,
        tokensToday: entry.inputTokensToday + entry.outputTokensToday,
        rpmUsed,
        tpmUsed,
        cooldownUntilMs:
          entry.cooldownUntilMs !== null && entry.cooldownUntilMs > nowMs
            ? entry.cooldownUntilMs
            : null,
      });
    }
    // Include active in-memory minute windows even if a row isn't loaded yet.
    for (const [key] of minuteWindows) {
      if (usageCache.has(key)) continue;
      const parsed = parseUsageKey(key);
      if (parsed === null) continue;
      const recent = pruneMinuteWindow(key, nowMs);
      if (recent.length === 0) continue;
      const rpmUsed = recent.reduce((sum, item) => sum + item.requests, 0);
      const tpmUsed = recent.reduce((sum, item) => sum + item.tokens, 0);
      usage.push({
        instanceId: parsed.instanceId,
        tier: parsed.tier,
        modelKey: parsed.modelKey,
        dayBucket,
        requestsToday: 0,
        inputTokensToday: 0,
        outputTokensToday: 0,
        tokensToday: 0,
        rpmUsed,
        tpmUsed,
        cooldownUntilMs: null,
      });
    }
    return {
      dayBucket,
      resetAtIso: nextApiQuotaResetAtIso(nowMs),
      tierByInstance,
      limits,
      usage,
    } satisfies ApiQuotaSnapshot;
  });

  return ApiQuotaService.of({
    getSnapshot: buildSnapshot,
    updateLimit: Effect.fn("ApiQuotaService.updateLimit")(function* (input) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      yield* ensureInitialized(nowMs);
      yield* Effect.gen(function* () {
        if (input.action === "upsert") {
          const rule = input.rule;
          yield* sql`
            INSERT INTO api_quota_limits (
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
            ) VALUES (
              ${rule.tier},
              ${rule.provider.trim().toLowerCase() || "google"},
              ${normalizeApiQuotaModelKey(rule.modelKey)},
              ${rule.displayName},
              ${rule.category},
              ${rule.rpmLimit},
              ${rule.tpmLimit},
              ${rule.rpdLimit},
              ${rule.isToolLimit ? 1 : 0},
              ${rule.inputPricePerMillionUsd},
              ${rule.outputPricePerMillionUsd},
              ${rule.sortOrder},
              ${nowMs}
            )
            ON CONFLICT(tier, provider, model_key) DO UPDATE SET
              display_name = excluded.display_name,
              category = excluded.category,
              rpm_limit = excluded.rpm_limit,
              tpm_limit = excluded.tpm_limit,
              rpd_limit = excluded.rpd_limit,
              is_tool_limit = excluded.is_tool_limit,
              input_price_usd = excluded.input_price_usd,
              output_price_usd = excluded.output_price_usd,
              sort_order = excluded.sort_order,
              updated_at_ms = excluded.updated_at_ms
          `;
        } else if (input.action === "delete") {
          const modelKey = normalizeApiQuotaModelKey(input.modelKey);
          if (input.provider !== undefined && input.provider.trim().length > 0) {
            const provider = normalizeProvider(input.provider);
            yield* sql`
              DELETE FROM api_quota_limits
              WHERE tier = ${input.tier} AND provider = ${provider} AND model_key = ${modelKey}
            `;
          } else {
            yield* sql`
              DELETE FROM api_quota_limits
              WHERE tier = ${input.tier} AND model_key = ${modelKey}
            `;
          }
        } else if (input.action === "reset-defaults") {
          yield* sql`DELETE FROM api_quota_limits WHERE tier = ${input.tier}`;
          yield* insertPresetRules(
            input.tier === "free"
              ? DEFAULT_GEMINI_FREE_QUOTA_RULES
              : DEFAULT_GEMINI_PAID_QUOTA_RULES,
            nowMs,
          );
        } else if (input.action === "set-tier") {
          yield* sql`
            INSERT INTO api_quota_instance_tiers (instance_id, tier, updated_at_ms)
            VALUES (${input.instanceId}, ${input.tier}, ${nowMs})
            ON CONFLICT(instance_id) DO UPDATE SET
              tier = excluded.tier,
              updated_at_ms = excluded.updated_at_ms
          `;
        }
      }).pipe(Effect.mapError((cause) => fail("Failed to update API quota limit.", cause)));
      return yield* buildSnapshot();
    }),
    updateUsage: Effect.fn("ApiQuotaService.updateUsage")(function* (input) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const dayBucket = apiQuotaDayBucket(nowMs);
      yield* ensureInitialized(nowMs);
      yield* Effect.gen(function* () {
        if (input.action === "set") {
          const modelKey = normalizeApiQuotaModelKey(input.modelKey);
          const tier = input.tier ?? tierCache.get(input.instanceId) ?? "free";
          const key = usageKey(input.instanceId, tier, modelKey);
          const existing = usageCache.get(key);
          const existingRequests = existing?.dayBucket === dayBucket ? existing.requestsToday : 0;
          const existingTotal =
            existing?.dayBucket === dayBucket
              ? existing.inputTokensToday + existing.outputTokensToday
              : 0;
          const hasRequests = input.requestsToday !== undefined;
          const hasTokens = input.tokensToday !== undefined;
          const requests = hasRequests
            ? Math.max(0, Math.round(input.requestsToday!))
            : existingRequests;
          const tokens = hasTokens ? Math.max(0, Math.round(input.tokensToday!)) : existingTotal;
          let nextInput = tokens;
          let nextOutput = 0;
          if (existing && existing.dayBucket === dayBucket && existingTotal > 0) {
            if (!hasTokens || tokens === existingTotal) {
              nextInput = existing.inputTokensToday;
              nextOutput = existing.outputTokensToday;
            } else {
              nextOutput = Math.min(
                tokens,
                Math.round((existing.outputTokensToday / existingTotal) * tokens),
              );
              nextInput = tokens - nextOutput;
            }
          }
          yield* sql`
            INSERT INTO api_quota_usage (
              instance_id,
              tier,
              model_key,
              day_bucket,
              requests_today,
              input_tokens_today,
              output_tokens_today,
              cooldown_until_ms,
              updated_at_ms
            ) VALUES (
              ${input.instanceId},
              ${tier},
              ${modelKey},
              ${dayBucket},
              ${requests},
              ${nextInput},
              ${nextOutput},
              NULL,
              ${nowMs}
            )
            ON CONFLICT(instance_id, tier, model_key, day_bucket) DO UPDATE SET
              requests_today = CASE WHEN ${hasRequests ? 1 : 0} = 1 THEN excluded.requests_today ELSE api_quota_usage.requests_today END,
              input_tokens_today = CASE WHEN ${hasTokens ? 1 : 0} = 1 THEN excluded.input_tokens_today ELSE api_quota_usage.input_tokens_today END,
              output_tokens_today = CASE WHEN ${hasTokens ? 1 : 0} = 1 THEN excluded.output_tokens_today ELSE api_quota_usage.output_tokens_today END,
              updated_at_ms = excluded.updated_at_ms
          `;
          if (hasRequests && hasTokens && requests === 0 && tokens === 0) {
            minuteWindows.delete(key);
          }
        } else if (input.instanceId && input.modelKey) {
          const modelKey = normalizeApiQuotaModelKey(input.modelKey);
          if (input.tier !== undefined) {
            yield* sql`
              DELETE FROM api_quota_usage
              WHERE instance_id = ${input.instanceId} AND tier = ${input.tier} AND model_key = ${modelKey} AND day_bucket = ${dayBucket}
            `;
            yield* sql`
              UPDATE api_quota_usage
              SET cooldown_until_ms = NULL
              WHERE instance_id = ${input.instanceId} AND tier = ${input.tier} AND model_key = ${modelKey} AND cooldown_until_ms > ${nowMs}
            `;
            minuteWindows.delete(usageKey(input.instanceId, input.tier, modelKey));
          } else {
            yield* sql`
              DELETE FROM api_quota_usage
              WHERE instance_id = ${input.instanceId} AND model_key = ${modelKey} AND day_bucket = ${dayBucket}
            `;
            yield* sql`
              UPDATE api_quota_usage
              SET cooldown_until_ms = NULL
              WHERE instance_id = ${input.instanceId} AND model_key = ${modelKey} AND cooldown_until_ms > ${nowMs}
            `;
            for (const key of minuteWindows.keys()) {
              const parsed = parseUsageKey(key);
              if (parsed?.instanceId === input.instanceId && parsed.modelKey === modelKey) {
                minuteWindows.delete(key);
              }
            }
          }
        } else if (input.modelKey) {
          const modelKey = normalizeApiQuotaModelKey(input.modelKey);
          if (input.tier !== undefined) {
            yield* sql`
              DELETE FROM api_quota_usage
              WHERE tier = ${input.tier} AND model_key = ${modelKey} AND day_bucket = ${dayBucket}
            `;
            yield* sql`
              UPDATE api_quota_usage
              SET cooldown_until_ms = NULL
              WHERE tier = ${input.tier} AND model_key = ${modelKey} AND cooldown_until_ms > ${nowMs}
            `;
            for (const key of minuteWindows.keys()) {
              const parsed = parseUsageKey(key);
              if (parsed?.tier === input.tier && parsed.modelKey === modelKey) {
                minuteWindows.delete(key);
              }
            }
          } else {
            yield* sql`
              DELETE FROM api_quota_usage
              WHERE model_key = ${modelKey} AND day_bucket = ${dayBucket}
            `;
            yield* sql`
              UPDATE api_quota_usage
              SET cooldown_until_ms = NULL
              WHERE model_key = ${modelKey} AND cooldown_until_ms > ${nowMs}
            `;
            for (const key of minuteWindows.keys()) {
              const parsed = parseUsageKey(key);
              if (parsed?.modelKey === modelKey) {
                minuteWindows.delete(key);
              }
            }
          }
        } else if (input.instanceId) {
          if (input.tier !== undefined) {
            yield* sql`
              DELETE FROM api_quota_usage
              WHERE instance_id = ${input.instanceId} AND tier = ${input.tier} AND day_bucket = ${dayBucket}
            `;
            yield* sql`
              UPDATE api_quota_usage
              SET cooldown_until_ms = NULL
              WHERE instance_id = ${input.instanceId} AND tier = ${input.tier} AND cooldown_until_ms > ${nowMs}
            `;
            for (const key of minuteWindows.keys()) {
              const parsed = parseUsageKey(key);
              if (parsed?.instanceId === input.instanceId && parsed.tier === input.tier) {
                minuteWindows.delete(key);
              }
            }
          } else {
            yield* sql`
              DELETE FROM api_quota_usage
              WHERE instance_id = ${input.instanceId} AND day_bucket = ${dayBucket}
            `;
            yield* sql`
              UPDATE api_quota_usage
              SET cooldown_until_ms = NULL
              WHERE instance_id = ${input.instanceId} AND cooldown_until_ms > ${nowMs}
            `;
            for (const key of minuteWindows.keys()) {
              const parsed = parseUsageKey(key);
              if (parsed?.instanceId === input.instanceId) {
                minuteWindows.delete(key);
              }
            }
          }
        } else if (input.tier !== undefined) {
          yield* sql`
            DELETE FROM api_quota_usage
            WHERE tier = ${input.tier} AND day_bucket = ${dayBucket}
          `;
          yield* sql`
            UPDATE api_quota_usage
            SET cooldown_until_ms = NULL
            WHERE tier = ${input.tier} AND cooldown_until_ms > ${nowMs}
          `;
          for (const key of minuteWindows.keys()) {
            const parsed = parseUsageKey(key);
            if (parsed?.tier === input.tier) {
              minuteWindows.delete(key);
            }
          }
        } else {
          yield* sql`DELETE FROM api_quota_usage WHERE day_bucket = ${dayBucket}`;
          yield* sql`UPDATE api_quota_usage SET cooldown_until_ms = NULL WHERE cooldown_until_ms > ${nowMs}`;
          minuteWindows.clear();
        }
      }).pipe(Effect.mapError((cause) => fail("Failed to update API quota usage.", cause)));
      return yield* buildSnapshot();
    }),
    recordTurnUsage: Effect.fn("ApiQuotaService.recordTurnUsage")(function* (input) {
      const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const dayBucket = apiQuotaDayBucket(nowMs);
      const modelKey = normalizeApiQuotaModelKey(input.model);
      if (modelKey.length === 0) return;
      const requestCount = Math.max(1, Math.round(input.requestCount ?? 1));
      const inTokens = Math.max(0, Math.round(input.inputTokens ?? 0));
      const outTokens = Math.max(0, Math.round(input.outputTokens ?? 0));
      const totalTokens = Math.max(inTokens + outTokens, Math.round(input.totalTokens ?? 0));
      const recordedInput = inTokens === 0 && outTokens === 0 ? totalTokens : inTokens;
      const tier: ApiQuotaTier = tierCache.get(input.instanceId) ?? "free";
      const key = usageKey(input.instanceId, tier, modelKey);

      const recent = pruneMinuteWindow(key, nowMs);
      recent.push({ atMs: nowMs, tokens: totalTokens, requests: requestCount });
      minuteWindows.set(key, recent);

      const prev = usageCache.get(key);
      if (prev && prev.dayBucket === dayBucket) {
        usageCache.set(key, {
          ...prev,
          requestsToday: prev.requestsToday + requestCount,
          inputTokensToday: prev.inputTokensToday + recordedInput,
          outputTokensToday: prev.outputTokensToday + outTokens,
        });
      } else {
        const preservedCooldown =
          prev?.cooldownUntilMs !== null &&
          prev?.cooldownUntilMs !== undefined &&
          prev.cooldownUntilMs > nowMs
            ? prev.cooldownUntilMs
            : null;
        usageCache.set(key, {
          dayBucket,
          requestsToday: requestCount,
          inputTokensToday: recordedInput,
          outputTokensToday: outTokens,
          cooldownUntilMs: preservedCooldown,
        });
      }

      yield* ensureInitialized(nowMs).pipe(
        Effect.andThen(sql`
          INSERT INTO api_quota_usage (
            instance_id,
            tier,
            model_key,
            day_bucket,
            requests_today,
            input_tokens_today,
            output_tokens_today,
            cooldown_until_ms,
            updated_at_ms
          ) VALUES (
            ${input.instanceId},
            ${tier},
            ${modelKey},
            ${dayBucket},
            ${requestCount},
            ${recordedInput},
            ${outTokens},
            NULL,
            ${nowMs}
          )
          ON CONFLICT(instance_id, tier, model_key, day_bucket) DO UPDATE SET
            requests_today = api_quota_usage.requests_today + excluded.requests_today,
            input_tokens_today = api_quota_usage.input_tokens_today + excluded.input_tokens_today,
            output_tokens_today = api_quota_usage.output_tokens_today + excluded.output_tokens_today,
            updated_at_ms = excluded.updated_at_ms
        `),
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to persist API quota usage", {
            instanceId: input.instanceId,
            modelKey,
            cause,
          }),
        ),
      );
    }),
    recordRateLimitCooldown: Effect.fn("ApiQuotaService.recordRateLimitCooldown")(
      function* (input) {
        const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        const dayBucket = apiQuotaDayBucket(nowMs);
        const modelKey = normalizeApiQuotaModelKey(input.model);
        if (modelKey.length === 0) return;
        const tier: ApiQuotaTier = tierCache.get(input.instanceId) ?? "free";
        const key = usageKey(input.instanceId, tier, modelKey);
        const prev = usageCache.get(key);
        const nextCooldown = Math.max(prev?.cooldownUntilMs ?? 0, input.resetAtMs);
        usageCache.set(key, {
          dayBucket,
          requestsToday: prev?.dayBucket === dayBucket ? prev.requestsToday : 0,
          inputTokensToday: prev?.dayBucket === dayBucket ? prev.inputTokensToday : 0,
          outputTokensToday: prev?.dayBucket === dayBucket ? prev.outputTokensToday : 0,
          cooldownUntilMs: nextCooldown,
        });
        yield* ensureInitialized(nowMs).pipe(
          Effect.andThen(sql`
          INSERT INTO api_quota_usage (
            instance_id,
            tier,
            model_key,
            day_bucket,
            requests_today,
            input_tokens_today,
            output_tokens_today,
            cooldown_until_ms,
            updated_at_ms
          ) VALUES (
            ${input.instanceId},
            ${tier},
            ${modelKey},
            ${dayBucket},
            0,
            0,
            0,
            ${nextCooldown},
            ${nowMs}
          )
          ON CONFLICT(instance_id, tier, model_key, day_bucket) DO UPDATE SET
            cooldown_until_ms = MAX(COALESCE(api_quota_usage.cooldown_until_ms, 0), excluded.cooldown_until_ms),
            updated_at_ms = excluded.updated_at_ms
        `),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to persist API quota cooldown", {
              instanceId: input.instanceId,
              modelKey,
              cause,
            }),
          ),
        );
      },
    ),
    clearInstanceCooldown: Effect.fn("ApiQuotaService.clearInstanceCooldown")(function* (
      instanceId: string,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const prefix = `${instanceId}\0`;
      for (const [key, entry] of usageCache) {
        if (key.startsWith(prefix) && entry.cooldownUntilMs !== null) {
          usageCache.set(key, { ...entry, cooldownUntilMs: null });
        }
      }
      yield* ensureInitialized(nowMs).pipe(
        Effect.andThen(sql`
          UPDATE api_quota_usage
          SET cooldown_until_ms = NULL, updated_at_ms = ${nowMs}
          WHERE instance_id = ${instanceId} AND cooldown_until_ms IS NOT NULL
        `),
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to clear API quota cooldown", { instanceId, cause }),
        ),
      );
    }),
    getRotationStatus: Effect.fn("ApiQuotaService.getRotationStatus")((input) =>
      Effect.sync(() => {
        const modelKey = normalizeApiQuotaModelKey(input.model);
        const dayBucket = apiQuotaDayBucket(input.nowMs);
        let activeCooldownMs: number | null = null;
        for (const [entryKey, entryValue] of usageCache) {
          const parsed = parseUsageKey(entryKey);
          if (
            parsed?.instanceId === input.instanceId &&
            parsed.modelKey === modelKey &&
            entryValue.cooldownUntilMs !== null &&
            entryValue.cooldownUntilMs > input.nowMs
          ) {
            activeCooldownMs = Math.max(activeCooldownMs ?? 0, entryValue.cooldownUntilMs);
          }
        }
        if (activeCooldownMs !== null) {
          return {
            managed: true,
            exhausted: true,
            remainingPercent: 0,
            resetAtMs: activeCooldownMs,
          };
        }
        const tier = tierCache.get(input.instanceId);
        if (tier === undefined) {
          return { managed: false, exhausted: false, remainingPercent: null, resetAtMs: null };
        }
        const key = usageKey(input.instanceId, tier, modelKey);
        const entry = usageCache.get(key);
        const rule = findRule(tier, input.model, modelKey);
        const requestsToday = entry?.dayBucket === dayBucket ? entry.requestsToday : 0;
        const recent = pruneMinuteWindow(key, input.nowMs);
        const rpmUsed = recent.reduce((sum, item) => sum + item.requests, 0);
        const tpmUsed = recent.reduce((sum, item) => sum + item.tokens, 0);
        if (rule === undefined) {
          return { managed: true, exhausted: false, remainingPercent: null, resetAtMs: null };
        }
        const rpdLimit = rule.rpdLimit;
        const rpmLimit = rule.rpmLimit;
        const tpmLimit = rule.tpmLimit;
        if (rpdLimit === 0 || rpmLimit === 0 || tpmLimit === 0) {
          return { managed: true, exhausted: true, remainingPercent: 0, resetAtMs: null };
        }
        const nextResetMs = Date.parse(nextApiQuotaResetAtIso(input.nowMs));
        const minuteResetMs =
          recent.length > 0 ? recent[0]!.atMs + MINUTE_MS : input.nowMs + MINUTE_MS;
        if (rpdLimit !== null && requestsToday >= rpdLimit) {
          return { managed: true, exhausted: true, remainingPercent: 0, resetAtMs: nextResetMs };
        }
        if (rpmLimit !== null && rpmUsed >= rpmLimit) {
          return { managed: true, exhausted: true, remainingPercent: 0, resetAtMs: minuteResetMs };
        }
        if (tpmLimit !== null && tpmUsed >= tpmLimit) {
          return { managed: true, exhausted: true, remainingPercent: 0, resetAtMs: minuteResetMs };
        }
        const pcts: number[] = [];
        if (rpdLimit !== null && rpdLimit > 0) {
          pcts.push(Math.max(0, Math.min(100, ((rpdLimit - requestsToday) / rpdLimit) * 100)));
        }
        if (rpmLimit !== null && rpmLimit > 0) {
          pcts.push(Math.max(0, Math.min(100, ((rpmLimit - rpmUsed) / rpmLimit) * 100)));
        }
        if (tpmLimit !== null && tpmLimit > 0) {
          pcts.push(Math.max(0, Math.min(100, ((tpmLimit - tpmUsed) / tpmLimit) * 100)));
        }
        return {
          managed: true,
          exhausted: false,
          remainingPercent: pcts.length > 0 ? Math.min(...pcts) : null,
          resetAtMs: null,
        };
      }),
    ),
  });
});

export const layer = Layer.effect(ApiQuotaService, make);
