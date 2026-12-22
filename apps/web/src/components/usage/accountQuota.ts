import type {
  ProviderDriverKind,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  planUsageWindows,
  remainingPercent,
  sortUsageWindows,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";

export type AccountQuotaTone = "error" | "warning" | "normal";

export interface AccountQuotaWindowSummary {
  readonly window: ServerProviderUsageWindow;
  readonly remainingPercent: number;
  readonly displayedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceDisplayedPercent: number | null;
  readonly tone: AccountQuotaTone;
}

export type AccountQuotaStatus =
  | {
      readonly kind: "windows";
      readonly checkedAt: string;
      readonly windows: ReadonlyArray<AccountQuotaWindowSummary>;
      readonly minRemainingPercent: number;
      readonly displayedBarPercent: number;
      readonly tone: AccountQuotaTone;
    }
  | {
      readonly kind: "needsUsageAccess";
      readonly checkedAt: string;
    }
  | {
      readonly kind: "unavailable";
      readonly checkedAt: string;
      readonly reason: "unsupported" | "probeFailed";
      readonly message?: string | undefined;
      readonly externalUsage?: { readonly label: string; readonly url: string } | undefined;
    }
  | {
      readonly kind: "empty";
      readonly checkedAt: string;
      readonly externalUsage?: { readonly label: string; readonly url: string } | undefined;
    };

function quotaTone(remaining: number, pace: LimitPace | null): AccountQuotaTone {
  if (remaining <= 10) return "error";
  if (remaining <= 20 || pace === "ahead") return "warning";
  return "normal";
}

function worstTone(tones: ReadonlyArray<AccountQuotaTone>): AccountQuotaTone {
  if (tones.includes("error")) return "error";
  if (tones.includes("warning")) return "warning";
  return "normal";
}

export function summarizeAccountQuota(
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined,
  now: number,
  showUsed: boolean,
): AccountQuotaStatus | null {
  const limits = provider?.usageLimits;
  if (!limits) return null;
  if (limits.needsUsageAccess) {
    return { kind: "needsUsageAccess", checkedAt: limits.checkedAt };
  }
  if (limits.unavailable) {
    return {
      kind: "unavailable",
      checkedAt: limits.checkedAt,
      reason: limits.unavailable.reason,
      ...(limits.unavailable.message !== undefined ? { message: limits.unavailable.message } : {}),
      ...(limits.externalUsage !== undefined ? { externalUsage: limits.externalUsage } : {}),
    };
  }
  const ordered = sortUsageWindows(
    provider.driver as ProviderDriverKind,
    planUsageWindows(provider.driver, limits.windows),
  );
  if (ordered.length === 0) {
    return {
      kind: "empty",
      checkedAt: limits.checkedAt,
      ...(limits.externalUsage !== undefined ? { externalUsage: limits.externalUsage } : {}),
    };
  }
  const windows: AccountQuotaWindowSummary[] = ordered.map((window) => {
    const remaining = remainingPercent(window);
    const pace = paceOf(window, now);
    const timeLeft = paceRemainingPercent(window, now);
    return {
      window,
      remainingPercent: remaining,
      displayedPercent: usageLimitDisplayPercent(remaining, showUsed),
      pace,
      paceDisplayedPercent: timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
      tone: quotaTone(remaining, pace),
    };
  });
  const minRemainingPercent = Math.min(...windows.map((entry) => entry.remainingPercent));
  return {
    kind: "windows",
    checkedAt: limits.checkedAt,
    windows,
    minRemainingPercent,
    displayedBarPercent: usageLimitDisplayPercent(minRemainingPercent, showUsed),
    tone: worstTone(windows.map((entry) => entry.tone)),
  };
}

export type QuotaWindowFamily = "gemini" | "thirdParty" | "default";

export function quotaWindowFamily(
  driver: ProviderDriverKind | string,
  windowId: string,
): QuotaWindowFamily {
  if (driver === "antigravity") {
    if (windowId.startsWith("gemini-")) return "gemini";
    if (windowId.startsWith("3p-")) return "thirdParty";
  }
  return "default";
}

/** Windows shown beneath an account in the widened Model Picker sidebar (5h session priority). */
export function selectSidebarQuotaWindows(
  status: Extract<AccountQuotaStatus, { kind: "windows" }>,
): ReadonlyArray<AccountQuotaWindowSummary> {
  const sessionWindows = status.windows.filter((entry) => entry.window.kind === "session");
  if (sessionWindows.length > 0) return sessionWindows;
  return status.windows.slice(0, 1);
}

/** Windows shown beside account details in Settings (5h session + primary weekly windows). */
export function selectSummaryQuotaWindows(
  driver: ProviderDriverKind | string,
  status: Extract<AccountQuotaStatus, { kind: "windows" }>,
): ReadonlyArray<AccountQuotaWindowSummary> {
  const primary = status.windows.filter((entry) => {
    if (entry.window.kind === "session") return true;
    if (entry.window.kind === "weekly") {
      return driver !== "claudeAgent" || !entry.window.id.startsWith("seven_day_");
    }
    return false;
  });
  return primary.length > 0 ? primary : status.windows.slice(0, 2);
}
