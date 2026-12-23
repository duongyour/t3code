import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";

const DEFAULT_GROUP_VALUE = "__default__";

export function ThreadRotationInlineControl({
  environmentId,
  threadId,
  activeInstanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly activeInstanceId?: string | undefined;
}) {
  const gt = useGT();
  const override = useEnvironmentSettings(
    environmentId,
    (settings) => settings.accountRotationByThread[threadId],
  );
  const globalEnabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.accountRotationEnabled,
  );
  const globalAllowlist = useEnvironmentSettings(
    environmentId,
    (settings) => settings.accountRotationInstanceIds,
  );
  const groups = useEnvironmentSettings(
    environmentId,
    (settings) => settings.accountRotationGroups,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const enabled = override !== undefined ? override.enabled : globalEnabled;
  const selectedGroupId = override?.groupId ?? null;
  const selectedGroup =
    selectedGroupId !== null ? groups.find((group) => group.id === selectedGroupId) : undefined;
  const isOrphanedGroup = selectedGroupId !== null && selectedGroup === undefined;
  const effectiveAllowlist = selectedGroup
    ? selectedGroup.instanceIds
    : isOrphanedGroup
      ? []
      : globalAllowlist;
  const activeOutsidePool =
    enabled &&
    !isOrphanedGroup &&
    activeInstanceId !== undefined &&
    effectiveAllowlist.length > 0 &&
    !effectiveAllowlist.includes(activeInstanceId as never);
  const selectValue = selectedGroup ? selectedGroup.id : DEFAULT_GROUP_VALUE;
  const selectedLabel = isOrphanedGroup
    ? gt`Missing group`
    : selectedGroup
      ? selectedGroup.name
      : gt`Default pool`;

  const setPreference = (nextEnabled: boolean, nextGroupId: string | null) => {
    updateSettings({
      accountRotationByThread: {
        [threadId]: {
          enabled: nextEnabled,
          groupId: nextGroupId,
        },
      },
    });
  };

  return (
    <div className="flex items-center gap-2 text-xs">
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
        <Checkbox
          checked={enabled}
          onCheckedChange={(checked) => setPreference(checked === true, selectedGroupId)}
        />
        <span>{gt`Rotate`}</span>
      </label>
      <Select
        disabled={!enabled}
        value={selectValue}
        onValueChange={(value) => {
          const nextGroupId = value === DEFAULT_GROUP_VALUE || !value ? null : value;
          setPreference(enabled, nextGroupId);
        }}
      >
        <SelectTrigger
          size="compact"
          aria-label={gt`Rotation group`}
          className="w-auto min-w-24 max-w-40"
        >
          <SelectValue>{selectedLabel}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" {...composerFloatingLayerProps}>
          <SelectItem value={DEFAULT_GROUP_VALUE}>{gt`Default pool`}</SelectItem>
          {groups.map((group) => (
            <SelectItem key={group.id} value={group.id}>
              {group.name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {isOrphanedGroup || activeOutsidePool ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className="flex items-center text-warning"
                aria-label={
                  isOrphanedGroup
                    ? gt`Selected rotation group was removed`
                    : gt`Current account is outside selected rotation group`
                }
              />
            }
          >
            <AlertTriangleIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {isOrphanedGroup
              ? gt`Selected rotation group was removed. Choose another group or Default pool.`
              : gt`Current account is not in the selected rotation group, so auto-rotation will not run.`}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function ThreadAccountRotationControl({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const reportMode = useEnvironmentSettings(
    environmentId,
    (settings) =>
      settings.reportModeByThread?.[threadId] ??
      (settings.threadIdentityByThread[threadId]?.role.trim().toLowerCase() === "main"
        ? "smart"
        : "group"),
  );
  const reportLabels = {
    smart: gt`Smart reports`,
    group: gt`Grouped reports`,
    immediate: gt`Immediate reports`,
  };
  const notifySenderOnDone = useEnvironmentSettings(
    environmentId,
    (settings) => settings.notifySenderOnDoneByThread[threadId] === true,
  );
  const disableSubagents = useEnvironmentSettings(
    environmentId,
    (settings) => settings.disableSubagentsByThread[threadId] === true,
  );
  const autoPlan = useEnvironmentSettings(
    environmentId,
    (settings) => settings.autoPlanByThread[threadId] === true,
  );
  const autoTab = useEnvironmentSettings(
    environmentId,
    (settings) => settings.autoTabByThread[threadId] === true,
  );
  const autoTabDelay = useEnvironmentSettings(
    environmentId,
    (settings) => settings.autoTabDelaySecondsByThread[threadId] ?? 5,
  );
  const reviewOnDone = useEnvironmentSettings(
    environmentId,
    (settings) => settings.reviewOnDoneByThread[threadId] === true,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [delayDraft, setDelayDraft] = useState<string | null>(null);
  const commitTimerRef = useRef<number | null>(null);
  const pendingDelayRef = useRef<{
    readonly threadId: ThreadId;
    readonly raw: string;
    readonly currentDelay: number;
  } | null>(null);
  const displayedDelay = delayDraft ?? String(autoTabDelay);

  const commitDelay = (target: {
    readonly threadId: ThreadId;
    readonly raw: string;
    readonly currentDelay: number;
  }) => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    pendingDelayRef.current = null;
    const parsed = Number.parseInt(target.raw, 10);
    if (!Number.isFinite(parsed)) return;
    const nextDelay = Math.max(0, Math.min(300, parsed));
    if (nextDelay !== target.currentDelay) {
      updateSettings({
        autoTabDelaySecondsByThread: {
          [target.threadId]: nextDelay,
        },
      });
    }
  };
  const commitDelayRef = useRef(commitDelay);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep latest commitDelay callback for unmount flush
  useEffect(() => {
    commitDelayRef.current = commitDelay;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flush pending debounced delay save on unmount
  useEffect(() => {
    return () => {
      if (commitTimerRef.current !== null) {
        window.clearTimeout(commitTimerRef.current);
        commitTimerRef.current = null;
      }
      if (pendingDelayRef.current !== null) {
        commitDelayRef.current(pendingDelayRef.current);
      }
    };
  }, []);

  return (
    <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border/70 px-3 py-2 text-xs">
      <Select
        value={reportMode}
        onValueChange={(value) => {
          if (value === "smart" || value === "immediate" || value === "group")
            updateSettings({ reportModeByThread: { [threadId]: value } });
        }}
      >
        <SelectTrigger size="compact" aria-label={gt`Incoming reports`} className="w-auto max-w-48">
          <SelectValue>{reportLabels[reportMode]}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" {...composerFloatingLayerProps}>
          <SelectItem value="smart">{reportLabels.smart}</SelectItem>
          <SelectItem value="group">{reportLabels.group}</SelectItem>
          <SelectItem value="immediate">{reportLabels.immediate}</SelectItem>
        </SelectPopup>
      </Select>
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
        <Checkbox
          checked={notifySenderOnDone}
          onCheckedChange={(checked) => {
            updateSettings({
              notifySenderOnDoneByThread: { [threadId]: checked === true },
            });
          }}
        />
        <span>{gt`Notify on done`}</span>
      </label>
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
        <Checkbox
          checked={disableSubagents}
          onCheckedChange={(checked) => {
            updateSettings({
              disableSubagentsByThread: { [threadId]: checked === true },
            });
          }}
        />
        <span>{gt`No subagent`}</span>
      </label>
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
        <Checkbox
          checked={autoPlan}
          onCheckedChange={(checked) => {
            updateSettings({
              autoPlanByThread: { [threadId]: checked === true },
            });
          }}
        />
        <span>{gt`Goal`}</span>
      </label>
      <div className="flex shrink-0 items-center gap-1.5">
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
          <Checkbox
            checked={autoTab}
            onCheckedChange={(checked) => {
              updateSettings({
                autoTabByThread: { [threadId]: checked === true },
              });
            }}
          />
          <span>{gt`Auto Tab`}</span>
        </label>
        <input
          type="number"
          min={0}
          max={300}
          value={displayedDelay}
          aria-label={gt`Auto Tab delay seconds`}
          onFocus={() => setDelayDraft(String(autoTabDelay))}
          onBlur={() => {
            if (delayDraft !== null) {
              commitDelay({ threadId, raw: delayDraft, currentDelay: autoTabDelay });
            }
            setDelayDraft(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
          onChange={(event) => {
            const raw = event.target.value;
            setDelayDraft(raw);
            if (commitTimerRef.current !== null) {
              window.clearTimeout(commitTimerRef.current);
            }
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isFinite(parsed)) {
              pendingDelayRef.current = null;
              return;
            }
            const target = { threadId, raw, currentDelay: autoTabDelay };
            pendingDelayRef.current = target;
            commitTimerRef.current = window.setTimeout(() => {
              commitDelay(target);
            }, 400);
          }}
          className="h-5 w-11 rounded border border-border/70 bg-background/70 px-1 text-center text-3xs tabular-nums text-foreground outline-none focus:border-primary"
        />
        <span className="text-3xs text-muted-foreground">{gt`s`}</span>
      </div>
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
        <Checkbox
          checked={reviewOnDone}
          onCheckedChange={(checked) => {
            updateSettings({
              reviewOnDoneByThread: { [threadId]: checked === true },
            });
          }}
        />
        <span>{gt`Review`}</span>
      </label>
    </div>
  );
}
