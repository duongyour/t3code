import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const NonNegativeFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const ApiQuotaTier = Schema.Literals(["free", "paid"]);
export type ApiQuotaTier = typeof ApiQuotaTier.Type;

export const ApiQuotaCategory = Schema.Literals([
  "text",
  "live",
  "decisions",
  "multimodal",
  "agents",
  "other",
  "maps_grounding",
  "search_grounding",
]);
export type ApiQuotaCategory = typeof ApiQuotaCategory.Type;

export const ApiQuotaLimitRule = Schema.Struct({
  tier: ApiQuotaTier,
  provider: TrimmedNonEmptyString,
  modelKey: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  category: ApiQuotaCategory,
  /** null means unlimited (∞) or not applicable (shown as "-"). */
  rpmLimit: Schema.NullOr(NonNegativeFinite),
  tpmLimit: Schema.NullOr(NonNegativeFinite),
  rpdLimit: Schema.NullOr(NonNegativeFinite),
  isToolLimit: Schema.Boolean,
  inputPricePerMillionUsd: Schema.NullOr(NonNegativeFinite),
  outputPricePerMillionUsd: Schema.NullOr(NonNegativeFinite),
  sortOrder: Schema.Int,
});
export type ApiQuotaLimitRule = typeof ApiQuotaLimitRule.Type;

export const ApiQuotaUsageRow = Schema.Struct({
  instanceId: TrimmedNonEmptyString,
  tier: Schema.optional(ApiQuotaTier),
  provider: Schema.optional(TrimmedNonEmptyString),
  modelKey: TrimmedNonEmptyString,
  dayBucket: TrimmedNonEmptyString,
  requestsToday: NonNegativeFinite,
  inputTokensToday: NonNegativeFinite,
  outputTokensToday: NonNegativeFinite,
  tokensToday: NonNegativeFinite,
  rpmUsed: NonNegativeFinite,
  tpmUsed: NonNegativeFinite,
  cooldownUntilMs: Schema.NullOr(NonNegativeFinite),
});
export type ApiQuotaUsageRow = typeof ApiQuotaUsageRow.Type;

export const ApiQuotaSnapshot = Schema.Struct({
  dayBucket: TrimmedNonEmptyString,
  resetAtIso: TrimmedNonEmptyString,
  tierByInstance: Schema.Record(Schema.String, ApiQuotaTier),
  limits: Schema.Array(ApiQuotaLimitRule),
  usage: Schema.Array(ApiQuotaUsageRow),
});
export type ApiQuotaSnapshot = typeof ApiQuotaSnapshot.Type;

export const ApiQuotaGetInput = Schema.Struct({});
export type ApiQuotaGetInput = typeof ApiQuotaGetInput.Type;

export const ApiQuotaUpdateLimitInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("upsert"),
    rule: ApiQuotaLimitRule,
  }),
  Schema.Struct({
    action: Schema.Literal("delete"),
    tier: ApiQuotaTier,
    provider: Schema.optional(TrimmedNonEmptyString),
    modelKey: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("reset-defaults"),
    tier: ApiQuotaTier,
  }),
  Schema.Struct({
    action: Schema.Literal("set-tier"),
    instanceId: TrimmedNonEmptyString,
    tier: ApiQuotaTier,
  }),
]);
export type ApiQuotaUpdateLimitInput = typeof ApiQuotaUpdateLimitInput.Type;

export const ApiQuotaUpdateUsageInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("set"),
    instanceId: TrimmedNonEmptyString,
    tier: Schema.optional(ApiQuotaTier),
    provider: Schema.optional(TrimmedNonEmptyString),
    modelKey: TrimmedNonEmptyString,
    requestsToday: Schema.optional(NonNegativeFinite),
    tokensToday: Schema.optional(NonNegativeFinite),
  }),
  Schema.Struct({
    action: Schema.Literal("reset"),
    instanceId: Schema.optional(TrimmedNonEmptyString),
    tier: Schema.optional(ApiQuotaTier),
    provider: Schema.optional(TrimmedNonEmptyString),
    modelKey: Schema.optional(TrimmedNonEmptyString),
  }),
]);
export type ApiQuotaUpdateUsageInput = typeof ApiQuotaUpdateUsageInput.Type;

