import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ListTodoIcon,
  PauseIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

interface PlanStepRow {
  readonly id: string;
  readonly text: string;
  readonly status: "completed" | "running" | "pending";
}

function latestTodoSteps(turnItems: ThreadStructure["turnItems"]): ReadonlyArray<PlanStepRow> {
  for (let i = turnItems.length - 1; i >= 0; i -= 1) {
    const item = turnItems[i];
    if (item?.type === "todo_list" && item.steps.length > 0) {
      return item.steps.map((step, index) => ({
        id: `native:${index}`,
        text: step.text,
        status:
          step.status === "completed"
            ? "completed"
            : step.status === "running"
              ? "running"
              : "pending",
      }));
    }
  }
  return [];
}

function toStoredPhase(step: PlanStepRow) {
  return {
    title: step.text,
    status:
      step.status === "completed"
        ? ("completed" as const)
        : step.status === "running"
          ? ("in_progress" as const)
          : ("pending" as const),
  };
}

export function ComposerPlanCard({
  environmentId,
  threadId,
  turnItems,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly turnItems: ThreadStructure["turnItems"];
}) {
  const gt = useGT();
  const goalEnabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.autoPlanByThread[threadId] === true,
  );
  const planState = useEnvironmentSettings(
    environmentId,
    (settings) => settings.autoPlanStateByThread[threadId],
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [collapsed, setCollapsed] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [addingDraft, setAddingDraft] = useState(false);
  const [newStepText, setNewStepText] = useState("");
  const nextStepIdRef = useRef(0);
  const suppressNewBlurRef = useRef(false);
  const suppressEditBlurRef = useRef(false);

  const nativeSteps = latestTodoSteps(turnItems);
  const nativeSignature = nativeSteps.map((step) => `${step.status}:${step.text}`).join("\n");
  const isNativeCleared =
    nativeSteps.length > 0 && planState?.clearedNativeSignature === nativeSignature;
  const visibleNativeSteps = isNativeCleared ? [] : nativeSteps;
  const storedPhases: ReadonlyArray<PlanStepRow> = (planState?.phases ?? []).map(
    (phase, index) => ({
      id: `stored:${index}`,
      text: phase.title,
      status:
        phase.status === "completed"
          ? "completed"
          : phase.status === "in_progress"
            ? "running"
            : "pending",
    }),
  );
  const hasStoredPhases = storedPhases.length > 0;
  const steps = hasStoredPhases ? storedPhases : visibleNativeSteps;
  const hasGoal = (planState?.goal?.trim().length ?? 0) > 0;

  if (!goalEnabled) return null;

  const completedCount = steps.filter((step) => step.status === "completed").length;

  const persistSteps = (nextSteps: ReadonlyArray<PlanStepRow>) => {
    const nextClearedNativeSignature =
      nextSteps.length === 0 && nativeSignature.length > 0
        ? nativeSignature
        : planState?.clearedNativeSignature;
    updateSettings({
      autoPlanStateByThread: {
        [threadId]: {
          goal: planState?.goal ?? "",
          phases: nextSteps.map((step) => toStoredPhase(step)),
          ...(nextClearedNativeSignature !== undefined
            ? { clearedNativeSignature: nextClearedNativeSignature }
            : {}),
        },
      },
    });
  };

  const handleStartAdd = () => {
    setCollapsed(false);
    setEditingIndex(null);
    setEditingText("");
    suppressNewBlurRef.current = false;
    setAddingDraft(true);
    setNewStepText("");
  };

  const handleCommitNew = () => {
    if (suppressNewBlurRef.current) return;
    suppressNewBlurRef.current = true;
    const trimmed = newStepText.trim();
    setAddingDraft(false);
    setNewStepText("");
    if (trimmed.length === 0) return;
    nextStepIdRef.current += 1;
    persistSteps([
      ...steps,
      { id: `new:${nextStepIdRef.current}`, text: trimmed, status: "pending" },
    ]);
  };

  const handleStartEdit = (index: number, step: PlanStepRow) => {
    setAddingDraft(false);
    setNewStepText("");
    suppressEditBlurRef.current = false;
    setEditingIndex(index);
    setEditingText(step.text);
  };

  const handleCommitEdit = (index: number) => {
    if (suppressEditBlurRef.current) return;
    suppressEditBlurRef.current = true;
    const trimmed = editingText.trim();
    setEditingIndex(null);
    setEditingText("");
    if (trimmed.length === 0 || trimmed === steps[index]?.text) return;
    persistSteps(steps.map((step, i) => (i === index ? { ...step, text: trimmed } : step)));
  };

  const handleCancelEdit = () => {
    suppressEditBlurRef.current = true;
    setEditingIndex(null);
    setEditingText("");
  };

  const handleToggleStep = (index: number) => {
    const current = steps[index];
    if (!current) return;
    const nextStatus = current.status === "completed" ? "pending" : "completed";
    persistSteps(steps.map((step, i) => (i === index ? { ...step, status: nextStatus } : step)));
  };

  const handleRemoveStep = (index: number) => {
    persistSteps(steps.filter((_, i) => i !== index));
    if (editingIndex === index) {
      setEditingIndex(null);
      setEditingText("");
    } else if (editingIndex !== null && index < editingIndex) {
      setEditingIndex(editingIndex - 1);
    }
  };

  const handleResetToNative = () => {
    setEditingIndex(null);
    setEditingText("");
    setAddingDraft(false);
    setNewStepText("");
    const goal = planState?.goal?.trim() ?? "";
    updateSettings({
      autoPlanStateByThread: {
        [threadId]: goal.length > 0 ? { goal, phases: [] } : null,
      },
    });
  };

  const handleClearAll = () => {
    setEditingIndex(null);
    setEditingText("");
    setAddingDraft(false);
    setNewStepText("");
    updateSettings({
      autoPlanStateByThread: {
        [threadId]:
          nativeSignature.length > 0
            ? { goal: "", phases: [], clearedNativeSignature: nativeSignature }
            : null,
      },
    });
  };

  return (
    <div
      className="mb-1.5 overflow-hidden rounded-xl border border-border/80 bg-card/90 text-xs shadow-xs"
      data-composer-plan-card="true"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            className="flex min-w-0 items-center gap-2 text-left text-foreground hover:opacity-80"
            aria-expanded={!collapsed}
          >
            <ListTodoIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 font-medium">{gt`TODO_LIST`}</span>
          </button>
          <button
            type="button"
            onClick={handleStartAdd}
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={gt`Add item`}
          >
            <PlusIcon className="size-3.5" />
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {steps.length > 0 ? (
            <span className="text-3xs tabular-nums text-muted-foreground">
              {`${completedCount} / ${steps.length}`}
            </span>
          ) : null}
          {hasStoredPhases && nativeSteps.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={handleResetToNative}
              aria-label={gt`Sync with agent plan`}
            >
              <RotateCcwIcon className="size-3" />
            </Button>
          ) : null}
          {steps.length > 0 || hasGoal ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={handleClearAll}
              aria-label={gt`Clear TODO_LIST`}
            >
              <Trash2Icon className="size-3" />
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={() => {
              updateSettings({
                autoPlanByThread: { [threadId]: false },
              });
            }}
          >
            <PauseIcon className="size-3" />
            <span>{gt`Pause`}</span>
          </Button>
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            className="flex items-center text-muted-foreground hover:text-foreground"
            aria-label={collapsed ? gt`Click to expand` : gt`Click to collapse`}
          >
            {collapsed ? (
              <ChevronDownIcon className="size-3.5" />
            ) : (
              <ChevronUpIcon className="size-3.5" />
            )}
          </button>
        </div>
      </div>

      {collapsed ? null : (
        <div className="border-t border-border/60 px-3 py-2">
          {steps.length > 0 || addingDraft ? (
            <ol className="space-y-1.5">
              {steps.map((step, index) => {
                const stepNumber = index + 1;
                const isEditing = editingIndex === index;
                const isCompleted = step.status === "completed";
                return (
                  <li key={step.id} className="group flex items-start gap-2.5 text-xs">
                    <button
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => handleToggleStep(index)}
                      aria-label={isCompleted ? gt`Mark step incomplete` : gt`Mark step complete`}
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors hover:border-foreground",
                        isCompleted
                          ? "border-transparent text-muted-foreground"
                          : step.status === "running"
                            ? "border-foreground text-3xs font-medium tabular-nums text-foreground"
                            : "border-border text-3xs tabular-nums text-muted-foreground/70",
                      )}
                    >
                      {isCompleted ? <CheckIcon className="size-3" /> : stepNumber}
                    </button>
                    {isEditing ? (
                      <textarea
                        rows={2}
                        autoFocus
                        value={editingText}
                        placeholder={gt`Enter item...`}
                        onChange={(event) => setEditingText(event.target.value)}
                        onBlur={() => handleCommitEdit(index)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.preventDefault();
                            handleCancelEdit();
                          } else if (event.key === "Enter" && !event.shiftKey) {
                            event.preventDefault();
                            handleCommitEdit(index);
                          }
                        }}
                        className="min-h-10 min-w-0 flex-1 resize-y rounded border border-primary/70 bg-background/80 px-2 py-1 text-xs leading-snug text-foreground outline-none focus:border-primary"
                      />
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => handleStartEdit(index, step)}
                          className={cn(
                            "min-w-0 flex-1 whitespace-pre-wrap break-words pt-0.5 text-left hover:text-foreground",
                            isCompleted
                              ? "text-muted-foreground line-through"
                              : step.status === "running"
                                ? "font-semibold text-foreground"
                                : "text-muted-foreground/80",
                          )}
                        >
                          {step.text}
                        </button>
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => handleRemoveStep(index)}
                          className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground/60 opacity-60 hover:bg-muted hover:text-foreground sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                          aria-label={gt`Remove item`}
                        >
                          <XIcon className="size-3" />
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
              {addingDraft ? (
                <li className="flex items-start gap-2.5 text-xs">
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-border text-3xs tabular-nums text-muted-foreground/70">
                    {steps.length + 1}
                  </span>
                  <textarea
                    rows={2}
                    autoFocus
                    value={newStepText}
                    placeholder={gt`Enter item...`}
                    onChange={(event) => setNewStepText(event.target.value)}
                    onBlur={handleCommitNew}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        suppressNewBlurRef.current = true;
                        setAddingDraft(false);
                        setNewStepText("");
                      } else if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        handleCommitNew();
                      }
                    }}
                    className="min-h-10 min-w-0 flex-1 resize-y rounded border border-primary/70 bg-background/80 px-2 py-1 text-xs leading-snug text-foreground outline-none focus:border-primary"
                  />
                </li>
              ) : null}
            </ol>
          ) : (
            <p className="text-3xs text-muted-foreground">{gt`Click + to add an item`}</p>
          )}
        </div>
      )}
    </div>
  );
}
