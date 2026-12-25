import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_SHORT_INSTRUCTIONS } from '@briand/shared/briand-skill';
import { MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { recordTitleField } from '@briand/shared/record-display';
import { clearReviewFileLink, validateReviewUploadFile } from '../../../apps/web/src/review-file-utils.js';
import { draftClientIssues } from '../../../apps/web/src/review-wizard.js';
import { extractWidgetScript, MCP_APP_MIME_TYPE } from './mcp/mcp-app-shell.js';
import { MEMORY_CARD_HTML } from './mcp/memory-card.js';
import { resultText, statusSentence } from './mcp/presentation.js';
import { RECORDS_CARD_HTML } from './mcp/records-card.js';
import { SAVE_CARD_HTML, safeCardUrl } from './mcp/save-card.js';
import {
  ENBOX_MCP_SERVER_INSTRUCTIONS,
  listVisibleMcpTools,
  MEMORY_CARD_URI,
  MEMORY_MCP_TOOLS,
  RECORDS_CARD_URI,
  SAVE_CARD_URI,
  UI_CARD_TOOLS,
} from './mcp/server/index.js';
import {
  CANONICAL_MCP_TOOL_NAMES,
  getToolSchemaValidator,
  MCP_TOOL_INPUT_SCHEMAS,
  validateMcpToolArguments,
} from './mcp/tool-contracts.js';
import { createInMemoryMcpTestContext } from './test-support/mcp-http-harness.js';

const BILLS_URI = PROTOCOL_CATALOG.find(b => b.id === 'bills')!.definition.module;

test('MCP upfront context budget, 15-tool contract, and permission-discovery securitySchemes', () => {
  assert.equal(MEMORY_MCP_TOOLS.length, 15, 'keeps the exact 15-tool MCP budget');
  assert.equal(MEMORY_MCP_TOOLS.length, CANONICAL_MCP_TOOL_NAMES.length);

  const names = MEMORY_MCP_TOOLS.map(t => t.name);
  for (const retired of ['record_get', 'session_checkpoint', 'job_answer', 'job_cancel', 'app_suggest']) {
    assert.equal(names.includes(retired), false, `${retired} stays hidden from tools/list`);
  }
  assert.equal(names.includes('job_respond'), true);
  assert.ok(
    ENBOX_MCP_SERVER_INSTRUCTIONS.indexOf('record_prepare') < 512,
    'save flow guidance sits within the first 512 chars every client keeps',
  );

  for (const tool of MEMORY_MCP_TOOLS) {
    assert.ok(tool.title, `${tool.name} has top-level title`);
    assert.equal('title' in tool.annotations, false, `${tool.name} does not duplicate annotations.title`);
    assert.match(tool.description, /use this/i, `${tool.name} description includes a "use this" clause`);
  }
  const prepareDef = MEMORY_MCP_TOOLS.find(t => t.name === 'record_prepare')!;
  assert.equal(prepareDef.title, 'Save to Enbox');
  assert.equal(JSON.stringify(prepareDef.inputSchema).includes('oneOf'), false, 'no top-level oneOf');
  assert.equal(
    MEMORY_MCP_TOOLS.find(t => t.name === 'job_respond')?.annotations?.destructiveHint,
    true,
    'job_respond marks destructiveHint because it can cancel',
  );

  const modelVisibleBytes = Buffer.byteLength(
    JSON.stringify({
      instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
      tools: MEMORY_MCP_TOOLS.map(({ name, title, description, inputSchema }) => ({
        name,
        title,
        description,
        inputSchema,
      })),
    }),
  );
  assert.ok(modelVisibleBytes < 22_000, `model-visible schema bytes (${modelVisibleBytes}) must stay under 22 KB`);

  const baseWireBytes = Buffer.byteLength(
    JSON.stringify({
      instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
      tools: MEMORY_MCP_TOOLS.map(tool => {
        const { outputSchema: _omit, ...rest } = tool as Record<string, unknown>;
        return rest;
      }),
    }),
  );
  assert.ok(baseWireBytes < 26_000, `base wire bytes (${baseWireBytes}) must stay under 26 KB`);

  const hostWireBytes = Buffer.byteLength(
    JSON.stringify({ instructions: ENBOX_MCP_SERVER_INSTRUCTIONS, tools: MEMORY_MCP_TOOLS }),
  );
  assert.ok(hostWireBytes < 30_000, `host-visible wire bytes (${hostWireBytes}) must stay under 30 KB`);

  for (const schemaTool of [
    'record_prepare',
    'module_install',
    'job_status',
    'job_respond',
    'app_build',
    'app_publish',
  ]) {
    const def = MEMORY_MCP_TOOLS.find(t => t.name === schemaTool) as { outputSchema?: Record<string, unknown> };
    assert.ok(def?.outputSchema, `${schemaTool} advertises a compact outputSchema`);
  }

  // Permission discovery: all canonical tools stay discoverable under minimal memory:read token with oauth2 securitySchemes;
  // background-only tools remain hidden when background execution is unavailable.
  const memoryReadOnly = listVisibleMcpTools({ grantedScopes: ['memory:read'], background: true });
  assert.equal(memoryReadOnly.length, MEMORY_MCP_TOOLS.length);
  for (const tool of memoryReadOnly) {
    const schemes = (tool._meta as { securitySchemes?: Array<{ type: string; scopes: string[] }> } | undefined)
      ?.securitySchemes;
    assert.ok(
      Array.isArray(schemes) && schemes.length === 1 && schemes[0]!.type === 'oauth2',
      `${tool.name} advertises oauth2 securitySchemes`,
    );
  }
  const appPublishTool = memoryReadOnly.find(t => t.name === 'app_publish');
  assert.deepEqual(
    (appPublishTool?._meta as { securitySchemes?: Array<{ scopes: string[] }> })?.securitySchemes?.[0]?.scopes,
    ['apps:manage', 'apps:publish'],
  );
  for (const anyOfTool of ['protocol_list', 'job_status', 'job_respond', 'search', 'fetch']) {
    const found = memoryReadOnly.find(t => t.name === anyOfTool);
    assert.deepEqual(
      (found?._meta as { securitySchemes?: Array<{ scopes: string[] }> })?.securitySchemes?.[0]?.scopes,
      [],
      `${anyOfTool} uses empty scopes array for any-of requirement`,
    );
  }

  const noBackground = listVisibleMcpTools({ background: false }).map(t => t.name);
  assert.equal(noBackground.includes('app_build'), false);
  assert.equal(noBackground.includes('job_status'), false);
  assert.equal(noBackground.includes('job_respond'), false);
  assert.equal(noBackground.includes('memory_recall'), true);
});

test('MCP widgets & cards: D6c metadata, intact read fallback, compiled scripts with zero innerHTML, CSP, and safeCardUrl', async () => {
  assert.equal(UI_CARD_TOOLS.has('record_search'), false);
  assert.equal(UI_CARD_TOOLS.has('memory_recall'), false);

  type ToolMeta = {
    ui?: { resourceUri?: string; visibility?: readonly string[] };
    'openai/outputTemplate'?: string;
    'openai/widgetAccessible'?: boolean;
    'openai/toolInvocation/invoking'?: string;
    'openai/toolInvocation/invoked'?: string;
  };
  const metaOf = (name: string) => (MEMORY_MCP_TOOLS.find(t => t.name === name) as { _meta?: ToolMeta })?._meta;

  for (const cardTool of [
    'record_prepare',
    'module_install',
    'job_status',
    'job_respond',
    'app_build',
    'app_publish',
  ]) {
    const meta = metaOf(cardTool);
    assert.equal(meta?.ui?.resourceUri, SAVE_CARD_URI, `${cardTool} advertises MCP Apps v2 card`);
    assert.equal(meta?.['openai/outputTemplate'], SAVE_CARD_URI, `${cardTool} sets OpenAI outputTemplate`);
    assert.ok(meta?.['openai/toolInvocation/invoking'], `${cardTool} sets OpenAI invoking label`);
    assert.ok(meta?.['openai/toolInvocation/invoked'], `${cardTool} sets OpenAI invoked label`);
    if (cardTool === 'job_status' || cardTool === 'job_respond') {
      assert.deepEqual(meta?.ui?.visibility, ['model', 'app']);
      assert.equal(meta?.['openai/widgetAccessible'], true);
    }
  }

  for (const [name, uri] of [
    ['record_search', RECORDS_CARD_URI],
    ['memory_recall', MEMORY_CARD_URI],
  ] as const) {
    const meta = metaOf(name);
    assert.equal(meta?.ui?.resourceUri, uri);
    assert.deepEqual(meta?.ui?.visibility, ['model', 'app']);
    assert.equal(meta?.['openai/outputTemplate'], uri);
    assert.equal(meta?.['openai/widgetAccessible'], true);
    assert.ok(meta?.['openai/toolInvocation/invoking']);
  }

  const proposeMeta = metaOf('memory_propose');
  assert.equal(proposeMeta?.ui?.resourceUri, undefined, 'memory_propose keeps no forced card template');
  assert.deepEqual(proposeMeta?.ui?.visibility, ['model', 'app']);
  assert.equal(proposeMeta?.['openai/widgetAccessible'], true);

  // Full JSON text fallback stays untouched for read tools
  const sampleRecordsOut = {
    authority: 'data-only',
    records: [{ id: 'r1', data: { title: 'Rent' } }],
    hasMore: true,
    nextCursor: 'c1',
  };
  assert.deepEqual(
    JSON.parse(resultText(sampleRecordsOut, { uiCard: UI_CARD_TOOLS.has('record_search') })),
    sampleRecordsOut,
  );

  // All 3 widget HTML bundles compile cleanly, avoid innerHTML/external assets, and support window.openai
  for (const [label, html] of [
    ['save-card-v2', SAVE_CARD_HTML],
    ['records-card-v1', RECORDS_CARD_HTML],
    ['memory-card-v1', MEMORY_CARD_HTML],
  ] as const) {
    assert.equal(/\binnerHTML\b/i.test(html), false, `${label} must never assign innerHTML`);
    assert.equal(/<script[^>]+src=/i.test(html), false, `${label} must not load external scripts`);
    assert.equal(/<link[^>]+href=/i.test(html), false, `${label} must not load external stylesheets`);
    assert.ok(html.includes('window.openai'), `${label} supports ChatGPT window.openai fallback`);
    assert.doesNotThrow(() => new Function(extractWidgetScript(html)), `${label} inline script compiles cleanly`);
  }
  assert.throws(() => new Function('const bad = /^https://;'), SyntaxError);
  assert.ok(SAVE_CARD_HTML.includes('answer-form'), 'save-card-v2 renders inline builder question form');
  assert.match(SAVE_CARD_HTML, /ui\/update-model-context/);
  assert.match(
    MEMORY_CARD_HTML,
    /ta\.addEventListener\('input'[\s\S]*?sendBtn\.disabled\s*=\s*editBusy\s*\|\|\s*!editDraft\.trim\(\)/,
    'memory-card textarea input listener dynamically updates sendBtn.disabled',
  );

  // safeCardUrl enforces HTTPS and local dev URLs only
  assert.equal(safeCardUrl('https://briand.app/?view=activity&job=1'), 'https://briand.app/?view=activity&job=1');
  assert.equal(safeCardUrl('http://localhost:5173/?view=activity&job=1'), 'http://localhost:5173/?view=activity&job=1');
  assert.equal(safeCardUrl('http://127.0.0.1:4173/?view=activity&job=1'), 'http://127.0.0.1:4173/?view=activity&job=1');
  for (const invalid of [
    '',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://example.com/?view=activity',
    'http://localhost.evil.com/?view=activity',
    'https://',
    'not a url',
    null,
    undefined,
  ]) {
    assert.equal(safeCardUrl(invalid), '', `rejects invalid URL: ${String(invalid)}`);
  }

  // Remote server exposes all 3 UI resources with empty CSP
  const ctx = await createInMemoryMcpTestContext({
    ownerDid: 'did:dht:widget-test-owner',
    clientId: 'widget-test-client',
    background: 'none',
    siteOrigin: 'https://briand.app',
  });
  try {
    const remoteUris = ctx.mcp.listResources({ grantedScopes: ['memory:read', 'module:read'] }).map(r => r.uri);
    for (const uri of [SAVE_CARD_URI, RECORDS_CARD_URI, MEMORY_CARD_URI]) {
      assert.ok(remoteUris.includes(uri), `exposes ${uri}`);
      const read = await ctx.mcp.readResource(uri);
      assert.equal(read.contents[0]?.mimeType, MCP_APP_MIME_TYPE);
      assert.deepEqual((read.contents[0]?._meta as { ui?: { csp?: unknown } })?.ui?.csp, {
        connectDomains: [],
        resourceDomains: [],
      });
    }
  } finally {
    ctx.close();
  }
});

test('MCP presentation, inline approval helpers, review file bounds, and short instructions', () => {
  assert.equal(
    statusSentence({ status: 'waiting_permission' }),
    'Waiting for the user to refresh Briand’s access to their Enbox wallet.',
  );
  assert.match(
    statusSentence({
      status: 'waiting_permission',
      result: { permissionRequest: { modules: ['https://example.com/unknown'] } },
    }),
    /let Briand use/,
  );
  assert.equal(
    statusSentence({
      status: 'waiting_review',
      kind: 'apps.build',
      result: { question: 'Which exchange should prices come from?' },
    }),
    'The app builder asks: “Which exchange should prices come from?”',
  );
  assert.equal(
    statusSentence({
      status: 'waiting_review',
      kind: 'apps.build',
      result: {
        question: 'Share?',
        sharingApprovals: ['key'],
        sharing: [{ field: 'symbol', collection: 'Watchlist', host: 'quotes.example.com' }],
      },
    }),
    'Waiting for the user to decide in Briand whether this app may send symbol to quotes.example.com.',
  );
  assert.match(
    statusSentence({
      status: 'waiting_configuration',
      error: { message: 'The operator must configure Cloudflare Pages publication.' },
    }),
    /^Paused until Briand’s operator/,
  );

  const asked = resultText({
    status: 'waiting_review',
    jobId: 'job-1',
    question: 'Which exchange?',
    approvalUrl: 'https://briand.example/?view=activity&job=job-1',
  });
  assert.match(asked, /Ask the user this, then call job_respond with jobId "job-1", action "answer"/);
  assert.doesNotMatch(asked, /link to approve|"jobId"/);

  assert.match(
    resultText({
      status: 'waiting_review',
      jobId: 'job-2',
      approvalUrl: 'https://briand.example/?view=activity&job=job-2',
    }),
    /link to approve in Briand/,
  );
  const sharingText = resultText({
    status: 'waiting_review',
    jobId: 'job-3',
    sharingApprovals: ['key'],
    question: 'Approve?',
    approvalUrl: 'https://briand.example/?view=activity&job=job-3',
  });
  assert.match(sharingText, /link to approve in Briand/);
  assert.doesNotMatch(sharingText, /call job_respond/);

  // UI/job resultText emits concise prose without duplicating JSON; data tool emits JSON once
  const uiText = resultText(
    {
      status: 'waiting_permission',
      committed: false,
      jobId: 'job-abc',
      headline: 'Save a task to Tasks',
      items: [{ collection: 'Tasks', title: 'Buy milk', facts: ['To do'] }],
      message: 'Waiting for the user to let Briand use Tasks in their Enbox wallet.',
      approvalUrl: 'https://briand.example/?view=activity&job=job-abc',
    },
    { uiCard: true },
  );
  assert.match(uiText, /Save a task to Tasks: Buy milk, To do\./);
  assert.match(uiText, /approve in Briand: https:\/\/briand\.example/);
  assert.doesNotMatch(uiText, /"approvalUrl"|"committed"/);
  assert.equal(
    JSON.parse(resultText({ authority: 'data-only', memories: [{ id: 'm1', content: 'Likes tea' }] })).memories[0]
      .content,
    'Likes tea',
  );

  // Inline approval helpers
  assert.equal(recordTitleField({ title: 'Dentist', location: 'Main St' }), 'title');
  assert.equal(recordTitleField({ symbol: 'NVDA', name: 'NVIDIA' }), 'symbol');
  assert.equal(recordTitleField({ instrument: { symbol: 'AAPL' } }), undefined);
  assert.equal(recordTitleField('plain text'), undefined);

  const schema = {
    type: 'object',
    required: ['title', 'amount'],
    properties: {
      title: { type: 'string' },
      amount: { type: 'object', properties: { amount: { type: 'string' }, currency: { type: 'string' } } },
      email: { type: 'string', format: 'email' },
      website: { type: 'string', format: 'uri' },
    },
  };
  assert.deepEqual(
    draftClientIssues(
      { title: 'Rent', amount: { amount: '2400', currency: 'USD' }, email: 'a@b.co', website: 'https://briand.app' },
      schema,
    ),
    [],
  );
  const badPaths = draftClientIssues(
    { title: '   ', amount: { amount: '-10', currency: 'US' }, email: 'not-an-email', website: 'javascript:alert(1)' },
    schema,
  ).map(i => i.path);
  for (const field of ['title', 'amount', 'email', 'website']) {
    assert.ok(badPaths.includes(field), `flags invalid ${field}`);
  }

  // ReviewRequest file helpers & short instructions
  assert.ok(validateReviewUploadFile(0), '0-byte file rejected');
  assert.equal(validateReviewUploadFile(MAX_BACKGROUND_FILE_BYTES), undefined, 'exact 16 MiB accepted');
  assert.ok(validateReviewUploadFile(MAX_BACKGROUND_FILE_BYTES + 1), '16 MiB + 1 byte rejected');
  assert.deepEqual(
    clearReviewFileLink(
      { receipt: { kind: 'file', recordId: 'f1' }, other: { kind: 'file', recordId: 'f2' } },
      'receipt',
    ),
    { other: { kind: 'file', recordId: 'f2' } },
  );
  assert.equal(clearReviewFileLink({ receipt: { kind: 'file', recordId: 'f1' } }, 'receipt'), undefined);

  assert.ok(BRIAND_SHORT_INSTRUCTIONS.trim().length > 0 && BRIAND_SHORT_INSTRUCTIONS.length <= 1500);
  for (const token of ['memory_recall', 'memory_propose', 'record_prepare', 'search', 'fetch', 'approvalUrl']) {
    assert.ok(BRIAND_SHORT_INSTRUCTIONS.includes(token), `short instructions mention ${token}`);
  }
  assert.match(BRIAND_SHORT_INSTRUCTIONS, /approv/i);
  assert.match(BRIAND_SHORT_INSTRUCTIONS, /pending proposal/i);
});

test('MCP schema/validator 3-way boundary agreement, flat memory_propose schema, job_respond expectedQuestion, and parameter descriptions', () => {
  // Plain root object schema without top-level combinators + key-only rejection
  const mpSchema = MCP_TOOL_INPUT_SCHEMAS.memory_propose;
  assert.equal(mpSchema.type, 'object');
  assert.equal(mpSchema.oneOf, undefined);
  assert.equal(mpSchema.anyOf, undefined);
  assert.equal(mpSchema.allOf, undefined);
  const keyOnly = validateMcpToolArguments('memory_propose', { idempotencyKey: 'only-key' });
  assert.equal(keyOnly.ok, false);
  if (!keyOnly.ok) assert.equal(keyOnly.issue.code, 'INVALID_ARGUMENTS');

  // job_respond accepts expectedQuestion and still enforces minLength & additionalProperties: false
  assert.equal(
    validateMcpToolArguments('job_respond', {
      jobId: 'job-save-card-1',
      action: 'answer',
      answer: 'Use USD for amounts',
      expectedQuestion: 'Which currency should I use?',
      expectedRound: 1,
    }).ok,
    true,
  );
  assert.equal(
    validateMcpToolArguments('job_respond', {
      jobId: 'job-save-card-1',
      action: 'answer',
      answer: 'Use USD',
      expectedQuestion: '',
    }).ok,
    false,
  );
  assert.equal(
    validateMcpToolArguments('job_respond', {
      jobId: 'job-save-card-1',
      action: 'answer',
      answer: 'Use USD',
      unexpectedField: 'nope',
    }).ok,
    false,
  );

  // Ajv schema validator and validateMcpToolArguments agree across every boundary case
  const boundaryCases: Array<{ tool: string; valid: Record<string, unknown>; invalid: Record<string, unknown> }> = [
    {
      tool: 'memory_recall',
      valid: { query: 'a'.repeat(1000), mode: 'search', limit: 20 },
      invalid: { query: 'x', limit: 21 },
    },
    { tool: 'session_search', valid: { query: 'q'.repeat(500), limit: 20 }, invalid: { query: 'q'.repeat(501) } },
    { tool: 'session_search', valid: { query: 'hi', limit: 20 }, invalid: { query: 'hi', limit: 21 } },
    {
      tool: 'memory_propose',
      valid: {
        content: 'My favorite coffee is espresso.',
        idempotencyKey: 'k'.repeat(240),
        conversationExternalId: 'c'.repeat(160),
        evidence: [{ conversationId: 'c1', excerpt: 'espresso' }],
      },
      invalid: { content: 'My favorite coffee is espresso.', idempotencyKey: 'k'.repeat(241) },
    },
    {
      tool: 'protocol_list',
      valid: { query: 'p'.repeat(200), module: 'm'.repeat(1024) },
      invalid: { query: 'p'.repeat(201) },
    },
    {
      tool: 'record_search',
      valid: { protocol: 'u'.repeat(1024), recordId: 'r'.repeat(256) },
      invalid: { protocol: 'u'.repeat(1024), recordId: 'r'.repeat(257) },
    },
    {
      tool: 'record_prepare',
      valid: { items: [{ protocol: BILLS_URI, data: { payee: 'A' } }], idempotencyKey: 'i'.repeat(240) },
      invalid: { items: [{ protocol: BILLS_URI, data: { payee: 'A' } }], idempotencyKey: 'i'.repeat(241) },
    },
    {
      tool: 'module_install',
      valid: { protocol: 'u'.repeat(1024), idempotencyKey: 'i'.repeat(240) },
      invalid: { protocol: 'u'.repeat(1025), idempotencyKey: 'i' },
    },
    { tool: 'job_status', valid: { jobId: 'j'.repeat(200) }, invalid: { jobId: 'j'.repeat(201) } },
    {
      tool: 'conversation_sync',
      valid: {
        title: 't'.repeat(140),
        externalId: 'e'.repeat(160),
        idempotencyKey: 'k'.repeat(240),
        messages: [{ role: 'user', content: 'hi' }],
      },
      invalid: { messages: [{ role: 'user', content: 'hi' }] },
    },
    { tool: 'search', valid: { query: 's'.repeat(500) }, invalid: { query: 's'.repeat(501) } },
    { tool: 'fetch', valid: { id: 'f'.repeat(1024) }, invalid: { id: 'f'.repeat(1025) } },
  ];
  for (const c of boundaryCases) {
    const ajvValidate = getToolSchemaValidator(c.tool)!;
    assert.equal(Boolean(ajvValidate(c.valid)), true, `${c.tool} Ajv accepts valid boundary`);
    assert.equal(validateMcpToolArguments(c.tool, c.valid).ok, true, `${c.tool} validator accepts valid boundary`);
    assert.equal(Boolean(ajvValidate(c.invalid)), false, `${c.tool} Ajv rejects invalid boundary`);
    assert.equal(validateMcpToolArguments(c.tool, c.invalid).ok, false, `${c.tool} validator rejects invalid boundary`);
  }

  // Required parameter descriptions
  const checkParamDesc = (tool: string, path: string[], pattern?: RegExp) => {
    let cur: unknown = MCP_TOOL_INPUT_SCHEMAS[tool];
    for (const seg of path) cur = (cur as Record<string, unknown>)?.[seg];
    const desc = (cur as { description?: string } | undefined)?.description ?? '';
    assert.ok(desc.trim().length > 10, `${tool}.${path.join('.')} has a parameter description`);
    if (pattern) assert.match(desc, pattern, `${tool}.${path.join('.')} description matches ${pattern}`);
  };
  for (const [tool, path, pattern] of [
    ['memory_recall', ['properties', 'mode']],
    ['memory_recall', ['properties', 'kinds']],
    ['memory_propose', ['properties', 'slotKey']],
    ['memory_propose', ['properties', 'supersedesId']],
    ['memory_propose', ['properties', 'expectedVersion']],
    ['protocol_list', ['properties', 'includeDirectory']],
    ['protocol_list', ['properties', 'module'], /module URI/i],
    ['record_search', ['properties', 'protocol'], /protocol_list/i],
    ['record_search', ['properties', 'parentContextId']],
    ['record_prepare', ['properties', 'sourceText']],
    ['record_prepare', ['properties', 'timeZone']],
    ['record_prepare', ['properties', 'items', 'items', 'properties', 'protocol'], /protocol_list/i],
    ['record_prepare', ['properties', 'items', 'items', 'properties', 'expectedVersion']],
    ['record_prepare', ['properties', 'items', 'items', 'properties', 'parentContextId']],
    ['record_prepare', ['properties', 'items', 'items', 'properties', 'fileRequests']],
    ['module_install', ['properties', 'protocol'], /protocol_list/i],
    ['app_build', ['properties', 'modules'], /protocol_list/i],
  ] as const) {
    checkParamDesc(tool, [...path], pattern);
  }
});
