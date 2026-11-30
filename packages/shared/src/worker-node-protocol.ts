import type { CapabilityId, FidesTaintLabel } from './capability-contract';

/**
 * Record shapes of the retired autonomous workers (`worker-node/v1`). Accounts
 * still hold these nodes, so the Inbox can review their proposals and Forget
 * can purge them; nothing creates new ones.
 */

export type WorkerRunStatus = 'queued' | 'running' | 'awaiting_acceptance' | 'accepted' | 'rejected' | 'failed';
export type WorkerProposalStatus = 'pending' | 'accepted' | 'rejected';
export type WorkerActionKind = 'sandbox_exec' | 'dwn_read' | 'dwn_write' | 'capability_call' | 'workspace_io';

export interface WorkerContextRecord {
  schemaVersion: 1;
  workerDid: string;
  slotIndex: number;
  name: string;
  role: string;
  summary: string;
  workingState: Record<string, unknown>;
  taintLabels?: FidesTaintLabel[];
  workspaceDigest?: string;
  updatedAt: string;
}

export interface WorkerMemoryRecord {
  id?: string;
  schemaVersion: 1;
  content: string;
  category: string;
  taintLabels?: FidesTaintLabel[];
  sourceRecordIds?: string[];
  sourceConversationIds?: string[];
  updatedAt: string;
}

export interface WorkerRunRecord {
  schemaVersion: 1;
  runId: string;
  workflowId?: string;
  workerDid: string;
  slotIndex: number;
  task: string;
  grantedScopes: string[];
  taintLabels: FidesTaintLabel[];
  status: WorkerRunStatus;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  error?: string;
}

export interface WorkerThinkingRecord {
  schemaVersion: 1;
  runId: string;
  stepIndex: number;
  summary: string;
  content: string;
  model?: string;
  createdAt: string;
}

export interface WorkerActionRecord {
  schemaVersion: 1;
  runId: string;
  stepIndex: number;
  kind: WorkerActionKind;
  summary: string;
  command?: string[];
  cwd?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  capabilityId?: CapabilityId;
  spiffeId?: string;
  parentSpiffeId?: string;
  svidId?: string;
  targetDid?: string;
  protocol?: string;
  recordIds?: string[];
  taintAdded?: FidesTaintLabel[];
  createdAt: string;
}

export interface WorkerTraceRecord {
  schemaVersion: 1;
  runId: string;
  stepIndex: number;
  stage: string;
  verdict: 'allow' | 'deny';
  reason?: string;
  spiffeId?: string;
  parentSpiffeId?: string;
  svidId?: string;
  attestationSelector?: string;
  prevTraceDigest?: string;
  traceDigest?: string;
  capabilityId?: CapabilityId;
  inputTokens?: number;
  outputTokens?: number;
  costDecimal?: string;
  durationMs?: number;
  createdAt: string;
}

export interface WorkerProposalRecord {
  schemaVersion: 1;
  proposalId: string;
  runId: string;
  workerDid: string;
  slotIndex: number;
  title: string;
  summary: string;
  targetProtocol: string;
  targetPath: string;
  recordData: Record<string, unknown>;
  schemaUri?: string;
  diffSummary: string;
  status: WorkerProposalStatus;
  /** Optional Ed25519 signature by the worker's own `workerDid` key proving origin before browser commit. */
  workerSignature?: string;
  workerPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  sourceRecordIds?: string[];
  sourceConversationIds?: string[];
  taintLabels?: FidesTaintLabel[];
  autoCommitted?: boolean;
  writeGrantId?: string;
  committedRecordId?: string;
  verdictBy?: string;
  verdictAt?: string;
  workerName?: string;
  workerRole?: string;
  createdAt: string;
}

export interface PendingWorkerProposal extends WorkerProposalRecord {
  id: string;
  workerName: string;
  workerRole: string;
}
