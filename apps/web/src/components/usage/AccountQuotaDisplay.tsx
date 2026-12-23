import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  withProviderUsageAccess,
} from "@t3tools/contracts";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatResetsIn, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { ResetCredits, barColor } from "./UsageLimits";
import {
  type AccountQuotaStatus,
  type AccountQuotaTone,
  type AccountQuotaWindowSummary,
  quotaWindowFamily,
  selectSidebarQuotaWindows,
  selectSummaryQuotaWindows,
  summarizeAccountQuota,
} from "./accountQuota";

export function useAccountQuotaNow(): number {
  const nowMinute = useNowMinute();
  return Date.parse(`${nowMinute}:00Z`);
}

export function useAccountQuotaStatus(
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined,
): {
  readonly status: AccountQuotaStatus | null;
  readonly now: number;
  readonly showUsed: boolean;
} {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const now = useAccountQuotaNow();
  return {
    status: summarizeAccountQuota(provider, now, showUsed),
    now,
    showUsed,
  };
}

export function useRefreshInstanceUsageLimits(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canRefresh = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const refreshingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async (instanceId: ProviderInstanceId) => {
    if (environmentId === null || !canRefresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    const result = await refreshProviders({
      environmentId,
      input: { instanceId, limitsOnly: true, fresh: true },
    });
    refreshingRef.current = false;
    setRefreshing(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: cause instanceof Error ? cause.message : gt`Could not refresh quota`,
      });
    }
  };

  return { canRefresh: environmentId !== null && canRefresh, refreshing, refresh };
}

