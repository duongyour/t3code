import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type ApiQuotaCategory,
  type ApiQuotaLimitRule,
  type ApiQuotaSnapshot,
  type ApiQuotaTier,
  type ApiQuotaUsageRow,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { T, useGT, Var } from "gt-react";

import {
  useEnvironmentSettings,
  useUpdateEnvironmentModelPreferences,
} from "../../hooks/useSettings";
import { useEnvironmentProviders } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  computeFreeApiHiddenModels,
  isApiQuotaAccount,
  readFreeApiAutoHiddenModels,
  writeFreeApiAutoHiddenModels,
} from "./apiQuotaHelpers";
import { SettingsPageContainer } from "./settingsLayout";

type SortColumn = "default" | "model" | "provider" | "category" | "rpm" | "tpm" | "rpd";
type SortDirection = "asc" | "desc";

const ALL_ACCOUNTS_VALUE = "__all__";
const ALL_PROVIDERS_VALUE = "__all_providers__";

const KNOWN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  google: "Google AI Studio",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  xai: "xAI",
};

function formatProviderLabel(provider: string): string {
  const key = provider.trim().toLowerCase();
  return KNOWN_PROVIDER_LABELS[key] ?? provider;
}

function formatPricePair(input: number | null, output: number | null): string {
  if (input === null && output === null) return "-";
  const inText = input === null ? "-" : `$${input}`;
  const outText = output === null ? "-" : `$${output}`;
  return `${inText} / ${outText}`;
}

function formatFailureDetail(cause: unknown): string {
  const squashed = squashAtomCommandFailure(
    cause as Parameters<typeof squashAtomCommandFailure>[0],
  );
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message.trim();
  }
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "message" in squashed &&
    typeof squashed.message === "string" &&
    squashed.message.trim().length > 0
  ) {
    return squashed.message.trim();
  }
  return "";
}

const CATEGORY_OPTIONS: ReadonlyArray<ApiQuotaCategory> = [
  "text",
  "live",
  "decisions",
  "multimodal",
  "agents",
  "other",
  "maps_grounding",
  "search_grounding",
];

