export interface AccountEntitlementGrant {
  grantId: string;
  accountId: string;
  kind: 'vm-seat' | 'llm-credit' | 'admin-adjustment';
  unit: string;
  amount: number;
  source: 'blind-token' | 'admin';
  createdAt: string;
}

export interface AccountEntitlementOverview {
  accountId: string;
  suspended: boolean;
  vmSeatExpiresAt: string | null;
  vmSeatActive: boolean;
  llmGrantedMicros: number;
  llmSpentMicros: number;
  llmRemainingMicros: number;
  entitlementsEnforced: boolean;
  notes?: string | null;
  updatedAt?: string;
  grants?: AccountEntitlementGrant[];
}

export interface AccountLlmPurposeUsage {
  purpose: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  spentMicros: number;
}

export interface AccountLlmUsageSummary {
  totalSpentMicros: number;
  periodSpentMicros: number;
  periodInputTokens: number;
  periodOutputTokens: number;
  periodCalls: number;
  from: string;
  to: string;
  byPurpose: AccountLlmPurposeUsage[];
}

export interface AccountWorkspaceSummary {
  provisioned: boolean;
  provider: 'cloudflare' | 'local';
  status: 'running' | 'suspended' | 'not_provisioned';
  region: string | null;
  tier: string | null;
  vcpus: number | null;
  memoryMb: number | null;
  volumeGb: number | null;
  activeComputeSeconds: number;
  activeHours: number;
  activeStartedAt: string | null;
  updatedAt: string | null;
}

export interface AccountStorageLease {
  bytes: number;
  expiresAt: string;
}

export interface AccountDwnNodeStatus {
  endpoint: string;
  provider: 'enbox-cf-east' | 'enbox-cf-west' | 'external';
  reachable: boolean;
  registered: boolean | null;
  suspended: boolean | null;
  quotaEnforced: boolean | null;
  storage: {
    usedBytes: number;
    limitBytes: number;
    remainingBytes: number | null;
    messageCount: number | null;
    maxMessages: number | null;
  } | null;
  leases: AccountStorageLease[];
  server: string | null;
  maxFileSize: number | null;
  registrationRequired: boolean | null;
  note?: string;
}

export interface AccountOverviewResponse {
  accountId: string;
  mintUrl: string;
  walletCreditsUrl: string;
  entitlements: AccountEntitlementOverview | null;
  llmUsage: AccountLlmUsageSummary;
  workspace: AccountWorkspaceSummary;
  storage: {
    dwnNodes: AccountDwnNodeStatus[];
    resolutionError?: string;
  };
}
