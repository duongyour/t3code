import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { UsersIcon } from "lucide-react";

import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { ContextChipPopover } from "../contextChipParts";
import { ThreadContextChip } from "../ThreadContextChip";
import {
  describeThreadIdentityRole,
  normalizeIdentityToken,
  resolveThreadIdentityTag,
} from "./threadIdentity";

export interface ThreadMentionTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId: ProjectId;
  readonly role: string | null;
}

export interface ThreadMentionIndex {
  readonly byToken: ReadonlyMap<string, ReadonlyArray<ThreadMentionTarget>>;
}

export interface ThreadMentionMatch {
  readonly start: number;
  readonly end: number;
  readonly token: string;
  readonly rawText: string;
}

const MENTION_PATTERN = /@([\p{L}\p{N}_.-]+)/gu;
const MENTION_PREFIX_OK = /^$|[\s([{'"`.,;:!?—–-]/;
const EMPTY_INDEX: ThreadMentionIndex = { byToken: new Map() };

function trimTrailingPunctuation(token: string): string {
  return token.replace(/[.,;:!?)]+$/, "");
}

export function matchInlineThreadMentions(text: string): ReadonlyArray<ThreadMentionMatch> {
  if (!text.includes("@")) return [];
  const matches: ThreadMentionMatch[] = [];
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const start = match.index;
    const prev = start === 0 ? "" : text[start - 1]!;
    if (!MENTION_PREFIX_OK.test(prev)) continue;
    const rawToken = match[1] ?? "";
    const token = trimTrailingPunctuation(rawToken);
    if (token.length === 0) continue;
    matches.push({
      start,
      end: start + 1 + token.length,
      token,
      rawText: `@${token}`,
    });
  }
  return matches;
}

function addTarget(
  map: Map<string, ThreadMentionTarget[]>,
  key: string,
  target: ThreadMentionTarget,
): void {
  const normalized = key.trim().toLowerCase();
  if (normalized.length === 0) return;
  const list = map.get(normalized);
  if (list === undefined) {
    map.set(normalized, [target]);
    return;
  }
  if (!list.some((existing) => existing.threadId === target.threadId)) {
    list.push(target);
  }
}

export const threadMentionIndexAtom = Atom.family((key: string) =>
  Atom.make((get): ThreadMentionIndex => {
    const [environmentId, currentThreadId] = key.split("\u0000") as [string, string];
    if (!environmentId) return EMPTY_INDEX;
    const shells = get(environmentThreadShells.threadShellsAtom);
    const settings = get(serverEnvironment.settingsValueAtom(environmentId as EnvironmentId));
    const identities = settings?.threadIdentityByThread ?? {};
    const activeShell = currentThreadId
      ? shells.find(
          (shell) => shell.environmentId === environmentId && shell.id === currentThreadId,
        )
      : undefined;
    const projectId = activeShell?.projectId;
    const byToken = new Map<string, ThreadMentionTarget[]>();

    for (const shell of shells) {
      if (shell.environmentId !== environmentId) continue;
      if (projectId !== undefined && shell.projectId !== projectId) continue;
      const identity = identities[shell.id];
      const target: ThreadMentionTarget = {
        environmentId: shell.environmentId,
        threadId: shell.id,
        title: shell.title,
        projectId: shell.projectId,
        role: identity?.role ?? null,
      };
      const titleToken = normalizeIdentityToken(shell.title);
      if (titleToken.length > 0) addTarget(byToken, titleToken, target);
      if (identity) {
        const tagToken = resolveThreadIdentityTag(identity, shell.title);
        if (tagToken.length > 0) addTarget(byToken, tagToken, target);
        const roleToken = normalizeIdentityToken(identity.role);
        if (roleToken.length > 0) addTarget(byToken, roleToken, target);
      }
    }
    return { byToken };
  }).pipe(Atom.withLabel("thread-mention-index")),
);

export function ThreadMentionChip(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly token: string;
  readonly rawText: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const key = `${props.environmentId}\u0000${props.threadRef?.threadId ?? ""}`;
  const index = useAtomValue(threadMentionIndexAtom(key));
  const targets = index.byToken.get(props.token.toLowerCase());
  if (!targets || targets.length === 0) {
    return <>{props.rawText}</>;
  }
  if (targets.length === 1) {
    const target = targets[0]!;
    return (
      <ThreadContextChip
        record={{
          environmentId: target.environmentId,
          threadId: target.threadId,
          title: target.title,
        }}
        projectId={target.projectId}
        copyMarkdown={props.rawText}
      />
    );
  }
  const roleLabel = describeThreadIdentityRole(props.token, messages);
  return (
    <ContextChipPopover
      kind="thread"
      icon={<UsersIcon />}
      label={props.rawText}
      accessibleLabel={gt`${{ label: props.rawText }} (${{ count: targets.length }})`}
      copyMarkdown={props.rawText}
    >
      <div className="space-y-1.5 p-2 text-sm">
        <div className="px-1.5 text-xs font-medium text-muted-foreground">
          {props.rawText} · {roleLabel}
        </div>
        <div className="flex flex-col gap-0.5">
          {targets.map((target) => (
            <Link
              key={target.threadId}
              to="/$environmentId/$threadId"
              params={{ environmentId: target.environmentId, threadId: target.threadId }}
              className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-xs text-foreground no-underline hover:bg-muted"
            >
              <span className="min-w-0 truncate font-medium">{target.title}</span>
              {target.role ? (
                <span className="shrink-0 text-3xs text-muted-foreground">{target.role}</span>
              ) : null}
            </Link>
          ))}
        </div>
      </div>
    </ContextChipPopover>
  );
}
