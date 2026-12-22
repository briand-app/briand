import assert from 'node:assert/strict';
import test from 'node:test';
import { recordTitleField } from '@briand/shared/record-display';
import { draftClientIssues } from '../../../apps/web/src/review-wizard.js';
import {
  MEMORY_CARD_URI,
  MEMORY_MCP_TOOLS,
  MemoryMcpServer,
  RECORDS_CARD_URI,
  SAVE_CARD_URI,
  UI_CARD_TOOLS,
  createDefaultLocalConnectorEntry,
} from './mcp/mcp-server.js';
import { extractWidgetScript, MCP_APP_MIME_TYPE } from './mcp/mcp-app-shell.js';
import { resultText } from './mcp/presentation.js';
import { MEMORY_CARD_HTML } from './mcp/memory-card.js';
import { RECORDS_CARD_HTML } from './mcp/records-card.js';
import { SAVE_CARD_HTML } from './mcp/save-card.js';

function createStubStore() {
  return {
    listMemories: async () => [],
    saveMemory: async () => {
      throw new Error('unused');
    },
    listSessions: async () => [],
    upsertSession: async () => {
      throw new Error('unused');
    },
  } as any;
}

test('MCP #5 widgets: tool metadata, 15-tool budget, intact text fallback, and compiled scripts with zero innerHTML', async () => {
  assert.equal(MEMORY_MCP_TOOLS.length, 15, 'keeps the exact 15-tool MCP budget');
  assert.equal(
    UI_CARD_TOOLS.has('record_search'),
    false,
    'record_search stays outside write UI_CARD_TOOLS so text JSON stays intact',
  );
  assert.equal(
    UI_CARD_TOOLS.has('memory_recall'),
    false,
    'memory_recall stays outside write UI_CARD_TOOLS so text JSON stays intact',
  );

  const recordTool = MEMORY_MCP_TOOLS.find(t => t.name === 'record_search') as any;
  const memoryTool = MEMORY_MCP_TOOLS.find(t => t.name === 'memory_recall') as any;
  const proposeTool = MEMORY_MCP_TOOLS.find(t => t.name === 'memory_propose') as any;

  assert.equal(recordTool?._meta?.ui?.resourceUri, RECORDS_CARD_URI);
  assert.deepEqual(recordTool?._meta?.ui?.visibility, ['model', 'app']);
  assert.equal(recordTool?._meta?.['openai/outputTemplate'], RECORDS_CARD_URI);
  assert.equal(recordTool?._meta?.['openai/widgetAccessible'], true);
  assert.ok(recordTool?._meta?.['openai/toolInvocation/invoking']);

  assert.equal(memoryTool?._meta?.ui?.resourceUri, MEMORY_CARD_URI);
  assert.deepEqual(memoryTool?._meta?.ui?.visibility, ['model', 'app']);
  assert.equal(memoryTool?._meta?.['openai/outputTemplate'], MEMORY_CARD_URI);
  assert.equal(memoryTool?._meta?.['openai/widgetAccessible'], true);
  assert.ok(memoryTool?._meta?.['openai/toolInvocation/invoking']);

  assert.equal(proposeTool?._meta?.ui?.resourceUri, undefined, 'memory_propose keeps no forced card template');
  assert.deepEqual(
    proposeTool?._meta?.ui?.visibility,
    ['model', 'app'],
    'memory_propose is callable from memory widget',
  );
  assert.equal(proposeTool?._meta?.['openai/widgetAccessible'], true);

  // Full JSON text fallback stays untouched for read tools
  const sampleRecordsOut = {
    authority: 'data-only',
    records: [{ id: 'r1', data: { title: 'Rent' } }],
    hasMore: true,
    nextCursor: 'c1',
  };
  const sampleText = resultText(sampleRecordsOut, { uiCard: UI_CARD_TOOLS.has('record_search') });
  assert.deepEqual(JSON.parse(sampleText), sampleRecordsOut);

  // All three widget HTML bundles compile cleanly, avoid innerHTML, and omit external asset references
  for (const [label, html] of [
    ['save-card-v2', SAVE_CARD_HTML],
    ['records-card-v1', RECORDS_CARD_HTML],
    ['memory-card-v1', MEMORY_CARD_HTML],
  ] as const) {
    assert.equal(/\binnerHTML\b/i.test(html), false, `${label} must never assign innerHTML`);
    assert.equal(/<script[^>]+src=/i.test(html), false, `${label} must not load external scripts`);
    assert.equal(/<link[^>]+href=/i.test(html), false, `${label} must not load external stylesheets`);
    assert.ok(html.includes('window.openai'), `${label} supports ChatGPT window.openai fallback`);
    assert.doesNotThrow(() => new Function(extractWidgetScript(html)), `${label} inline script must compile cleanly`);
  }

  // Remote server exposes all 3 UI resources with empty CSP; localMode hides them cleanly
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid: 'did:dht:widget-test-owner',
    clientId: 'widget-test-client',
  });
  const remoteServer = new MemoryMcpServer({
    ownerDid: 'did:dht:widget-test-owner',
    store: createStubStore(),
    connectorEntry: entry,
    siteOrigin: 'https://briand.app',
  });
  const remoteUris = remoteServer.listResources({ grantedScopes: ['memory:read', 'module:read'] }).map(r => r.uri);
  assert.ok(remoteUris.includes(SAVE_CARD_URI));
  assert.ok(remoteUris.includes(RECORDS_CARD_URI));
  assert.ok(remoteUris.includes(MEMORY_CARD_URI));

  for (const uri of [RECORDS_CARD_URI, MEMORY_CARD_URI]) {
    const read = await remoteServer.readResource(uri);
    assert.equal(read.contents[0]?.mimeType, MCP_APP_MIME_TYPE);
    assert.deepEqual((read.contents[0]?._meta as any)?.ui?.csp, { connectDomains: [], resourceDomains: [] });
  }

  const localServer = new MemoryMcpServer({
    ownerDid: 'did:dht:widget-test-owner',
    store: createStubStore(),
    connectorEntry: entry,
    localMode: true,
    siteOrigin: 'https://briand.app',
  });
  const localUris = localServer.listResources({ grantedScopes: ['memory:read', 'module:read'] }).map(r => r.uri);
  assert.equal(localUris.includes(RECORDS_CARD_URI), false);
  assert.equal(localUris.includes(MEMORY_CARD_URI), false);
  await assert.rejects(() => localServer.readResource(RECORDS_CARD_URI));
  await assert.rejects(() => localServer.readResource(MEMORY_CARD_URI));
});

test('inline approval helpers: recordTitleField and draftClientIssues', () => {
  assert.equal(recordTitleField({ title: 'Dentist', location: 'Main St' }), 'title');
  assert.equal(recordTitleField({ symbol: 'NVDA', name: 'NVIDIA' }), 'symbol');
  assert.equal(recordTitleField({ instrument: { symbol: 'AAPL' } }), undefined, 'nested object returns undefined');
  assert.equal(recordTitleField('plain text'), undefined);

  const schema = {
    type: 'object',
    required: ['title', 'amount'],
    properties: {
      title: { type: 'string' },
      amount: {
        type: 'object',
        properties: {
          amount: { type: 'string' },
          currency: { type: 'string' },
        },
      },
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

  const badIssues = draftClientIssues(
    { title: '   ', amount: { amount: '-10', currency: 'US' }, email: 'not-an-email', website: 'javascript:alert(1)' },
    schema,
  );
  const paths = badIssues.map(i => i.path);
  assert.ok(paths.includes('title'), 'flags blank required title');
  assert.ok(paths.includes('amount'), 'flags invalid money amount/currency');
  assert.ok(paths.includes('email'), 'flags invalid email');
  assert.ok(paths.includes('website'), 'flags non-http(s) url');
});
