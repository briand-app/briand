import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Enbox } from '@enbox/api';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import { ProfileDefinition } from '@enbox/modules';
import { EnboxUserAgent, createGrantKeyRecordsForGrants } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { EnboxRpcClient } from '@enbox/dwn-clients';
import { BrowserProtocolService, browserTypedProtocol } from '@briand/web/browser-protocols';
import { BrowserDataClient } from '@briand/web/enbox-client';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  BriandPrivateProtocol,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  WorkspaceSecretsProtocol,
} from '@briand/shared/briand-private-protocol';
import { APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';
import { captureDescriptors, moduleDirectory } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { RESERVED_MODULE_URIS } from '@briand/shared/reserved-modules';
import { toDataStream } from './test-support/background-dwn-harness.js';

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'enbox-browser-records-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: directory,
  });
  await harness.createAgentDid({ publish: false });
  const identity = await harness.createIdentity({
    name: 'Browser owner',
    publish: false,
    testDwnUrls: ['https://dwn.browser.test'],
  });
  const owner = new Enbox({ agent: harness.agent, connectedDid: identity.did.uri });
  const api = new Enbox({ agent: harness.agent, connectedDid: identity.did.uri, delegateDid: identity.did.uri });
  const allowed = new Set<string>();
  const rpc = mock.method(
    EnboxRpcClient.prototype,
    'sendDwnRequest',
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) => {
      assert.equal(
        new URL(request.dwnUrl).host,
        'dwn.browser.test',
        'Record traffic must target the DWN, never a server API.',
      );
      const dataStream = await toDataStream(request.data);
      return harness.dwn.processMessage(request.targetDid, request.message, { dataStream });
    },
  );
  async function approveMethods(bundle: ProtocolBundle, methods: readonly ModuleAccess[]) {
    const grants: any[] = [];
    const recordMethods = { read: 'Read', write: 'Write', delete: 'Delete' } as const;
    const scopes = [['Modules', 'Query'], ...methods.map(permission => ['Records', recordMethods[permission]])];
    for (const [interfaceName, method] of scopes) {
      const grant = await harness.agent.permissions.createGrant({
        author: identity.did.uri,
        grantedTo: identity.did.uri,
        delegated: true,
        store: true,
        dateExpires: new Date(Date.now() + 3600000).toISOString().replace('Z', '000Z'),
        scope: { interface: interfaceName, method, module: bundle.definition.module } as any,
      });
      grants.push(grant.message);
    }
    const configured = await owner.dwn.modules.configure({ definition: browserTypedProtocol(bundle).definition });
    assert.equal(configured.status.code, 202);
    const remote = await harness.dwn.processMessage(identity.did.uri, configured.module!.toJSON());
    assert.ok([202, 409].includes(remote.status.code));
    const publicKey = identity.did.document.verificationMethod!.find(method => method.publicKeyJwk?.crv === 'X25519')!
      .publicKeyJwk!;
    await createGrantKeyRecordsForGrants({
      agent: harness.agent,
      ownerDid: identity.did.uri,
      granteeDid: identity.did.uri,
      granteeRootPublicKey: publicKey as any,
      grantMessages: grants,
      moduleDefinitions: [configured.module!.definition],
    });
    allowed.add(bundle.definition.module);
  }
  const authorize = (bundle: ProtocolBundle) => approveMethods(bundle, ['read', 'write']);
  await authorize({
    id: 'browser-data',
    label: 'Browser metadata',
    description: '',
    source: 'catalog',
    definition: BriandPrivateProtocol.definition,
    schemas: {},
  });
  const options = {
    getEnbox: async () => api,
    isAuthorized: async (uri: string) => allowed.has(uri),
  };
  return {
    options,
    owner,
    identity,
    dwn: harness.dwn,
    approveMethods,
    authorize,
    service: new BrowserProtocolService(options),
    recreate: () => new BrowserProtocolService(options),
    api,
    close: async () => {
      rpc.mock.restore();
      await harness.closeStorage();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('internal control modules never appear in the browser directory or bundle lookup', async () => {
  const h = await harness();
  try {
    const listed = await h.service.list();
    for (const uri of RESERVED_MODULE_URIS) {
      assert.equal(
        listed.some(item => item.protocol === uri),
        false,
      );
      await assert.rejects(h.service.bundle(uri), /not found/);
    }
    const fakeBundles: ProtocolBundle[] = RESERVED_MODULE_URIS.map((module, i) => ({
      id: `custom_control_${i}`,
      label: 'Control',
      description: '',
      source: 'imported' as const,
      definition: {
        module,
        published: false,
        types: { record: { dataFormats: ['application/json'] } },
        structure: { record: {} },
      },
      schemas: {},
    }));
    assert.deepEqual(
      moduleDirectory(fakeBundles).map(item => item.bundle.id),
      moduleDirectory().map(item => item.bundle.id),
    );
  } finally {
    await h.close();
  }
});

test('catalog modules support nested encrypted reads and appModules exposes parent requirements', async () => {
  const h = await harness();
  try {
    const choices = await h.service.appModules();
    const belongings = choices.find(choice => choice.protocol.endsWith('/belongings/v1'))!;
    assert.deepEqual(choices.find(choice => choice.protocol.endsWith('/warranties/v1'))?.parentOptions, [
      [belongings.protocol],
    ]);
    assert.equal(
      choices.find(choice => choice.protocol.endsWith('/tasks/v1'))?.parentOptions,
      undefined,
      'Root tasks can be used without collaboration spaces.',
    );
    assert.ok(
      !choices.some(choice => choice.protocol === ProfileDefinition.module),
      'The app bridge cannot read public-only Profile paths.',
    );
    const storedBundle = await h.service.bundle('stock-watchlists');
    await h.authorize(storedBundle);
    const typed = h.api.using(browserTypedProtocol(storedBundle));
    const parent = await (typed.records.create as any)('watchlist', {
      from: h.api.connectedDid,
      data: { name: 'Core' },
    });
    const child = await (typed.records.create as any)('watchlist/stock', {
      from: h.api.connectedDid,
      parentContextId: parent.contextId,
      data: { symbol: 'AAPL', state: 'watching' },
    });
    const listedChildren = await h.recreate().records('stock-watchlists', {
      path: 'watchlist/stock',
      parentContextId: parent.contextId,
    });
    assert.equal(listedChildren.records.length, 1);
    const loadedChild = listedChildren.records[0]!;
    assert.equal(loadedChild.id, child.id);
    assert.equal(loadedChild.parentContextId, parent.contextId);
    assert.equal(loadedChild.encrypted, true);
    assert.deepEqual(loadedChild.data, { symbol: 'AAPL', state: 'watching' });
  } finally {
    await h.close();
  }
});

test('resolves DWN modules by full module URI and supports composable uses/$ref modules', async () => {
  const h = await harness();
  try {
    const profileUri = 'https://identity.foundation/modules/profile';
    const belongingsUri = 'https://enbox.id/modules/belongings/v1';
    const warrantiesUri = 'https://enbox.id/modules/warranties/v1';
    const identityDocUri = 'https://enbox.id/modules/identity-documents/v1';

    // 1. Resolve directory modules directly by full module URI without synthetic slug IDs
    const profileDetail = await h.service.describe(profileUri);
    assert.equal(profileDetail.protocol, profileUri);
    assert.ok(profileDetail.paths.some(p => p.path === 'profile'));

    const idDocDetail = await h.service.describe(identityDocUri);
    assert.equal(idDocDetail.protocol, identityDocUri);

    // 2. Composable module (uses + $ref) builds a valid TypedModule with resolved dependency
    const warrantiesBundle = await h.service.bundle(warrantiesUri);
    const typedWarranties = browserTypedProtocol(warrantiesBundle);
    assert.equal(typedWarranties.definition.module, warrantiesUri);
    assert.equal((typedWarranties.definition as any).uses?.belongings, belongingsUri);
  } finally {
    await h.close();
  }
});

test('incremental BrowserDataClient.connect(additions) requests only newly added modules instead of re-requesting all existing base permissions', async () => {
  const h = await harness();
  try {
    const ownerDid = h.api.connectedDid;
    const delegateDid = ownerDid;
    const refreshRequests: Array<Array<{ definition: { module: string }; permissions: ModuleAccess[] }>> = [];
    const watchlistBundle = await h.service.bundle('https://enbox.id/modules/stock-watchlists/v1');

    const mockSession = {
      did: ownerDid,
      delegateDid,
      agent: h.api.agent,
      identity: { did: { uri: ownerDid }, name: 'Test' },
    };
    const mockAuth = {
      session: mockSession,
      agent: h.api.agent,
      getConnectionStatus: async () => ({ state: 'active' as const }),
      refresh: async (opts: { modules: Array<{ definition: { module: string }; permissions: ModuleAccess[] }> }) => {
        refreshRequests.push(opts.modules);
        await h.approveMethods(watchlistBundle, opts.modules[0].permissions);
        return mockSession;
      },
      connect: async () => mockSession,
    };

    const client = new BrowserDataClient({ createAuth: async () => mockAuth as any });
    (client as any).enbox = h.api;
    (client as any).snapshot = {
      phase: 'connected',
      did: ownerDid,
      delegateDid,
      connection: 'active',
    };
    (client as any).initialized = Promise.resolve((client as any).snapshot);

    await client.connect([watchlistBundle], false, 'read');
    assert.equal(await client.isAuthorized(watchlistBundle.definition.module), true);
    assert.equal(await client.isAuthorized(watchlistBundle.definition.module, 'write'), false);
    await client.connect([watchlistBundle], false, 'read');
    await client.connect([watchlistBundle], false, 'write');
    await client.connect([watchlistBundle], false, 'read');
    assert.equal(await client.isAuthorized(watchlistBundle.definition.module, 'write'), true);
    assert.equal(await client.isAuthorized(watchlistBundle.definition.module, 'delete'), false);
    assert.deepEqual(
      refreshRequests.map(request => request.map(({ definition, permissions }) => [definition.module, permissions])),
      [[[watchlistBundle.definition.module, ['read']]], [[watchlistBundle.definition.module, ['write']]]],
      'A later save asks only for the missing write grant. Repeat reads need no approval.',
    );
    assert.equal(
      (await client.approvedBundles()).find(bundle => bundle.definition.module === watchlistBundle.definition.module)
        ?.walletAccess,
      'write',
    );
    const directory = new BrowserProtocolService({
      ...h.options,
      getEnbox: () => client.access(),
      isAuthorized: (uri, access) => client.isAuthorized(uri, access),
    });
    const summary = (await directory.list()).find(item => item.protocol === watchlistBundle.definition.module);
    assert.equal(summary?.installed, true);
    assert.equal(
      (await directory.describe('preferences')).installed,
      null,
      'An ungranted private protocol cannot be classified as absent.',
    );
  } finally {
    await h.close();
  }
});

test('a fresh connection grants only Briand and Profile as core modules, and renewing upgrades an older read-only grant', async () => {
  const h = await harness();
  const requests: Array<Array<{ definition: { module: string }; permissions: ModuleAccess[] }>> = [];
  const capture = async ({
    modules,
  }: {
    modules: Array<{ definition: { module: string }; permissions: ModuleAccess[] }>;
  }) => {
    requests.push(modules);
    throw new Error('Wallet closed for inspection');
  };
  try {
    const initial = new BrowserDataClient({
      createAuth: async () =>
        ({
          agent: h.api.agent,
          restoreSession: async () => undefined,
          connect: capture,
        }) as any,
    });
    await assert.rejects(initial.connect(), /Wallet closed for inspection/);
    assert.equal(requests[0].length, 3, 'Initial connect requests only Briand Private, Workspace Secrets, and Profile');
    const profile = requests[0].find(entry => entry.definition.module === ProfileDefinition.module);
    assert.ok(
      profile?.definition && authoredModuleDefinitionsEqual(profile.definition as any, ProfileDefinition),
      'The first wallet request must match the released Profile policy definition.',
    );
    assert.deepEqual(
      requests[0].find(entry => entry.definition.module === BRIAND_PRIVATE_PROTOCOL_URI)?.permissions,
      ['read', 'write', 'delete'],
      'Briand private core module grants read/write/delete',
    );
    assert.deepEqual(
      requests[0].find(entry => entry.definition.module === WORKSPACE_SECRETS_PROTOCOL_URI)?.permissions,
      ['read', 'write', 'delete'],
      'Workspace secrets core module grants read/write/delete',
    );
    await h.approveMethods(internalWorkspaceBundle(APPS_PROTOCOL_URI)!, ['read']);
    const owner = h.api.connectedDid;
    const previous = new BrowserDataClient({
      createAuth: async () =>
        ({
          session: { did: owner, delegateDid: owner },
          agent: h.api.agent,
          getConnectionStatus: async () => ({ state: 'active' }),
          refresh: capture,
        }) as any,
    });
    (previous as any).enbox = h.api;
    (previous as any).snapshot = { phase: 'connected', did: owner, delegateDid: owner, connection: 'active' };
    (previous as any).initialized = Promise.resolve(previous.getSnapshot());
    await assert.rejects(previous.renew(), /Wallet closed for inspection/);
    assert.equal(requests[1].length, 3);
    assert.deepEqual(requests[1].find(entry => entry.definition.module === BRIAND_PRIVATE_PROTOCOL_URI)?.permissions, [
      'read',
      'write',
      'delete',
    ]);
  } finally {
    await h.close();
  }
});

test('the directory reports when each readable module was last written, for ordering', async () => {
  const h = await harness();
  try {
    const entry = async () => (await h.recreate().list()).find(item => item.id === 'bookmarks');
    assert.ok(await entry());
    assert.equal((await entry())?.lastWrite, undefined, 'unreadable modules carry no timestamp');
    const bookmarksBundle = await h.service.bundle('bookmarks');
    await h.authorize(bookmarksBundle);
    assert.equal((await entry())?.lastWrite, undefined, 'an empty module has no writes yet');
    const saved = await (h.api.using(browserTypedProtocol(bookmarksBundle)).records.create as any)('bookmark', {
      from: h.api.connectedDid,
      data: { title: 'Directory order', url: 'https://example.com/directory' },
    });
    // The module's newest message: the saved record or a later version of it.
    const lastWrite = (await entry())?.lastWrite ?? '';
    assert.ok(lastWrite >= saved.timestamp && Date.parse(lastWrite) > Date.now() - 60_000, lastWrite);
  } finally {
    await h.close();
  }
});

test('appModules keeps packaged collections available if imports fail and marks approved wallet modules', async () => {
  const service = new BrowserProtocolService({
    getEnbox: async () => {
      throw new Error('Network temporarily unavailable');
    },
    approvedProtocols: async () => ['https://enbox.id/modules/stock-watchlists/v1'],
  });
  const choices = await service.appModules();
  assert.ok(choices.length > 0);
  const watchlist = choices.find(choice => choice.protocol === 'https://enbox.id/modules/stock-watchlists/v1');
  assert.equal(watchlist?.authorized, true);
  const tasks = choices.find(choice => choice.protocol === 'https://enbox.id/modules/tasks/v1');
  assert.equal(tasks?.authorized, undefined);
});

test('list, describe, and appModules discover published modules installed on the user DWN without a browser grant', async () => {
  const h = await harness();
  try {
    const placesBundle = PROTOCOL_CATALOG.find(item => item.id === 'places')!;
    const identityDocsBundle = PROTOCOL_CATALOG.find(item => item.id === 'identity-documents')!;
    const preferencesBundle = PROTOCOL_CATALOG.find(item => item.id === 'preferences')!;
    for (const bundle of [placesBundle, identityDocsBundle, preferencesBundle]) {
      const configured = await h.owner.dwn.modules.configure({ definition: browserTypedProtocol(bundle).definition });
      assert.equal(configured.status.code, 202);
      const remote = await h.dwn.processMessage(h.identity.did.uri, configured.module!.toJSON());
      assert.ok([202, 409].includes(remote.status.code));
    }

    const listed = await h.service.list();
    const places = listed.find(item => item.id === 'places')!;
    const identityDocs = listed.find(item => item.id === 'identity-documents')!;
    const preferences = listed.find(item => item.id === 'preferences')!;
    const bookmarks = listed.find(item => item.id === 'bookmarks')!;

    assert.equal(places.authorized, false);
    assert.equal(places.installed, true, 'Published installed module should be discovered without a browser grant.');
    assert.equal(identityDocs.authorized, false);
    assert.equal(identityDocs.installed, true);
    assert.equal(preferences.authorized, false);
    assert.equal(
      preferences.installed,
      null,
      'Private published:false module must never leak via unsigned ModulesQuery.',
    );
    assert.equal(bookmarks.authorized, false);
    assert.equal(bookmarks.installed, false);

    const placesDetail = await h.service.describe('places');
    assert.equal(placesDetail.authorized, false);
    assert.equal(placesDetail.installed, true);

    const preferencesDetail = await h.service.describe('preferences');
    assert.equal(preferencesDetail.authorized, false);
    assert.equal(preferencesDetail.installed, null);

    const choices = await h.service.appModules();
    assert.equal(choices.find(item => item.protocol === placesBundle.definition.module)?.installed, true);
    assert.equal(choices.find(item => item.protocol === bookmarks.protocol)?.installed, undefined);
  } finally {
    await h.close();
  }
});

test('BrowserDataClient classifies inactive DWN tenants, missing/unauthorized grants, and definition mismatches accurately, and refreshes expiring core access alongside incremental additions', async () => {
  const h = await harness();
  try {
    const ownerDid = h.api.connectedDid;
    const delegateDid = ownerDid;
    const makeClient = (options: {
      hostedStatus: { code: number; detail?: string; modules?: Array<{ definition: unknown }> };
      hasBriandGrant: boolean;
    }) => {
      const fakeEnbox = {
        connectedDid: ownerDid,
        delegateDid,
        agent: {
          permissions: {
            getPermissionForRequest: async () => {
              if (!options.hasBriandGrant) {
                const err = new Error('Not found');
                err.name = 'PermissionGrantNotFoundError';
                throw err;
              }
              return { grant: { id: 'grant-1' } };
            },
            isGrantRevoked: async () => false,
          },
        },
        dwn: {
          modules: {
            query: async (params: { from?: string; filter?: { module?: string } }) => {
              const targetModule = params.filter?.module;
              const matchDef =
                targetModule === WORKSPACE_SECRETS_PROTOCOL_URI
                  ? WorkspaceSecretsProtocol.definition
                  : BriandPrivateProtocol.definition;
              if (params.from) {
                const hostedMods = (options.hostedStatus.modules ?? []).filter(
                  m => !targetModule || (m as { definition?: { module?: string } }).definition?.module === targetModule,
                );
                return {
                  status: { code: options.hostedStatus.code, detail: options.hostedStatus.detail ?? '' },
                  modules: hostedMods,
                };
              }
              return {
                status: { code: 200, detail: 'OK' },
                modules: [{ definition: matchDef }],
              };
            },
          },
        },
      };
      const client = new BrowserDataClient();
      return { client, fakeEnbox };
    };

    // 1. Hosted DWN returning 401 "not an active tenant" -> 'tenant-inactive' (never 'definition-outdated').
    {
      const { client, fakeEnbox } = makeClient({
        hostedStatus: { code: 401, detail: `DID ${ownerDid} is not an active tenant.` },
        hasBriandGrant: true,
      });
      assert.equal(await (client as any).coreAccessStatus(fakeEnbox, []), 'tenant-inactive');
    }

    // 2. Hosted DWN returning 401 Unauthorized (non-tenant error) or missing local core grant -> 'expired' (never 'definition-outdated').
    {
      const { client, fakeEnbox } = makeClient({
        hostedStatus: { code: 401, detail: 'Unauthorized' },
        hasBriandGrant: true,
      });
      assert.equal(await (client as any).coreAccessStatus(fakeEnbox, []), 'expired');
    }
    {
      const { client, fakeEnbox } = makeClient({
        hostedStatus: { code: 200, modules: [{ definition: BriandPrivateProtocol.definition }] },
        hasBriandGrant: false,
      });
      assert.equal(await (client as any).coreAccessStatus(fakeEnbox, []), 'expired');
    }

    // 3. Hosted DWN returning 200 with missing or different authored protocol definition -> 'definition-outdated'.
    {
      const { client, fakeEnbox } = makeClient({
        hostedStatus: { code: 200, modules: [] },
        hasBriandGrant: true,
      });
      assert.equal(await (client as any).coreAccessStatus(fakeEnbox, []), 'definition-outdated');
    }
    {
      const { client, fakeEnbox } = makeClient({
        hostedStatus: {
          code: 200,
          modules: [
            { definition: BriandPrivateProtocol.definition },
            { definition: WorkspaceSecretsProtocol.definition },
          ],
        },
        hasBriandGrant: true,
      });
      assert.equal(await (client as any).coreAccessStatus(fakeEnbox, []), 'ok');
    }

    // 4. Incremental connect(additions) while previous.connection === 'expiring-soon' proactively includes BRIAND_PRIVATE_PROTOCOL_URI.
    const watchlistBundle = await h.service.bundle('https://enbox.id/modules/stock-watchlists/v1');
    const requestedModules: string[][] = [];
    const mockSession = {
      did: ownerDid,
      delegateDid,
      agent: h.api.agent,
      identity: { did: { uri: ownerDid }, name: 'Test' },
    };
    const mockAuth = {
      session: mockSession,
      agent: h.api.agent,
      getConnectionStatus: async () => ({ state: 'active' as const }),
      refresh: async (opts: { modules: Array<{ definition: { module: string }; permissions: ModuleAccess[] }> }) => {
        requestedModules.push(opts.modules.map(item => item.definition.module));
        throw new Error('Inspect incremental refresh payload');
      },
      connect: async () => mockSession,
    };
    const expiringClient = new BrowserDataClient({ createAuth: async () => mockAuth as any });
    (expiringClient as any).enbox = h.api;
    (expiringClient as any).snapshot = {
      phase: 'connected',
      did: ownerDid,
      delegateDid,
      connection: 'expiring-soon',
    };
    (expiringClient as any).initialized = Promise.resolve((expiringClient as any).snapshot);

    await assert.rejects(
      expiringClient.connect([watchlistBundle], false, 'read'),
      /Inspect incremental refresh payload/,
    );
    assert.equal(requestedModules.length, 1);
    assert.ok(
      requestedModules[0]!.includes(BRIAND_PRIVATE_PROTOCOL_URI),
      'Expected expiring core Briand access to be renewed alongside the new collection.',
    );
    assert.ok(
      requestedModules[0]!.includes(watchlistBundle.definition.module),
      'Expected the newly requested collection to be included.',
    );
  } finally {
    await h.close();
  }
});

test('capture eligibility requires application/json while preserving default JSON paths', () => {
  const legacyUri = 'https://example.org/modules/legacy-default-json/v1';
  const legacySchemaUri = `${legacyUri}/schemas/item`;
  const legacyBundle: ProtocolBundle = {
    id: 'custom_legacy_default',
    label: 'Legacy Default JSON',
    description: 'Omitted dataFormats and capturePaths.',
    source: 'catalog',
    definition: {
      module: legacyUri,
      published: false,
      types: {
        item: { schema: legacySchemaUri, encryptionRequired: true },
        note: { dataFormats: ['text/plain'], encryptionRequired: true },
      },
      structure: { item: {}, note: {} },
    },
    schemas: {
      [legacySchemaUri]: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    },
  };
  assert.deepEqual(
    captureDescriptors(legacyBundle).map(p => p.path),
    ['item'],
  );
});

test('Notebook reads use the same owner’s local DWN during an outage, never after denial', async () => {
  const { planNotebookEdit } = await import('@briand/shared/notebook-crdt');
  const { BrowserProtocolError } = await import('@briand/web/browser-protocols');
  const plan = planNotebookEdit([], { mode: 'create', text: 'Local notes' });
  let queries = 0;
  let failure = 503;
  const local = {
    connectedDid: 'alice',
    dwn: {
      records: {
        query: async (input: any) => {
          assert.equal(input.from, undefined);
          queries++;
          return {
            status: { code: 200 },
            cursor: 'more',
            records:
              queries === 1
                ? [
                    {
                      id: 'd',
                      rawMessage: { descriptor: {} },
                      data: { blob: async () => new Blob([new Uint8Array(plan.delta!)]) },
                    },
                  ]
                : [],
          };
        },
      },
    },
  } as unknown as Enbox;
  const service = new BrowserProtocolService({
    getEnbox: async () => {
      throw new BrowserProtocolError('Unavailable', failure);
    },
    getLocalEnbox: async () => local,
  });
  const read = (owner = 'alice') => service.notebookPage(owner, 'journal/page', new AbortController().signal);
  try {
    assert.equal((await read()).text, 'Local notes');
    assert.equal(queries, 2);
    await assert.rejects(read('bob'), /wallet changed/i);
    failure = 403;
    await assert.rejects(read(), /Unavailable/);
    assert.equal(queries, 2);
  } finally {
    plan.destroy();
  }
});

test('long reads retire used browser continuations and leave concurrent reads intact', async () => {
  const local = {
    connectedDid: 'alice',
    dwn: {
      records: {
        query: async (input: any) => ({
          status: { code: 200 },
          records: [],
          cursor: (input.pagination.cursor ?? 0) + 1,
        }),
      },
    },
  } as unknown as Enbox;
  const service = new BrowserProtocolService({ getEnbox: async () => local });
  const read = (cursor?: string) => service.records('tasks', { path: 'task', cursor });
  const first = await read();
  let current = await read();
  for (let i = 0; i < 110; i++) current = await read(current.nextCursor);
  assert.ok((await read(first.nextCursor)).nextCursor);
  await assert.rejects(read(first.nextCursor), /expired/);
});
