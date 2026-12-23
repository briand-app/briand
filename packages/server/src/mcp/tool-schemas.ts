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
        pattern: '^$|\\S',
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
      expectedQuestion: {
        type: 'string',
        minLength: 1,
        maxLength: 2000,
        description:
          'Question prompt text from job_status when answering a clarification to guard against stale replies.',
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
