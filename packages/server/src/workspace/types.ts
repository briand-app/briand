import { createHash } from 'node:crypto';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type { AppDataSources } from '../app-data-sources.js';
import { JobExecutionError, type BackgroundJobRunner } from '../background-job-runner.js';
import type { BackgroundJobLedger } from '../background-jobs.js';
import type { CodeSandboxRunner } from '../code-sandbox.js';
import type { ExternalMediaServiceOptions } from '../external-media/index.js';
import type { ImageGenerator } from '../image-generation.js';
import type { InferenceProvider, InferenceTool } from '../inference.js';
import type { toMcpRecordDto } from '../mcp/server/index.js';
import type { AttachmentAnalyzer } from '../media-analysis.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import type { SafetyChecker } from '../safety-classifier.js';
import type { WebPushService } from '../web-push.js';

export interface WorkspaceCoordinator {
  readonly jobs: BackgroundJobLedger;
  readonly jobRunner: BackgroundJobRunner;
  executeBackgroundData(
    ownerDid: string,
    request: BackgroundDataOperation,
    context?: { signal?: AbortSignal; assertActive?: () => void; expiresAt?: () => number },
  ): Promise<BackgroundDataResult>;
  appArtifact(
    ownerDid?: string,
    request?:
      | { operation: 'build'; package: AppBuildPackage; versionId?: string; expectedDigest?: string }
      | { operation: 'read'; appId: string; versionId: string },
    signal?: AbortSignal,
  ): Promise<AppArtifact>;
  deleteAppArtifact?(ownerDid?: string, appId?: string): Promise<void>;
  purgeOwner(
    ownerDid: string,
    input?: { recordIds?: readonly string[]; conversationIds?: readonly string[] },
  ): Promise<{ ok: true; forgottenCount: number; forgottenJobIds: string[] }>;
}

export type WorkspaceAccess = 'read' | 'write';
export type WorkspaceOrigin = BackgroundJob['origin'];

export interface ConnectorAccess {
  connectorModuleAccess(
    owner: string,
    actor: string,
    generation: number,
    module: string,
  ): { name: string; read: boolean; write: boolean; grantedScopes?: string[] } | undefined;
  approveConnectorModules(
    owner: string,
    actor: string,
    generation: number,
    modules: string[],
    access: WorkspaceAccess,
  ): void | Promise<void>;
}

export interface ReviewFileAttachmentChoice {
  field: string;
  kind: 'file' | 'attachment';
  recordId: string;
}

export interface ReviewDecision {
  reviewId: string;
  verdict: 'approved' | 'dismissed';
  data?: Record<string, unknown>;
  recordId?: string;
  parentContextId?: string;
  fileLinks?: ReviewFileAttachmentChoice[];
  keepOriginalFiles?: boolean;
}

export interface BackgroundWorkspaceOptions {
  decidedGraceMs?: number;
  now?: () => number;
  cursorTtlMs?: number;
  connectorAccess?: ConnectorAccess;
  inference?: InferenceProvider;
  safety?: SafetyChecker;
  semanticIndex?: MemorySemanticIndex;
  webPush?: WebPushService | (() => WebPushService | undefined);
  attachmentAnalyzer?: Pick<AttachmentAnalyzer, 'analyze'>;
  imageGenerator?: Pick<ImageGenerator, 'model' | 'generate'>;
  codeSandbox?: CodeSandboxRunner;
  codeSandboxRetryDelaysMs?: readonly number[];
  webFetchTool?: () => InferenceTool;
  searchTools?: () => readonly InferenceTool[];
  geocodeFetch?: typeof fetch;
  dataSources?: AppDataSources;
  requireSafety?: boolean;
  externalMediaEnabled?: boolean | (() => boolean);
  externalMedia?: ExternalMediaServiceOptions;
}

export interface RecordCursorState {
  pathIndex: number;
  providerCursor?: unknown;
  overflow: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }>;
  seenProviderCursors: string[];
}

export const hashText = (text: string): string => createHash('sha256').update(text).digest('hex');

export function requestedModule(input: unknown): string {
  if (
    !isRecord(input) ||
    typeof input.module !== 'string' ||
    input.module.length > 2048 ||
    !input.module.startsWith('https://') ||
    isReservedModule(input.module)
  ) {
    throw new JobExecutionError('INVALID_MODULE', 'Choose a data module from the directory.', false);
  }
  return input.module;
}
