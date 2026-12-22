import {
  DEFAULT_GEMINI_FREE_QUOTA_RULES,
  normalizeApiQuotaModelKey,
  type ApiQuotaLimitRule,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";

const API_KEY_AUTH_TYPES = new Set(["gemini-api-key", "agent-platform", "api-key", "apiKey"]);
const API_KEY_ENV_PATTERN = /(API_KEY|APIKEY|TOKEN)$/i;
const FREE_NAME_OR_SLUG_PATTERN = /(?:^|[\s/_\-.:])free(?:$|[\s/_\-.:])/i;

const FREE_QUOTA_BY_MODEL_KEY = new Map(
  DEFAULT_GEMINI_FREE_QUOTA_RULES.filter((rule) => !rule.isToolLimit).map(
    (rule) => [rule.modelKey, rule] as const,
  ),
);

export function isApiQuotaAccount(
  provider: ServerProvider | undefined,
  instanceConfig: ProviderInstanceConfig | undefined,
): boolean {
  if (provider?.auth.type !== undefined && API_KEY_AUTH_TYPES.has(provider.auth.type)) {
    return true;
  }
  const rawConfig = instanceConfig?.config;
  if (
    typeof rawConfig === "object" &&
    rawConfig !== null &&
    "authMethod" in rawConfig &&
    typeof rawConfig.authMethod === "string" &&
    API_KEY_AUTH_TYPES.has(rawConfig.authMethod)
  ) {
    return true;
  }
  if (
    Array.isArray(instanceConfig?.environment) &&
    instanceConfig.environment.some((entry) => API_KEY_ENV_PATTERN.test(entry.name))
  ) {
    return true;
  }
  return false;
}

export function isFreeApiModel(
  model: Pick<ServerProviderModel, "slug" | "name">,
  customFreeRules?: ReadonlyArray<ApiQuotaLimitRule>,
): boolean {
  if (FREE_NAME_OR_SLUG_PATTERN.test(model.slug) || FREE_NAME_OR_SLUG_PATTERN.test(model.name)) {
    return true;
  }
  const normalized = normalizeApiQuotaModelKey(model.slug);
  if (normalized === "gemini-flash-latest" || normalized === "gemini-flash-lite-latest") {
    return true;
  }
  if (normalized === "gemini-pro-latest") {
    return false;
  }
  const rule = customFreeRules
    ? customFreeRules.find(
        (candidate) =>
          candidate.tier === "free" && !candidate.isToolLimit && candidate.modelKey === normalized,
      )
    : FREE_QUOTA_BY_MODEL_KEY.get(normalized);
  if (!rule) return false;
  return rule.rpmLimit !== 0 && rule.tpmLimit !== 0 && rule.rpdLimit !== 0;
}

export function computeFreeApiHiddenModels(
  models: ReadonlyArray<ServerProviderModel>,
  customFreeRules?: ReadonlyArray<ApiQuotaLimitRule>,
): ReadonlyArray<string> {
  return models
    .filter((model) => !model.isCustom && !isFreeApiModel(model, customFreeRules))
    .map((model) => model.slug);
}

const FREE_API_AUTO_HIDDEN_PREFIX = "t3:free-api-auto-hidden:";

export function readFreeApiAutoHiddenModels(
  environmentId: string,
  instanceId: string,
): ReadonlyArray<string> {
  try {
    const raw = window.localStorage.getItem(
      `${FREE_API_AUTO_HIDDEN_PREFIX}${environmentId}:${instanceId}`,
    );
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function writeFreeApiAutoHiddenModels(
  environmentId: string,
  instanceId: string,
  slugs: ReadonlyArray<string>,
): void {
  try {
    const key = `${FREE_API_AUTO_HIDDEN_PREFIX}${environmentId}:${instanceId}`;
    if (slugs.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify([...new Set(slugs)]));
    }
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}
