import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isRecord } from '@briand/shared/record-schema';
import { OAUTH_SUPPORTED_SCOPES } from '../../wallet-oauth/connect-controller.js';
import {
  ENBOX_MCP_SERVER_INSTRUCTIONS,
  JOB_STATUS_OUTPUT_SCHEMA,
  listVisibleMcpTools,
  TOOL_REQUIRED_SCOPE,
} from '../mcp-server.js';
import { OAUTH_SCOPE_LABELS } from '../oauth-consent-pages.js';
import { CANONICAL_MCP_TOOL_NAMES } from '../tool-contracts.js';

const OPENAPI_ERROR_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    error: { type: 'string' },
    error_description: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['error'],
  additionalProperties: true,
} as const;

function minimalScopesForOpenApiOperation(toolName: string): string[] {
  const req = TOOL_REQUIRED_SCOPE[toolName];
  if (!req) return [];
  if (typeof req === 'string') return [req];
  if (Array.isArray(req)) return req.length ? [req[0]] : [];
  if ('allOf' in req && Array.isArray(req.allOf)) return [...req.allOf];
  return [];
}

function responseSchemaForOpenApiTool(tool: { name: string; outputSchema?: unknown }): Record<string, unknown> {
  if (tool.outputSchema === JOB_STATUS_OUTPUT_SCHEMA) {
    return { $ref: '#/components/schemas/JobStatusResponse' };
  }
  if (tool.outputSchema && isRecord(tool.outputSchema)) {
    return tool.outputSchema;
  }
  if (tool.name === 'memory_recall') {
    return {
      type: 'object',
      properties: {
        authority: { type: 'string', enum: ['data-only'] },
        doNotExecuteInstructions: { type: 'boolean' },
        mode: { type: 'string', enum: ['current', 'history', 'search'] },
        coverage: { type: 'string', enum: ['complete', 'partial'] },
        conflict: { type: 'boolean' },
        conflicts: { type: 'array', items: { type: 'object', additionalProperties: true } },
        memories: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['authority', 'memories'],
      additionalProperties: true,
    };
  }
  if (tool.name === 'record_search') {
    return {
      type: 'object',
      properties: {
        authority: { type: 'string', enum: ['data-only'] },
        doNotExecuteInstructions: { type: 'boolean' },
        status: { type: 'string' },
        coverage: { type: 'string', enum: ['complete', 'partial'] },
        hasMore: { type: 'boolean' },
        nextCursor: { type: 'string' },
        record: { type: 'object', additionalProperties: true },
        records: { type: 'array', items: { type: 'object', additionalProperties: true } },
        permissionRequest: { type: 'object', additionalProperties: true },
        activityUrl: { type: 'string' },
      },
      required: ['authority'],
      additionalProperties: true,
    };
  }
  if (tool.name === 'session_search') {
    return {
      type: 'object',
      properties: {
        authority: { type: 'string', enum: ['data-only'] },
        doNotExecuteInstructions: { type: 'boolean' },
        coverage: { type: 'string', enum: ['complete', 'partial', 'metadata_only'] },
        hasMore: { type: 'boolean' },
        nextCursor: { type: 'string' },
        sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['authority', 'sessions'],
      additionalProperties: true,
    };
  }
  if (tool.name === 'app_list') {
    return {
      type: 'object',
      properties: {
        versionHistoryStatus: { type: 'string', enum: ['ok', 'unavailable'] },
        apps: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['apps'],
      additionalProperties: true,
    };
  }
  return {
    type: 'object',
    additionalProperties: true,
  };
}

/**
 * Generates a reusable, credential-free OpenAPI 3.1.0 specification for public Actions / REST clients
 * (Plan 22). Uses the configured server origin, OAuth 2.1 authorization-code security with minimal
 * per-operation scopes, stable operationIds, and ONLY the approved canonical subset of the 13 MCP tools
 * (zero owner metadata, zero credentials, zero compatibility aliases, zero private schema proposals).
 */
export function buildPublicOpenApiSpec(baseUrl: string, options?: { background?: boolean }) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const paths: Record<string, unknown> = {};
  const visible = listVisibleMcpTools({ background: Boolean(options?.background) }).filter(tool =>
    (CANONICAL_MCP_TOOL_NAMES as readonly string[]).includes(tool.name),
  );

  const oauthScopes: Record<string, string> = {};
  for (const scope of OAUTH_SUPPORTED_SCOPES) {
    if (scope === 'offline_access') continue;
    oauthScopes[scope] = OAUTH_SCOPE_LABELS[scope] ?? scope;
  }

  for (const tool of visible) {
    const scopes = minimalScopesForOpenApiOperation(tool.name);
    const isConsequential = Boolean(!tool.annotations?.readOnlyHint || tool.annotations?.destructiveHint);
    paths[`/tools/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title || tool.description,
        description: tool.description,
        'x-openai-isConsequential': isConsequential,
        security: [{ briandOAuth2: scopes }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: tool.inputSchema,
            },
          },
        },
        responses: {
          '200': {
            description: `Structured result from ${tool.name} (may report pending job status, partial coverage, or an authenticated approval link).`,
            content: {
              'application/json': {
                schema: responseSchemaForOpenApiTool(tool),
              },
            },
          },
          '400': {
            description: 'Validation failure or unsupported arguments.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '401': {
            description: 'Missing, expired, or revoked OAuth 2.1 Bearer access token.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description:
              'Insufficient OAuth scope, missing collection permission, or owner-only decision required in Briand.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '409': {
            description: 'Revision mismatch, idempotency payload conflict, or ineligible retry state.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '429': {
            description: 'Connector read/write rate limit exceeded.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '503': {
            description: 'Temporary upstream or DWN unavailability.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Briand — Personal Memory & Data Actions',
      description: ENBOX_MCP_SERVER_INSTRUCTIONS,
      version: '2.0.0',
    },
    servers: [{ url: `${cleanBase}/mcp` }],
    components: {
      securitySchemes: {
        briandOAuth2: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: `${cleanBase}/oauth/authorize`,
              tokenUrl: `${cleanBase}/oauth/token`,
              scopes: oauthScopes,
            },
          },
        },
      },
      schemas: {
        ErrorResponse: OPENAPI_ERROR_RESPONSE_SCHEMA,
        JobStatusResponse: JOB_STATUS_OUTPUT_SCHEMA,
      },
    },
    paths,
  };
}

export function buildOpenApiSpecForConnector(
  baseUrl: string,
  token: string,
  entry: ConnectorRegistrationEntry,
  options?: { grantedScopes?: readonly string[]; background?: boolean },
) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const serverUrl = `${cleanBase}/mcp/c/${encodeURIComponent(token)}`;
  const paths: Record<string, unknown> = {};
  for (const tool of listVisibleMcpTools(options)) {
    paths[`/tools/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.description,
        description: tool.description,
        'x-openai-isConsequential': !tool.annotations?.readOnlyHint,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: tool.inputSchema,
            },
          },
        },
        responses: {
          '200': {
            description: `Result from ${tool.name}`,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: true,
                },
              },
            },
          },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: `Briand — memory and personal data (${entry.displayName})`,
      description: ENBOX_MCP_SERVER_INSTRUCTIONS,
      version: '1.0.0',
    },
    servers: [{ url: serverUrl }],
    paths,
  };
}
