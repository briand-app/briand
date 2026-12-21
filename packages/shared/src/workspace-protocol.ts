import type { PortableFileRef } from './files-protocol.js';
import type { ProtocolBundle } from './record-schema.js';
import { APP_CACHE_PROTOCOL_URI, AppCacheProtocol, BRIAND_PROTOCOL_URI, BriandProtocol } from './briand-protocol.js';

export const BACKGROUND_CONTEXT_ID = 'owner-background';
export const WORKSPACE_PROTOCOL_URI = BRIAND_PROTOCOL_URI;
export const APPS_PROTOCOL_URI = BRIAND_PROTOCOL_URI;
export { APP_CACHE_PROTOCOL_URI, AppCacheProtocol, BRIAND_PROTOCOL_URI, BriandProtocol };
export const WorkspaceProtocol = BriandProtocol;
export const PersonalAppsProtocol = BriandProtocol;

export interface CapturePolicy {
  schemaVersion: 1;
  module: string;
  mode: 'requested' | 'automatic' | 'review' | 'disabled';
  /** Fingerprint pins consent to the exact authored module and payload schemas. */
  moduleFingerprint: string;
  updatedAt: string;
}
export interface CaptureEvidence {
  source: 'site' | 'mcp' | 'attachment';
  sourceId: string;
  conversationId?: string;
  messageId?: string;
  actorId?: string;
  excerpt: string;
}
export interface CaptureFileLink {
  field: string;
  kind: 'file' | 'attachment';
  targetRecordId: string;
  isArray?: boolean;
  name?: string;
  mediaType?: string;
  byteLength?: number;
  sha256?: string;
}
export interface CaptureFileRequest {
  field: string;
  label?: string;
  accept?: string[];
}
export interface CaptureUncertainField {
  field: string;
  reason?: string;
}
export interface CaptureSourceAttachment {
  recordId: string;
  filename?: string;
  mimeType?: string;
}
export interface CaptureCandidate {
  id: string;
  operation?: 'save' | 'update' | 'delete';
  replaceData?: boolean;
  module: string;
  path: string;
  data: Record<string, unknown>;
  recordId?: string;
  parentContextId?: string;
  parentCandidateId?: string;
  needsPlacement?: boolean;
  expectedUpdatedAt?: string;
  evidence: CaptureEvidence;
  confidence: number;
  /** Missing required facts or uncertain interpretation always require review. */
  ambiguous?: boolean;
  /** Defaults fill new records but never overwrite facts in an existing row. */
  defaultedFields?: string[];
  /** Authoritative record version CID bound when an MCP client supplied an `expectedVersion` handle. */
  expectedDataCid?: string;
  /** Forces owner review (e.g., an MCP edit submitted without a read `expectedVersion` handle). */
  requireReview?: boolean;
  /** Verified owner-approved Files/attachment links resolved and checkpointed separately (Plan 17). */
  fileLinks?: CaptureFileLink[];
  /** Requested file attachment fields awaiting owner file selection/upload in Briand UI (no file bytes pass through MCP). */
  fileRequests?: CaptureFileRequest[];
  /** Extracted fields with low confidence highlighted for owner verification before saving. */
  uncertainFields?: CaptureUncertainField[];
  /** Source chat attachments associated with this candidate (used for auto-linking or optional Enbox Files promotion). */
  sourceAttachments?: CaptureSourceAttachment[];
  /** When true, promotes sourceAttachments into portable Enbox Files (`files/v1`) even when the record schema has no file field. */
  keepOriginalFiles?: boolean;
}
export interface CaptureValidationIssue {
  path: string;
  message: string;
}
export interface CaptureReview {
  schemaVersion: 1;
  reviewId: string;
  jobId: string;
  candidate: CaptureCandidate;
  reason: string;
  status: 'pending' | 'approved' | 'dismissed' | 'committed';
  createdAt: string;
  updatedAt: string;
  committedRecordId?: string;
  recordChoices?: Array<{ recordId: string; label: string }>;
  /** Parent record candidates when a nested requested save matches several existing parents. */
  parentChoices?: Array<{ contextId: string; label: string; module: string; path: string }>;
  /** Explicit per-module access levels needed when approving this review enables wallet access. */
  requiredAccess?: Record<string, 'read' | 'write' | 'delete'>;
  /** Existing record fields prior to an update so the review UI can show a before → after diff. */
  before?: Record<string, unknown>;
  /** Authoritative dataCid of `before` at the moment this review card was generated. */
  reviewedDataCid?: string;
  /** Portable files already promoted/retained for this candidate before a record conflict paused commit (Plan 17). */
  retainedFiles?: PortableFileRef[];
  /** Field-level schema errors when a candidate needs edits before saving. */
  validationIssues?: CaptureValidationIssue[];
}
export interface CaptureReceipt {
  schemaVersion: 1;
  operationId: string;
  operation?: 'create' | 'update' | 'delete';
  module: string;
  path: string;
  recordId: string;
  parentContextId?: string;
  before?: unknown;
  after: unknown;
  afterDataCid?: string;
  evidence: CaptureEvidence;
  createdAt: string;
  undoneAt?: string;
}

/** Internal modules are requested explicitly, not suggested as personal data categories. */
export const WORKSPACE_BUNDLES: readonly ProtocolBundle[] = [
  {
    id: BRIAND_PROTOCOL_URI,
    label: 'Briand workspace',
    description: 'Your conversations, memories, traces, files, apps, and background reviews.',
    definition: BriandProtocol.definition,
    schemas: {},
    source: 'catalog',
  },
  {
    id: APP_CACHE_PROTOCOL_URI,
    label: 'App data cache',
    description: 'Cached public-source snapshots for personal apps.',
    definition: AppCacheProtocol.definition,
    schemas: {},
    source: 'catalog',
  },
];

export function internalWorkspaceBundle(module: string): ProtocolBundle | undefined {
  return WORKSPACE_BUNDLES.find(bundle => bundle.definition.module === module);
}