export class ApiQuotaError extends Schema.TaggedError<ApiQuotaError>()("ApiQuotaError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const MainReplySuggestAction = Schema.Literals(["reply", "pause_for_user", "done"]);
export type MainReplySuggestAction = typeof MainReplySuggestAction.Type;

export const DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT = [
  "Read the recent conversation and goal status, then decide the single best next response to MAIN.",
  "- Reply in the SAME language used in the latest messages (Vietnamese if Vietnamese, English if English).",
  '- Choose "reply" ONLY when the next step is clear, safe, and matches the user goal.',
  '- Choose "pause_for_user" when MAIN asks for a human decision (pricing, production deploy, deleting data, auth/secrets, ambiguous trade-offs, or missing requirements), or when workers are still running.',
  '- Choose "done" when all requested goals appear finished and verified.',
  '- Keep "reply" short, actionable, and natural (1-3 sentences).',
].join("\n");

export const MainReplySuggestInput = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  todoSummary: Schema.optional(Schema.String),
  workersRunning: Schema.optional(Schema.Boolean),
  preferredModel: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  rotationEnabled: Schema.optional(Schema.Boolean),
  rotationGroupId: Schema.optional(Schema.NullOr(Schema.String)),
  systemPrompt: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
});
export type MainReplySuggestInput = typeof MainReplySuggestInput.Type;

export const MainReplySuggestResult = Schema.Struct({
  action: MainReplySuggestAction,
  reply: Schema.String,
  reason: Schema.String,
  generatorId: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  inputTokens: Schema.optional(Schema.Number),
  outputTokens: Schema.optional(Schema.Number),
});
export type MainReplySuggestResult = typeof MainReplySuggestResult.Type;

const makeFreeRule = (
  sortOrder: number,
  modelKey: string,
  displayName: string,
  category: ApiQuotaCategory,
  rpmLimit: number | null,
  tpmLimit: number | null,
  rpdLimit: number | null,
  isToolLimit = false,
): ApiQuotaLimitRule => ({
  tier: "free",
  provider: "google",
  modelKey,
  displayName,
  category,
  rpmLimit,
  tpmLimit,
  rpdLimit,
  isToolLimit,
  inputPricePerMillionUsd: null,
  outputPricePerMillionUsd: null,
  sortOrder,
});

