import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import { isRecord } from '@briand/shared/record-schema';
import { parseTemporalBound } from '@briand/shared/record-temporal';
import {
  CANONICAL_MCP_TOOL_NAMES,
  FETCH_OUTPUT_SCHEMA,
  MCP_TOOL_INPUT_SCHEMAS,
  SEARCH_OUTPUT_SCHEMA,
} from './tool-schemas.js';

export { CANONICAL_MCP_TOOL_NAMES, FETCH_OUTPUT_SCHEMA, MCP_TOOL_INPUT_SCHEMAS, SEARCH_OUTPUT_SCHEMA };

export interface McpToolValidationIssue {
  code: string;
  message: string;
}

const ajv = new Ajv({ allErrors: false, strict: false });
const compiledValidators = new Map<string, ValidateFunction>();

export function getToolSchemaValidator(toolName: string): ValidateFunction | undefined {
  let validator = compiledValidators.get(toolName);
  if (!validator) {
    const schema = MCP_TOOL_INPUT_SCHEMAS[toolName];
    if (!schema) return undefined;
    validator = ajv.compile(schema);
    compiledValidators.set(toolName, validator);
  }
  return validator;
}

function formatAjvIssue(toolName: string, err: ErrorObject | undefined): McpToolValidationIssue {
  if (!err) {
    return { code: 'INVALID_ARGUMENTS', message: `Invalid arguments for ${toolName}.` };
  }
  const path = err.instancePath ? err.instancePath.replace(/^\//, '').replace(/\//g, '.') : '';
  if (err.keyword === 'required' && typeof err.params?.missingProperty === 'string') {
    const missing = err.params.missingProperty;
    if (toolName === 'module_install' && missing === 'protocol') {
      return { code: 'DIRECTORY_MODULE_REQUIRED', message: 'Choose an authored personal data module.' };
    }
    return { code: 'INVALID_ARGUMENTS', message: `Missing required field "${missing}".` };
  }
  if (path === 'cursor' && (toolName === 'record_search' || toolName === 'session_search')) {
    return { code: 'INVALID_CURSOR', message: 'cursor must be a non-empty string up to 64 characters.' };
  }
  if (path === 'protocol' && toolName === 'module_install') {
    return { code: 'DIRECTORY_MODULE_REQUIRED', message: 'Choose an authored personal data module.' };
  }
  if (err.keyword === 'additionalProperties' && typeof err.params?.additionalProperty === 'string') {
    const target = path ? `${path}.${err.params.additionalProperty}` : err.params.additionalProperty;
    return { code: 'INVALID_ARGUMENTS', message: `Unexpected field "${target}".` };
  }
  if (
    toolName === 'memory_propose' &&
    (path === 'content' || /^items\.\d+\.content$/.test(path)) &&
    (err.keyword === 'minLength' || err.keyword === 'maxLength')
  ) {
    return { code: 'INVALID_ARGUMENTS', message: 'Provide content (5-1500 chars) and an idempotencyKey.' };
  }
  const fieldLabel = path || toolName;
  return { code: 'INVALID_ARGUMENTS', message: `${fieldLabel}: ${err.message ?? 'invalid value'}.` };
}

function nonEmptyString(value: unknown, maxLen: number): boolean {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

const FORBIDDEN_BINARY_KEYS = ['fileData', 'base64', 'contentBase64', 'bytes', 'blob', 'fileBytes'];
function hasForbiddenBinaryKey(obj: unknown): boolean {
  return isRecord(obj) && FORBIDDEN_BINARY_KEYS.some(k => Object.hasOwn(obj, k));
}

/**
 * Shared request argument validation applied identically across MCP JSON-RPC (`tools/call`)
 * and REST `/tools/:toolName` (OpenAPI) endpoints before execution.
 *
 * Uses Ajv compiled directly from `MCP_TOOL_INPUT_SCHEMAS` (the exact schemas advertised by
 * `tools/list`), preceded only by explicit security error codes and followed by cross-field
 * semantic checks.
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

  // 1. Pre-schema security error codes.
  if (toolName === 'memory_propose') {
    if (
      args.conversation !== undefined ||
      (Array.isArray(args.items) && args.items.some(item => isRecord(item) && item.conversation !== undefined))
    ) {
      return {
        ok: false,
        issue: {
          code: 'EMBEDDED_CONVERSATION_FORBIDDEN',
          message:
            'Embedded transcripts in memory_propose are not supported. Call conversation_sync first with explicit consent, then pass conversationExternalId.',
        },
      };
    }
  }

  if (toolName === 'record_prepare') {
    if (hasForbiddenBinaryKey(args)) {
      return {
        ok: false,
        issue: {
          code: 'RAW_FILE_BYTES_FORBIDDEN',
          message:
            'Raw file bytes cannot be sent in MCP arguments. Pass fileRequests so the owner can attach a file directly in Briand.',
        },
      };
    }
    if (Array.isArray(args.items)) {
      for (const item of args.items) {
        if (hasForbiddenBinaryKey(item) || (isRecord(item) && hasForbiddenBinaryKey(item.data))) {
          return {
            ok: false,
            issue: {
              code: 'RAW_FILE_BYTES_FORBIDDEN',
              message:
                'Raw file bytes cannot be sent in MCP arguments. Pass fileRequests so the owner can attach a file directly in Briand.',
            },
          };
        }
      }
    }
  }

  if (toolName === 'job_respond' && args.action === 'retry' && args.userConfirmed !== true) {
    return {
      ok: false,
      issue: {
        code: 'USER_INTENT_REQUIRED',
        message: 'Confirm explicit user intent (userConfirmed: true) before retrying a failed job.',
      },
    };
  }

  // 2. Canonical Ajv schema validation directly from advertised MCP tool schemas.
  const validator = getToolSchemaValidator(toolName);
  if (validator && !validator(args)) {
    return { ok: false, issue: formatAjvIssue(toolName, validator.errors?.[0]) };
  }

  // 3. Cross-field and trimmed non-empty rules not captured by JSON Schema alone.
  switch (toolName) {
    case 'memory_recall':
      if (!nonEmptyString(args.query, 1000)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a recall query between 1 and 1000 characters.' },
        };
      }
      return { ok: true, args };

    case 'memory_propose':
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a non-empty idempotencyKey.' } };
      }
      if (args.items !== undefined) {
        if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 20) {
          return {
            ok: false,
            issue: {
              code: 'INVALID_ARGUMENTS',
              message: 'Provide 1-20 items or content (5-1500 chars) along with idempotencyKey.',
            },
          };
        }
        for (const item of args.items as Array<Record<string, unknown>>) {
          if (typeof item.content !== 'string' || item.content.trim().length < 5) {
            return {
              ok: false,
              issue: {
                code: 'INVALID_ARGUMENTS',
                message: 'Each memory item requires trimmed content between 5 and 1500 characters.',
              },
            };
          }
          if (item.expectedVersion !== undefined && !nonEmptyString(item.expectedVersion, 256)) {
            return {
              ok: false,
              issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' },
            };
          }
          if (item.idempotencyKey !== undefined && !nonEmptyString(item.idempotencyKey, 240)) {
            return {
              ok: false,
              issue: {
                code: 'INVALID_ARGUMENTS',
                message: 'Item idempotencyKey must be a non-empty string up to 240 characters.',
              },
            };
          }
        }
      } else {
        if (typeof args.content !== 'string' || args.content.trim().length < 5) {
          return {
            ok: false,
            issue: {
              code: 'INVALID_ARGUMENTS',
              message: 'Provide content (5-1500 chars) or items[] (1-20 items) along with idempotencyKey.',
            },
          };
        }
        if (args.expectedVersion !== undefined && !nonEmptyString(args.expectedVersion, 256)) {
          return {
            ok: false,
            issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' },
          };
        }
      }
      return { ok: true, args };

    case 'conversation_sync':
      if (!nonEmptyString(args.title, 140)) {
        return {
          ok: false,
          issue: {
            code: 'INVALID_ARGUMENTS',
            message: 'Provide a non-empty title (up to 140 characters) and at least one message.',
          },
        };
      }
      return { ok: true, args };

    case 'session_search':
      if (args.cursor !== undefined && !nonEmptyString(args.cursor, 64)) {
        return {
          ok: false,
          issue: { code: 'INVALID_CURSOR', message: 'cursor must be a non-empty string up to 64 characters.' },
        };
      }
      if (args.conversationId !== undefined && !nonEmptyString(args.conversationId, 256)) {
        return {
          ok: false,
          issue: {
            code: 'INVALID_ARGUMENTS',
            message: 'conversationId must be a non-empty string up to 256 characters.',
          },
        };
      }
      if (args.messageId !== undefined && !nonEmptyString(args.messageId, 256)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'messageId must be a non-empty string up to 256 characters.' },
        };
      }
      return { ok: true, args };

    case 'record_search': {
      if (!nonEmptyString(args.protocol, 1024)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a protocol URI or collection name.' },
        };
      }
      if (args.recordId !== undefined && !nonEmptyString(args.recordId, 256)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a valid recordId.' } };
      }
      if (args.cursor !== undefined && !nonEmptyString(args.cursor, 64)) {
        return {
          ok: false,
          issue: { code: 'INVALID_CURSOR', message: 'cursor must be a non-empty string up to 64 characters.' },
        };
      }
      const since = parseTemporalBound(args.since, 'start');
      if (!since.ok) return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: since.message } };
      const until = parseTemporalBound(args.until, 'end');
      if (!until.ok) return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: until.message } };
      if (since.ms !== undefined && until.ms !== undefined && since.ms > until.ms) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'since must be earlier than or equal to until.' },
        };
      }
      return { ok: true, args };
    }

    case 'record_prepare':
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey.' } };
      }
      return { ok: true, args };

    case 'module_install':
      if (!nonEmptyString(args.protocol, 1024)) {
        return {
          ok: false,
          issue: { code: 'DIRECTORY_MODULE_REQUIRED', message: 'Choose an authored personal data module.' },
        };
      }
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey for module_install.' },
        };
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
      if (args.action === 'retry') {
        if (
          typeof args.expectedAttempt !== 'number' ||
          !Number.isInteger(args.expectedAttempt) ||
          args.expectedAttempt < 1
        ) {
          return {
            ok: false,
            issue: {
              code: 'INVALID_ARGUMENTS',
              message: 'Provide expectedAttempt (integer >= 1) when retrying a failed job.',
            },
          };
        }
        if (!nonEmptyString(args.idempotencyKey, 240)) {
          return {
            ok: false,
            issue: {
              code: 'INVALID_ARGUMENTS',
              message: 'Provide a stable idempotencyKey when retrying a failed job.',
            },
          };
        }
      }
      return { ok: true, args };

    case 'app_build':
    case 'app_publish':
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
          return {
            ok: false,
            issue: {
              code: 'INVALID_ARGUMENTS',
              message: 'expectedPublishedVersion must be a versionId string or null.',
            },
          };
        }
      }
      return { ok: true, args };

    case 'search':
      if (!nonEmptyString(args.query, 500)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a search query between 1 and 500 characters.' },
        };
      }
      return { ok: true, args };

    case 'fetch':
      if (!nonEmptyString(args.id, 1024)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a non-empty item id from search.' } };
      }
      return { ok: true, args };

    default:
      return { ok: true, args };
  }
}
