import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts";

export type CompletionTerminalStatus = "completed" | "failed" | "interrupted" | "cancelled";

export interface CompletionNotifyEntry {
  readonly targetThreadId: ThreadId;
  targetTitle: string;
  expectedRunId: RunId | null;
  forcedByCaller: boolean;
  done: boolean;
  deferredForBackgroundWork?: boolean;
  resultRunId?: RunId | null;
  deliveryStartedAtMs?: number;
  status: CompletionTerminalStatus;
  finalMessage: string | null;
  bufferedMessages: string[];
}

export interface CompletionNotifyBatch {
  readonly batchId: string;
  readonly batchKey: string;
  readonly senderThreadId: ThreadId;
  readonly senderProjectId: ProjectId;
  readonly createdAtMs: number;
  readonly entries: Map<string, CompletionNotifyEntry>;
}

export interface ReadyCompletionNotification {
  readonly batchKey: string;
  readonly batchId: string;
  readonly senderThreadId: ThreadId;
  readonly senderProjectId: ProjectId;
  readonly createdAtMs: number;
  readonly reports: ReadonlyArray<{
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly expectedRunId: RunId | null;
    readonly resultRunId?: RunId | null;
    readonly status: CompletionTerminalStatus;
    readonly forcedByCaller: boolean;
    readonly finalMessage: string | null;
    readonly bufferedMessages?: ReadonlyArray<string>;
  }>;
  readonly deliveryStartedAtMs?: number;
}

export interface PersistedCompletionNotifyBatch {
  readonly batchId: string;
  readonly batchKey: string;
  readonly senderThreadId: ThreadId;
  readonly senderProjectId: ProjectId;
  readonly createdAtMs: number;
  readonly entries: ReadonlyArray<CompletionNotifyEntry>;
}

export interface CompletionNotifyPersistence {
  readonly upsert: (
    batch: PersistedCompletionNotifyBatch,
    updatedAtMs: number,
  ) => Promise<void> | void;
  readonly remove: (batchId: string) => Promise<void> | void;
}

const entryKeyFor = (targetThreadId: ThreadId, expectedRunId: RunId | null | undefined): string =>
  `${targetThreadId}\0${expectedRunId ?? "*"}`;

const findEntryForRun = (
  batch: CompletionNotifyBatch,
  targetThreadId: ThreadId,
  runId: RunId | null | undefined,
  options?: { readonly continuationOfRunIds?: ReadonlySet<RunId> | undefined },
): { readonly key: string; readonly entry: CompletionNotifyEntry } | null => {
  if (runId !== undefined && runId !== null) {
    const exactKey = entryKeyFor(targetThreadId, runId);
    const exact = batch.entries.get(exactKey);
    if (exact !== undefined && !exact.done) return { key: exactKey, entry: exact };
  }
  const wildcardKey = entryKeyFor(targetThreadId, null);
  const wildcard = batch.entries.get(wildcardKey);
  if (wildcard !== undefined && !wildcard.done) return { key: wildcardKey, entry: wildcard };
  for (const [key, entry] of batch.entries) {
    if (entry.done || entry.targetThreadId !== targetThreadId) continue;
    if (
      entry.expectedRunId === null ||
      (runId !== undefined &&
        runId !== null &&
        (runId === entry.expectedRunId ||
          (entry.deferredForBackgroundWork === true &&
            options?.continuationOfRunIds?.has(entry.expectedRunId) === true)))
    ) {
      return { key, entry };
    }
  }
  return null;
};

const batchHasPendingTarget = (batch: CompletionNotifyBatch, targetThreadId: ThreadId): boolean => {
  for (const entry of batch.entries.values()) {
    if (entry.targetThreadId === targetThreadId && !entry.done) return true;
  }
  return false;
};

const BATCH_TTL_MS = 6 * 60 * 60 * 1000;
const BATCH_WORK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REPORT_BODY_CHARS = 4_000;
const MAX_MERGED_QUEUED_REPORT_CHARS = 24_000;
const MAX_BUFFERED_MESSAGES_PER_ENTRY = 20;
const MAX_BUFFERED_CHARS_PER_ENTRY = 32_000;
const TRUNCATED_BUFFER_MARKER = "[Earlier progress updates truncated]";

const batches = new Map<string, CompletionNotifyBatch>();
// Finalization removes the batch index before the dispatcher has an accepted receipt.
const delivering = new Map<
  string,
  { threadIds: Set<ThreadId>; createdAtMs: number; batch: CompletionNotifyBatch }
>();

