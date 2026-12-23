import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import { isRecord } from '@briand/shared/record-schema';
import { parseTemporalBound } from '@briand/shared/record-temporal';
import {
  CANONICAL_MCP_TOOL_NAMES,
  FETCH_OUTPUT_SCHEMA,
  MCP_TOOL_INPUT_SCHEMAS,
  SEARCH_OUTPUT_SCHEMA,
  SERVER_TOOL_SCHEMA_CONSTRAINTS,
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
    const extra = SERVER_TOOL_SCHEMA_CONSTRAINTS[toolName];
    validator = ajv.compile(extra ? { ...schema, ...extra } : schema);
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
    (err.keyword === 'anyOf' ||
      ((path === 'content' || /^items\.\d+\.content$/.test(path)) &&
        (err.keyword === 'minLength' || err.keyword === 'maxLength')))
  ) {
    return { code: 'INVALID_ARGUMENTS', message: 'Provide content (5-1500 chars) or items[] and an idempotencyKey.' };
  }
  const fieldLabel = path || toolName;
  return { code: 'INVALID_ARGUMENTS', message: `${fieldLabel}: ${err.message ?? 'invalid value'}.` };
}

/** Trims short/whitespace strings prior to Ajv so `minLength` rejects blank or whitespace-padded strings without relaxing `maxLength`. */
function normalizeStringsForSchema(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key === 'expectedPublishedVersion') return value;
    const trimmed = value.trim();
    return trimmed.length < 5 ? trimmed : value;
  }
  if (Array.isArray(value)) return value.map(item => normalizeStringsForSchema(item));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, k === 'data' ? v : normalizeStringsForSchema(v, k)]),
    );
  }
  return value;
}

const FORBIDDEN_BINARY_KEYS = ['fileData', 'base64', 'contentBase64', 'bytes', 'blob', 'fileBytes'];
function hasForbiddenBinaryKey(obj: unknown): boolean {
  return isRecord(obj) && FORBIDDEN_BINARY_KEYS.some(k => Object.hasOwn(obj, k));
}

/**
 * Shared request argument validation applied identically across MCP JSON-RPC (`tools/call`)
 * and REST `/tools/:toolName` (OpenAPI) endpoints before execution.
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
  if (
    toolName === 'memory_propose' &&
    (args.conversation !== undefined ||
      (Array.isArray(args.items) && args.items.some(item => isRecord(item) && item.conversation !== undefined)))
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

  if (
    toolName === 'record_prepare' &&
    (hasForbiddenBinaryKey(args) ||
      (Array.isArray(args.items) &&
        args.items.some(item => hasForbiddenBinaryKey(item) || (isRecord(item) && hasForbiddenBinaryKey(item.data)))))
  ) {
    return {
      ok: false,
      issue: {
        code: 'RAW_FILE_BYTES_FORBIDDEN',
        message:
          'Raw file bytes cannot be sent in MCP arguments. Pass fileRequests so the owner can attach a file directly in Briand.',
      },
    };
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

  // 2. Single Ajv schema validation (advertised schema + server-side conditional constraints).
  const validator = getToolSchemaValidator(toolName);
  if (validator && !validator(normalizeStringsForSchema(args))) {
    return { ok: false, issue: formatAjvIssue(toolName, validator.errors?.[0]) };
  }

  // 3. Date-range validation for record_search (not expressible in JSON Schema).
  if (toolName === 'record_search') {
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
  }

  return { ok: true, args };
}