/** Exact Google AI Studio Free-tier preset supplied by the user. */
export const DEFAULT_GEMINI_FREE_QUOTA_RULES: ReadonlyArray<ApiQuotaLimitRule> = [
  makeFreeRule(1, "gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite", "text", 15, 250_000, 500),
  makeFreeRule(2, "gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", "text", 15, 250_000, 500),
  makeFreeRule(3, "gemini-helium", "Gemini Helium", "text", 5, 250_000, 20),
  makeFreeRule(4, "gemini-4-hydrogen", "Gemini 4 Hydrogen", "text", 5, 250_000, 20),
  makeFreeRule(5, "gemini-3.8-flash", "Gemini 3.8 Flash", "text", 5, 250_000, 20),
  makeFreeRule(6, "gemini-3.6-flash", "Gemini 3.6 Flash", "text", 5, 250_000, 20),
  makeFreeRule(7, "gemini-3-flash", "Gemini 3 Flash", "text", 5, 250_000, 20),
  makeFreeRule(8, "gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite", "text", 10, 250_000, 20),
  makeFreeRule(9, "gemini-4-neon", "Gemini 4 Neon", "text", 0, 0, 0),
  makeFreeRule(10, "gemini-4-carbon", "Gemini 4 Carbon", "text", 0, 0, 0),
  makeFreeRule(11, "gemini-3.1-pro", "Gemini 3.1 Pro", "text", 0, 0, 0),
  makeFreeRule(12, "gemini-2-flash", "Gemini 2 Flash", "text", 0, 0, 0),
  makeFreeRule(13, "gemini-2-flash-lite", "Gemini 2 Flash Lite", "text", 0, 0, 0),
  makeFreeRule(14, "gemma-4-26b", "Gemma 4 26B", "other", 30, 16_000, 14_400),
  makeFreeRule(15, "gemma-4-31b", "Gemma 4 31B", "other", 30, 16_000, 14_400),
  makeFreeRule(16, "antigravity", "Antigravity", "agents", 60, 100_000, 100),
  makeFreeRule(17, "deep-research-pro-preview", "Deep Research Pro Preview", "agents", 0, 0, 0),
  makeFreeRule(
    18,
    "gemini-robotics-er-2-preview",
    "Gemini Robotics ER 2 Preview",
    "other",
    5,
    250_000,
    20,
  ),
  makeFreeRule(19, "computer-use-preview", "Computer Use Preview", "other", 0, 0, 0),
  makeFreeRule(20, "gemini-decision-2", "Gemini Decision 2", "decisions", 200, 50_000, 10_000),
  makeFreeRule(21, "gemini-decision-1", "Gemini Decision 1", "decisions", 200, 50_000, 10_000),
  makeFreeRule(22, "gemini-live-1", "Gemini Live 1", "live", 5, 65_000, 20),
  makeFreeRule(23, "gemini-live-duplex-1", "Gemini Live Duplex 1", "live", 5, 65_000, 5),
  makeFreeRule(24, "gemini-transcribe-1", "Gemini Transcribe 1", "live", 30, 100_000, 300),
  makeFreeRule(25, "gemini-3.5-transcribe", "Gemini 3.5 Transcribe", "live", 3, 10_000, 25),
  makeFreeRule(
    26,
    "gemini-transcribe-live-1",
    "Gemini Transcribe Live 1",
    "live",
    null,
    50_000,
    null,
  ),
  makeFreeRule(27, "gemini-4-live", "Gemini 4 Live", "live", null, 65_000, null),
  makeFreeRule(
    28,
    "gemini-4-live-translate",
    "Gemini 4 Live Translate",
    "live",
    null,
    20_000,
    null,
  ),
  makeFreeRule(29, "gemini-3.8-live", "Gemini 3.8 Live", "live", null, 65_000, null),
  makeFreeRule(
    30,
    "gemini-3.8-live-extended-thinking",
    "Gemini 3.8 Live Extended Thinking",
    "live",
    null,
    65_000,
    null,
  ),
  makeFreeRule(
    31,
    "gemini-3.5-transcribe-live",
    "Gemini 3.5 Transcribe Live",
    "live",
    null,
    20_000,
    null,
  ),
  makeFreeRule(
    32,
    "gemini-3.5-live-translate",
    "Gemini 3.5 Live Translate",
    "live",
    null,
    20_000,
    null,
  ),
  makeFreeRule(33, "gemini-3-flash-live", "Gemini 3 Flash Live", "live", null, 65_000, null),
  makeFreeRule(
    34,
    "gemini-2.5-flash-native-audio-dialog",
    "Gemini 2.5 Flash Native Audio Dialog",
    "live",
    null,
    1_000_000,
    null,
  ),
  makeFreeRule(
    35,
    "gemini-3.8-flash-lite-tts",
    "Gemini 3.8 Flash Lite TTS",
    "multimodal",
    3,
    10_000,
    10,
  ),
  makeFreeRule(36, "gemini-3.8-flash-tts", "Gemini 3.8 Flash TTS", "multimodal", 3, 10_000, 10),
  makeFreeRule(37, "gemini-3.1-flash-tts", "Gemini 3.1 Flash TTS", "multimodal", 3, 10_000, 10),
  makeFreeRule(38, "gemini-2.5-flash-tts", "Gemini 2.5 Flash TTS", "multimodal", 3, 10_000, 10),
  makeFreeRule(39, "gemini-2.5-pro-tts", "Gemini 2.5 Pro TTS", "multimodal", 0, 0, 0),
  makeFreeRule(40, "lyria-realtime", "Lyria Realtime", "multimodal", 15, null, 1_500),
  makeFreeRule(41, "lyria-4", "Lyria 4", "multimodal", 0, 0, 0),
  makeFreeRule(42, "lyria-3-pro", "Lyria 3 Pro", "multimodal", 0, 0, 0),
  makeFreeRule(43, "lyria-3-clip", "Lyria 3 Clip", "multimodal", 0, 0, 0),
  makeFreeRule(44, "gemini-nano-banana-3", "Gemini Nano Banana 3", "multimodal", 0, 0, 0),
  makeFreeRule(45, "gemini-nano-banana-2.1", "Gemini Nano Banana 2.1", "multimodal", 0, 0, 0),
  makeFreeRule(46, "genie-4", "Genie 4", "multimodal", 0, 0, 0),
  makeFreeRule(47, "gemini-omni-1.2-flash", "Gemini Omni 1.2 Flash", "multimodal", 0, 0, 0),
  makeFreeRule(
    48,
    "nano-banana-2-lite",
    "Nano Banana 2 Lite (Gemini 3.1 Flash Lite Image)",
    "multimodal",
    0,
    0,
    0,
  ),
  makeFreeRule(
    49,
    "nano-banana-pro",
    "Nano Banana Pro (Gemini 3 Pro Image)",
    "multimodal",
    0,
    0,
    0,
  ),
  makeFreeRule(
    50,
    "nano-banana-2",
    "Nano Banana 2 (Gemini 3.1 Flash Image)",
    "multimodal",
    0,
    0,
    0,
  ),
  makeFreeRule(
    51,
    "nano-banana",
    "Nano Banana (Gemini 2.5 Flash Preview Image)",
    "multimodal",
    0,
    0,
    0,
  ),
  makeFreeRule(52, "gemini-embedding-1", "Gemini Embedding 1", "other", 100, 30_000, 1_000),
  makeFreeRule(53, "gemini-embedding-2", "Gemini Embedding 2", "other", 100, 30_000, 1_000),
  // Tools / grounding quotas (0 / 0 on maps, 1.5K on legacy search grounding)
  makeFreeRule(
    101,
    "tool:maps:gemini-helium",
    "Gemini Helium",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    102,
    "tool:maps:gemini-transcribe-1",
    "Gemini Transcribe 1",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    103,
    "tool:maps:gemini-4-neon",
    "Gemini 4 Neon",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    104,
    "tool:maps:gemini-4-hydrogen",
    "Gemini 4 Hydrogen",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    105,
    "tool:maps:gemini-4-carbon",
    "Gemini 4 Carbon",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    106,
    "tool:maps:gemini-3.8-flash",
    "Gemini 3.8 Flash",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    107,
    "tool:maps:gemini-3.5-transcribe",
    "Gemini 3.5 Transcribe",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    108,
    "tool:maps:gemini-robotics-er-2-preview",
    "Gemini Robotics ER 2 Preview",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    109,
    "tool:maps:gemini-3.5-flash-lite",
    "Gemini 3.5 Flash Lite",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    110,
    "tool:maps:gemini-3.6-flash",
    "Gemini 3.6 Flash",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    111,
    "tool:maps:gemini-3.1-flash-lite",
    "Gemini 3.1 Flash Lite",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    112,
    "tool:maps:deep-research-pro-preview",
    "Deep Research Pro Preview",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    113,
    "tool:maps:gemini-3.1-flash-tts",
    "Gemini 3.1 Flash TTS",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    114,
    "tool:maps:gemini-3.1-pro",
    "Gemini 3.1 Pro",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    115,
    "tool:maps:gemini-3-flash",
    "Gemini 3 Flash",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    116,
    "tool:maps:gemini-2-flash",
    "Gemini 2 Flash",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    117,
    "tool:maps:computer-use-preview",
    "Computer Use Preview",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    118,
    "tool:maps:gemini-2.5-flash-lite",
    "Gemini 2.5 Flash Lite",
    "maps_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(
    121,
    "tool:search:gemini-3-and-newer",
    "Gemini 3 and newer",
    "search_grounding",
    null,
    null,
    0,
    true,
  ),
  makeFreeRule(122, "tool:search:default", "Default", "search_grounding", null, null, 1_500, true),
  makeFreeRule(
    123,
    "tool:search:gemini-2",
    "Gemini 2",
    "search_grounding",
    null,
    null,
    1_500,
    true,
  ),
  makeFreeRule(
    124,
    "tool:search:gemini-2.5",
    "Gemini 2.5",
    "search_grounding",
    null,
    null,
    1_500,
    true,
  ),
];