export const hasPendingCompletion = Effect.fn("hasPendingCompletion")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const cutoffMs = nowMs - BATCH_WORK_TTL_MS;
  const pending = yield* sql`
    SELECT 1 FROM thread_completion_batches b
    WHERE MAX(b.updated_at_ms, b.created_at_ms) > ${cutoffMs}
      AND MAX(b.updated_at_ms, b.created_at_ms) > 0
      AND (b.sender_thread_id = ${threadId} OR EXISTS (
        SELECT 1 FROM json_each(b.entries_json) e
        WHERE json_extract(e.value,'$.targetThreadId') = ${threadId}
      ))
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  if (pending.length) return true;
  const isFresh = (createdAtMs: number) =>
    createdAtMs <= 0 || nowMs <= 0 || nowMs - createdAtMs < BATCH_WORK_TTL_MS;
  for (const batch of batches.values()) {
    if (!isFresh(batch.createdAtMs)) continue;
    if (batch.senderThreadId === threadId) return true;
    for (const entry of batch.entries.values()) if (entry.targetThreadId === threadId) return true;
  }
  for (const batch of delivering.values()) {
    if (isFresh(batch.createdAtMs) && batch.threadIds.has(threadId)) return true;
  }
  return false;
});
const targetToBatchKeys = new Map<ThreadId, Set<string>>();
let batchSequence = 0;
let registeredPersistence: CompletionNotifyPersistence | null = null;

function addTargetBatchKey(targetThreadId: ThreadId, batchKey: string): void {
  let keys = targetToBatchKeys.get(targetThreadId);
  if (keys === undefined) {
    keys = new Set();
    targetToBatchKeys.set(targetThreadId, keys);
  }
  keys.add(batchKey);
}

function removeTargetBatchKey(targetThreadId: ThreadId, batchKey: string): void {
  const keys = targetToBatchKeys.get(targetThreadId);
  if (keys === undefined) return;
  keys.delete(batchKey);
  if (keys.size === 0) {
    targetToBatchKeys.delete(targetThreadId);
  }
}

function serializeBatch(batch: CompletionNotifyBatch): PersistedCompletionNotifyBatch {
  return {
    batchId: batch.batchId,
    batchKey: batch.batchKey,
    senderThreadId: batch.senderThreadId,
    senderProjectId: batch.senderProjectId,
    createdAtMs: batch.createdAtMs,
    entries: Array.from(batch.entries.values(), (entry) => ({
      targetThreadId: entry.targetThreadId,
      targetTitle: entry.targetTitle,
      expectedRunId: entry.expectedRunId,
      forcedByCaller: entry.forcedByCaller,
      done: entry.done,
      ...(entry.deferredForBackgroundWork === true ? { deferredForBackgroundWork: true } : {}),
      ...(entry.resultRunId === undefined ? {} : { resultRunId: entry.resultRunId }),
      ...(entry.deliveryStartedAtMs === undefined
        ? {}
        : { deliveryStartedAtMs: entry.deliveryStartedAtMs }),
      status: entry.status,
      finalMessage: entry.finalMessage,
      bufferedMessages: [...entry.bufferedMessages],
    })),
  };
}

function persistBatchUpsert(batch: CompletionNotifyBatch, updatedAtMs: number): Promise<void> {
  if (registeredPersistence === null) {
    return Promise.resolve();
  }
  try {
    return Promise.resolve(registeredPersistence.upsert(serializeBatch(batch), updatedAtMs));
  } catch (error) {
    return Promise.reject(error);
  }
}

function persistBatchRemove(batchId: string): Promise<void> {
  if (registeredPersistence === null) {
    return Promise.resolve();
  }
  try {
    return Promise.resolve(registeredPersistence.remove(batchId));
  } catch (error) {
    return Promise.reject(error);
  }
}

export function setCompletionNotificationPersistence(
  persistence: CompletionNotifyPersistence | null,
): void {
  registeredPersistence = persistence;
}

export function restoreCompletionNotifyBatches(
  persistedBatches: ReadonlyArray<PersistedCompletionNotifyBatch>,
  nowMs: number,
): ReadonlyArray<CompletionNotifyBatch> {
  const restored: CompletionNotifyBatch[] = [];
  for (const raw of persistedBatches) {
    const deliveryStartedAtMs = raw.entries.reduce<number | undefined>(
      (earliest, item) =>
        item.deliveryStartedAtMs === undefined
          ? earliest
          : earliest === undefined
            ? item.deliveryStartedAtMs
            : Math.min(earliest, item.deliveryStartedAtMs),
      undefined,
    );
    const expiredByDelivery =
      deliveryStartedAtMs !== undefined &&
      deliveryStartedAtMs > 0 &&
      nowMs > 0 &&
      nowMs - deliveryStartedAtMs >= BATCH_TTL_MS;
    const expiredByWork =
      deliveryStartedAtMs === undefined &&
      nowMs > 0 &&
      raw.createdAtMs > 0 &&
      nowMs - raw.createdAtMs >= BATCH_WORK_TTL_MS;
    if (expiredByDelivery || expiredByWork || (raw.createdAtMs <= 0 && nowMs <= 0)) {
      persistBatchRemove(raw.batchId);
      continue;
    }
    const createdAtMs = raw.createdAtMs > 0 ? raw.createdAtMs : nowMs;
    if (raw.entries.length === 0) {
      persistBatchRemove(raw.batchId);
      continue;
    }
    const seqMatch = /:(\d+):[^:]+$/.exec(raw.batchId);
    if (seqMatch !== null) {
      const parsedSeq = Number(seqMatch[1]);
      if (Number.isFinite(parsedSeq) && parsedSeq > batchSequence) {
        batchSequence = parsedSeq;
      }
    }
    const entries = new Map<string, CompletionNotifyEntry>();
    for (const entry of raw.entries) {
      entries.set(entryKeyFor(entry.targetThreadId, entry.expectedRunId), {
        targetThreadId: entry.targetThreadId,
        targetTitle: entry.targetTitle,
        expectedRunId: entry.expectedRunId,
        forcedByCaller: entry.forcedByCaller === true,
        done: entry.done === true,
        ...(entry.deferredForBackgroundWork === true ? { deferredForBackgroundWork: true } : {}),
        ...(entry.resultRunId === undefined ? {} : { resultRunId: entry.resultRunId }),
        ...(entry.deliveryStartedAtMs === undefined
          ? {}
          : { deliveryStartedAtMs: entry.deliveryStartedAtMs }),
        status: entry.status,
        finalMessage: entry.finalMessage,
        bufferedMessages: boundBufferedMessages(entry.bufferedMessages),
      });
    }
    const batch: CompletionNotifyBatch = {
      batchId: raw.batchId,
      batchKey: raw.batchKey,
      senderThreadId: raw.senderThreadId,
      senderProjectId: raw.senderProjectId,
      createdAtMs,
      entries,
    };
    if (raw.createdAtMs <= 0 && createdAtMs > 0) {
      persistBatchUpsert(batch, createdAtMs);
    }
    batches.set(batch.batchKey, batch);
    for (const entry of batch.entries.values()) {
      if (!entry.done) {
        addTargetBatchKey(entry.targetThreadId, batch.batchKey);
      }
    }
    const ready = finalizeBatchIfReady(batch, batch.createdAtMs);
    if (ready !== null) {
      dispatchNotification(ready);
      continue;
    }
    restored.push(batch);
  }
  return restored;
}

function evictExpiredBatches(nowMs: number): void {
  if (nowMs <= 0) return;
  for (const [id, batch] of delivering) {
    const deliveryStartedAtMs = Array.from(batch.batch.entries.values()).reduce<number | undefined>(
      (earliest, item) =>
        item.deliveryStartedAtMs === undefined
          ? earliest
          : earliest === undefined
            ? item.deliveryStartedAtMs
            : Math.min(earliest, item.deliveryStartedAtMs),
      undefined,
    );
    const budgetStart = deliveryStartedAtMs ?? batch.createdAtMs;
    if (budgetStart > 0 && nowMs - budgetStart >= BATCH_TTL_MS) {
      delivering.delete(id);
    }
  }
  for (const [batchKey, batch] of batches) {
    if (batch.createdAtMs <= 0 || nowMs - batch.createdAtMs < BATCH_WORK_TTL_MS) continue;
    let hasPendingEntries = false;
    for (const entry of batch.entries.values()) {
      if (!entry.done) hasPendingEntries = true;
      removeTargetBatchKey(entry.targetThreadId, batchKey);
    }
    if (hasPendingEntries) {
      // oxlint-disable-next-line effecttsgo/global-console -- Synchronous eviction helper runs outside Effect.
      console.warn("Completion batch expired before completion", {
        batchId: batch.batchId,
        senderThreadId: batch.senderThreadId,
        ttlMs: BATCH_WORK_TTL_MS,
      });
    }
    batches.delete(batchKey);
    persistBatchRemove(batch.batchId);
  }
}

function finalizeBatchIfReady(
  batch: CompletionNotifyBatch,
  updatedAtMs = batch.createdAtMs,
  persistencePromises?: Array<Promise<void>>,
): ReadyCompletionNotification | null {
  for (const item of batch.entries.values()) {
    if (!item.done) return null;
  }
  batches.delete(batch.batchKey);
  for (const entry of batch.entries.values()) {
    removeTargetBatchKey(entry.targetThreadId, batch.batchKey);
  }
  delivering.set(batch.batchId, {
    threadIds: new Set([
      batch.senderThreadId,
      ...Array.from(batch.entries.values(), (entry) => entry.targetThreadId),
    ]),
    createdAtMs: batch.createdAtMs,
    batch,
  });
  // Keep persisted until the dispatcher confirms delivery so restarts replay undelivered batches.
  const upsertPromise = persistBatchUpsert(batch, updatedAtMs);
  if (persistencePromises !== undefined) {
    persistencePromises.push(upsertPromise);
  }
  const deliveryStartedAtMs = Array.from(batch.entries.values()).reduce<number | undefined>(
    (earliest, item) =>
      item.deliveryStartedAtMs === undefined
        ? earliest
        : earliest === undefined
          ? item.deliveryStartedAtMs
          : Math.min(earliest, item.deliveryStartedAtMs),
    undefined,
  );
  return {
    batchKey: batch.batchKey,
    batchId: batch.batchId,
    senderThreadId: batch.senderThreadId,
    senderProjectId: batch.senderProjectId,
    createdAtMs: batch.createdAtMs,
    ...(deliveryStartedAtMs === undefined ? {} : { deliveryStartedAtMs }),
    reports: Array.from(batch.entries.values(), (item) => ({
      targetThreadId: item.targetThreadId,
      targetTitle: item.targetTitle,
      expectedRunId: item.expectedRunId,
      ...(item.resultRunId === undefined ? {} : { resultRunId: item.resultRunId }),
      status: item.status,
      forcedByCaller: item.forcedByCaller,
      finalMessage: item.finalMessage,
      ...(item.bufferedMessages.length > 0 ? { bufferedMessages: [...item.bufferedMessages] } : {}),
    })),
  };
}

export function hasCompletionNotifyEntry(input: {
  readonly senderThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly expectedRunId: RunId;
}): boolean {
  const batchKeys = targetToBatchKeys.get(input.targetThreadId);
  if (batchKeys === undefined) return false;
  for (const batchKey of batchKeys) {
    const batch = batches.get(batchKey);
    if (batch === undefined || batch.senderThreadId !== input.senderThreadId) continue;
    if (batch.entries.has(entryKeyFor(input.targetThreadId, input.expectedRunId))) {
      return true;
    }
  }
  return false;
}

export function recordBatchDeliveryStarted(batchId: string, startedAtMs: number): void {
  const entry = delivering.get(batchId);
  if (entry === undefined) return;
  let updated = false;
  for (const item of entry.batch.entries.values()) {
    if (item.deliveryStartedAtMs === undefined) {
      item.deliveryStartedAtMs = startedAtMs;
      updated = true;
    }
  }
  if (updated) {
    persistBatchUpsert(entry.batch, startedAtMs);
  }
}

export function markBatchDelivered(batchId: string): void {
  delivering.delete(batchId);
  persistBatchRemove(batchId);
}

export function markBatchExpired(batchId: string): void {
  delivering.delete(batchId);
  persistBatchRemove(batchId);
}

function dispatchNotification(ready: ReadyCompletionNotification): void {
  if (registeredDispatcher === null) return;
  try {
    void registeredDispatcher(ready);
  } catch {
    // Ignore dispatcher failures so turn completion is never blocked.
  }
}

function sanitizeTitleForMarkdown(title: string): string {
  return title
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\`*_[\]<>#])/g, "\\$1")
    .trim();
}

function truncateReportBody(body: string): string {
  if (body.length <= MAX_REPORT_BODY_CHARS) return body;
  return `${body.slice(0, MAX_REPORT_BODY_CHARS)}\n… (truncated)`;
}

export function registerCompletionNotify(input: {
  readonly batchKey: string;
  readonly senderThreadId: ThreadId;
  readonly senderProjectId: ProjectId;
  readonly targetThreadId: ThreadId;
  readonly targetTitle: string;
  readonly expectedRunId?: RunId | null;
  readonly forcedByCaller?: boolean;
  readonly preserveExistingBatchIfSameRun?: boolean;
  readonly nowMs?: number;
  readonly nonce?: string;
}): Promise<void> {
  if (input.senderThreadId === input.targetThreadId) return Promise.resolve();
  const nowMs = input.nowMs ?? 0;
  if (nowMs > 0) evictExpiredBatches(nowMs);
  const existingBatchKeys = targetToBatchKeys.get(input.targetThreadId);
  const flushedPrevious: ReadyCompletionNotification[] = [];
  if (existingBatchKeys !== undefined) {
    for (const previousBatchKey of Array.from(existingBatchKeys)) {
      if (previousBatchKey === input.batchKey) continue;
      const previousBatch = batches.get(previousBatchKey);
      if (previousBatch === undefined) {
        removeTargetBatchKey(input.targetThreadId, previousBatchKey);
        continue;
      }
      // Never let a different sender (e.g. AUDIT/HELIUM) steal a worker from another sender's batch.
      if (previousBatch.senderThreadId !== input.senderThreadId) continue;
      const matched = findEntryForRun(previousBatch, input.targetThreadId, input.expectedRunId);
      if (matched === null) continue;
      const { key: matchedKey, entry: existingEntry } = matched;
      if (
        input.preserveExistingBatchIfSameRun === true &&
        !existingEntry.done &&
        existingEntry.expectedRunId !== null &&
        input.expectedRunId === existingEntry.expectedRunId
      ) {
        existingEntry.targetTitle = input.targetTitle;
        existingEntry.forcedByCaller =
          existingEntry.forcedByCaller || input.forcedByCaller === true;
        return persistBatchUpsert(previousBatch, nowMs);
      }
      // Only move an existing entry when it tracks the same run (or an untyped run).
      if (
        existingEntry.expectedRunId !== null &&
        input.expectedRunId !== undefined &&
        input.expectedRunId !== null &&
        existingEntry.expectedRunId !== input.expectedRunId
      ) {
        continue;
      }
      previousBatch.entries.delete(matchedKey);
      if (!batchHasPendingTarget(previousBatch, input.targetThreadId)) {
        removeTargetBatchKey(input.targetThreadId, previousBatchKey);
      }
      if (previousBatch.entries.size === 0) {
        batches.delete(previousBatchKey);
        persistBatchRemove(previousBatch.batchId);
      } else {
        const flushed = finalizeBatchIfReady(previousBatch, nowMs);
        if (flushed !== null) {
          flushedPrevious.push(flushed);
        } else {
          persistBatchUpsert(previousBatch, nowMs);
        }
      }
    }
  }
  let batch = batches.get(input.batchKey);
  if (batch === undefined) {
    batchSequence += 1;
    const nonce = input.nonce ?? nowMs.toString(36);
    batch = {
      batchId: `${input.batchKey}:${batchSequence}:${nonce}`,
      batchKey: input.batchKey,
      senderThreadId: input.senderThreadId,
      senderProjectId: input.senderProjectId,
      createdAtMs: nowMs,
      entries: new Map(),
    };
    batches.set(input.batchKey, batch);
  }
  let persistencePromise: Promise<void>;
  const targetEntryKey = entryKeyFor(input.targetThreadId, input.expectedRunId ?? null);
  const existing = batch.entries.get(targetEntryKey);
  if (
    existing !== undefined &&
    existing.expectedRunId !== null &&
    input.expectedRunId === existing.expectedRunId
  ) {
    existing.targetTitle = input.targetTitle;
    existing.forcedByCaller = existing.forcedByCaller || input.forcedByCaller === true;
    addTargetBatchKey(input.targetThreadId, input.batchKey);
    persistencePromise = persistBatchUpsert(batch, nowMs);
  } else {
    batch.entries.set(targetEntryKey, {
      targetThreadId: input.targetThreadId,
      targetTitle: input.targetTitle,
      expectedRunId: input.expectedRunId ?? null,
      forcedByCaller: input.forcedByCaller === true,
      done: false,
      status: "completed",
      finalMessage: null,
      bufferedMessages: [],
    });
    addTargetBatchKey(input.targetThreadId, input.batchKey);
    persistencePromise = persistBatchUpsert(batch, nowMs);
  }
  for (const flushed of flushedPrevious) {
    dispatchNotification(flushed);
  }
  return persistencePromise;
}

export function unregisterCompletionNotify(input: {
  readonly senderThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly expectedRunId?: RunId | null;
  readonly nowMs?: number;
}): Promise<void> {
  const nowMs = input.nowMs ?? 0;
  if (nowMs > 0) evictExpiredBatches(nowMs);
  const existingBatchKeys = targetToBatchKeys.get(input.targetThreadId);
  if (existingBatchKeys === undefined) return Promise.resolve();
  const persistencePromises: Array<Promise<void>> = [];
  const flushedList: ReadyCompletionNotification[] = [];
  for (const batchKey of Array.from(existingBatchKeys)) {
    const batch = batches.get(batchKey);
    if (batch === undefined) {
      removeTargetBatchKey(input.targetThreadId, batchKey);
      continue;
    }
    if (batch.senderThreadId !== input.senderThreadId) continue;
    const matched = findEntryForRun(batch, input.targetThreadId, input.expectedRunId);
    if (matched === null || matched.entry.done) continue;
    const { key: matchedKey, entry } = matched;
    if (
      input.expectedRunId !== undefined &&
      input.expectedRunId !== null &&
      entry.expectedRunId !== null &&
      entry.expectedRunId !== input.expectedRunId
    ) {
      continue;
    }
    batch.entries.delete(matchedKey);
    if (!batchHasPendingTarget(batch, input.targetThreadId)) {
      removeTargetBatchKey(input.targetThreadId, batchKey);
    }
    if (batch.entries.size === 0) {
      batches.delete(batchKey);
      persistencePromises.push(persistBatchRemove(batch.batchId));
    } else {
      const flushed = finalizeBatchIfReady(batch, nowMs, persistencePromises);
      if (flushed !== null) {
        flushedList.push(flushed);
      } else {
        persistencePromises.push(persistBatchUpsert(batch, nowMs));
      }
    }
  }
  for (const flushed of flushedList) {
    dispatchNotification(flushed);
  }
  return persistencePromises.length === 0
    ? Promise.resolve()
    : Promise.all(persistencePromises).then(() => undefined);
}

function boundBufferedMessages(messages: ReadonlyArray<string>): string[] {
  const maxSingleChars = MAX_BUFFERED_CHARS_PER_ENTRY - TRUNCATED_BUFFER_MARKER.length;
  const bounded: string[] = [];
  let truncated = false;
  for (const raw of messages) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === TRUNCATED_BUFFER_MARKER) continue;
    if (bounded.at(-1) === trimmed) continue;
    if (trimmed.length > MAX_BUFFERED_CHARS_PER_ENTRY) {
      bounded.push(trimmed.slice(0, Math.max(0, maxSingleChars)));
      truncated = true;
    } else {
      bounded.push(trimmed);
    }
  }
  let totalChars = bounded.reduce((sum, item) => sum + item.length, 0);
  while (
    bounded.length > 1 &&
    (bounded.length > MAX_BUFFERED_MESSAGES_PER_ENTRY - 1 ||
      totalChars + TRUNCATED_BUFFER_MARKER.length > MAX_BUFFERED_CHARS_PER_ENTRY)
  ) {
    const removed = bounded.shift()!;
    totalChars -= removed.length;
    truncated = true;
  }
  if (
    truncated &&
    bounded[0] !== TRUNCATED_BUFFER_MARKER &&
    bounded.length < MAX_BUFFERED_MESSAGES_PER_ENTRY &&
    totalChars + TRUNCATED_BUFFER_MARKER.length <= MAX_BUFFERED_CHARS_PER_ENTRY
  ) {
    bounded.unshift(TRUNCATED_BUFFER_MARKER);
  }
  return bounded;
}

export function recordBufferedBatchReport(input: {
  readonly targetThreadId: ThreadId;
  readonly senderThreadId: ThreadId;
  readonly activeRunId?: RunId | null;
  readonly message: string;
  readonly allowWhenUnchecked?: boolean;
  readonly nowMs?: number;
}): boolean {
  if (input.nowMs !== undefined) evictExpiredBatches(input.nowMs);
  const batchKeys = targetToBatchKeys.get(input.targetThreadId);
  if (batchKeys === undefined) return false;
  for (const batchKey of batchKeys) {
    const batch = batches.get(batchKey);
    if (batch === undefined || batch.senderThreadId !== input.senderThreadId) continue;
    const matched = findEntryForRun(batch, input.targetThreadId, input.activeRunId);
    if (matched === null || matched.entry.done) continue;
    const { entry } = matched;
    if (
      entry.expectedRunId !== null &&
      input.activeRunId !== undefined &&
      input.activeRunId !== entry.expectedRunId
    ) {
      continue;
    }
    if (!entry.forcedByCaller && input.allowWhenUnchecked === false) continue;
    const trimmed = input.message.trim();
    if (trimmed.length > 0 && entry.bufferedMessages.at(-1) !== trimmed) {
      entry.bufferedMessages = boundBufferedMessages([...entry.bufferedMessages, trimmed]);
      persistBatchUpsert(batch, input.nowMs ?? batch.createdAtMs);
    }
    return true;
  }
  return false;
}

function markTargetCompletedAll(input: {
  readonly targetThreadId: ThreadId;
  readonly finalMessage: string | null;
  readonly runId?: RunId | null;
  readonly status?: CompletionTerminalStatus;
  readonly nowMs?: number;
  readonly continuationOfRunIds?: ReadonlySet<RunId> | undefined;
}): ReadonlyArray<ReadyCompletionNotification> {
  if (input.nowMs !== undefined) evictExpiredBatches(input.nowMs);
  const batchKeys = targetToBatchKeys.get(input.targetThreadId);
  if (batchKeys === undefined) return [];
  const readyNotifications: ReadyCompletionNotification[] = [];
  for (const batchKey of Array.from(batchKeys)) {
    const batch = batches.get(batchKey);
    if (batch === undefined) {
      removeTargetBatchKey(input.targetThreadId, batchKey);
      continue;
    }
    const matched = findEntryForRun(batch, input.targetThreadId, input.runId, {
      continuationOfRunIds: input.continuationOfRunIds,
    });
    if (matched === null) {
      if (!batchHasPendingTarget(batch, input.targetThreadId)) {
        removeTargetBatchKey(input.targetThreadId, batchKey);
      }
      continue;
    }
    const { entry } = matched;
    if (entry.done) continue;
    if (
      entry.expectedRunId !== null &&
      input.runId !== entry.expectedRunId &&
      !(
        entry.deferredForBackgroundWork === true &&
        input.continuationOfRunIds?.has(entry.expectedRunId) === true
      )
    ) {
      continue;
    }
    entry.done = true;
    entry.resultRunId = input.runId ?? entry.expectedRunId;
    if (input.status !== undefined) {
      entry.status = input.status;
    }
    if (input.finalMessage !== null && input.finalMessage.trim().length > 0) {
      entry.finalMessage = input.finalMessage;
    }
    const ready = finalizeBatchIfReady(batch, input.nowMs ?? batch.createdAtMs);
    if (ready !== null) {
      readyNotifications.push(ready);
    } else {
      persistBatchUpsert(batch, input.nowMs ?? batch.createdAtMs);
    }
  }
  return readyNotifications;
}

export function markTargetCompleted(input: {
  readonly targetThreadId: ThreadId;
  readonly finalMessage: string | null;
  readonly runId?: RunId | null;
  readonly status?: CompletionTerminalStatus;
  readonly nowMs?: number;
}): ReadyCompletionNotification | null {
  return markTargetCompletedAll(input)[0] ?? null;
}

export type CompletionNotificationDispatcher = (
  notification: ReadyCompletionNotification,
) => Promise<void> | void;

let registeredDispatcher: CompletionNotificationDispatcher | null = null;

export function setCompletionNotificationDispatcher(
  dispatcher: CompletionNotificationDispatcher | null,
): void {
  registeredDispatcher = dispatcher;
}

export function getDeferredCompletionTargetIds(): ReadonlyArray<ThreadId> {
  const targetIds = new Set<ThreadId>();
  for (const batch of batches.values()) {
    for (const entry of batch.entries.values()) {
      if (!entry.done && entry.deferredForBackgroundWork === true) {
        targetIds.add(entry.targetThreadId);
      }
    }
  }
  return Array.from(targetIds);
}

export function hasPendingCompletionTarget(targetThreadId: ThreadId): boolean {
  const batchKeys = targetToBatchKeys.get(targetThreadId);
  if (batchKeys === undefined) return false;
  for (const batchKey of batchKeys) {
    const batch = batches.get(batchKey);
    if (batch !== undefined && batchHasPendingTarget(batch, targetThreadId)) {
      return true;
    }
  }
  return false;
}

export function getPendingCompletionTargetIds(): ReadonlyArray<ThreadId> {
  const targets = new Set<ThreadId>();
  for (const batch of batches.values()) {
    for (const entry of batch.entries.values()) {
      if (!entry.done) {
        targets.add(entry.targetThreadId);
      }
    }
  }
  return Array.from(targets);
}

export function deferCompletionNotifyForBackgroundWork(input: {
  readonly targetThreadId: ThreadId;
  readonly runId?: RunId | null;
  readonly nowMs?: number;
}): void {
  const batchKeys = targetToBatchKeys.get(input.targetThreadId);
  if (batchKeys === undefined) return;
  for (const batchKey of batchKeys) {
    const batch = batches.get(batchKey);
    if (batch === undefined) continue;
    if (input.runId === undefined) {
      let updated = false;
      for (const entry of batch.entries.values()) {
        if (
          entry.targetThreadId === input.targetThreadId &&
          !entry.done &&
          entry.deferredForBackgroundWork !== true
        ) {
          entry.deferredForBackgroundWork = true;
          updated = true;
        }
      }
      if (updated) {
        persistBatchUpsert(batch, input.nowMs ?? batch.createdAtMs);
      }
      continue;
    }
    const matched = findEntryForRun(batch, input.targetThreadId, input.runId);
    if (
      matched === null ||
      matched.entry.done ||
      matched.entry.deferredForBackgroundWork === true
    ) {
      continue;
    }
    matched.entry.deferredForBackgroundWork = true;
    persistBatchUpsert(batch, input.nowMs ?? batch.createdAtMs);
  }
}

export function retargetCompletionNotify(input: {
  readonly targetThreadId: ThreadId;
  readonly fromRunId: RunId;
  readonly toRunId: RunId;
  readonly nowMs?: number;
}): void {
  if (input.fromRunId === input.toRunId) return;
  const batchKeys = targetToBatchKeys.get(input.targetThreadId);
  if (batchKeys === undefined) return;
  for (const batchKey of batchKeys) {
    const batch = batches.get(batchKey);
    if (batch === undefined) continue;
    const fromKey = entryKeyFor(input.targetThreadId, input.fromRunId);
    const entry = batch.entries.get(fromKey);
    if (entry === undefined || entry.done) continue;
    const toKey = entryKeyFor(input.targetThreadId, input.toRunId);
    const existingTarget = batch.entries.get(toKey);
    batch.entries.delete(fromKey);
    if (existingTarget === undefined) {
      entry.expectedRunId = input.toRunId;
      batch.entries.set(toKey, entry);
    } else if (entry.forcedByCaller && !existingTarget.forcedByCaller) {
      existingTarget.forcedByCaller = true;
    }
    persistBatchUpsert(batch, input.nowMs ?? batch.createdAtMs);
  }
}

export function triggerCompletionNotify(input: {
  readonly targetThreadId: ThreadId;
  readonly finalMessage: string | null;
  readonly runId?: RunId | null;
  readonly status?: CompletionTerminalStatus;
  readonly nowMs?: number;
  readonly continuationOfRunIds?: ReadonlySet<RunId> | undefined;
}): void {
  if (registeredDispatcher === null) return;
  for (const ready of markTargetCompletedAll(input)) {
    dispatchNotification(ready);
  }
}

export function composeAssistantRunReport(
  items: ReadonlyArray<{
    readonly text: string;
    readonly phase?: "commentary" | "partial_answer" | "final_answer" | undefined;
  }>,
): string | null {
  const nonEmpty = items
    .map((item) => ({ text: item.text.trim(), phase: item.phase }))
    .filter((item) => item.text.length > 0);
  if (nonEmpty.length === 0) return null;
  const substantive = nonEmpty.filter((item) => item.phase !== "commentary");
  const candidates = substantive.length > 0 ? substantive : [nonEmpty[nonEmpty.length - 1]!];
  const deduped: string[] = [];
  for (const item of candidates) {
    if (deduped.at(-1) !== item.text) {
      deduped.push(item.text);
    }
  }
  if (deduped.length === 1) return deduped[0]!;
  const separator = "\n\n---\n\n";
  const joined = deduped.join(separator);
  if (joined.length <= MAX_REPORT_BODY_CHARS) return joined;
  const last = deduped[deduped.length - 1]!;
  if (last.length >= MAX_REPORT_BODY_CHARS) {
    return last;
  }
  const remaining = MAX_REPORT_BODY_CHARS - last.length - separator.length;
  if (remaining <= 0) return last;
  const earlierJoined = deduped.slice(0, -1).join(separator);
  if (earlierJoined.length <= remaining) {
    return `${earlierJoined}${separator}${last}`;
  }
  const clippedEarlier =
    remaining > 20 ? `${earlierJoined.slice(0, remaining - 14).trimEnd()}\n… (truncated)` : "";
  return clippedEarlier.length > 0 ? `${clippedEarlier}${separator}${last}` : last;
}

function formatStatusLabel(status: CompletionTerminalStatus): string {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
      return "cancelled";
  }
}

function formatMentionToken(title: string): string {
  const token = title
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_.-]/gu, "");
  return token.length > 0 ? token : sanitizeTitleForMarkdown(title);
}

export function createContinuationLineageResolver(
  runs: ReadonlyArray<{
    readonly id: RunId;
    readonly accountRotationOfRunId?: RunId | undefined;
    readonly restartContinuationOfRunId?: RunId | undefined;
    readonly steerFollowUpOfRunId?: RunId | undefined;
  }>,
  messages: ReadonlyArray<{
    readonly runId?: RunId | null | undefined;
    readonly delegatedCompletion?: { readonly parentRunId?: RunId | undefined } | undefined;
    readonly notification?: { readonly sourceRunId?: RunId | undefined } | undefined;
  }>,
): (startRunId: RunId) => ReadonlySet<RunId> {
  const runsById = new Map(runs.map((run) => [run.id, run] as const));
  const messagesByRun = new Map<RunId, Array<(typeof messages)[number]>>();
  for (const message of messages) {
    if (message.runId == null) continue;
    const list = messagesByRun.get(message.runId) ?? [];
    list.push(message);
    messagesByRun.set(message.runId, list);
  }
  return (startRunId: RunId): ReadonlySet<RunId> => {
    const lineage = new Set<RunId>([startRunId]);
    const queue: Array<RunId> = [startRunId];
    while (queue.length > 0) {
      const currentId = queue.shift()!;
      const current = runsById.get(currentId);
      for (const parentRunId of [
        current?.restartContinuationOfRunId,
        current?.accountRotationOfRunId,
        current?.steerFollowUpOfRunId,
      ]) {
        if (parentRunId !== undefined && !lineage.has(parentRunId)) {
          lineage.add(parentRunId);
          queue.push(parentRunId);
        }
      }
      for (const message of messagesByRun.get(currentId) ?? []) {
        const parentRunId =
          message.delegatedCompletion?.parentRunId ?? message.notification?.sourceRunId;
        if (parentRunId !== undefined && !lineage.has(parentRunId)) {
          lineage.add(parentRunId);
          queue.push(parentRunId);
        }
      }
    }
    return lineage;
  };
}

export function collectContinuationLineage(
  runs: Parameters<typeof createContinuationLineageResolver>[0],
  messages: Parameters<typeof createContinuationLineageResolver>[1],
  startRunId: RunId,
): ReadonlySet<RunId> {
  return createContinuationLineageResolver(runs, messages)(startRunId);
}

const URGENT_REPORT_SECTION_RE = /^\s*\[(urgent|critical|p0)\]/i;
const NOTIFICATION_HEADER_RE =
  /^(?:@[^\n]+\([^)]+\):|Threads (?:completed|finished) \([^\n]+\):)\s*\n+/i;
const MARKDOWN_HEADING_LINE_RE = /^#{1,6}[ \t]+.*$/;

function stripFencedCodeBlocks(text: string): string {
  const lines = text.split("\n");
  const out: Array<string> = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === null) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch !== null) {
        fenceChar = openMatch[1]![0] as "`" | "~";
        fenceLen = openMatch[1]!.length;
        continue;
      }
      out.push(line);
    } else {
      const closeRe = fenceChar === "`" ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
      if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

export function isUrgentCompletionMessageText(text: string): boolean {
  const normalized = stripFencedCodeBlocks(text.replace(/\r\n?/g, "\n"));
  const withoutHeader = normalized.replace(NOTIFICATION_HEADER_RE, "");
  return withoutHeader.split(/\n\n(?=### )|\n\n---\n\n/).some((section) => {
    const withoutHeadings = section
      .split("\n")
      .filter((line) => !MARKDOWN_HEADING_LINE_RE.test(line))
      .join("\n");
    return withoutHeadings.split(/\n\n---\n\n/).some((part) => URGENT_REPORT_SECTION_RE.test(part));
  });
}

export function isUrgentCompletionReport(report: {
  readonly status?: CompletionTerminalStatus | undefined;
  readonly finalMessage?: string | null | undefined;
}): boolean {
  return (
    report.status === "failed" ||
    (report.finalMessage != null && isUrgentCompletionMessageText(report.finalMessage))
  );
}

export function formatCompletionNotificationMessage(
  reports: ReadyCompletionNotification["reports"],
): string {
  const safeTitle = (title: string) => sanitizeTitleForMarkdown(title);
  const allCompleted = reports.every((report) => report.status === "completed");
  const header =
    reports.length === 1
      ? `@${formatMentionToken(reports[0]!.targetTitle)} (${formatStatusLabel(reports[0]!.status)}):`
      : allCompleted
        ? `Threads completed (${reports.map((r) => `@${formatMentionToken(r.targetTitle)}`).join(", ")}):`
        : `Threads finished (${reports.map((r) => `@${formatMentionToken(r.targetTitle)} [${formatStatusLabel(r.status)}]`).join(", ")}):`;
  const sections = reports.map((report) => {
    const body = report.finalMessage?.trim();
    const heading = `### ${safeTitle(report.targetTitle)} (\`${report.targetThreadId}\`, ${formatStatusLabel(report.status)})`;
    return body ? `${heading}\n${truncateReportBody(body)}` : `${heading}\n(No final message)`;
  });
  return `${header}\n\n${sections.join("\n\n")}`;
}

export function mergeCompletionNotificationMessages(
  existingMessage: string,
  newReports: ReadyCompletionNotification["reports"],
): string | null {
  const trimmedExisting = existingMessage.trim();
  const separatorIndex = trimmedExisting.indexOf("\n\n");
  if (separatorIndex === -1) return null;
  const existingBody = trimmedExisting.slice(separatorIndex + 2).trim();
  const headingPattern = /^### (.+) \(`[^`]+`, (completed|failed|interrupted|cancelled)\)$/gm;
  const summaries: Array<{
    readonly title: string;
    readonly status: CompletionTerminalStatus;
  }> = [];
  for (const match of existingBody.matchAll(headingPattern)) {
    summaries.push({
      title: match[1]!,
      status: match[2] as CompletionTerminalStatus,
    });
  }
  if (summaries.length === 0) return null;
  for (const report of newReports) {
    summaries.push({
      title: sanitizeTitleForMarkdown(report.targetTitle),
      status: report.status,
    });
  }
  const allCompleted = summaries.every((item) => item.status === "completed");
  const header = allCompleted
    ? `Threads completed (${summaries.map((item) => `@${formatMentionToken(item.title)}`).join(", ")}):`
    : `Threads finished (${summaries.map((item) => `@${formatMentionToken(item.title)} [${formatStatusLabel(item.status)}]`).join(", ")}):`;
  const newSections = newReports.map((report) => {
    const body = report.finalMessage?.trim();
    const heading = `### ${sanitizeTitleForMarkdown(report.targetTitle)} (\`${report.targetThreadId}\`, ${formatStatusLabel(report.status)})`;
    return body ? `${heading}\n${truncateReportBody(body)}` : `${heading}\n(No final message)`;
  });
  const merged = `${header}\n\n${existingBody}\n\n${newSections.join("\n\n")}`;
  if (merged.length > MAX_MERGED_QUEUED_REPORT_CHARS) return null;
  return merged;
}