function isChatOrCodeRule(rule: ApiQuotaLimitRule): boolean {
  if (rule.isToolLimit) return false;
  return (
    rule.category === "text" ||
    rule.modelKey.startsWith("gemma-4-") ||
    rule.modelKey === "antigravity"
  );
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (value === 0) return "0";
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(m >= 10 ? 1 : 2)}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(k >= 100 ? 0 : k >= 10 ? 1 : 2)}K`;
  }
  return String(Math.round(value));
}

function formatUsd(value: number): string {
  if (value <= 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function formatNullableInput(value: number | null): string {
  return value === null ? "" : String(value);
}

function parseNullableNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function ratioForSort(used: number, limit: number | null): number {
  if (limit === 0) return -1;
  if (limit === null) return used > 0 ? 0.0001 + used / 1_000_000 : 0;
  return used / limit;
}

function QuotaMeter({
  used,
  limit,
  notApplicable,
}: {
  used: number;
  limit: number | null;
  notApplicable?: boolean;
}) {
  if (notApplicable && limit === null) {
    return <span className="text-muted-foreground">-</span>;
  }
  const isLocked = limit === 0;
  const isUnlimited = limit === null;
  const pct =
    !isLocked && !isUnlimited && limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const barTone = pct >= 100 ? "bg-destructive" : pct >= 75 ? "bg-warning" : "bg-foreground/75";

  return (
    <div className={cn("flex items-center gap-2.5", isLocked && "opacity-50")}>
      <div className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted">
        {used > 0 && !isLocked ? (
          <div
            className={cn("h-full rounded-full transition-all", barTone)}
            style={{ width: isUnlimited ? "18%" : `${Math.max(pct, 10)}%` }}
          />
        ) : null}
      </div>
      <span className="tabular-nums text-xs text-foreground">
        {formatCompactNumber(used)} / {isUnlimited ? "∞" : formatCompactNumber(limit)}
      </span>
    </div>
  );
}

interface RuleEditorState {
  readonly isNew: boolean;
  readonly provider: string;
  readonly modelKey: string;
  readonly displayName: string;
  readonly category: ApiQuotaCategory;
  readonly rpmLimit: string;
  readonly tpmLimit: string;
  readonly rpdLimit: string;
  readonly isToolLimit: boolean;
  readonly inputPrice: string;
  readonly outputPrice: string;
  readonly sortOrder: number;
  readonly requestsToday: string;
  readonly tokensToday: string;
  readonly originalRequestsToday: string;
  readonly originalTokensToday: string;
  readonly editUsage: boolean;
}

export function ApiQuotaSettingsPanel({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const providersByEnvironment = useEnvironmentProviders();
  const environmentSettings = useEnvironmentSettings(environmentId);
  const updateModelPreferences = useUpdateEnvironmentModelPreferences(environmentId);
  const providerInstances = environmentSettings.providerInstances ?? {};
  const providers: ReadonlyArray<ServerProvider> = providersByEnvironment.get(environmentId) ?? [];

  const getApiQuota = useAtomCommand(serverEnvironment.getApiQuota, { reportFailure: false });
  const updateApiQuotaLimit = useAtomCommand(serverEnvironment.updateApiQuotaLimit, {
    reportFailure: false,
  });
  const updateApiQuotaUsage = useAtomCommand(serverEnvironment.updateApiQuotaUsage, {
    reportFailure: false,
  });

  const [snapshot, setSnapshot] = useState<ApiQuotaSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeTier, setActiveTier] = useState<ApiQuotaTier>("free");
  const [selectedProvider, setSelectedProvider] = useState<string>(ALL_PROVIDERS_VALUE);
  const [selectedAccount, setSelectedAccount] = useState<string>(ALL_ACCOUNTS_VALUE);
  const [searchQuery, setSearchQuery] = useState("");
  const [chatModelsOnly, setChatModelsOnly] = useState(true);
  const [sortColumn, setSortColumn] = useState<SortColumn>("default");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");
  const [showAccounts, setShowAccounts] = useState(false);
  const [editor, setEditor] = useState<RuleEditorState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const categoryLabel = (category: ApiQuotaCategory): string => {
    switch (category) {
      case "text":
        return gt`Text-out models`;
      case "live":
        return gt`Live API`;
      case "decisions":
        return gt`Decisions API`;
      case "multimodal":
        return gt`Multimodal generative`;
      case "agents":
        return gt`Agents`;
      case "other":
        return gt`Other models`;
      case "maps_grounding":
        return gt`Maps grounding`;
      case "search_grounding":
        return gt`Search grounding`;
    }
  };

  const applyRefresh = async () => {
    setLoading(true);
    setErrorMessage(null);
    const result = await getApiQuota({ environmentId, input: {} });
    setLoading(false);
    setNowMs(Date.now());
    if (result._tag === "Success") {
      setSnapshot(result.value);
    } else {
      const detail = formatFailureDetail(result.cause);
      setErrorMessage(
        detail
          ? `${gt`Failed to load API quota data.`} (${detail})`
          : gt`Failed to load API quota data.`,
      );
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial API quota snapshot from the selected environment server
  useEffect(() => {
    let active = true;
    void getApiQuota({ environmentId, input: {} }).then((result) => {
      if (!active) return;
      setLoading(false);
      setNowMs(Date.now());
      if (result._tag === "Success") {
        setSnapshot(result.value);
      } else {
        const detail = formatFailureDetail(result.cause);
        setErrorMessage(
          detail
            ? `${gt`Failed to load API quota data.`} (${detail})`
            : gt`Failed to load API quota data.`,
        );
      }
    });
    return () => {
      active = false;
    };
  }, [environmentId, getApiQuota, gt]);

  const tierByInstance = snapshot?.tierByInstance ?? {};

  const textGenerators = environmentSettings.textGenerators ?? {};
  const providerOptions = [
    ...providers
      .filter((provider) => isApiQuotaAccount(provider, providerInstances[provider.instanceId]))
      .map((provider) => ({
        instanceId: provider.instanceId as string,
        displayName: provider.displayName || (provider.instanceId as string),
        subtitle: provider.driver as string,
      })),
    ...Object.entries(textGenerators).map(([generatorId, config]) => ({
      instanceId: generatorId,
      displayName: config.label || generatorId,
      subtitle: config.kind,
    })),
  ].toSorted((left, right) => {
    const leftAssigned = tierByInstance[left.instanceId] !== undefined ? 0 : 1;
    const rightAssigned = tierByInstance[right.instanceId] !== undefined ? 0 : 1;
    if (leftAssigned !== rightAssigned) return leftAssigned - rightAssigned;
    return left.displayName.localeCompare(right.displayName);
  });

  const providerLabel = (instanceId: string): string => {
    const found = providerOptions.find((option) => option.instanceId === instanceId);
    return found?.displayName || instanceId;
  };

  const selectedTierForAccount =
    selectedAccount === ALL_ACCOUNTS_VALUE ? undefined : tierByInstance[selectedAccount];

  const usageByModel = new Map<string, ApiQuotaUsageRow>();
  if (snapshot) {
    for (const row of snapshot.usage) {
      const rowTier = row.tier ?? tierByInstance[row.instanceId];
      if (rowTier !== activeTier) continue;
      if (selectedAccount !== ALL_ACCOUNTS_VALUE && row.instanceId !== selectedAccount) continue;
      const rowProvider = (row.provider || "google").trim().toLowerCase();
      const mapKey = `${rowProvider}\0${row.modelKey}`;
      const existing = usageByModel.get(mapKey);
      if (!existing) {
        usageByModel.set(mapKey, { ...row });
      } else {
        const nextCooldown =
          existing.cooldownUntilMs !== null && row.cooldownUntilMs !== null
            ? Math.max(existing.cooldownUntilMs, row.cooldownUntilMs)
            : (existing.cooldownUntilMs ?? row.cooldownUntilMs);
        usageByModel.set(mapKey, {
          ...existing,
          requestsToday: existing.requestsToday + row.requestsToday,
          inputTokensToday: existing.inputTokensToday + row.inputTokensToday,
          outputTokensToday: existing.outputTokensToday + row.outputTokensToday,
          tokensToday: existing.tokensToday + row.tokensToday,
          rpmUsed: existing.rpmUsed + row.rpmUsed,
          tpmUsed: existing.tpmUsed + row.tpmUsed,
          cooldownUntilMs: nextCooldown,
        });
      }
    }
  }

  const quotaProviders = (() => {
    const set = new Set<string>(["google"]);
    if (snapshot) {
      for (const rule of snapshot.limits) {
        if (rule.provider) set.add(rule.provider);
      }
    }
    return Array.from(set).toSorted((left, right) =>
      formatProviderLabel(left).localeCompare(formatProviderLabel(right)),
    );
  })();

  const visibleRows = (() => {
    if (!snapshot) return [];
    const query = searchQuery.trim().toLowerCase();
    const filtered = snapshot.limits
      .filter((rule) => rule.tier === activeTier)
      .filter((rule) =>
        selectedProvider === ALL_PROVIDERS_VALUE ? true : rule.provider === selectedProvider,
      )
      .filter((rule) => (chatModelsOnly ? isChatOrCodeRule(rule) : true))
      .filter((rule) => {
        if (query.length === 0) return true;
        return (
          rule.displayName.toLowerCase().includes(query) ||
          rule.modelKey.toLowerCase().includes(query) ||
          rule.provider.toLowerCase().includes(query) ||
          formatProviderLabel(rule.provider).toLowerCase().includes(query) ||
          rule.category.toLowerCase().includes(query)
        );
      });

    const rows = filtered.map((rule) => {
      const usage = usageByModel.get(
        `${rule.provider.trim().toLowerCase() || "google"}\0${rule.modelKey}`,
      );
      const inputTokens = usage?.inputTokensToday ?? 0;
      const outputTokens = usage?.outputTokensToday ?? 0;
      const costUsd =
        (inputTokens * (rule.inputPricePerMillionUsd ?? 0) +
          outputTokens * (rule.outputPricePerMillionUsd ?? 0)) /
        1_000_000;
      return {
        rule,
        requestsToday: usage?.requestsToday ?? 0,
        tokensToday: usage?.tokensToday ?? 0,
        rpmUsed: usage?.rpmUsed ?? 0,
        tpmUsed: usage?.tpmUsed ?? 0,
        cooldownUntilMs: usage?.cooldownUntilMs ?? null,
        costUsd,
      };
    });

    const dir = sortDirection === "asc" ? 1 : -1;
    return rows.toSorted((left, right) => {
      if (sortColumn === "default") {
        return (
          left.rule.sortOrder - right.rule.sortOrder ||
          left.rule.displayName.localeCompare(right.rule.displayName)
        );
      }
      if (sortColumn === "model") {
        return left.rule.displayName.localeCompare(right.rule.displayName) * dir;
      }
      if (sortColumn === "provider") {
        return (
          formatProviderLabel(left.rule.provider).localeCompare(
            formatProviderLabel(right.rule.provider),
          ) * dir
        );
      }
      if (sortColumn === "category") {
        return left.rule.category.localeCompare(right.rule.category) * dir;
      }
      if (sortColumn === "rpm") {
        return (
          (ratioForSort(left.rpmUsed, left.rule.rpmLimit) -
            ratioForSort(right.rpmUsed, right.rule.rpmLimit)) *
          dir
        );
      }
      if (sortColumn === "tpm") {
        return (
          (ratioForSort(left.tpmUsed, left.rule.tpmLimit) -
            ratioForSort(right.tpmUsed, right.rule.tpmLimit)) *
          dir
        );
      }
      return (
        (ratioForSort(left.requestsToday, left.rule.rpdLimit) -
          ratioForSort(right.requestsToday, right.rule.rpdLimit)) *
        dir
      );
    });
  })();

  const totalCostUsd = visibleRows.reduce((sum, row) => sum + row.costUsd, 0);

  const toggleSort = (column: Exclude<SortColumn, "default">) => {
    if (sortColumn === column) {
      setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortColumn(column);
      setSortDirection(
        column === "model" || column === "provider" || column === "category" ? "asc" : "desc",
      );
    }
  };

  const renderSortIcon = (column: Exclude<SortColumn, "default">) => {
    if (sortColumn !== column) return null;
    return sortDirection === "asc" ? (
      <ArrowUpIcon className="size-3.5 shrink-0" />
    ) : (
      <ArrowDownIcon className="size-3.5 shrink-0" />
    );
  };

  const handleSetTier = async (instanceId: string, tier: ApiQuotaTier) => {
    setBusy(true);
    setErrorMessage(null);
    const result = await updateApiQuotaLimit({
      environmentId,
      input: { action: "set-tier", instanceId, tier },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setSnapshot(result.value);
      const targetProvider = providers.find((provider) => provider.instanceId === instanceId);
      const builtInModels = (targetProvider?.models ?? []).filter((model) => !model.isCustom);
      if (targetProvider && builtInModels.length > 0) {
        const currentHiddenSet = new Set(
          environmentSettings.providerModelPreferences?.[targetProvider.instanceId]?.hiddenModels ??
            [],
        );
        if (tier === "free") {
          const paidHidden = computeFreeApiHiddenModels(builtInModels, result.value.limits);
          const newlyHidden = paidHidden.filter((slug) => !currentHiddenSet.has(slug));
          const existingAutoHidden = readFreeApiAutoHiddenModels(environmentId, instanceId);
          writeFreeApiAutoHiddenModels(environmentId, instanceId, [
            ...existingAutoHidden,
            ...newlyHidden,
          ]);
          if (newlyHidden.length > 0) {
            void updateModelPreferences({
              setModelsHidden: newlyHidden.map((model) => ({
                provider: targetProvider.instanceId,
                model,
                hidden: true,
              })),
            });
          }
        } else {
          const autoHidden = readFreeApiAutoHiddenModels(environmentId, instanceId);
          writeFreeApiAutoHiddenModels(environmentId, instanceId, []);
          if (autoHidden.length > 0) {
            void updateModelPreferences({
              setModelsHidden: autoHidden.map((model) => ({
                provider: targetProvider.instanceId,
                model,
                hidden: false,
              })),
            });
          }
        }
      }
    } else {
      setErrorMessage(gt`Failed to update account tier.`);
    }
  };

  const handleResetUsage = async (modelKey?: string, provider?: string) => {
    setBusy(true);
    setErrorMessage(null);
    const effectiveProvider =
      provider ?? (selectedProvider !== ALL_PROVIDERS_VALUE ? selectedProvider : undefined);
    const result = await updateApiQuotaUsage({
      environmentId,
      input: {
        action: "reset",
        tier: activeTier,
        ...(effectiveProvider !== undefined ? { provider: effectiveProvider } : {}),
        ...(selectedAccount !== ALL_ACCOUNTS_VALUE ? { instanceId: selectedAccount } : {}),
        ...(modelKey !== undefined ? { modelKey } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setSnapshot(result.value);
    } else {
      setErrorMessage(gt`Failed to reset quota usage.`);
    }
  };

  const handleRestoreDefaults = async () => {
    setBusy(true);
    setErrorMessage(null);
    const result = await updateApiQuotaLimit({
      environmentId,
      input: { action: "reset-defaults", tier: activeTier },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setSnapshot(result.value);
    } else {
      setErrorMessage(gt`Failed to restore preset limits.`);
    }
  };

  const handleDeleteRule = async (rule: ApiQuotaLimitRule) => {
    setBusy(true);
    setErrorMessage(null);
    const result = await updateApiQuotaLimit({
      environmentId,
      input: {
        action: "delete",
        tier: rule.tier,
        provider: rule.provider,
        modelKey: rule.modelKey,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setSnapshot(result.value);
    } else {
      setErrorMessage(gt`Failed to delete model limit rule.`);
    }
  };

  const openNewRuleEditor = () => {
    setEditor({
      isNew: true,
      provider: selectedProvider === ALL_PROVIDERS_VALUE ? "google" : selectedProvider,
      modelKey: "",
      displayName: "",
      category: "text",
      rpmLimit: activeTier === "free" ? "5" : "",
      tpmLimit: activeTier === "free" ? "250000" : "",
      rpdLimit: activeTier === "free" ? "20" : "",
      isToolLimit: false,
      inputPrice: activeTier === "paid" ? "0" : "",
      outputPrice: activeTier === "paid" ? "0" : "",
      sortOrder: 90,
      requestsToday: "0",
      tokensToday: "0",
      originalRequestsToday: "0",
      originalTokensToday: "0",
      editUsage: false,
    });
  };

  const openEditRuleEditor = (
    rule: ApiQuotaLimitRule,
    requestsToday: number,
    tokensToday: number,
  ) => {
    setEditor({
      isNew: false,
      provider: rule.provider || "google",
      modelKey: rule.modelKey,
      displayName: rule.displayName,
      category: rule.category,
      rpmLimit: formatNullableInput(rule.rpmLimit),
      tpmLimit: formatNullableInput(rule.tpmLimit),
      rpdLimit: formatNullableInput(rule.rpdLimit),
      isToolLimit: rule.isToolLimit,
      inputPrice: formatNullableInput(rule.inputPricePerMillionUsd),
      outputPrice: formatNullableInput(rule.outputPricePerMillionUsd),
      sortOrder: rule.sortOrder,
      requestsToday: String(requestsToday),
      tokensToday: String(tokensToday),
      originalRequestsToday: String(requestsToday),
      originalTokensToday: String(tokensToday),
      editUsage: selectedAccount !== ALL_ACCOUNTS_VALUE,
    });
  };

  const handleSaveEditor = async () => {
    if (!editor) return;
    const modelKey = editor.modelKey.trim();
    const displayName = editor.displayName.trim();
    if (modelKey.length === 0 || displayName.length === 0) {
      setErrorMessage(gt`Model ID and display name are required.`);
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    const limitResult = await updateApiQuotaLimit({
      environmentId,
      input: {
        action: "upsert",
        rule: {
          tier: activeTier,
          provider: editor.provider.trim().toLowerCase() || "google",
          modelKey,
          displayName,
          category: editor.category,
          rpmLimit: parseNullableNumber(editor.rpmLimit),
          tpmLimit: parseNullableNumber(editor.tpmLimit),
          rpdLimit: parseNullableNumber(editor.rpdLimit),
          isToolLimit: editor.isToolLimit,
          inputPricePerMillionUsd: parseNullableNumber(editor.inputPrice),
          outputPricePerMillionUsd: parseNullableNumber(editor.outputPrice),
          sortOrder: editor.sortOrder,
        },
      },
    });
    if (limitResult._tag !== "Success") {
      setBusy(false);
      setErrorMessage(gt`Failed to save model limit rule.`);
      return;
    }
    let nextSnapshot = limitResult.value;
    const requestsChanged = editor.requestsToday.trim() !== editor.originalRequestsToday;
    const tokensChanged = editor.tokensToday.trim() !== editor.originalTokensToday;
    if (
      editor.editUsage &&
      (requestsChanged || tokensChanged) &&
      selectedAccount !== ALL_ACCOUNTS_VALUE
    ) {
      const usageResult = await updateApiQuotaUsage({
        environmentId,
        input: {
          action: "set",
          instanceId: selectedAccount,
          tier: activeTier,
          provider: editor.provider.trim().toLowerCase() || "google",
          modelKey,
          ...(requestsChanged
            ? { requestsToday: parseNullableNumber(editor.requestsToday) ?? 0 }
            : {}),
          ...(tokensChanged ? { tokensToday: parseNullableNumber(editor.tokensToday) ?? 0 } : {}),
        },
      });
      if (usageResult._tag !== "Success") {
        setSnapshot(nextSnapshot);
        setBusy(false);
        setErrorMessage(gt`Failed to update usage.`);
        return;
      }
      nextSnapshot = usageResult.value;
    }
    setSnapshot(nextSnapshot);
    setBusy(false);
    setEditor(null);
  };

  const resetTimeText = (() => {
    if (!snapshot) return "";
    const resetMs = Date.parse(snapshot.resetAtIso);
    if (!Number.isFinite(resetMs)) return snapshot.resetAtIso;
    const diffMinutes = Math.max(0, Math.round((resetMs - nowMs) / 60_000));
    const hours = Math.floor(diffMinutes / 60);
    const mins = diffMinutes % 60;
    return `${hours}h ${mins}m`;
  })();

  return (
    <SettingsPageContainer width="wide" className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <h2 className="text-base font-semibold text-foreground">
            <T>Quota API</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            {snapshot ? (
              <T>
                <Var>{snapshot.dayBucket}</Var> PT · Resets in <Var>{resetTimeText}</Var>
              </T>
            ) : (
              <T>Track RPM, TPM, and RPD per model.</T>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <SharedTooltipTrigger
            label={gt`Refresh`}
            render={
              <Button
                variant="outline"
                size="icon-xs"
                aria-label={gt`Refresh`}
                disabled={busy || loading}
                onClick={() => void applyRefresh()}
              />
            }
          >
            <RefreshCwIcon className="size-3.5" />
          </SharedTooltipTrigger>
          <Button variant="outline" size="xs" disabled={busy} onClick={openNewRuleEditor}>
            <PlusIcon className="size-3.5" />
            <T>Add model</T>
          </Button>
          <SharedTooltipTrigger
            label={gt`Reset usage`}
            render={
              <Button
                variant="outline"
                size="icon-xs"
                aria-label={gt`Reset usage`}
                disabled={busy || loading}
                onClick={() => void handleResetUsage()}
              />
            }
          >
            <RotateCcwIcon className="size-3.5" />
          </SharedTooltipTrigger>
          <Button
            variant="ghost"
            size="xs"
            disabled={busy || loading}
            onClick={() => void handleRestoreDefaults()}
          >
            <T>Restore presets</T>
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground">
          {errorMessage}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <ToggleGroup
            value={[activeTier]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "free" || value === "paid") setActiveTier(value);
            }}
          >
            <ToggleGroupItem value="free">
              <T>API Free</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="paid">
              <T>Paid API</T>
            </ToggleGroupItem>
          </ToggleGroup>

          <Select
            value={selectedProvider}
            onValueChange={(next) => {
              if (typeof next === "string") setSelectedProvider(next);
            }}
          >
            <SelectTrigger size="compact" className="w-36">
              <SelectValue>
                {selectedProvider === ALL_PROVIDERS_VALUE
                  ? gt`All providers`
                  : formatProviderLabel(selectedProvider)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={ALL_PROVIDERS_VALUE}>
                <T>All providers</T>
              </SelectItem>
              {quotaProviders.map((provider) => (
                <SelectItem key={provider} value={provider}>
                  {formatProviderLabel(provider)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select
            value={selectedAccount}
            onValueChange={(next) => {
              if (typeof next === "string") setSelectedAccount(next);
            }}
          >
            <SelectTrigger size="compact" className="w-40">
              <SelectValue>
                {selectedAccount === ALL_ACCOUNTS_VALUE
                  ? gt`All accounts`
                  : providerLabel(selectedAccount)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={ALL_ACCOUNTS_VALUE}>
                <T>All accounts</T>
              </SelectItem>
              {providerOptions.map((provider) => {
                const assigned = tierByInstance[provider.instanceId];
                return (
                  <SelectItem key={provider.instanceId} value={provider.instanceId}>
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="truncate">
                        {provider.displayName || provider.instanceId}
                      </span>
                      {assigned ? (
                        <Badge variant={assigned === "paid" ? "info" : "secondary"} size="sm">
                          {assigned === "paid" ? gt`Paid` : gt`Free`}
                        </Badge>
                      ) : null}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>

          {selectedAccount !== ALL_ACCOUNTS_VALUE ? (
            <ToggleGroup
              value={selectedTierForAccount ? [selectedTierForAccount] : []}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "free" || value === "paid") {
                  void handleSetTier(selectedAccount, value);
                }
              }}
            >
              <ToggleGroupItem value="free" disabled={busy}>
                <T>Free</T>
              </ToggleGroupItem>
              <ToggleGroupItem value="paid" disabled={busy}>
                <T>Paid</T>
              </ToggleGroupItem>
            </ToggleGroup>
          ) : providerOptions.length > 0 ? (
            <Button variant="ghost" size="xs" onClick={() => setShowAccounts((prev) => !prev)}>
              {showAccounts ? <T>Hide account tiers</T> : <T>Assign account tiers</T>}
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeTier === "paid" ? (
            <Badge variant="outline">
              <Var>{formatUsd(totalCostUsd)}</Var>
            </Badge>
          ) : null}
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Switch checked={chatModelsOnly} onCheckedChange={setChatModelsOnly} />
            <T>Chat & code</T>
          </label>
          <div className="flex items-center gap-1">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              placeholder={gt`Filter models...`}
              className="w-36"
              size="sm"
            />
          </div>
        </div>
      </div>

      {showAccounts && selectedAccount === ALL_ACCOUNTS_VALUE && providerOptions.length > 0 ? (
        <div className="rounded-xl border bg-card p-3">
          <p className="mb-2 text-xs font-medium text-muted-foreground">
            <T>
              Assign each API provider account to Free or Paid so account rotation tracks its quota.
            </T>
          </p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {providerOptions.map((provider) => {
              const assigned = tierByInstance[provider.instanceId];
              return (
                <div
                  key={provider.instanceId}
                  className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-foreground">
                      {provider.displayName || provider.instanceId}
                    </div>
                    <div className="truncate text-2xs text-muted-foreground">
                      {provider.subtitle}
                    </div>
                  </div>
                  <ToggleGroup
                    value={assigned ? [assigned] : []}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "free" || value === "paid") {
                        void handleSetTier(provider.instanceId, value);
                      }
                    }}
                  >
                    <ToggleGroupItem value="free" disabled={busy}>
                      <T>Free</T>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="paid" disabled={busy}>
                      <T>Paid</T>
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => toggleSort("model")}
                >
                  <T>Model</T>
                  {renderSortIcon("model")}
                </button>
              </TableHead>
              <TableHead>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => toggleSort("provider")}
                >
                  <T>Provider</T>
                  {renderSortIcon("provider")}
                </button>
              </TableHead>
              <TableHead>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => toggleSort("category")}
                >
                  <T>Category</T>
                  {renderSortIcon("category")}
                </button>
              </TableHead>
              <TableHead>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => toggleSort("rpm")}
                >
                  <span>RPM</span>
                  {renderSortIcon("rpm")}
                </button>
              </TableHead>
              <TableHead>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => toggleSort("tpm")}
                >
                  <span>TPM</span>
                  {renderSortIcon("tpm")}
                </button>
              </TableHead>
              <TableHead>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  onClick={() => toggleSort("rpd")}
                >
                  <span>RPD</span>
                  {renderSortIcon("rpd")}
                </button>
              </TableHead>
              {activeTier === "paid" ? (
                <>
                  <TableHead>
                    <T>Price ($ / 1M)</T>
                  </TableHead>
                  <TableHead>
                    <T>Est. cost</T>
                  </TableHead>
                </>
              ) : null}
              <TableHead className="w-24 text-right">
                <T>Actions</T>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && !snapshot ? (
              <TableRow>
                <TableCell colSpan={activeTier === "paid" ? 9 : 7}>
                  <div className="py-8 text-center text-muted-foreground">
                    <T>Loading API quotas…</T>
                  </div>
                </TableCell>
              </TableRow>
            ) : visibleRows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={activeTier === "paid" ? 9 : 7}>
                  <div className="py-8 text-center text-muted-foreground">
                    <T>No models match the current filter.</T>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              visibleRows.map(
                ({
                  rule,
                  requestsToday,
                  tokensToday,
                  rpmUsed,
                  tpmUsed,
                  cooldownUntilMs,
                  costUsd,
                }) => {
                  const isCoolingDown = cooldownUntilMs !== null && cooldownUntilMs > nowMs;
                  const isLocked =
                    rule.rpmLimit === 0 || rule.tpmLimit === 0 || rule.rpdLimit === 0;
                  return (
                    <TableRow key={`${rule.tier}:${rule.provider}:${rule.modelKey}`}>
                      <TableCell>
                        <div className={cn("flex items-center gap-2", isLocked && "opacity-65")}>
                          <span className="font-medium text-foreground">{rule.displayName}</span>
                          {isCoolingDown ? (
                            <Badge variant="warning" size="sm">
                              <T>429</T>
                            </Badge>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" size="sm">
                          {formatProviderLabel(rule.provider)}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <span className={cn("text-muted-foreground", isLocked && "opacity-65")}>
                          {categoryLabel(rule.category)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <QuotaMeter
                          used={rpmUsed}
                          limit={rule.rpmLimit}
                          notApplicable={rule.isToolLimit}
                        />
                      </TableCell>
                      <TableCell>
                        <QuotaMeter
                          used={tpmUsed}
                          limit={rule.tpmLimit}
                          notApplicable={rule.isToolLimit}
                        />
                      </TableCell>
                      <TableCell>
                        <QuotaMeter used={requestsToday} limit={rule.rpdLimit} />
                      </TableCell>
                      {activeTier === "paid" ? (
                        <>
                          <TableCell>
                            <span className="tabular-nums text-muted-foreground">
                              {formatPricePair(
                                rule.inputPricePerMillionUsd,
                                rule.outputPricePerMillionUsd,
                              )}
                            </span>
                          </TableCell>
                          <TableCell>
                            <span className="tabular-nums text-foreground">
                              {formatUsd(costUsd)}
                            </span>
                          </TableCell>
                        </>
                      ) : null}
                      <TableCell className="text-right">
                        <div className="inline-flex items-center justify-end gap-0.5">
                          <SharedTooltipTrigger
                            label={gt`Edit limit & usage`}
                            render={
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={gt`Edit limit & usage`}
                                onClick={() => openEditRuleEditor(rule, requestsToday, tokensToday)}
                              />
                            }
                          >
                            <PencilIcon className="size-3.5" />
                          </SharedTooltipTrigger>
                          <SharedTooltipTrigger
                            label={gt`Reset model usage`}
                            render={
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={gt`Reset model usage`}
                                disabled={busy}
                                onClick={() => void handleResetUsage(rule.modelKey, rule.provider)}
                              />
                            }
                          >
                            <RotateCcwIcon className="size-3.5" />
                          </SharedTooltipTrigger>
                          <SharedTooltipTrigger
                            label={gt`Delete rule`}
                            render={
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={gt`Delete rule`}
                                disabled={busy}
                                onClick={() => void handleDeleteRule(rule)}
                              />
                            }
                          >
                            <Trash2Icon className="size-3.5" />
                          </SharedTooltipTrigger>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                },
              )
            )}
          </TableBody>
        </Table>
      </div>

      <Dialog open={editor !== null} onOpenChange={(open) => (!open ? setEditor(null) : undefined)}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {editor?.isNew ? <T>Add model quota</T> : <T>Edit model quota</T>}
            </DialogTitle>
          </DialogHeader>
          {editor ? (
            <DialogPanel>
              <div className="flex flex-col gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="api-quota-provider">
                    <T>Provider</T>
                  </Label>
                  <Input
                    id="api-quota-provider"
                    value={editor.provider}
                    disabled={!editor.isNew}
                    placeholder="google"
                    onChange={(event) =>
                      setEditor({ ...editor, provider: event.currentTarget.value })
                    }
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="api-quota-model-key">
                    <T>Model ID</T>
                  </Label>
                  <Input
                    id="api-quota-model-key"
                    value={editor.modelKey}
                    disabled={!editor.isNew}
                    placeholder="gemini-3.5-flash-lite"
                    onChange={(event) =>
                      setEditor({ ...editor, modelKey: event.currentTarget.value })
                    }
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="api-quota-display-name">
                    <T>Display name</T>
                  </Label>
                  <Input
                    id="api-quota-display-name"
                    value={editor.displayName}
                    onChange={(event) =>
                      setEditor({ ...editor, displayName: event.currentTarget.value })
                    }
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label>
                    <T>Category</T>
                  </Label>
                  <Select
                    value={editor.category}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        setEditor({ ...editor, category: value as ApiQuotaCategory });
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{categoryLabel(editor.category)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {CATEGORY_OPTIONS.map((category) => (
                        <SelectItem key={category} value={category}>
                          {categoryLabel(category)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="grid gap-1.5">
                    <Label htmlFor="api-quota-rpm">RPM</Label>
                    <Input
                      id="api-quota-rpm"
                      type="number"
                      min={0}
                      placeholder="∞"
                      value={editor.rpmLimit}
                      onChange={(event) =>
                        setEditor({ ...editor, rpmLimit: event.currentTarget.value })
                      }
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="api-quota-tpm">TPM</Label>
                    <Input
                      id="api-quota-tpm"
                      type="number"
                      min={0}
                      placeholder="∞"
                      value={editor.tpmLimit}
                      onChange={(event) =>
                        setEditor({ ...editor, tpmLimit: event.currentTarget.value })
                      }
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="api-quota-rpd">RPD</Label>
                    <Input
                      id="api-quota-rpd"
                      type="number"
                      min={0}
                      placeholder="∞"
                      value={editor.rpdLimit}
                      onChange={(event) =>
                        setEditor({ ...editor, rpdLimit: event.currentTarget.value })
                      }
                    />
                  </div>
                </div>
                {activeTier === "paid" ? (
                  <div className="grid grid-cols-2 gap-2">
                    <div className="grid gap-1.5">
                      <Label htmlFor="api-quota-input-price">
                        <T>Input ($ / 1M)</T>
                      </Label>
                      <Input
                        id="api-quota-input-price"
                        type="number"
                        min={0}
                        step="0.01"
                        value={editor.inputPrice}
                        onChange={(event) =>
                          setEditor({ ...editor, inputPrice: event.currentTarget.value })
                        }
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="api-quota-output-price">
                        <T>Output ($ / 1M)</T>
                      </Label>
                      <Input
                        id="api-quota-output-price"
                        type="number"
                        min={0}
                        step="0.01"
                        value={editor.outputPrice}
                        onChange={(event) =>
                          setEditor({ ...editor, outputPrice: event.currentTarget.value })
                        }
                      />
                    </div>
                  </div>
                ) : null}
                {editor.editUsage && selectedAccount !== ALL_ACCOUNTS_VALUE ? (
                  <div className="grid grid-cols-2 gap-2 border-t pt-3">
                    <div className="grid gap-1.5">
                      <Label htmlFor="api-quota-req-today">
                        <T>Requests today</T>
                      </Label>
                      <Input
                        id="api-quota-req-today"
                        type="number"
                        min={0}
                        value={editor.requestsToday}
                        onChange={(event) =>
                          setEditor({ ...editor, requestsToday: event.currentTarget.value })
                        }
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="api-quota-tok-today">
                        <T>Tokens today</T>
                      </Label>
                      <Input
                        id="api-quota-tok-today"
                        type="number"
                        min={0}
                        value={editor.tokensToday}
                        onChange={(event) =>
                          setEditor({ ...editor, tokensToday: event.currentTarget.value })
                        }
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setEditor(null)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={busy} onClick={() => void handleSaveEditor()}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
