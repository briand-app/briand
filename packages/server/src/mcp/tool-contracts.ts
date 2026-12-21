import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import { MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { parseTemporalBound } from '@briand/shared/record-temporal';
import { MAX_CAPTURE_BATCH_RECORDS } from '../capture-service.js';

/** Canonical 15 user-facing MCP tools (excluding internal compatibility aliases). */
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
  'search',
  'fetch',
] as const;

export const SEARCH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          url: { type: 'string' },
        },
        required: ['id', 'title', 'url'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
} as const;

export const FETCH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    text: { type: 'string' },
    url: { type: 'string' },
    metadata: { type: 'object', additionalProperties: true },
  },
  required: ['id', 'title', 'text', 'url'],
  additionalProperties: false,
} as const;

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

const MEMORY_EVIDENCE_SCHEMA = {
  type: 'array',
  maxItems: 10,
  items: {
    type: 'object',
    properties: {
      conversationId: { type: 'string', maxLength: 160 },
      messageId: { type: 'string', maxLength: 160 },
      excerpt: { type: 'string', maxLength: 500 },
    },
    additionalProperties: false,
  },
} as const;

/**
 * Single source of truth for MCP tool JSON Schemas.
 * Both `tools/list` advertisements and runtime Ajv validation read directly from this map.
 */
