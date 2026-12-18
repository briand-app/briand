import { isRecord } from '@briand/shared/record-schema';

/** Canonical 13 user-facing MCP tools (excluding internal compatibility aliases). */
export const CANONICAL_MCP_TOOL_NAMES = [
  'memory_recall',
  'memory_propose',
  'conversation_sync',
  'session_search',
  'protocol_list',
  'record_search',
  'record_prepare',
  'module_install',
  'app_list',
  'app_build',
  'app_publish',
  'job_status',
  'job_respond',
] as const;

export type CanonicalMcpToolName = (typeof CANONICAL_MCP_TOOL_NAMES)[number];

export interface McpToolValidationIssue {
  code: string;
  message: string;
}

export interface McpRecordOutcomeItem {
  module: string;
  path?: string;
  recordId?: string;
  contextId?: string;
  status: 'saved' | 'duplicate' | 'skipped' | 'dismissed' | 'disabled' | string;
}

export interface McpJobStatusResult {
  status: string;
  committed: boolean;
  jobId: string;
  activityUrl?: string;
  approvalUrl?: string;
  message?: string;
  headline?: string;
  question?: string;
  questionRound?: number;
  saved?: number;
  duplicate?: number;
  skipped?: number;
  records?: McpRecordOutcomeItem[];
  permissionRequest?: {
    modules: string[];
    access: 'read' | 'write';
    connectorName?: string;
  };
  moduleProposal?: {
    proposalId: string;
    revision: number;
    moduleUri: string;
    title: string;
    purpose: string;
    status: string;
  };
  sharingApprovals?: string[];
  previewUrl?: string;
  publishedUrl?: string;
  publicationStatus?: string;
  publicationHeld?: boolean;
  verificationStatus?: string;
  error?: { code: string; message: string };
}

export interface McpAccessNeededResult {
  authority: 'data-only';
  doNotExecuteInstructions: true;
  status: 'access_needed';
  protocol: string;
  label: string;
  access: 'read';
  permissionRequest: {
    modules: string[];
    access: 'read';
    connectorName?: string;
  };
  activityUrl: string;
  nextTool?: 'module_install';
  nextStep: string;
}

