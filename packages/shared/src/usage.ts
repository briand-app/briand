/** Server-reported usage metadata. No prices or client-controlled limits. */
export type UsageStatus = 'pending' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export interface UsageBegin {
  accountId: string;
  operationId: string;
  purpose: string;
  requestedModel: string;
  streaming: boolean;
  startedAt?: string;
}
export interface UsageUpdate {
  generationId?: string;
  actualModel?: string;
  provider?: string;
  usage?: unknown;
  providerStats?: unknown;
  reportedCostDecimal?: string;
  receivedAt?: string;
  httpStatus?: number;
}
export interface UsageEntry {
  id: string;
  accountId: string;
  operationId: string;
  purpose: string;
  requestedModel: string;
  actualModel: string | null;
  provider: string;
  streaming: boolean;
  startedAt: string;
  receivedAt: string | null;
  finishedAt: string | null;
  status: UsageStatus;
  generationId: string | null;
  duplicateOf: string | null;
  usage: Record<string, unknown> | null;
  providerStats: Record<string, unknown> | null;
  reportedCostDecimal: string | null;
  costSource: 'reported-decimal' | 'reported-number' | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  nonCachedInputTokens: number | null;
  reasoningTokens: number | null;
  httpStatus: number | null;
  reconciliation: 'none' | 'pending' | 'reconciled' | 'unavailable';
  reconcileAttempts: number;
  lastReconcileError: string | null;
}
export interface UsageRange {
  from?: string;
  to?: string;
}
export interface UsageMetric {
  total: string | null;
  knownAttempts: number;
  unknownAttempts: number;
}
export interface UsageTotals {
  attempts: number;
  inputTokens: UsageMetric;
  outputTokens: UsageMetric;
  cachedInputTokens: UsageMetric;
  nonCachedInputTokens: UsageMetric;
  reasoningTokens: UsageMetric;
  providerReportedCost: UsageMetric;
  statuses: Record<UsageStatus, number>;
}
export interface UsageSummary extends UsageTotals {
  from: string | null;
  to: string | null;
  byModel: ({ actualModel: string | null } & UsageTotals)[];
  byDay: ({ date: string } & UsageTotals)[];
}

export interface UserUsageEntry {
  id: string;
  accountId: string;
  startedAt: string;
  actualModel: string | null;
  requestedModel: string;
  inputTokens: number | null;
  outputTokens: number | null;
}
export interface UsageResponse {
  accountId: string;
  trackingOnly: true;
  summary: {
    from: string | null;
    to: string | null;
    inputTokens: UsageMetric;
    outputTokens: UsageMetric;
    byModel: { actualModel: string | null; inputTokens: UsageMetric; outputTokens: UsageMetric }[];
  };
  entries: UserUsageEntry[];
  nextCursor: string | null;
}
