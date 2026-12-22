import {
  DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  FileTextIcon,
  Loader2Icon,
  MessageSquareReplyIcon,
  PlayIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { type ProviderInstanceEntry } from "../../providerInstances";
import type { AppModelOption } from "../../modelSelection";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerEffortColumn, ComposerPickerFooter } from "./ComposerModelEffort";
import { composerFloatingLayerProps } from "./composerEventScope";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { TraitsSelectionInput } from "./TraitsPicker";

const DEFAULT_GROUP_VALUE = "__default__";

export function ThreadAssistantControl({
  environmentId,
  threadId,
  instanceEntries,
  modelOptionsByInstance,
  fallbackSelection,
  keybindings,
  isBusy,
  disabled,
  suggestDisabled,
  workspaceCwd,
  onOpenProviderSetup,
  onAddProvider,
  onRunNow,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly fallbackSelection: ModelSelection;
  readonly keybindings?: ResolvedKeybindingsConfig;
  readonly isBusy: boolean;
  readonly disabled?: boolean;
  readonly suggestDisabled?: boolean;
  readonly workspaceCwd?: string | null;
  readonly onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  readonly onAddProvider?: () => void;
  readonly onRunNow: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [promptDialogOpen, setPromptDialogOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");

  const assistantAutoSend = useEnvironmentSettings(
    environmentId,
    (settings) => settings.assistantAutoSendByThread[threadId] === true,
  );
  const savedSelection = useEnvironmentSettings(
    environmentId,
    (settings) => settings.assistantModelSelectionByThread[threadId] ?? null,
  );
  const savedRotation = useEnvironmentSettings(
    environmentId,
    (settings) => settings.assistantRotationByThread[threadId],
  );
  const savedPrompt = useEnvironmentSettings(
    environmentId,
    (settings) => settings.assistantPromptByThread[threadId] ?? "",
  );
  const groups = useEnvironmentSettings(
    environmentId,
    (settings) => settings.accountRotationGroups,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);

  const effectiveSelection = savedSelection ?? fallbackSelection;
  const activeEntry =
    instanceEntries.find((entry) => entry.instanceId === effectiveSelection.instanceId) ?? null;

  const rotationEnabled = savedRotation?.enabled === true;
  const selectedGroupId = savedRotation?.groupId ?? null;
  const selectedGroup =
    selectedGroupId !== null ? groups.find((group) => group.id === selectedGroupId) : undefined;
  const isOrphanedGroup = selectedGroupId !== null && selectedGroup === undefined;
  const selectValue = selectedGroup ? selectedGroup.id : DEFAULT_GROUP_VALUE;
  const selectedGroupLabel = isOrphanedGroup
    ? gt`Missing group`
    : selectedGroup
      ? selectedGroup.name
      : gt`Default pool`;

  const saveSelection = (next: ModelSelection) => {
    updateSettings({
      assistantModelSelectionByThread: {
        [threadId]: next,
      },
    });
  };

  const setRotation = (nextEnabled: boolean, nextGroupId: string | null) => {
    updateSettings({
      assistantRotationByThread: {
        [threadId]: {
          enabled: nextEnabled,
          groupId: nextGroupId,
        },
      },
    });
  };

  const traitsInput: TraitsSelectionInput | null = activeEntry
    ? {
        provider: activeEntry.driverKind,
        instanceId: effectiveSelection.instanceId,
        model: effectiveSelection.model,
        models: activeEntry.snapshot.models,
        modelOptions: effectiveSelection.options,
        onModelOptionsChange: (nextOptions) => {
          saveSelection(
            createModelSelection(
              effectiveSelection.instanceId,
              effectiveSelection.model,
              nextOptions,
            ),
          );
        },
      }
    : null;

  const openPromptDialog = () => {
    setPromptDraft(savedPrompt || DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT);
    setOpen(false);
    setPromptDialogOpen(true);
  };

  const savePrompt = () => {
    const trimmed = promptDraft.trim();
    updateSettings({
      assistantPromptByThread: {
        [threadId]:
          trimmed.length === 0 || trimmed === DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT.trim()
            ? null
            : trimmed,
      },
    });
    setPromptDialogOpen(false);
  };

  const hasCustomPrompt = savedPrompt.trim().length > 0;

  return (
    <>
      <ProviderModelPicker
        environmentId={environmentId}
        {...(workspaceCwd !== undefined ? { workspaceCwd } : {})}
        activeInstanceId={effectiveSelection.instanceId}
        model={effectiveSelection.model}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        {...(keybindings ? { keybindings } : {})}
        modelOptionsByInstance={modelOptionsByInstance}
        isComposerOwned
        disabled={Boolean(disabled)}
        open={open}
        popupAlign="start"
        onOpenChange={setOpen}
        {...(onOpenProviderSetup ? { onOpenProviderSetup } : {})}
        {...(onAddProvider ? { onAddProvider } : {})}
        onInstanceModelChange={(instanceId, model) => {
          saveSelection(createModelSelection(instanceId, model));
        }}
        customTrigger={{
          tooltipLabel: gt`Assistant`,
          element: (
            <Button
              type="button"
              variant={assistantAutoSend ? "secondary" : "ghost"}
              size="icon-sm"
              disabled={disabled}
              aria-label={gt`Assistant`}
              data-thread-assistant-trigger="true"
            />
          ),
          children: isBusy ? (
            <Loader2Icon className="size-4 animate-spin" />
          ) : (
            <MessageSquareReplyIcon className="size-4" />
          ),
        }}
        effortColumn={<ComposerEffortColumn traits={traitsInput} />}
        footer={
          <>
            <ComposerPickerFooter
              traits={traitsInput}
              runtimeMode="approval-required"
              runtimeModeOptions={[]}
              onRuntimeModeChange={() => {}}
              hidePermissions
              middleContent={
                <div className="flex items-center gap-2 text-xs">
                  <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
                    <Checkbox
                      checked={rotationEnabled}
                      onCheckedChange={(checked) => setRotation(checked === true, selectedGroupId)}
                    />
                    <span>{gt`Rotate`}</span>
                  </label>
                  <Select
                    disabled={!rotationEnabled}
                    value={selectValue}
                    onValueChange={(value) => {
                      const nextGroupId = value === DEFAULT_GROUP_VALUE || !value ? null : value;
                      setRotation(rotationEnabled, nextGroupId);
                    }}
                  >
                    <SelectTrigger
                      size="compact"
                      aria-label={gt`Rotation group`}
                      className="w-auto min-w-24 max-w-40"
                    >
                      <SelectValue>{selectedGroupLabel}</SelectValue>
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
                  {isOrphanedGroup ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span
                            className="flex items-center text-warning"
                            aria-label={gt`Selected rotation group was removed`}
                          />
                        }
                      >
                        <AlertTriangleIcon className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipPopup side="top">
                        {gt`Selected rotation group was removed. Choose another group or Default pool.`}
                      </TooltipPopup>
                    </Tooltip>
                  ) : null}
                </div>
              }
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 px-3 py-2 text-xs">
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
                <Checkbox
                  checked={assistantAutoSend}
                  onCheckedChange={(checked) => {
                    updateSettings({
                      assistantAutoSendByThread: { [threadId]: checked === true },
                    });
                  }}
                />
                <span>{gt`Auto-send`}</span>
              </label>
              <div className="flex items-center gap-1">
                <SharedTooltipTrigger
                  label={hasCustomPrompt ? gt`Assistant prompt (customized)` : gt`Assistant prompt`}
                  render={
                    <Button
                      type="button"
                      variant={hasCustomPrompt ? "secondary" : "ghost"}
                      size="icon-xs"
                      aria-label={gt`Assistant prompt`}
                      onClick={openPromptDialog}
                    />
                  }
                >
                  <FileTextIcon className="size-3.5" />
                </SharedTooltipTrigger>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={isBusy || Boolean(suggestDisabled)}
                  onClick={() => {
                    setOpen(false);
                    onRunNow();
                  }}
                >
                  {isBusy ? (
                    <Loader2Icon className="size-3 animate-spin" />
                  ) : (
                    <PlayIcon className="size-3" />
                  )}
                  <span>{gt`Suggest`}</span>
                </Button>
              </div>
            </div>
          </>
        }
      />

      <Dialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{gt`Assistant instructions`}</DialogTitle>
            <DialogDescription>
              {gt`System prompt guiding how the assistant drafts or sends replies for this thread.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Textarea
              rows={8}
              value={promptDraft}
              onChange={(event) => setPromptDraft(event.target.value)}
              placeholder={DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT}
              aria-label={gt`Assistant instructions`}
            />
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setPromptDraft(DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT)}
            >
              <RotateCcwIcon className="size-3.5" />
              <span>{gt`Reset default`}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPromptDialogOpen(false)}
            >
              {gt`Cancel`}
            </Button>
            <Button type="button" size="sm" onClick={savePrompt}>
              {gt`Save`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