export const MCP_TOOL_INPUT_SCHEMAS: Readonly<Record<string, Record<string, unknown>>> = {
  memory_recall: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        description: 'Topic, keywords, or "*" to recall confirmed memories.',
      },
      mode: {
        type: 'string',
        enum: ['current', 'history', 'search'],
        description:
          'Recall mode: "current" for active confirmed memories, "history" to include superseded revisions, or "search" for ranked keyword lookup.',
      },
      kinds: {
        type: 'array',
        items: { type: 'string', enum: ['fact', 'preference', 'decision', 'constraint'] },
        description:
          'Optional filter limiting recalled memories to specific kinds (fact, preference, decision, constraint).',
      },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of memories to return (1-20).' },
    },
    required: ['query'],
    additionalProperties: false,
  },
  memory_propose: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        minLength: 5,
        maxLength: 1500,
        description: 'Single memory (5-1500 chars); provide content or items[].',
      },
      category: { type: 'string', enum: ['profile', 'preference', 'project', 'fact'], description: 'Memory category.' },
      kind: { type: 'string', enum: ['fact', 'preference', 'decision', 'constraint'], description: 'Memory kind.' },
      slotKey: {
        type: 'string',
        maxLength: 120,
        description: 'Stable key for a mutable attribute (e.g. "home.city").',
      },
      supersedesId: { type: 'string', maxLength: 200, description: 'Memory ID from memory_recall to replace.' },
      expectedVersion: {
        type: 'string',
        minLength: 1,
        maxLength: 256,
        description: 'Version handle from memory_recall for conflict checks.',
      },
      conversationExternalId: { type: 'string', maxLength: 160, description: 'Optional client thread ID.' },
      evidence: { ...MEMORY_EVIDENCE_SCHEMA, description: 'Source excerpts supporting this memory.' },
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        description: 'Batch of 1-20 memories under one idempotencyKey.',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', minLength: 5, maxLength: 1500 },
            category: { type: 'string', enum: ['profile', 'preference', 'project', 'fact'] },
            kind: { type: 'string', enum: ['fact', 'preference', 'decision', 'constraint'] },
            slotKey: { type: 'string', maxLength: 120 },
            supersedesId: { type: 'string', maxLength: 200 },
            expectedVersion: { type: 'string', minLength: 1, maxLength: 256 },
            evidence: { ...MEMORY_EVIDENCE_SCHEMA },
            idempotencyKey: { type: 'string', minLength: 1, maxLength: 240 },
          },
          required: ['content'],
          additionalProperties: false,
        },
      },
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 240,
        description: 'Stable caller key for safe retries (1-240 chars).',
      },
    },
    required: ['idempotencyKey'],
    additionalProperties: false,
  },
  conversation_sync: {
    type: 'object',
    properties: {
      externalId: {
        type: 'string',
        maxLength: 160,
        description: 'Stable external thread ID so later chunks update the same Briand conversation.',
      },
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 140,
        description: 'Short conversation title displayed in Briand.',
      },
      source: { type: 'string', enum: ['claude', 'chatgpt', 'mcp'], description: 'Originating client label.' },
      summary: { type: 'string', maxLength: 2000, description: 'Optional short summary of the conversation.' },
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 240,
        description: 'Optional stable key to deduplicate chunk retries.',
      },
      messages: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        description: 'Ordered user and assistant messages to mirror (up to 100 per call).',
        items: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              maxLength: 160,
              description: 'Optional stable message ID for deduplication across chunks.',
            },
            role: { type: 'string', enum: ['user', 'assistant'] },
            content: { type: 'string', minLength: 1, maxLength: 16000 },
            createdAt: { type: 'string', maxLength: 64 },
          },
          required: ['role', 'content'],
          additionalProperties: false,
        },
      },
    },
    required: ['title', 'messages'],
    additionalProperties: false,
  },
  session_search: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        maxLength: 500,
        description: 'Keyword query across mirrored conversation titles, summaries, and messages.',
      },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum conversations to return (1-20).' },
      cursor: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'Opaque pagination cursor returned by a previous session_search call.',
      },
      conversationId: {
        type: 'string',
        minLength: 1,
        maxLength: 256,
        description: 'Exact Briand conversation ID to inspect with message context.',
      },
      messageId: {
        type: 'string',
        minLength: 1,
        maxLength: 256,
        description: 'Specific message ID to center the returned context window around.',
      },
    },
    additionalProperties: false,
  },
  protocol_list: {
    type: 'object',
    properties: {
      query: { type: 'string', maxLength: 200, description: 'Search collections by name, topic, or keywords.' },
      module: { type: 'string', maxLength: 1024, description: 'Module URI to inspect paths and field schemas.' },
      path: { type: 'string', maxLength: 256, description: 'Record path to inspect.' },
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: { type: 'string', maxLength: 256 },
        description: 'Up to 8 paths to inspect.',
      },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max collections per page.' },
      cursor: { type: 'string', maxLength: 32, description: 'Pagination cursor.' },
      includeDirectory: {
        type: 'boolean',
        description: 'False returns only authorized collections, not the full wallet.',
      },
    },
    additionalProperties: false,
  },
  record_search: {
    type: 'object',
    properties: {
      protocol: { type: 'string', minLength: 1, maxLength: 1024, description: 'Module URI from protocol_list.' },
      path: { type: 'string', minLength: 1, maxLength: 256, description: 'Record path (or "*" for top-level).' },
      recordId: { type: 'string', minLength: 1, maxLength: 256, description: 'Exact record ID to fetch.' },
      parentContextId: { type: 'string', maxLength: 600, description: 'Parent contextId for nested child records.' },
      query: { type: 'string', maxLength: 500, description: 'Keyword filter across records.' },
      since: { type: 'string', maxLength: 64, description: 'Lower date bound (YYYY-MM-DD or ISO-8601).' },
      until: { type: 'string', maxLength: 64, description: 'Upper date bound (YYYY-MM-DD or ISO-8601).' },
      sort: { type: 'string', enum: ['recent', 'oldest'], description: 'Sort by record date: recent or oldest.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max records per page (1-50).' },
      cursor: { type: 'string', minLength: 1, maxLength: 64, description: 'Opaque pagination cursor.' },
    },
    required: ['protocol'],
    additionalProperties: false,
  },
  record_prepare: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CAPTURE_BATCH_RECORDS,
        description: 'Records to create or update in one owner-reviewed batch.',
        items: {
          type: 'object',
          properties: {
            protocol: { type: 'string', minLength: 1, maxLength: 1024, description: 'Module URI from protocol_list.' },
            path: { type: 'string', maxLength: 256, description: 'Record path from protocol_list.' },
            operation: { type: 'string', enum: ['create', 'update'], description: 'create or update.' },
            recordId: { type: 'string', minLength: 1, maxLength: 256, description: 'Existing record ID for updates.' },
            expectedVersion: {
              type: 'string',
              minLength: 1,
              maxLength: 256,
              description: 'Version handle from record_search.',
            },
            data: { type: 'object', additionalProperties: true, description: 'Fields matching protocol_list schema.' },
            removeFields: {
              type: 'array',
              maxItems: 20,
              items: { type: 'string', minLength: 1, maxLength: 100 },
              description: 'Top-level fields to clear on update.',
            },
            fileLinks: {
              type: 'array',
              maxItems: 8,
              description: 'Owner-selected file references.',
              items: {
                type: 'object',
                properties: {
                  field: { type: 'string', minLength: 1, maxLength: 80 },
                  selectionRef: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 1024,
                    description: 'Signed Briand file selection token.',
                  },
                },
                required: ['field', 'selectionRef'],
                additionalProperties: false,
              },
            },
            fileRequests: {
              type: 'array',
              maxItems: 8,
              description: 'Ask the owner to attach a file in Briand.',
              items: {
                type: 'object',
                properties: {
                  field: { type: 'string', minLength: 1, maxLength: 80 },
                  label: { type: 'string', minLength: 1, maxLength: 120 },
                  accept: {
                    type: 'array',
                    maxItems: 10,
                    items: { type: 'string', minLength: 1, maxLength: 80 },
                  },
                },
                required: ['field'],
                additionalProperties: false,
              },
            },
            parentContextId: { type: 'string', maxLength: 600, description: 'Parent contextId for nested records.' },
            parent: {
              type: 'object',
              description: 'Inline parent record to create if missing.',
              properties: {
                protocol: { type: 'string', minLength: 1, maxLength: 1024 },
                path: { type: 'string', minLength: 1, maxLength: 256 },
                data: { type: 'object', additionalProperties: true },
                parentContextId: { type: 'string', maxLength: 600 },
              },
              required: ['path', 'data'],
              additionalProperties: false,
            },
          },
          required: ['protocol', 'data'],
          additionalProperties: false,
        },
      },
      sourceText: { type: 'string', maxLength: 64000, description: 'User words justifying this save.' },
      timeZone: { type: 'string', maxLength: 64, description: 'Owner IANA time zone (e.g. America/New_York).' },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 240, description: 'Stable key for safe retries.' },
    },
    required: ['items', 'idempotencyKey'],
    additionalProperties: false,
  },
  module_install: {
    type: 'object',
    properties: {
      protocol: { type: 'string', minLength: 1, maxLength: 1024, description: 'Module URI from protocol_list.' },
      access: { type: 'string', enum: ['read', 'write'], description: 'Wallet access level.' },
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 240,
        description: 'Stable key to deduplicate access-request retries.',
      },
    },
    required: ['protocol', 'idempotencyKey'],
    additionalProperties: false,
  },
  app_list: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  app_build: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        maxLength: MAX_APP_REQUEST_LENGTH,
        description: 'Optional description of what the personal app should do or how to revise it.',
      },
      modules: {
        type: 'array',
        minItems: 1,
        items: { type: 'string', minLength: 1, maxLength: 1024 },
        description: 'Module URIs from protocol_list.',
      },
      writeModules: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 1024 },
        description: 'Editable module URIs ([] for read-only).',
      },
      appId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Existing app ID from app_list when revising an app.',
      },
      publish: {
        type: 'boolean',
        description: 'When true, publish automatically after build verification (requires apps:publish scope).',
      },
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 240,
        description: 'Stable key to deduplicate build retries.',
      },
    },
    required: ['modules', 'idempotencyKey'],
    additionalProperties: false,
  },
  app_publish: {
    type: 'object',
    properties: {
      appId: { type: 'string', minLength: 1, maxLength: 200, description: 'Authorized app ID from app_list.' },
      versionId: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'Verified version ID from app_list or app_build to publish or roll back to.',
      },
      expectedPublishedVersion: {
        type: ['string', 'null'],
        maxLength: 64,
        description: 'Currently published version ID (or null if unpublished) to prevent conflicting publishes.',
      },
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 240,
        description: 'Stable key to deduplicate publish retries.',
      },
    },
    required: ['appId', 'versionId', 'idempotencyKey'],
    additionalProperties: false,
  },
  job_status: {
    type: 'object',
    properties: {
      jobId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Job ID returned by record_prepare, module_install, conversation_sync, app_build, or app_publish.',
      },
      waitSeconds: {
        type: 'integer',
        minimum: 0,
        maximum: 45,
        description: 'Optional long-poll wait in seconds (0-45) until the job settles or needs owner action.',
      },
    },
    required: ['jobId'],
    additionalProperties: false,
  },
  job_respond: {
    type: 'object',
    properties: {
      jobId: { type: 'string', minLength: 1, maxLength: 200, description: 'Job ID to answer, cancel, or retry.' },
      action: {
        type: 'string',
        enum: ['answer', 'cancel', 'retry'],
        description: 'Action to perform: "answer" a builder question, "cancel" an active job, or "retry" a failed job.',
      },
      answer: {
        type: 'string',
        minLength: 1,
        maxLength: 2000,
        description: 'User’s reply to an app-builder clarification question (required when action is "answer").',
      },
      expectedRound: {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        description: 'Question round number from job_status when answering a clarification.',
      },
      expectedAttempt: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Failed attempt number from job_status when retrying a failed job.',
      },
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 240,
        description: 'Stable key required when action is "retry".',
      },
      userConfirmed: {
        type: 'boolean',
        description: 'Must be true when action is "retry" to confirm the user asked to retry.',
      },
    },
    required: ['jobId', 'action'],
    additionalProperties: false,
  },
  search: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        description:
          'Search query across confirmed Briand memories, authorized collections, and mirrored conversations.',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  fetch: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        minLength: 1,
        maxLength: 1024,
        description: 'Opaque item identifier returned by the search tool.',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
};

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
 * Shared request argument validation applied identically across MCP JSON-RPC (`tools/call`),
 * compatibility dispatch, and REST `/tools/:toolName` (OpenAPI) endpoints before execution.
 *
 * Uses Ajv compiled directly from `MCP_TOOL_INPUT_SCHEMAS` (the exact schemas advertised by
 * `tools/list`), preceded only by explicit security error codes, explicit legacy compatibility
 * branches, and followed by cross-field semantic checks.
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

  // 1. Pre-schema security error codes & explicit legacy compatibility branches.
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
    if (hasForbiddenBinaryKey(args) || hasForbiddenBinaryKey(args.data)) {
      return {
        ok: false,
        issue: {
          code: 'RAW_FILE_BYTES_FORBIDDEN',
          message:
            'Raw file bytes cannot be sent in MCP arguments. Select an approved Enbox File or attachment in Briand and pass its opaque selectionRef via fileLinks.',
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
                'Raw file bytes cannot be sent in MCP arguments. Pass an owner-approved selectionRef via fileLinks instead.',
            },
          };
        }
      }
    }
    if (Array.isArray(args.records)) {
      for (const row of args.records) {
        if (hasForbiddenBinaryKey(row) || (isRecord(row) && hasForbiddenBinaryKey(row.data))) {
          return {
            ok: false,
            issue: {
              code: 'RAW_FILE_BYTES_FORBIDDEN',
              message:
                'Raw file bytes cannot be sent in MCP arguments. Pass an owner-approved selectionRef via fileLinks instead.',
            },
          };
        }
      }
    }
    // Explicit legacy compatibility branch: unadvertised single-record `data` or `records[]` inputs.
    if (args.items === undefined && (args.data !== undefined || args.records !== undefined)) {
      if (!nonEmptyString(args.idempotencyKey, 240)) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey.' } };
      }
      if (args.protocol !== undefined && !nonEmptyString(args.protocol, 1024)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'protocol must be a non-empty string up to 1024 characters.' },
        };
      }
      if (args.path !== undefined && !nonEmptyString(args.path, 256)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'path must be a non-empty string up to 256 characters.' },
        };
      }
      if (args.expectedVersion !== undefined && !nonEmptyString(args.expectedVersion, 256)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'expectedVersion must be a non-empty opaque handle.' },
        };
      }
      if (args.sourceText !== undefined && (typeof args.sourceText !== 'string' || args.sourceText.length > 64_000)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'sourceText must be a string up to 64000 characters.' },
        };
      }
      if (args.timeZone !== undefined && (typeof args.timeZone !== 'string' || args.timeZone.length > 64)) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'timeZone must be a string up to 64 characters.' },
        };
      }
      if (
        args.parentContextId !== undefined &&
        (typeof args.parentContextId !== 'string' || args.parentContextId.length > 600)
      ) {
        return {
          ok: false,
          issue: { code: 'INVALID_ARGUMENTS', message: 'parentContextId must be a string up to 600 characters.' },
        };
      }
      return { ok: true, args };
    }
  }

  if (toolName === 'module_install' && args.records !== undefined) {
    // Explicit legacy compatibility branch: staging `records[]` through `module_install`.
    if (!nonEmptyString(args.protocol, 1024)) {
      return {
        ok: false,
        issue: { code: 'DIRECTORY_MODULE_REQUIRED', message: 'Choose an authored personal data module.' },
      };
    }
    if (args.access !== undefined) {
      return {
        ok: false,
        issue: {
          code: 'INVALID_ARGUMENTS',
          message: 'Do not combine access with records in module_install; use record_prepare to stage records.',
        },
      };
    }
    if (args.idempotencyKey !== undefined && !nonEmptyString(args.idempotencyKey, 240)) {
      return {
        ok: false,
        issue: { code: 'INVALID_ARGUMENTS', message: 'Provide a stable idempotencyKey for module_install.' },
      };
    }
    return { ok: true, args };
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

    case 'record_get':
      if (
        !nonEmptyString(args.protocol, 1024) ||
        !nonEmptyString(args.path, 256) ||
        !nonEmptyString(args.recordId, 256)
      ) {
        return { ok: false, issue: { code: 'INVALID_ARGUMENTS', message: 'Provide protocol, path, and recordId.' } };
      }
      return { ok: true, args };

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
