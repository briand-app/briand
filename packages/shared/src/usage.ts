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
  inputTokens?: number | null;
  outputTokens?: number | null;
  costMicros?: number | null;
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
  costMicros: number | null;
  reportedCostDecimal: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  httpStatus: number | null;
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
  costMicros: number;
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