/** Official Google AI Studio Paid-tier token prices (USD per 1M tokens; intro rates active through Dec 31, 2026). */
const GOOGLE_PAID_PRICING_USD_PER_MILLION: Readonly<
  Record<string, readonly [input: number | null, output: number | null]>
> = {
  "gemini-3.5-flash-lite": [0.3, 2.5],
  "gemini-3.1-flash-lite": [0.25, 1.5],
  "gemini-helium": [1.5, 7.5],
  "gemini-4-hydrogen": [1.5, 7.5],
  "gemini-4-neon": [3.0, 15.0],
  "gemini-4-carbon": [4.0, 20.0],
  "gemini-3.8-flash": [0.75, 3.75],
  "gemini-3.6-flash": [0.75, 3.75],
  "gemini-3-flash": [0.5, 3.0],
  "gemini-3.1-pro": [2.0, 12.0],
  "gemini-2.5-flash-lite": [0.1, 0.4],
  "gemma-4-26b": [0, 0],
  "gemma-4-31b": [0, 0],
  "gemini-robotics-er-2-preview": [1.0, 5.0],
  "gemini-decision-2": [0.1, 0],
  "gemini-decision-1": [0.1, 0],
  "gemini-live-1": [0.75, 4.5],
  "gemini-transcribe-1": [1.25, 7.5],
  "gemini-3.8-flash-lite-tts": [0.5, 9.0],
  "gemini-3.8-flash-tts": [0.5, 9.0],
  "gemini-3.1-flash-tts": [0.5, 9.0],
  "gemini-embedding-1": [0.15, 0],
  "gemini-embedding-2": [0.2, 0],
};