export function useAllowProviderUsageAccess(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
  });
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);

  const allow = async (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    if (environmentId === null || !canManage || savingRef.current) return;
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) {
      toastManager.add({ type: "error", title: gt`Could not save usage access` });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const result = await mutateProviderInstance({
      environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: withProviderUsageAccess(
            config.settings.providerInstances[instanceId],
            driver,
            "allowed",
          ),
        },
      },
    });
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save usage access`,
        ...(cause instanceof Error ? { description: cause.message } : {}),
      });
    }
  };

  return { canManage: environmentId !== null && canManage, saving, allow };
}

function toneFillClassName(tone: AccountQuotaTone): string | undefined {
  if (tone === "error") return "bg-error";
  if (tone === "warning") return "bg-warning";
  return undefined;
}

function toneTextClassName(tone: AccountQuotaTone): string {
  if (tone === "error") return "text-error-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return "text-foreground";
}

function formatCompactWindowLabel(
  driver: ProviderDriverKind | string,
  window: ServerProviderUsageWindow,
  hasThirdParty: boolean,
  gt: ReturnType<typeof useGT>,
): string {
  const family = quotaWindowFamily(driver, window.id);
  if (family === "gemini") {
    if (window.kind === "session") {
      return hasThirdParty ? gt`Gemini 5h` : gt`5h`;
    }
    if (window.kind === "weekly") {
      return hasThirdParty ? gt`Gemini · Weekly` : gt`Weekly`;
    }
  }
  if (family === "thirdParty") {
    if (window.kind === "session") return gt`C/GPT 5h`;
    if (window.kind === "weekly") return gt`C/GPT · Weekly`;
  }
  if (window.kind === "session") return gt`5h`;
  if (window.kind === "weekly") {
    if (driver === "claudeAgent" && window.id.startsWith("seven_day_")) {
      return window.label;
    }
    return gt`Weekly`;
  }
  return window.label;
}

function CompactQuotaWindowTile({
  driver,
  hasThirdParty,
  entry,
  color,
  now,
  showUsed,
  interactiveTooltip,
  onTileClick,
}: {
  readonly driver: ProviderDriverKind;
  readonly hasThirdParty: boolean;
  readonly entry: AccountQuotaWindowSummary;
  readonly color: string;
  readonly now: number;
  readonly showUsed: boolean;
  readonly interactiveTooltip: boolean;
  readonly onTileClick?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const resetsIn = formatResetsIn(entry.window, now, m, "refill");
  const resetsInFull = formatResetsIn(entry.window, now, m, "full");
  const resetsAt = entry.window.resetsAt
    ? formatUpcomingTimestamp(entry.window.resetsAt, timestampFormat, now, undefined, m)
    : null;
  const fillClass = toneFillClassName(entry.tone);
  const fillWidth = entry.displayedPercent > 0 ? `max(${entry.displayedPercent}%, 4px)` : "0%";
  const label = formatCompactWindowLabel(driver, entry.window, hasThirdParty, gt);
  const valueText = showUsed
    ? gt`${{ used: entry.displayedPercent }}% used`
    : gt`${{ remaining: entry.remainingPercent }}% left`;

  const body = (
    <>
      <div className="flex min-w-0 items-baseline justify-between gap-2 text-2xs leading-none">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className={cn("shrink-0 font-medium tabular-nums", toneTextClassName(entry.tone))}>
          {entry.displayedPercent}%
        </span>
      </div>
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
        {entry.displayedPercent > 0 ? (
          <div
            className={cn("absolute inset-y-0 start-0 rounded-full", fillClass)}
            style={fillClass ? { width: fillWidth } : { width: fillWidth, backgroundColor: color }}
          />
        ) : null}
        {entry.paceDisplayedPercent !== null ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 ltr:-translate-x-1/2 rtl:translate-x-1/2 bg-foreground/65"
            style={{
              insetInlineStart: `clamp(1px, ${entry.paceDisplayedPercent}%, calc(100% - 1px))`,
            }}
          />
        ) : null}
      </div>
      {resetsIn ? (
        <span className="block w-full truncate text-right text-3xs leading-none text-muted-foreground tabular-nums">
          {resetsIn}
        </span>
      ) : null}
    </>
  );

  const tile = onTileClick ? (
    <button
      type="button"
      tabIndex={-1}
      onClick={onTileClick}
      className="pointer-events-auto relative z-10 flex w-full min-w-0 cursor-pointer flex-col gap-1 text-left"
    >
      {body}
    </button>
  ) : (
    <div
      tabIndex={interactiveTooltip ? 0 : undefined}
      className="flex min-w-0 flex-col gap-1 rounded outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {body}
    </div>
  );

  if (!interactiveTooltip) return tile;

  return (
    <SharedTooltipTrigger
      render={tile}
      label={
        <div className="flex flex-col gap-0.5">
          <span>
            {entry.window.label}: {valueText}
          </span>
          {resetsAt ? (
            <span className="text-muted-foreground">
              {resetsInFull
                ? gt`Resets ${{ resetsAt }} · ${{ resetsIn: resetsInFull }}`
                : gt`Resets ${{ resetsAt }}`}
            </span>
          ) : null}
        </div>
      }
    />
  );
}

export function CompactQuotaGrid({
  driver,
  accentColor,
  status,
  windowsOverride,
  now,
  showUsed,
  interactiveTooltips = true,
  onTileClick,
  className,
}: {
  readonly driver: ProviderDriverKind;
  readonly accentColor?: string | undefined;
  readonly status: Extract<AccountQuotaStatus, { kind: "windows" }>;
  readonly windowsOverride?: ReadonlyArray<AccountQuotaWindowSummary> | undefined;
  readonly now: number;
  readonly showUsed: boolean;
  readonly interactiveTooltips?: boolean;
  readonly onTileClick?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const windows = windowsOverride ?? status.windows;
  const color = normalizeProviderAccentColor(accentColor) ?? barColor(driver);
  const hasThirdParty = windows.some(
    (entry) => quotaWindowFamily(driver, entry.window.id) === "thirdParty",
  );
  return (
    <div className={cn("@container/quota min-w-0", className)}>
      <div
        className={cn(
          "grid gap-x-3 gap-y-1.5",
          windows.length > 1 ? "grid-cols-1 @min-[14rem]/quota:grid-cols-2" : "grid-cols-1",
        )}
      >
        {windows.map((entry) => (
          <CompactQuotaWindowTile
            key={entry.window.id}
            driver={driver}
            hasThirdParty={hasThirdParty}
            entry={entry}
            color={color}
            now={now}
            showUsed={showUsed}
            interactiveTooltip={interactiveTooltips}
            onTileClick={onTileClick}
          />
        ))}
      </div>
    </div>
  );
}

export function SidebarSessionQuota({
  provider,
  accentColor,
  status: statusOverride,
}: {
  readonly provider: ServerProvider;
  readonly accentColor?: string | undefined;
  readonly status?: AccountQuotaStatus | null;
}) {
  const gt = useGT();
  const hookResult = useAccountQuotaStatus(statusOverride === undefined ? provider : undefined);
  const status = statusOverride === undefined ? hookResult.status : statusOverride;
  if (!provider.enabled || !provider.installed || provider.availability === "unavailable") {
    return null;
  }
  if (!status) return null;

  if (status.kind === "needsUsageAccess") {
    if (provider.auth.status === "unauthenticated") return null;
    return (
      <span className="truncate text-3xs leading-tight text-muted-foreground/80">
        <T>Allow usage access</T>
      </span>
    );
  }
  if (status.kind === "unavailable") {
    if (status.reason !== "probeFailed" || provider.auth.status === "unauthenticated") return null;
    return (
      <span className="truncate text-3xs leading-tight text-muted-foreground/75">
        <T>Quota unavailable</T>
      </span>
    );
  }
  if (status.kind !== "windows") return null;

  const sessionWindows = selectSidebarQuotaWindows(status);
  const color = normalizeProviderAccentColor(accentColor) ?? barColor(provider.driver);

  if (sessionWindows.length === 1) {
    const entry = sessionWindows[0]!;
    const fillClass = toneFillClassName(entry.tone);
    const width = entry.displayedPercent > 0 ? `max(${entry.displayedPercent}%, 4px)` : "0%";
    const label = entry.window.kind === "session" ? gt`5h` : entry.window.label;
    return (
      <div className="flex w-full min-w-0 items-center gap-1.5">
        <span className="shrink-0 truncate text-3xs leading-none text-muted-foreground">
          {label}
        </span>
        <div className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-foreground/15">
          {entry.displayedPercent > 0 ? (
            <div
              className={cn("absolute inset-y-0 start-0 rounded-full", fillClass)}
              style={fillClass ? { width } : { width, backgroundColor: color }}
            />
          ) : null}
        </div>
        <span
          className={cn(
            "shrink-0 text-3xs leading-none font-medium tabular-nums",
            toneTextClassName(entry.tone),
          )}
        >
          {entry.displayedPercent}%
        </span>
      </div>
    );
  }

  return (
    <div className="grid w-full min-w-0 grid-cols-2 gap-1.5">
      {sessionWindows.slice(0, 2).map((entry) => {
        const family = quotaWindowFamily(provider.driver, entry.window.id);
        const shortLabel =
          family === "gemini" ? gt`Gem 5h` : family === "thirdParty" ? gt`C/G 5h` : gt`5h`;
        const fillClass = toneFillClassName(entry.tone);
        const width = entry.displayedPercent > 0 ? `max(${entry.displayedPercent}%, 4px)` : "0%";
        return (
          <div key={entry.window.id} className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-baseline justify-between gap-1 text-3xs leading-none">
              <span className="truncate text-muted-foreground">{shortLabel}</span>
              <span
                className={cn("shrink-0 font-medium tabular-nums", toneTextClassName(entry.tone))}
              >
                {entry.displayedPercent}%
              </span>
            </div>
            <div className="relative h-1 w-full overflow-hidden rounded-full bg-foreground/15">
              {entry.displayedPercent > 0 ? (
                <div
                  className={cn("absolute inset-y-0 start-0 rounded-full", fillClass)}
                  style={fillClass ? { width } : { width, backgroundColor: color }}
                />
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ModelPickerAccountQuotaHeader({
  environmentId,
  entry,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly entry: ProviderInstanceEntry;
}) {
  const gt = useGT();
  const m = useMessages();
  const provider = entry.snapshot;
  const { status, now, showUsed } = useAccountQuotaStatus(provider);
  const { canRefresh, refreshing, refresh } = useRefreshInstanceUsageLimits(environmentId);
  const { canManage, saving, allow } = useAllowProviderUsageAccess(environmentId);

  if (!provider.enabled || !provider.installed || provider.availability === "unavailable") {
    return null;
  }
  if (!status || status.kind === "empty") return null;
  if (status.kind === "unavailable" && status.reason === "unsupported") return null;
  if (status.kind === "needsUsageAccess" && provider.auth.status === "unauthenticated") return null;
  if (
    status.kind === "unavailable" &&
    status.reason === "probeFailed" &&
    provider.auth.status === "unauthenticated"
  ) {
    return null;
  }

  const limits = provider.usageLimits;
  const notice = limits ? limitsNotice(limits, m) : null;
  const canManualRefresh =
    environmentId !== null &&
    canRefresh &&
    provider.auth.status !== "unauthenticated" &&
    status.kind !== "needsUsageAccess";
  const email = provider.auth.email?.trim();

  return (
    <div
      data-model-picker-account-quota={entry.instanceId}
      className="flex shrink-0 flex-col gap-1.5 border-b border-border/70 bg-background/35 px-3 py-2"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{entry.displayName}</span>
          {email && email !== entry.displayName ? (
            <span className="truncate text-2xs text-muted-foreground">{email}</span>
          ) : null}
        </div>
        {canManualRefresh ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            disabled={refreshing}
            aria-busy={refreshing}
            aria-label={gt`Refresh quota`}
            onClick={() => void refresh(entry.instanceId)}
          >
            <RefreshIcon size="sm" refreshing={refreshing} />
          </Button>
        ) : null}
      </div>

      {status.kind === "windows" ? (
        <CompactQuotaGrid
          driver={entry.driverKind}
          accentColor={entry.accentColor}
          status={status}
          now={now}
          showUsed={showUsed}
        />
      ) : status.kind === "needsUsageAccess" ? (
        <div className="flex min-w-0 items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate">{notice}</span>
          {canManage ? (
            <Button
              type="button"
              size="micro"
              variant="outline"
              disabled={saving}
              onClick={() => void allow(entry.instanceId, entry.driverKind)}
            >
              <T>Allow</T>
            </Button>
          ) : null}
        </div>
      ) : notice ? (
        <p className="text-2xs leading-snug text-muted-foreground">{notice}</p>
      ) : null}
    </div>
  );
}

export function shouldShowProviderListQuota(
  enabled: boolean,
  provider: ServerProvider | undefined,
): provider is ServerProvider {
  if (
    !enabled ||
    !provider ||
    !provider.installed ||
    provider.availability === "unavailable" ||
    provider.auth.status === "unauthenticated"
  ) {
    return false;
  }
  const limits = provider.usageLimits;
  if (!limits) return false;
  if (limits.needsUsageAccess) return true;
  if (limits.unavailable) return limits.unavailable.reason === "probeFailed";
  return limits.windows.length > 0;
}

export function ProviderListQuotaSummary({
  instanceId,
  driver,
  provider,
  accentColor,
  enabled,
  readOnly,
  onSelect,
  onAllowUsageAccess,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind | string;
  readonly provider: ServerProvider | undefined;
  readonly accentColor?: string | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly onSelect?: (() => void) | undefined;
  readonly onAllowUsageAccess: () => void;
}) {
  const { status, now, showUsed } = useAccountQuotaStatus(provider);

  if (!shouldShowProviderListQuota(enabled, provider)) return null;
  if (!status || status.kind === "empty") return null;
  if (status.kind === "unavailable" && status.reason === "unsupported") return null;

  if (status.kind === "windows") {
    const summaryWindows = selectSummaryQuotaWindows(driver, status);
    return (
      <div
        data-provider-list-quota={instanceId}
        className="w-full min-w-0 shrink-0 @min-[28rem]/provider-row:w-64 @min-[36rem]/provider-row:w-68"
      >
        <CompactQuotaGrid
          driver={provider.driver}
          accentColor={accentColor}
          status={status}
          windowsOverride={summaryWindows}
          now={now}
          showUsed={showUsed}
          onTileClick={onSelect}
        />
      </div>
    );
  }

  if (status.kind === "needsUsageAccess") {
    return (
      <div
        data-provider-list-quota={instanceId}
        className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground @min-[28rem]/provider-row:justify-center"
      >
        <span className="truncate">
          <T>Allow usage access</T>
        </span>
        {!readOnly ? (
          <Button
            type="button"
            size="micro"
            variant="outline"
            className="pointer-events-auto relative z-10 shrink-0"
            onClick={onAllowUsageAccess}
          >
            <T>Allow</T>
          </Button>
        ) : null}
      </div>
    );
  }

  if (status.kind === "unavailable" && status.reason === "probeFailed") {
    return (
      <div
        data-provider-list-quota={instanceId}
        className="min-w-0 shrink-0 text-xs text-muted-foreground/80 @min-[28rem]/provider-row:text-center"
      >
        <span className="truncate">
          <T>Quota unavailable</T>
        </span>
      </div>
    );
  }

  return null;
}

export function AccountQuotaBarIndicator({
  driver,
  accentColor,
  status,
}: {
  readonly driver: ProviderDriverKind;
  readonly accentColor?: string | undefined;
  readonly status: Extract<AccountQuotaStatus, { kind: "windows" }>;
}) {
  const color = normalizeProviderAccentColor(accentColor) ?? barColor(driver);
  const fillClass = toneFillClassName(status.tone);
  const width = status.displayedBarPercent > 0 ? `max(${status.displayedBarPercent}%, 12%)` : "0%";
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-x-1.5 bottom-0.5 h-[2.5px] overflow-hidden rounded-full bg-foreground/15"
    >
      {status.displayedBarPercent > 0 ? (
        <span
          className={cn("absolute inset-y-0 start-0 rounded-full", fillClass)}
          style={fillClass ? { width } : { width, backgroundColor: color }}
        />
      ) : null}
    </span>
  );
}

export function ProviderEditorQuotaContent({
  environmentId,
  instanceId,
  provider,
  accentColor,
  readOnly,
  onAllowUsageAccess,
}: {
  readonly environmentId: EnvironmentId | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly accentColor?: string | undefined;
  readonly readOnly: boolean;
  readonly onAllowUsageAccess: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { status, now, showUsed } = useAccountQuotaStatus(provider);
  const limits = provider?.usageLimits;
  const checkedAtRelative = useRelativeTimeState(limits?.checkedAt ?? null);
  const { canRefresh, refreshing, refresh } = useRefreshInstanceUsageLimits(environmentId ?? null);

  if (!provider) return null;

  const notice = limits ? limitsNotice(limits, m) : null;
  const canManualRefresh =
    environmentId !== undefined &&
    canRefresh &&
    provider.enabled &&
    provider.auth.status !== "unauthenticated" &&
    !limits?.needsUsageAccess &&
    limits?.unavailable?.reason !== "unsupported";

  return (
    <div className="flex flex-col gap-2.5 pt-1">
      {status?.kind === "windows" ? (
        <CompactQuotaGrid
          driver={provider.driver}
          accentColor={accentColor}
          status={status}
          now={now}
          showUsed={showUsed}
        />
      ) : limits?.needsUsageAccess ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{notice}</span>
          {!readOnly ? (
            <Button size="xs" variant="outline" onClick={onAllowUsageAccess}>
              <T>Allow usage access</T>
            </Button>
          ) : null}
        </div>
      ) : notice ? (
        <p className="text-xs text-muted-foreground">{notice}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>No quota data reported yet.</T>
        </p>
      )}

      {limits?.externalUsage ? (
        <Button
          size="xs"
          variant="link"
          className="self-start"
          onClick={() => void ensureLocalApi().shell.openExternal(limits.externalUsage!.url)}
        >
          <T>Manage usage</T>
          <ExternalLinkIcon aria-hidden />
        </Button>
      ) : null}

      {environmentId !== undefined && limits?.resetCredits ? (
        <ResetCredits
          environmentId={environmentId}
          input={{ instanceId }}
          credits={limits.resetCredits}
          now={now}
        />
      ) : null}

      {checkedAtRelative.status !== "missing" || canManualRefresh ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {checkedAtRelative.status !== "missing" && checkedAtRelative.status !== "invalid" ? (
            <span>
              {checkedAtRelative.suffix
                ? gt`Checked ${{ time: checkedAtRelative.value }} ago`
                : gt`Checked ${{ time: checkedAtRelative.value }}`}
            </span>
          ) : null}
          {canManualRefresh ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={refreshing}
              aria-busy={refreshing}
              aria-label={gt`Refresh quota`}
              onClick={() => void refresh(instanceId)}
            >
              <RefreshIcon size="sm" refreshing={refreshing} />
              <span>{refreshing ? gt`Refreshing` : gt`Refresh`}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function compactQuotaWindowLabel(
  driver: string,
  windowId: string,
  kind: string,
  gt: ReturnType<typeof useGT>,
): string {
  if (driver === "antigravity") {
    if (windowId === "gemini-5h") return gt`Gem 5h`;
    if (windowId === "gemini-weekly") return gt`Gem W`;
    if (windowId === "3p-5h") return gt`3P 5h`;
    if (windowId === "3p-weekly") return gt`3P W`;
  }
  return kind === "session" ? gt`5h` : kind === "weekly" ? gt`W` : windowId;
}

export function AccountCompactQuotaBar({
  provider,
  activeModel,
  className,
  interactiveTooltips = true,
  dataComposerQuotaBar,
}: {
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined;
  activeModel?: string | undefined;
  className?: string | undefined;
  interactiveTooltips?: boolean | undefined;
  dataComposerQuotaBar?: boolean | undefined;
}) {
  const gt = useGT();
  const { status } = useAccountQuotaStatus(provider);
  if (!provider || !status || status.kind !== "windows") return null;
  const allPrimary = selectSummaryQuotaWindows(provider.driver, status);
  const prefersThirdParty =
    provider.driver === "antigravity" && activeModel !== undefined && !/gemini/i.test(activeModel);
  const prioritized =
    provider.driver === "antigravity"
      ? [
          ...allPrimary.filter(
            (entry) =>
              quotaWindowFamily(provider.driver, entry.window.id) ===
              (prefersThirdParty ? "thirdParty" : "gemini"),
          ),
          ...allPrimary.filter(
            (entry) =>
              quotaWindowFamily(provider.driver, entry.window.id) !==
              (prefersThirdParty ? "thirdParty" : "gemini"),
          ),
        ]
      : allPrimary;
  const windows = prioritized.slice(0, 2);
  if (windows.length === 0) return null;
  return (
    <div
      className={cn(
        "flex w-full min-w-0 max-w-56 items-center gap-2 overflow-hidden px-1.5 text-3xs leading-none text-muted-foreground",
        className,
      )}
      {...(dataComposerQuotaBar ? { "data-composer-quota-bar": "true" } : {})}
    >
      {windows.map((entry) => {
        const percent = Math.max(0, Math.min(100, Math.round(entry.displayedPercent)));
        const label = compactQuotaWindowLabel(
          provider.driver,
          entry.window.id,
          entry.window.kind,
          gt,
        );
        const fullLabel = entry.window.label ?? label;
        const fillClassName =
          entry.tone === "error"
            ? "bg-error"
            : entry.tone === "warning"
              ? "bg-warning"
              : "bg-foreground/75";
        const content = (
          <>
            <span className="shrink-0 opacity-75">{label}</span>
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className={cn("block h-full rounded-full transition-[width]", fillClassName)}
                style={{ width: `${percent}%` }}
              />
            </span>
            <span className="shrink-0 tabular-nums">{percent}%</span>
          </>
        );
        if (!interactiveTooltips) {
          return (
            <div
              key={entry.window.id}
              className="flex min-w-0 flex-1 items-center gap-1"
              aria-label={`${fullLabel}: ${percent}%`}
            >
              {content}
            </div>
          );
        }
        return (
          <Tooltip key={entry.window.id}>
            <TooltipTrigger
              render={
                <div
                  className="flex min-w-0 flex-1 items-center gap-1"
                  aria-label={`${fullLabel}: ${percent}%`}
                />
              }
            >
              {content}
            </TooltipTrigger>
            <TooltipPopup side="top">{`${fullLabel}: ${percent}%`}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}
