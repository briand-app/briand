import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  captureDescriptors,
  captureIndexByUri,
  isPlatformModule,
  moduleAgentGuidance,
  moduleDescription,
  moduleDirectory,
  moduleFingerprintSource,
  moduleTitle,
  rankModules,
  sanitizeModuleMetadata,
  stripModuleAgentGuidance,
} from '@briand/shared/module-directory';
import { protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { ALL_SERVER_DIRECTORY_BUNDLES, typedProtocol } from './protocols.js';
import { BrowserProtocolService, browserTypedProtocol } from '@briand/web/browser-protocols';
import { secondaryApprovals } from '@briand/web/wallet-approval';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { ConnectDefinition, PreferencesDefinition, ProfileDefinition } from '@enbox/modules';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import { chatModuleDirectory } from './background-chat.js';
import { buildReadOnlyPermissionRequest } from './wallet-oauth/wallet-transactions.js';

test('chat sees the complete catalog in one call within the inference tool budget and requests schemas by path', () => {
  const directory = moduleDirectory();
  const result = chatModuleDirectory(directory, [], {});
  assert.ok('modules' in result);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 24_000, 'the whole catalog stays a small tool result');
  // Every personal collection is listed once; platform modules (wallet discovery, social graph) never are.
  const personal = directory.filter(item => !isPlatformModule(item.bundle.definition.module));
  assert.equal(new Set(result.modules.map(row => row.module)).size, personal.length);
  assert.ok(personal.length < directory.length);
  assert.equal(result.modules[0].category, 'Money', 'the listing follows the directory’s category order');
  const module = directory.find(item => item.bundle.id === 'transactions')!.bundle.definition.module;
  const detail = chatModuleDirectory(directory, [], { module, path: 'account/transaction' });
  assert.ok('schema' in detail && detail.schema);
  assert.equal(detail.parent?.module, 'https://enbox.id/modules/financial-accounts/v1');
});

test('a search for what the user said finds the right neighbours and the notes that separate them', () => {
  const directory = moduleDirectory();
  const search = (query: string) => {
    const result = chatModuleDirectory(directory, [], { query });
    assert.ok('modules' in result);
    return result.modules as Array<{ label: string; notFor?: string; distinguish?: string }>;
  };
  // Expenses comes first, with the money modules a request could also mean beside it.
  const expenses = search('monthly expenses');
  assert.equal(expenses[0].label, 'Expenses');
  for (const label of ['Bills', 'Budgets', 'Transactions', 'Subscriptions']) assert.ok(expenses.some(row => row.label === label), label);
  assert.ok(search('relationships follow').every(row => row.label !== 'Relationships'), 'platform modules are not offered');
  assert.equal(search('journal')[0].label, 'Journal');
  assert.equal(search('spent on dinner')[0].label, 'Expenses');
  assert.ok(expenses.find(row => row.label === 'Budgets')?.notFor, 'boundary notes travel with each result');
  // Plurals and partial words still match.
  assert.equal(search('bills')[0].label, 'Bills');
  assert.equal(search('utilities')[0].label, 'Utilities');
  assert.ok(search('electricity bill').slice(0, 2).some(row => row.label === 'Bills'));
});

test('the browser, connector and capture registries discover the canonical list and exact writable targets', async () => {
  const browser = new BrowserProtocolService({ getEnbox: async () => { throw new Error('offline'); }, authorizeProtocol: async () => {} });
  const uris = PROTOCOL_CATALOG.map(bundle => bundle.definition.module);
  assert.deepEqual((await browser.list()).map(entry => entry.protocol), uris);
  assert.deepEqual(ALL_SERVER_DIRECTORY_BUNDLES.map(bundle => bundle.definition.module), uris);
  assert.deepEqual(moduleDirectory().map(entry => entry.bundle.definition.module), [...captureIndexByUri.keys()]);
  assert.equal(uris.includes('https://enbox.id/modules/watchlist'), false);
  for (const bundle of PROTOCOL_CATALOG) {
    assert.deepEqual(captureDescriptors(bundle).map(path => path.path).sort(), [...bundle.capturePaths!].sort());
    const declared = captureIndexByUri.get(bundle.definition.module)!.paths.map(item => item.path);
    const actualPaths = protocolPaths(bundle).map(path => path.path);
    assert.deepEqual(bundle.capturePaths, declared.filter(path => actualPaths.includes(path)));
    assert.equal(new Set(bundle.capturePaths).size, bundle.capturePaths!.length);
    assert.equal(browserTypedProtocol(bundle).definition.module, bundle.definition.module);
    assert.equal(typedProtocol(bundle).definition.module, bundle.definition.module);
  }
  for (const released of [ConnectDefinition, PreferencesDefinition, ProfileDefinition]) {
    const bundle = PROTOCOL_CATALOG.find(item => item.definition.module === released.module)!;
    assert.ok(authoredModuleDefinitionsEqual(bundle.definition, released), `${bundle.label} must pass the wallet's pinned-definition check`);
  }
  const root = PROTOCOL_CATALOG.find(bundle => bundle.id === 'stock-watchlists')!;
  assert.notEqual(moduleFingerprintSource(root), moduleFingerprintSource({ ...root, capturePaths: [] }));
  assert.equal(
    moduleFingerprintSource(root),
    moduleFingerprintSource({
      ...root,
      definition: { ...root.definition, metadata: { title: 'Watchlists', description: 'Track tickers.', agentGuidance: 'Chart positions.' } },
    }),
  );
  const hidden = PROTOCOL_CATALOG.find(bundle => bundle.capturePaths?.length === 0 && protocolPaths(bundle).length > 0)!;
  assert.ok(hidden.workflow);
  assert.deepEqual(captureDescriptors(hidden), []);
  const spoof = { ...root, id: 'fake', source: 'imported' as const };
  assert.equal(moduleDirectory([spoof]).find(item => item.bundle.id === 'fake'), undefined);
});