export const DEFAULT_GEMINI_PAID_QUOTA_RULES: ReadonlyArray<ApiQuotaLimitRule> =
  DEFAULT_GEMINI_FREE_QUOTA_RULES.filter((rule) => !rule.isToolLimit).map((rule) => {
    const prices = GOOGLE_PAID_PRICING_USD_PER_MILLION[rule.modelKey];
    return {
      tier: "paid" as const,
      provider: "google",
      modelKey: rule.modelKey,
      displayName: rule.displayName,
      category: rule.category,
      rpmLimit: null,
      tpmLimit: null,
      rpdLimit: null,
      isToolLimit: false,
      inputPricePerMillionUsd: prices ? prices[0] : null,
      outputPricePerMillionUsd: prices ? prices[1] : null,
      sortOrder: rule.sortOrder,
    };
  });

/** Normalizes provider-prefixed/variant model IDs (e.g. `google/gemini-4-hydrogen-tiered-high`) to a canonical quota key. */
export function normalizeApiQuotaModelKey(rawModel: string): string {
  const withoutProvider = rawModel
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9_-]+\//, "");
  let normalized = withoutProvider;
  for (;;) {
    const stripped = normalized.replace(/-(low|medium|high|xhigh|max|ultra|tiered|extra-low)$/, "");
    if (stripped === normalized) break;
    normalized = stripped;
  }
  if (normalized === "gemini-3-flash-preview") return "gemini-3-flash";
  if (
    normalized === "gemini-3.1-pro-preview" ||
    normalized === "gemini-3.1-pro-preview-customtools"
  ) {
    return "gemini-3.1-pro";
  }
  if (normalized === "gemma-4-26b-a4b-it") return "gemma-4-26b";
  if (normalized === "gemma-4-31b-it") return "gemma-4-31b";
  if (normalized === "gemini-pro-agent") return "gemini-3.1-pro";
  return normalized;
}
