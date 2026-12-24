import { MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { MAX_CAPTURE_BATCH_RECORDS } from '../capture/index.js';

/** Canonical 15 user-facing MCP tools. */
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
        properties: { id: { type: 'string' }, title: { type: 'string' }, url: { type: 'string' } },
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

const str = (maxLength: number, description?: string, minLength?: number) => ({
  type: 'string',
  ...(minLength !== undefined ? { minLength } : {}),
  maxLength,
  ...(description ? { description } : {}),
});
const reqStr = (maxLength: number, description?: string) => str(maxLength, description, 1);
const idempotencyKey = (description?: string) => reqStr(240, description);
const protocolUri = (description?: string) => reqStr(1024, description);
const recordIdProp = (description?: string) => reqStr(256, description);
const parentCtxProp = (description?: string) => str(600, description);
const versionProp = (description?: string) => reqStr(256, description);

const MEMORY_KIND_SCHEMA = { type: 'string', enum: ['fact', 'preference', 'decision', 'constraint'] } as const;
const MEMORY_CATEGORY_SCHEMA = { type: 'string', enum: ['profile', 'preference', 'project', 'fact'] } as const;
const MEMORY_EVIDENCE_SCHEMA = {
  type: 'array',
  maxItems: 10,
  items: {
    type: 'object',
    properties: { conversationId: str(160), messageId: str(160), excerpt: str(500) },
    additionalProperties: false,
  },
} as const;

const memoryProposeFields = (withDesc: boolean) => ({
  content: str(1500, withDesc ? 'Single memory (5-1500 chars); provide content or items[].' : undefined, 5),
  category: { ...MEMORY_CATEGORY_SCHEMA, ...(withDesc ? { description: 'Memory category.' } : {}) },
  kind: { ...MEMORY_KIND_SCHEMA, ...(withDesc ? { description: 'Memory kind.' } : {}) },
  slotKey: str(120, withDesc ? 'Stable key for a mutable attribute (e.g. "home.city").' : undefined),
  supersedesId: str(200, withDesc ? 'Memory ID from memory_recall to replace.' : undefined),
  expectedVersion: versionProp(withDesc ? 'Version handle from memory_recall for conflict checks.' : undefined),
  evidence: {
    ...MEMORY_EVIDENCE_SCHEMA,
    ...(withDesc ? { description: 'Source excerpts supporting this memory.' } : {}),
  },
});

/**
 * Single source of truth for MCP tool JSON Schemas.
 * Both `tools/list` advertisements and runtime Ajv validation read directly from this map.
 */
export const MCP_TOOL_INPUT_SCHEMAS: Readonly<Record<string, Record<string, unknown>>> = {
  memory_recall: {
    type: 'object',
    properties: {
      query: reqStr(1000, 'Topic, keywords, or "*" to recall confirmed memories.'),
      mode: {
        type: 'string',
        enum: ['current', 'history', 'search'],
        description:
          'Recall mode: "current" for active confirmed memories, "history" to include superseded revisions, or "search" for ranked keyword lookup.',
      },
      kinds: {
        type: 'array',
        items: MEMORY_KIND_SCHEMA,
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
      ...memoryProposeFields(true),
      conversationExternalId: str(160, 'Optional client thread ID.'),
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        description: 'Batch of 1-20 memories under one idempotencyKey.',
        items: {
          type: 'object',
          properties: {
            ...memoryProposeFields(false),
            idempotencyKey: idempotencyKey(),
          },
          required: ['content'],
          additionalProperties: false,
        },
      },
      idempotencyKey: idempotencyKey('Stable caller key for safe retries (1-240 chars).'),
    },
    required: ['idempotencyKey'],
    additionalProperties: false,
  },
  conversation_sync: {
    type: 'object',
    properties: {
      externalId: str(160, 'Stable external thread ID so later chunks update the same Briand conversation.'),
      title: reqStr(140, 'Short conversation title displayed in Briand.'),
      source: { type: 'string', enum: ['claude', 'chatgpt', 'mcp'], description: 'Originating client label.' },
      summary: str(2000, 'Optional short summary of the conversation.'),
      idempotencyKey: idempotencyKey('Optional stable key to deduplicate chunk retries.'),
      messages: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        description: 'Ordered user and assistant messages to mirror (up to 100 per call).',
        items: {
          type: 'object',
          properties: {
            id: str(160, 'Optional stable message ID for deduplication across chunks.'),
            role: { type: 'string', enum: ['user', 'assistant'] },
            content: reqStr(16000),
            createdAt: str(64),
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
      query: str(500, 'Keyword query across mirrored conversation titles, summaries, and messages.'),
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum conversations to return (1-20).' },
      cursor: reqStr(64, 'Opaque pagination cursor returned by a previous session_search call.'),
      conversationId: recordIdProp('Exact Briand conversation ID to inspect with message context.'),
      messageId: recordIdProp('Specific message ID to center the returned context window around.'),
    },
    additionalProperties: false,
  },
  protocol_list: {
    type: 'object',
    properties: {
      query: str(200, 'Search collections by name, topic, or keywords.'),
      module: str(1024, 'Module URI to inspect paths and field schemas.'),
      path: str(256, 'Record path to inspect.'),
      paths: { type: 'array', minItems: 1, maxItems: 8, items: str(256), description: 'Up to 8 paths to inspect.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max collections per page.' },
      cursor: str(32, 'Pagination cursor.'),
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
      protocol: protocolUri('Module URI from protocol_list.'),
      path: reqStr(256, 'Record path (or "*" for top-level).'),
      recordId: recordIdProp('Exact record ID to fetch.'),
      parentContextId: parentCtxProp('Parent contextId for nested child records.'),
      query: str(500, 'Keyword filter across records.'),
      since: str(64, 'Lower date bound (YYYY-MM-DD or ISO-8601).'),
      until: str(64, 'Upper date bound (YYYY-MM-DD or ISO-8601).'),
      sort: { type: 'string', enum: ['recent', 'oldest'], description: 'Sort by record date: recent or oldest.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max records per page (1-50).' },
      cursor: reqStr(64, 'Opaque pagination cursor.'),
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
            protocol: protocolUri('Module URI from protocol_list.'),
            path: str(256, 'Record path from protocol_list.'),
            operation: { type: 'string', enum: ['create', 'update'], description: 'create or update.' },
            recordId: recordIdProp('Existing record ID for updates.'),
            expectedVersion: versionProp('Version handle from record_search.'),
            data: { type: 'object', additionalProperties: true, description: 'Fields matching protocol_list schema.' },
            removeFields: {
              type: 'array',
              maxItems: 20,
              items: reqStr(100),
              description: 'Top-level fields to clear on update.',
            },
            fileRequests: {
              type: 'array',
              maxItems: 8,
              description: 'Ask the owner to attach a file in Briand.',
              items: {
                type: 'object',
                properties: {
                  field: reqStr(80),
                  label: reqStr(120),
                  accept: { type: 'array', maxItems: 10, items: reqStr(80) },
                },
                required: ['field'],
                additionalProperties: false,
              },
            },
            parentContextId: parentCtxProp('Parent contextId for nested records.'),
            parent: {
              type: 'object',
              description: 'Inline parent record to create if missing.',
              properties: {
                protocol: protocolUri(),
                path: reqStr(256),
                data: { type: 'object', additionalProperties: true },
                parentContextId: parentCtxProp(),
              },
              required: ['path', 'data'],
              additionalProperties: false,
            },
          },
          required: ['protocol', 'data'],
          additionalProperties: false,
        },
      },
      sourceText: str(64000, 'User words justifying this save.'),
      timeZone: str(64, 'Owner IANA time zone (e.g. America/New_York).'),
      idempotencyKey: idempotencyKey('Stable key for safe retries.'),
    },
    required: ['items', 'idempotencyKey'],
    additionalProperties: false,
  },
  module_install: {
    type: 'object',
    properties: {
      protocol: protocolUri('Module URI from protocol_list.'),
      access: { type: 'string', enum: ['read', 'write'], description: 'Wallet access level.' },
      idempotencyKey: idempotencyKey('Stable key to deduplicate access-request retries.'),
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
      request: str(
        MAX_APP_REQUEST_LENGTH,
        'Optional description of what the personal app should do or how to revise it.',
      ),
      modules: { type: 'array', minItems: 1, items: protocolUri(), description: 'Module URIs from protocol_list.' },
      writeModules: { type: 'array', items: protocolUri(), description: 'Editable module URIs ([] for read-only).' },
      appId: reqStr(200, 'Existing app ID from app_list when revising an app.'),
      publish: {
        type: 'boolean',
        description: 'When true, publish automatically after build verification (requires apps:publish scope).',
      },
      idempotencyKey: idempotencyKey('Stable key to deduplicate build retries.'),
    },
    required: ['modules', 'idempotencyKey'],
    additionalProperties: false,
  },
  app_publish: {
    type: 'object',
    properties: {
      appId: reqStr(200, 'Authorized app ID from app_list.'),
      versionId: reqStr(64, 'Verified version ID from app_list or app_build to publish or roll back to.'),
      expectedPublishedVersion: {
        type: ['string', 'null'],
        maxLength: 64,
        pattern: '^$|\\S',
        description: 'Currently published version ID (or null if unpublished) to prevent conflicting publishes.',
      },
      idempotencyKey: idempotencyKey('Stable key to deduplicate publish retries.'),
    },
    required: ['appId', 'versionId', 'idempotencyKey'],
    additionalProperties: false,
  },
  job_status: {
    type: 'object',
    properties: {
      jobId: reqStr(
        200,
        'Job ID returned by record_prepare, module_install, conversation_sync, app_build, or app_publish.',
      ),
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
      jobId: reqStr(200, 'Job ID to answer, cancel, or retry.'),
      action: {
        type: 'string',
        enum: ['answer', 'cancel', 'retry'],
        description: 'Action to perform: "answer" a builder question, "cancel" an active job, or "retry" a failed job.',
      },
      answer: reqStr(2000, 'User’s reply to an app-builder clarification question (required when action is "answer").'),
      expectedRound: {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        description: 'Question round number from job_status when answering a clarification.',
      },
      expectedQuestion: reqStr(
        2000,
        'Question prompt text from job_status when answering a clarification to guard against stale replies.',
      ),
      expectedAttempt: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Failed attempt number from job_status when retrying a failed job.',
      },
      idempotencyKey: idempotencyKey('Stable key required when action is "retry".'),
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
      query: reqStr(
        500,
        'Search query across confirmed Briand memories, authorized collections, and mirrored conversations.',
      ),
    },
    required: ['query'],
    additionalProperties: false,
  },
  fetch: {
    type: 'object',
    properties: {
      id: reqStr(1024, 'Opaque item identifier returned by the search tool.'),
    },
    required: ['id'],
    additionalProperties: false,
  },
};

/**
 * Extra server-only conditional JSON Schema rules compiled into Ajv alongside
 * `MCP_TOOL_INPUT_SCHEMAS`, keeping advertised schemas free of top-level combinators.
 */
export const SERVER_TOOL_SCHEMA_CONSTRAINTS: Readonly<Record<string, Record<string, unknown>>> = {
  memory_propose: {
    anyOf: [{ required: ['items'] }, { required: ['content'] }],
  },
  job_respond: {
    if: { properties: { action: { const: 'retry' } }, required: ['action'] },
    then: { required: ['expectedAttempt', 'idempotencyKey'] },
  },
};