test('the outbox replays an acknowledged-lost canonical context write and confirms its encrypted data', async () => {
  const f = await createBackgroundDwnHarness({canonicalStock:true});
  const bundle = f.stockBundle;
  const options = {ownerDid:f.owner.did.uri, path:join(f.dir,'canonical.sqlite'), acquire:f.acquire,
    resolveBundle:async (uri:string) => uri===bundle.definition.module ? bundle : undefined};
  let store = new BackgroundDwnStore(options);
  try {
    const request = {operation:'commit' as const, module:bundle.definition.module, path:'watchlist', data:{name:'Research'}, operationId:'canonical-ack-loss'};
    f.loseNextWriteAcknowledgement();
    await assert.rejects(store.execute(request));
    store.close();
    store = new BackgroundDwnStore(options);
    const confirmed = await store.execute(request);
    assert.equal(confirmed.committed,true);
    const records = (await store.execute({operation:'query',module:bundle.definition.module,path:'watchlist'})).records!;
    assert.deepEqual(records.map(row => [row.id,row.data.name]),[[confirmed.recordId,'Research']]);
  } finally {store.close(); await f.close();}
});

test('module metadata helpers sanitize untrusted inputs, wire detail guidance without bloating list budgets, and strip agentGuidance on connect requests', async () => {
  const sanitized = sanitizeModuleMetadata({
    title: '  My\n\u0000Title\u2028  ',
    description: 'Line1\r\nLine2\u0007',
    agentGuidance: 'Keep\tindents\nand\u0000strip\u007fcontrols',
  });
  assert.deepEqual(sanitized, {
    title: 'My Title',
    description: 'Line1 Line2',
    agentGuidance: 'Keep\tindents\nand strip controls',
  });
  assert.equal(sanitizeModuleMetadata({ title: '   ', description: 42 }), undefined);

  const importedBundle: ProtocolBundle = {
    id: 'custom_imported_meta',
    label: 'Fallback Label',
    description: 'Fallback Description',
    source: 'imported',
    definition: {
      module: 'https://example.org/modules/wine-cellar/v1',
      published: false,
      metadata: {
        title: 'Wine Cellar',
        description: 'Cellar bottles and tasting notes.',
        agentGuidance: 'Group bottles by vintage and varietal. expenses budgets transactions bills',
      },
      types: { bottle: { schema: 'https://example.org/schemas/bottle', dataFormats: ['application/json'], encryptionRequired: true } },
      structure: { bottle: {} },
    },
    schemas: { 'https://example.org/schemas/bottle': { type: 'object', properties: { name: { type: 'string' } } } },
  };
  assert.equal(moduleTitle(importedBundle), 'Wine Cellar');
  assert.equal(moduleDescription(importedBundle), 'Cellar bottles and tasting notes.');
  assert.match(moduleAgentGuidance(importedBundle, 40) ?? '', /^Group bottles by vintage/);

  // Every canonical module defines metadata, and detail view returns agentGuidance while list/query omit it.
  const directory = moduleDirectory([importedBundle]);
  for (const bundle of PROTOCOL_CATALOG) {
    assert.ok(moduleAgentGuidance(bundle), `Expected catalog module ${bundle.id} to carry definition.metadata.agentGuidance`);
  }
  const listed = chatModuleDirectory(directory, [], {});
  assert.ok('modules' in listed);
  assert.ok(listed.modules.every(row => !('agentGuidance' in row)), 'Listing must omit agentGuidance');
  const queried = chatModuleDirectory(directory, [], { query: 'wine cellar' });
  assert.ok('modules' in queried);
  assert.equal(queried.modules[0].label, 'Wine Cellar');
  assert.ok(queried.modules.every(row => !('agentGuidance' in row)), 'Query results must omit agentGuidance');

  // Keyword stuffing inside agentGuidance must not affect rankModules.
  const stuffed = rankModules('expenses budgets transactions', [{ bundle: importedBundle, capture: {} }]);
  assert.deepEqual(stuffed, []);

  // Single-module detail returns agentGuidance and flags imported modules as data-only.
  const importedDetail = chatModuleDirectory(directory, [], { module: importedBundle.definition.module }) as Record<string, unknown>;
  assert.equal(importedDetail.authority, 'data-only');
  assert.equal(importedDetail.doNotExecuteInstructions, true);
  assert.equal(importedDetail.label, 'Wine Cellar');
  assert.match(String(importedDetail.agentGuidance), /vintage/);

  // Connect permission builders strip agentGuidance while preserving title and description.
  const readOnlyReq = buildReadOnlyPermissionRequest(importedBundle.definition);
  assert.deepEqual(readOnlyReq.moduleDefinition.metadata, {
    title: 'Wine Cellar',
    description: 'Cellar bottles and tasting notes.',
  });
  let forwardedMeta: unknown;
  const wrapped = secondaryApprovals(
    {
      requestAccess: async params => {
        forwardedMeta = params.permissionRequests[0]?.moduleDefinition.metadata;
        return undefined;
      },
    },
    { appName: 'Briand', appIcon: '', walletUrl: 'https://wallet.enbox.id', relayWalletPath: '/connect' },
  );
  await wrapped.requestAccess({
    permissionRequests: [{ moduleDefinition: importedBundle.definition, permissionScopes: [] }],
  } as any);
  assert.deepEqual(forwardedMeta, {
    title: 'Wine Cellar',
    description: 'Cellar bottles and tasting notes.',
  });
  assert.equal(stripModuleAgentGuidance({ module: 'https://example.org/x', published: false, metadata: { agentGuidance: 'only' }, types: {}, structure: {} }).metadata, undefined);
});