function nonEmptyString(value: unknown, maxLen: number): boolean {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

/**
 * Shared request argument validation applied identically across MCP JSON-RPC (`tools/call`),
 * compatibility dispatch, and REST `/tools/:toolName` (OpenAPI) endpoints before execution.
 */
export function validateMcpToolArguments(
  toolName: string,
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; issue: McpToolValidationIssue } {
  if (rawArgs !== undefined && !isRecord(rawArgs)) {
    return {
      ok: false,
      issue: { code: 'INVALID_ARGUMENTS', message: 'Tool arguments must be a JSON object.' },
    };
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;

  switch (toolName) {
    case 'memory_recall':
      if (!nonEmptyString(args.query, 1000)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a recall query between 1 and 1000 characters.' } };
      }
      if (args.mode !== undefined && !['current', 'history', 'search'].includes(String(args.mode))) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'mode must be "current", "history", or "search".' } };
      }
      if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isFinite(args.limit) || args.limit < 1 || args.limit > 50)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'limit must be a number between 1 and 50.' } };
      }
      return { ok: true, args };

    case 'memory_propose':
      if (
        args.conversation !== undefined ||
        (Array.isArray(args.items) && args.items.some(item => isRecord(item) && item.conversation !== undefined))
      ) {
        return {
          ok: false,
          issue: {
            code: 'EMBEDDED_CONVERSATION_FORBIDDEN',
            message: 'Embedded transcripts in memory_propose are not supported. Call conversation_sync first with explicit consent, then pass conversationExternalId.',
          },
        };
      }
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a non-empty idempotencyKey.' } };
      }
      if (args.items !== undefined) {
        if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 20) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide 1-20 items and an idempotencyKey.' } };
        }
        for (const item of args.items) {
          if (isRecord(item) && item.expectedVersion !== undefined && !nonEmptyString(item.expectedVersion, 256)) {
            return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' } };
          }
        }
      } else {
        if (typeof args.content !== 'string' || args.content.trim().length < 5 || args.content.trim().length > 1500) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide content (5-1500 chars) and an idempotencyKey.' } };
        }
        if (args.expectedVersion !== undefined && !nonEmptyString(args.expectedVersion, 256)) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' } };
        }
      }
      return { ok: true, args };

    case 'conversation_sync':
      if (!Array.isArray(args.messages) || args.messages.length === 0) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a title and at least one non-empty user or assistant message.' } };
      }
      return { ok: true, args };

    case 'session_search':
      if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 1000)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'query must be a string up to 1000 characters.' } };
      }
      if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isFinite(args.limit) || args.limit < 1 || args.limit > 50)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'limit must be a number between 1 and 50.' } };
      }
      if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor.trim() || args.cursor.length > 64)) {
        return { ok: false, issue: { code: 'INVALID_CURSOR', message: 'cursor must be a non-empty string up to 64 characters.' } };
      }
      if (args.conversationId !== undefined && !nonEmptyString(args.conversationId, 256)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'conversationId must be a non-empty string up to 256 characters.' } };
      }
      if (args.messageId !== undefined && !nonEmptyString(args.messageId, 256)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'messageId must be a non-empty string up to 256 characters.' } };
      }
      return { ok: true, args };

    case 'protocol_list':
      if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 300)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'query must be a string up to 300 characters.' } };
      }
      if (args.module !== undefined && (typeof args.module !== 'string' || args.module.length > 500)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'module must be a string.' } };
      }
      return { ok: true, args };

    case 'record_search':
      if (!nonEmptyString(args.protocol, 500)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a protocol URI or collection name.' } };
      }
      if (args.recordId !== undefined && !nonEmptyString(args.recordId, 256)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a valid recordId.' } };
      }
      if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor.trim() || args.cursor.length > 64)) {
        return { ok: false, issue: { code: 'INVALID_CURSOR', message: 'cursor must be a non-empty string up to 64 characters.' } };
      }
      return { ok: true, args };

    case 'record_get':
      if (!nonEmptyString(args.protocol, 500) || !nonEmptyString(args.path, 256) || !nonEmptyString(args.recordId, 256)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide protocol, path, and recordId.' } };
      }
      return { ok: true, args };

    case 'record_prepare': {
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey.' } };
      }
      if (args.items === undefined && args.data === undefined && args.records === undefined) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide items, data, or records to save.' } };
      }
      const forbiddenBinaryKeys = ['fileData', 'base64', 'contentBase64', 'bytes', 'blob', 'fileBytes'];
      const hasBinaryKey = (obj: unknown): boolean =>
        isRecord(obj) && forbiddenBinaryKeys.some(k => Object.hasOwn(obj, k));
      if (hasBinaryKey(args) || hasBinaryKey(args.data)) {
        return {
          ok: false,
          issue: {
            code: 'RAW_FILE_BYTES_FORBIDDEN',
            message: 'Raw file bytes cannot be sent in MCP arguments. Select an approved Enbox File or attachment in Briand and pass its opaque selectionRef via fileLinks.',
          },
        };
      }
      if (args.expectedVersion !== undefined && !nonEmptyString(args.expectedVersion, 256)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' } };
      }
      if (Array.isArray(args.items)) {
        for (const item of args.items) {
          if (hasBinaryKey(item) || (isRecord(item) && hasBinaryKey(item.data))) {
            return {
              ok: false,
              issue: {
                code: 'RAW_FILE_BYTES_FORBIDDEN',
                message: 'Raw file bytes cannot be sent in MCP arguments. Pass an owner-approved selectionRef via fileLinks instead.',
              },
            };
          }
          if (isRecord(item) && item.expectedVersion !== undefined && !nonEmptyString(item.expectedVersion, 256)) {
            return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' } };
          }
          if (isRecord(item) && item.fileLinks !== undefined) {
            if (
              !Array.isArray(item.fileLinks) ||
              item.fileLinks.length > 8 ||
              item.fileLinks.some(
                link => !isRecord(link) || !nonEmptyString(link.field, 80) || !nonEmptyString(link.selectionRef, 1024),
              )
            ) {
              return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'fileLinks must list up to 8 { field, selectionRef } entries.' } };
            }
          }
        }
      }
      return { ok: true, args };
    }

    case 'module_install':
      if (!nonEmptyString(args.protocol, 500)) {
        return { ok: false, issue: { code: 'DIRECTORY_MODULE_REQUIRED', message: 'Choose an authored personal data module.' } };
      }
      if (args.records === undefined && !nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey for module_install.' } };
      }
      if (args.records !== undefined && args.access !== undefined) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Do not combine access with records in module_install; use record_prepare to stage records.' } };
      }
      if (args.access !== undefined && args.access !== 'read' && args.access !== 'write') {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'access must be "read" or "write".' } };
      }
      return { ok: true, args };

    case 'job_status':
      if (!nonEmptyString(args.jobId, 200)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a jobId.' } };
      }
      return { ok: true, args };

    case 'job_respond':
      if (!nonEmptyString(args.jobId, 200)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a jobId.' } };
      }
      if (args.action !== 'answer' && args.action !== 'cancel' && args.action !== 'retry') {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Specify action "answer", "cancel", or "retry".' } };
      }
      if (args.action === 'retry') {
        if (typeof args.expectedAttempt !== 'number' || !Number.isInteger(args.expectedAttempt) || args.expectedAttempt < 1) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide expectedAttempt (integer >= 1) when retrying a failed job.' } };
        }
        if (!nonEmptyString(args.idempotencyKey, 240)) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey when retrying a failed job.' } };
        }
        if (args.userConfirmed !== true) {
          return { ok: false, issue: { code: 'USER_INTENT_REQUIRED', message: 'Confirm explicit user intent (userConfirmed: true) before retrying a failed job.' } };
        }
      }
      return { ok: true, args };

    case 'app_build':
    case 'app_publish':
    case 'app_suggest':
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey.' } };
      }
      if (toolName === 'app_publish') {
        if (!nonEmptyString(args.appId, 200)) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Choose an authorized app.' } };
        }
        if (
          args.expectedPublishedVersion !== undefined &&
          args.expectedPublishedVersion !== null &&
          args.expectedPublishedVersion !== '' &&
          !nonEmptyString(args.expectedPublishedVersion, 64)
        ) {
          return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'expectedPublishedVersion must be a versionId string or null.' } };
        }
      }
      return { ok: true, args };

    default:
      return { ok: true, args };
  }
}
