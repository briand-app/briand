import { createHash } from 'node:crypto';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type { AppDataSources } from '../app-data-sources.js';
import { JobExecutionError } from '../background-job-runner.js';
import type { CodeSandboxRunner } from '../code-sandbox.js';
import type { ImageGenerator } from '../image-generation.js';
import type { InferenceProvider, InferenceTool } from '../inference.js';
import type { toMcpRecordDto } from '../mcp/server/index.js';
import type { AttachmentAnalyzer } from '../media-analysis.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import type { AppPublisher } from '../microapps/index.js';
import type { SafetyChecker } from '../safety-classifier.js';
import type { WebPushService } from '../web-push.js';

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
  ): void;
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
  webFetchTool?: () => InferenceTool;
  searchTools?: () => readonly InferenceTool[];
  geocodeFetch?: typeof fetch;
  publisher?: AppPublisher;
  dataSources?: AppDataSources;
  dataSourceUrl?: string;
  requireSafety?: boolean;
  canRunDream?: (ownerDid: string) => boolean;
  canRunRoutine?: (ownerDid: string) => boolean;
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
