/** Occupancy is a point-in-time measurement. Cumulative processing and billing totals never enter it. */
export function contextWindowPercentage(used: number, limit: number | null | undefined) {
  return limit != null && limit > 0 ? Math.min(100, (used / limit) * 100) : null;
}

export function compactionSupersedesUsage(compactedAt: string, reportedAt: string | null) {
  // A report in the same instant is the provider's post-compaction count.
  return reportedAt === null || Date.parse(compactedAt) > Date.parse(reportedAt);
}

export function summarizeThreadContext(input: {
  usedTokens: number | null;
  maxTokens: number | null;
  autoCompactThreshold: number | null;
  reportedAt: string | null;
  compactedAt: string | null;
  afterTokenCount: number | null;
}) {
  const compacted =
    input.compactedAt !== null && compactionSupersedesUsage(input.compactedAt, input.reportedAt);
  const usedTokens = compacted ? input.afterTokenCount : input.usedTokens;
  if (usedTokens === null || !Number.isSafeInteger(usedTokens) || usedTokens < 0) return null;
  const { maxTokens, autoCompactThreshold } = input;
  const percent = contextWindowPercentage(usedTokens, maxTokens);
  return {
    usedTokens,
    ...(percent !== null && maxTokens !== null ? { maxTokens, percent: Math.round(percent) } : {}),
    ...(!compacted && autoCompactThreshold !== null && autoCompactThreshold > 0
      ? { autoCompactThreshold }
      : {}),
  };
}
