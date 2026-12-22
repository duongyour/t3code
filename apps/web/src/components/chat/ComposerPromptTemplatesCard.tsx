import type {
  EnvironmentId,
  ProjectId,
  PromptTemplate,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { formatComposerModelMention } from "@t3tools/client-runtime/composer-model-mentions";
import {
  isInsideMarkdownCode,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import {
  detectComposerTrigger,
  isTriggerAtPromptStart,
  replaceTextRange,
} from "@t3tools/shared/composerTrigger";
import { useGT } from "gt-react";
import {
  FileTextIcon,
  GripHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useId, useRef, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { cn } from "../../lib/utils";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import {
  environmentContextRecord,
  environmentContextReference,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";
import type { ModelEsque } from "./providerIconUtils";
import { useComposerMenuItems } from "./useComposerMenuItems";

const DEFAULT_TEMPLATE_EDITOR_HEIGHT = 156;
const MIN_TEMPLATE_EDITOR_HEIGHT = 96;
const MAX_TEMPLATE_EDITOR_HEIGHT = 520;

export interface TemplateEditorMenuContext {
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly gitCwd: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly pullRequestProjectId: ProjectId | null;
  readonly pullRequestRepository: string | null;
  readonly threadPullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly sideChatAvailable: boolean;
  readonly sideChatDisabledReason: string | null;
  readonly freshSessionAvailable: boolean;
  readonly compactSlashCommandAvailable: boolean;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedProviderSkills: ServerProvider["skills"];
  readonly selectedProviderSlashCommands: ServerProvider["slashCommands"];
  readonly showSkillsInSlashMenu: boolean;
  readonly workspaceSkillsScanning: boolean;
  readonly resolvedTheme: "light" | "dark";
  readonly modelMentions: {
    readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  };
}

function replacementTextForTemplateMenuItem(item: ComposerCommandItem): string | null {
  switch (item.type) {
    case "thread-identity":
      return `@${item.mention} `;
    case "subagent":
      return "@subagent ";
    case "todo_list":
      return "@TODO_LIST ";
    case "thread": {
      const record = threadContextRecord(item.thread, item.label);
      return `${formatInlineContextReference(threadContextReference(record))} `;
    }
    case "environment": {
      const record = environmentContextRecord(item.environmentId, item.label);
      return `${formatInlineContextReference(environmentContextReference(record))} `;
    }
    case "model":
      return `${formatComposerModelMention(item.instanceId, item.model)} `;
    case "path":
      return `@${item.path} `;
    case "pull-request":
      return `#${item.pullRequest.number} `;
    case "skill":
      return `$${item.skill.name} `;
    case "slash-command":
      return `/${item.command} `;
    case "provider-slash-command":
      return `/${item.command.name} `;
    case "prompt-template":
      return null;
  }
}

export function ComposerPromptTemplatesButton({
  open,
  onToggle,
}: {
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={open ? "secondary" : "ghost"}
          size="icon-sm"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onToggle}
          aria-label={gt`Message templates`}
          aria-pressed={open}
        />
      }
      label={gt`Message templates`}
    >
      <FileTextIcon />
    </SharedTooltipTrigger>
  );
}

function TemplateMessageEditor({
  environmentId,
  value,
  editorHeight,
  menuContext,
  placeholder,
  onChange,
  onResizeHeight,
  onSave,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly value: string;
  readonly editorHeight: number;
  readonly menuContext: TemplateEditorMenuContext;
  readonly placeholder: string;
  readonly onChange: (next: string) => void;
  readonly onResizeHeight: (nextHeight: number) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const listId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState(value.length);
  const [highlightedItemId, setHighlightedItemId] = useState<string | null>(null);
  const [menuDismissedKey, setMenuDismissedKey] = useState<string | null>(null);
  const dragStartRef = useRef<{ readonly y: number; readonly height: number } | null>(null);

  const rawTrigger = detectComposerTrigger(value, cursor);
  const trigger = rawTrigger && !isInsideMarkdownCode(value, cursor) ? rawTrigger : null;
  const triggerKey = trigger ? `${trigger.kind}:${trigger.rangeStart}:${trigger.query}` : null;
  const activeTrigger = trigger && triggerKey !== menuDismissedKey ? trigger : null;
  const slashCommandAtPromptStart =
    activeTrigger?.kind === "slash-command" && isTriggerAtPromptStart(value, activeTrigger);

  const { items, isLoading, emptyState } = useComposerMenuItems({
    composerTrigger: activeTrigger,
    environmentId,
    linkedEnvironments: menuContext.linkedEnvironments,
    gitCwd: menuContext.gitCwd,
    activeThreadId: menuContext.activeThreadId,
    pullRequestProjectId: menuContext.pullRequestProjectId,
    pullRequestRepository: menuContext.pullRequestRepository,
    threadPullRequests: menuContext.threadPullRequests,
    sideChatAvailable: menuContext.sideChatAvailable,
    sideChatDisabledReason: menuContext.sideChatDisabledReason,
    freshSessionAvailable: menuContext.freshSessionAvailable,
    compactSlashCommandAvailable: menuContext.compactSlashCommandAvailable,
    slashCommandAtPromptStart,
    selectedProvider: menuContext.selectedProvider,
    selectedProviderSkills: menuContext.selectedProviderSkills,
    selectedProviderSlashCommands: menuContext.selectedProviderSlashCommands,
    showSkillsInSlashMenu: menuContext.showSkillsInSlashMenu,
    workspaceSkillsScanning: menuContext.workspaceSkillsScanning,
    questionAttachmentTarget: null,
    modelMentions: menuContext.modelMentions,
    includePromptTemplates: false,
  });

  const menuOpen = activeTrigger !== null;
  const activeItem = items.find((item) => item.id === highlightedItemId) ?? items[0] ?? null;

  const updateCursorFromElement = (el: HTMLTextAreaElement) => {
    setCursor(el.selectionEnd);
  };

  const applySelection = (item: ComposerCommandItem) => {
    if (!activeTrigger) return;
    const replacement = replacementTextForTemplateMenuItem(item);
    if (replacement === null) return;
    const next = replaceTextRange(
      value,
      activeTrigger.rangeStart,
      activeTrigger.rangeEnd,
      replacement,
    );
    onChange(next.text);
    setCursor(next.cursor);
    setHighlightedItemId(null);
    setMenuDismissedKey(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.cursor, next.cursor);
    });
  };

  return (
    <div className="relative flex min-w-0 flex-1 flex-col gap-1.5">
      {menuOpen ? (
        <div className="absolute right-0 bottom-full left-0 z-30 mb-1.5">
          <ComposerCommandMenu
            listId={listId}
            items={items}
            resolvedTheme={menuContext.resolvedTheme}
            isLoading={isLoading}
            triggerKind={activeTrigger.kind}
            emptyStateText={emptyState}
            activeItemId={activeItem?.id ?? null}
            onHighlightedItemChange={setHighlightedItemId}
            onSelect={applySelection}
          />
        </div>
      ) : null}
      <div className="overflow-hidden rounded-lg border border-primary/70 bg-background/85 focus-within:border-primary">
        <textarea
          ref={textareaRef}
          autoFocus
          spellCheck={false}
          autoCorrect="off"
          value={value}
          placeholder={placeholder}
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listId : undefined}
          style={{ height: editorHeight }}
          onChange={(event) => {
            onChange(event.target.value);
            setCursor(event.target.selectionEnd);
            setMenuDismissedKey(null);
            setHighlightedItemId(null);
          }}
          onSelect={(event) => updateCursorFromElement(event.currentTarget)}
          onClick={(event) => updateCursorFromElement(event.currentTarget)}
          onKeyUp={(event) => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") {
              updateCursorFromElement(event.currentTarget);
            }
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (menuOpen) {
              if (event.key === "ArrowDown" && items.length > 0) {
                event.preventDefault();
                const currentIdx = items.findIndex((item) => item.id === activeItem?.id);
                const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
                setHighlightedItemId(items[nextIdx]!.id);
                return;
              }
              if (event.key === "ArrowUp" && items.length > 0) {
                event.preventDefault();
                const currentIdx = items.findIndex((item) => item.id === activeItem?.id);
                const prevIdx =
                  currentIdx < 0
                    ? items.length - 1
                    : (currentIdx - 1 + items.length) % items.length;
                setHighlightedItemId(items[prevIdx]!.id);
                return;
              }
              if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && activeItem) {
                event.preventDefault();
                applySelection(activeItem);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setMenuDismissedKey(triggerKey);
                return;
              }
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              onSave();
            }
          }}
          className="block w-full resize-none bg-transparent px-3 py-2 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground outline-none"
        />
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={gt`Drag to resize template editor`}
          onPointerDown={(event) => {
            event.preventDefault();
            dragStartRef.current = { y: event.clientY, height: editorHeight };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const start = dragStartRef.current;
            if (!start) return;
            const delta = start.y - event.clientY;
            const clamped = Math.max(
              MIN_TEMPLATE_EDITOR_HEIGHT,
              Math.min(MAX_TEMPLATE_EDITOR_HEIGHT, start.height + delta),
            );
            onResizeHeight(clamped);
          }}
          onPointerUp={(event) => {
            if (dragStartRef.current) {
              dragStartRef.current = null;
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
          }}
          onPointerCancel={() => {
            dragStartRef.current = null;
          }}
          className={cn(
            "flex h-4 w-full cursor-ns-resize items-center justify-center border-t border-border/50 bg-muted/20 text-muted-foreground/60 transition-colors hover:bg-muted/40 hover:text-muted-foreground",
          )}
        >
          <GripHorizontalIcon className="size-3.5" aria-hidden="true" />
        </div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-3xs text-muted-foreground">{gt`Supports @, $, /, # · Ctrl+Enter to save`}</span>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost-muted" onClick={onCancel}>
            {gt`Cancel`}
          </Button>
          <Button type="button" size="xs" onClick={onSave} disabled={value.trim().length === 0}>
            {gt`Save`}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ComposerPromptTemplatesCard({
  environmentId,
  menuContext,
  onInsert,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly menuContext: TemplateEditorMenuContext;
  readonly onInsert: (content: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const templates = useEnvironmentSettings(environmentId, (settings) => settings.promptTemplates);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");
  const [addingDraft, setAddingDraft] = useState(false);
  const [newContent, setNewContent] = useState("");
  const [editorHeight, setEditorHeight] = useState(DEFAULT_TEMPLATE_EDITOR_HEIGHT);
  const nextIdRef = useRef(0);

  const persistTemplates = (next: ReadonlyArray<PromptTemplate>) => {
    updateSettings({ promptTemplates: [...next] });
  };

  const handleStartAdd = () => {
    setEditingId(null);
    setEditingContent("");
    setAddingDraft(true);
    setNewContent("");
  };

  const handleCommitNew = () => {
    const content = newContent;
    setAddingDraft(false);
    setNewContent("");
    if (content.trim().length === 0) return;
    nextIdRef.current += 1;
    const id = `tpl-${Date.now().toString(36)}-${nextIdRef.current}-${Math.random().toString(36).slice(2, 6)}`;
    persistTemplates([...templates, { id, content }]);
  };

  const handleStartEdit = (template: PromptTemplate) => {
    setAddingDraft(false);
    setNewContent("");
    setEditingId(template.id);
    setEditingContent(template.content);
  };

  const handleCommitEdit = (id: string) => {
    const content = editingContent;
    setEditingId(null);
    setEditingContent("");
    if (content.trim().length === 0) return;
    persistTemplates(templates.map((item) => (item.id === id ? { ...item, content } : item)));
  };

  const handleDelete = (id: string) => {
    persistTemplates(templates.filter((item) => item.id !== id));
    if (editingId === id) {
      setEditingId(null);
      setEditingContent("");
    }
  };

  const isEditingAny = addingDraft || editingId !== null;

  return (
    <div
      className="relative mb-1.5 rounded-xl border border-border/80 bg-card/90 text-xs shadow-xs"
      data-composer-prompt-templates-card="true"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium text-foreground">{gt`Message templates`}</span>
          <button
            type="button"
            onClick={handleStartAdd}
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={gt`Add template`}
          >
            <PlusIcon className="size-3.5" />
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {templates.length > 0 ? (
            <span className="text-3xs tabular-nums text-muted-foreground">{templates.length}</span>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={gt`Close`}
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </div>

      <div
        className={cn(
          "border-t border-border/60 px-3 py-2 overflow-y-auto",
          isEditingAny ? "max-h-[65vh]" : "max-h-72",
        )}
      >
        {templates.length > 0 || addingDraft ? (
          <ul className="space-y-1.5">
            {templates.map((template) => {
              const isEditing = editingId === template.id;
              return (
                <li key={template.id} className="group flex items-start gap-2 text-xs">
                  {isEditing ? (
                    <TemplateMessageEditor
                      environmentId={environmentId}
                      value={editingContent}
                      editorHeight={editorHeight}
                      menuContext={menuContext}
                      placeholder={gt`Enter template message...`}
                      onChange={setEditingContent}
                      onResizeHeight={setEditorHeight}
                      onSave={() => handleCommitEdit(template.id)}
                      onCancel={() => {
                        setEditingId(null);
                        setEditingContent("");
                      }}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onInsert(template.content)}
                        className="min-w-0 flex-1 line-clamp-3 whitespace-pre-wrap break-words rounded px-1.5 py-1 text-left text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                      >
                        {template.content}
                      </button>
                      <div className="mt-0.5 flex shrink-0 items-center gap-0.5 opacity-70 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => handleStartEdit(template)}
                          className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                          aria-label={gt`Edit template`}
                        >
                          <PencilIcon className="size-3" />
                        </button>
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => handleDelete(template.id)}
                          className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
                          aria-label={gt`Delete template`}
                        >
                          <Trash2Icon className="size-3" />
                        </button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
            {addingDraft ? (
              <li className="flex items-start gap-2 pt-1">
                <TemplateMessageEditor
                  environmentId={environmentId}
                  value={newContent}
                  editorHeight={editorHeight}
                  menuContext={menuContext}
                  placeholder={gt`Enter template message...`}
                  onChange={setNewContent}
                  onResizeHeight={setEditorHeight}
                  onSave={handleCommitNew}
                  onCancel={() => {
                    setAddingDraft(false);
                    setNewContent("");
                  }}
                />
              </li>
            ) : null}
          </ul>
        ) : (
          <p className="text-3xs text-muted-foreground">{gt`Click + to add a template`}</p>
        )}
      </div>
    </div>
  );
}
