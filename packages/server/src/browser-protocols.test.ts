import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Enbox } from '@enbox/api';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import { ProfileDefinition } from '@enbox/modules';
import { EnboxUserAgent, createGrantKeyRecordsForGrants } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { EnboxRpcClient } from '@enbox/dwn-clients';
import {
  BrowserProtocolService,
  browserTypedProtocol,
  type BrowserProtocolOptions,
} from '@briand/web/browser-protocols';
import { BrowserDataClient, BrowserDataError } from '@briand/web/enbox-client';
import {
  classifyRecordWorkflowError,
  clearPendingRecordWorkflow,
  loadPendingRecordWorkflow,
  savePendingRecordWorkflow,
} from '@briand/web/record-workflow';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/protocol';
import { APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { DataProtocol } from '@briand/shared/data-protocol';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';
import { validateImportedSchema } from './schema-validation.js';
import { captureDescriptors, captureReadablePaths, moduleDirectory } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { RESERVED_MODULE_URIS } from '@briand/shared/reserved-modules';

async function harness(onRecordChanged?: BrowserProtocolOptions['onRecordChanged']) {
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
  let targetWrites = 0,
    loseReply = false;
  const rpc = mock.method(
    EnboxRpcClient.prototype,
    'sendDwnRequest',
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) => {
      assert.equal(
        new URL(request.dwnUrl).host,
        'dwn.browser.test',
        'Record traffic must target the DWN, never a server API.',
      );
      const targetWrite =
        request.message.descriptor.interface === 'Records' &&
        request.message.descriptor.method === 'Write' &&
        (request.message.descriptor as any).module !== DataProtocol.definition.module;
      if (targetWrite) targetWrites++;
      const dataStream =
        request.data === undefined
          ? undefined
          : request.data instanceof Readable
            ? (Readable.toWeb(request.data) as ReadableStream<Uint8Array>)
            : new Response(request.data).body!;
      const result = await harness.dwn.processMessage(request.targetDid, request.message, { dataStream });
      if (targetWrite && loseReply) {
        loseReply = false;
        throw new Error('Accepted remote write whose network response was lost.');
      }
      return result;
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
    definition: DataProtocol.definition,
    schemas: {},
  });
  const options = {
    getEnbox: async () => api,
    authorizeProtocol: authorize,
    isAuthorized: async (uri: string) => allowed.has(uri),
    validateSchema: validateImportedSchema,
    onRecordChanged,
  };
  return {
    options,
    owner,
    identity,
    dwn: harness.dwn,
    approveMethods,
    service: new BrowserProtocolService(options),
    recreate: () => new BrowserProtocolService(options),
    api,
    targetWrites: () => targetWrites,
    loseNextTargetReply: () => {
      loseReply = true;
    },
    close: async () => {
      rpc.mock.restore();
      await harness.closeStorage();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('browser catalog saves use encrypted user-DWN receipts, survive a new client, and reconcile uncertain writes', async () => {
  const changes: Parameters<NonNullable<BrowserProtocolOptions['onRecordChanged']>>[0][] = [];
  const h = await harness(event => {
    changes.push(event);
    throw new Error('A failed search cache must not undo a successful DWN save.');
  });
  try {
    assert.equal((await h.service.describe('contact_v1')).authorized, false);
    await h.service.authorize('contact_v1');
    const input = {
      path: 'record',
      data: { emails: ['browser@example.test'], name: 'Browser contact' },
      idempotencyKey: 'browser-contact-create-1',
    };
    const saved = await h.service.save('contact_v1', input);
    assert.equal(saved.committed, true);
    if (!saved.committed) return;
    assert.equal(saved.record.encrypted, true);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].owner, h.api.connectedDid);
    assert.equal(changes[0].record.id, saved.record.id);
    const writes = h.targetWrites();
    const reopened = h.recreate();
    const retry = await reopened.save('contact_v1', input);
    assert.equal(retry.committed, true);
    if (retry.committed) assert.equal(retry.record.id, saved.record.id);
    assert.equal(h.targetWrites(), writes, 'A reloaded client must reuse the DWN receipt.');
    const receipts = await h.api.using(DataProtocol).records.query('opReceipt', { from: h.api.connectedDid });
    assert.equal(receipts.records.length, 1);
    assert.ok(receipts.records[0].encryption);
    assert.equal(
      (await receipts.records[0].value()).value && ((await receipts.records[0].value()).value as any).state,
      'committed',
    );
    h.loseNextTargetReply();
    const uncertain = {
      path: 'record',
      data: { name: 'Uncertain browser contact' },
      idempotencyKey: 'browser-uncertain-save-1',
    };
    const changesBefore = changes.length;
    assert.equal((await reopened.save('contact_v1', uncertain)).committed, false);
    assert.equal(changes.length, changesBefore, 'Unconfirmed writes must not enter the search cache.');
    const afterUncertain = h.targetWrites();
    assert.equal((await h.recreate().save('contact_v1', uncertain)).committed, true);
    assert.equal(h.targetWrites(), afterUncertain);
  } finally {
    await h.close();
  }
});

test('internal control modules cannot enter capture, generated-app bindings or the generic record editor', async () => {
  const h = await harness();
  try {
    const bundles: ProtocolBundle[] = RESERVED_MODULE_URIS.flatMap((uri, i) =>
      [uri, uri + '/?imported=true#alias'].map((module, j) => ({
        id: `custom_control_${i}_${j}`,
        label: 'Imported data',
        description: '',
        source: 'imported' as const,
        definition: {
          module,
          published: false,
          types: { record: { dataFormats: ['application/json'] } },
          structure: { record: {} },
        },
        schemas: {},
      })),
    );
    assert.deepEqual(
      moduleDirectory(bundles).map(item => item.bundle.id),
      moduleDirectory().map(item => item.bundle.id),
    );
    for (const bundle of bundles) await assert.rejects(h.service.import(bundle), /managed by the workspace/);
    assert.equal(
      (await h.api.using(DataProtocol).records.query('catalog', { from: h.api.connectedDid })).records.length,
      0,
    );
    // Also ignore an old or externally inserted import, while retaining its DWN record.
    const legacy = bundles[0];
    await h.api.using(DataProtocol).records.create('catalog', {
      from: h.api.connectedDid,
      tags: { key: 'legacy-control' },
      data: { key: 'legacy-control', value: legacy, updatedAt: new Date().toISOString() },
    });
    assert.equal(
      (await h.recreate().list()).some(item => item.id === legacy.id),
      false,
    );
    await assert.rejects(h.recreate().bundle(legacy.id), /not found/);
    assert.equal(
      (await h.api.using(DataProtocol).records.query('catalog', { from: h.api.connectedDid })).records.length,
      1,
    );
  } finally {
    await h.close();
  }
});

test('browser imports and generic nested edits are remote and usable without any server data API', async () => {
  const h = await harness();
  try {
    const detail = await h.service.import({
      label: 'Browser notebook',
      definition: {
        module: 'https://example.test/browser/notebook/v1',
        published: false,
        types: {
          notebook: {
            schema: 'https://example.test/browser/notebook/schema',
            dataFormats: ['application/json'],
            encryptionRequired: true,
          },
          note: {
            schema: 'https://example.test/browser/note/schema',
            dataFormats: ['application/json'],
            encryptionRequired: true,
          },
        },
        structure: {
          notebook: {
            note: { $immutable: true, $tags: { $requiredTags: ['kind'], kind: { type: 'string', enum: ['note'] } } },
          },
        },
      },
      schemas: {
        'https://example.test/browser/notebook/schema': {
          type: 'object',
          properties: { title: { type: 'string', minLength: 1 } },
          required: ['title'],
          additionalProperties: false,
        },
        'https://example.test/browser/note/schema': {
          type: 'object',
          properties: { body: { type: 'string', minLength: 1 } },
          required: ['body'],
          additionalProperties: false,
        },
      },
    });
    const reopened = h.recreate();
    assert.equal((await reopened.describe(detail.id)).label, 'Browser notebook');
    const choices = await reopened.appModules();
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
      choices.some(choice => choice.protocol === detail.protocol && choice.label === 'Browser notebook'),
      'An imported encrypted collection can be selected before granting access to its data.',
    );
    assert.ok(
      !choices.some(choice => choice.protocol === ProfileDefinition.module),
      'The app bridge cannot read public-only Profile paths.',
    );
    const catalog = await h.api.using(DataProtocol).records.query('catalog', { from: h.api.connectedDid });
    assert.equal(catalog.records.length, 1);
    assert.ok(catalog.records[0].encryption);
    await reopened.authorize(detail.id);
    const parent = await reopened.save(detail.id, {
      path: 'notebook',
      data: { title: 'Initial' },
      idempotencyKey: 'browser-notebook-parent',
    });
    assert.equal(parent.committed, true);
    if (!parent.committed) return;
    const updated = await reopened.save(detail.id, {
      path: 'notebook',
      recordId: parent.record.id,
      data: { title: 'Remote edit' },
      idempotencyKey: 'browser-notebook-update',
    });
    assert.equal(updated.committed, true);
    if (updated.committed) assert.equal((updated.record.data as any).title, 'Remote edit');
    const invalid = await reopened.prepare(detail.id, {
      path: 'notebook/note',
      parentContextId: parent.record.contextId,
      tags: { kind: 'note', extra: 'forbidden' },
      data: { body: 'Note' },
    });
    assert.equal(invalid.valid, false);
    assert.ok(invalid.issues.some(issue => issue.path.startsWith('/tags')));
    const child = await reopened.save(detail.id, {
      path: 'notebook/note',
      parentContextId: parent.record.contextId,
      tags: { kind: 'note' },
      data: { body: 'Encrypted child' },
      idempotencyKey: 'browser-notebook-child',
    });
    assert.equal(child.committed, true);
    if (!child.committed) return;
    assert.equal(child.record.parentContextId, parent.record.contextId);
    assert.equal(
      (await h.recreate().getRecord(detail.id, { path: 'notebook/note', recordId: child.record.id })).encrypted,
      true,
    );
    await assert.rejects(
      reopened.save(detail.id, {
        path: 'notebook/note',
        recordId: child.record.id,
        data: { body: 'Cannot edit' },
        tags: { kind: 'note' },
        idempotencyKey: 'browser-immutable-edit',
      }),
      /highlighted/,
    );
  } finally {
    await h.close();
  }
});

test('browser operations cannot switch owners while a schema check is in progress', async () => {
  const h = await harness();
  try {
    await h.service.authorize('contact_v1');
    let switched = false;
    const other = { connectedDid: 'did:jwk:other-owner', delegateDid: 'did:jwk:other-delegate' } as Enbox;
    const service = new BrowserProtocolService({
      ...h.options,
      getEnbox: async () => (switched ? other : h.api),
      validateSchema: async (...args) => {
        const result = await validateImportedSchema(...args);
        switched = true;
        return result;
      },
    });
    const before = h.targetWrites();
    await assert.rejects(
      service.save('contact_v1', {
        path: 'record',
        data: { name: 'Original owner only' },
        idempotencyKey: 'browser-owner-switch-1',
      }),
      /wallet changed/,
    );
    assert.equal(h.targetWrites(), before);
  } finally {
    await h.close();
  }
});

test('session-bound PendingRecordWorkflow persists across expired grants, enforces 30m TTL & owner isolation, and classifies transient vs auth errors', async () => {
  const h = await harness();
  try {
    const ownerDid = h.api.connectedDid;
    // Simulate an expired wallet grant where localAccess() would reject with 401
    let currentSessionDid: string | undefined = ownerDid;
    const mockAuth = {
      get session() {
        return currentSessionDid ? { did: currentSessionDid } : undefined;
      },
      agent: h.api.agent,
      getConnectionStatus: async () => ({ state: 'expired' as const }),
    };
    const client = new BrowserDataClient({ createAuth: async () => mockAuth as any });
    (client as any).enbox = h.api;
    (client as any).snapshot = { phase: 'connected', did: ownerDid, connection: 'expired' };
    (client as any).initialized = Promise.resolve((client as any).snapshot);

    // Confirm localAccess throws 401 while expired, yet savePendingRecordWorkflow succeeds!
    await assert.rejects(() => client.localAccess(ownerDid), /Renew the browser wallet/);

    const saved = await savePendingRecordWorkflow(client, {
      ownerDid,
      protocolId: 'home_warranties_v1',
      protocolLabel: 'Home Warranties',
      draft: {
        path: 'appliance',
        data: { brand: 'Bosch', item: 'Dishwasher', price: 849 },
        dataFormat: 'application/json',
        idempotencyKey: 'bosch-dishwasher-1',
      },
      status: 'awaiting-wallet',
      failureKind: 'authorization-expired',
    });
    assert.equal(saved.ownerDid, ownerDid);
    assert.match(saved.inputDigest, /^[a-f0-9]{64}$/);

    // Resumes cleanly for matching owner
    const loaded = await loadPendingRecordWorkflow(client, ownerDid);
    assert.ok(loaded);
    assert.deepEqual(loaded.draft.data, { brand: 'Bosch', item: 'Dishwasher', price: 849 });

    // Owner isolation: a different ownerDid cannot read it
    assert.equal(await loadPendingRecordWorkflow(client, 'did:jwk:someone-else'), undefined);

    // Expiry > 30m actively deletes the secret
    const expiredCheck = await loadPendingRecordWorkflow(client, ownerDid, {
      now: Date.now() + 31 * 60_000,
    });
    assert.equal(expiredCheck, undefined);
    // Subsequent normal-time read sees it was scrubbed from secrets
    assert.equal(await loadPendingRecordWorkflow(client, ownerDid), undefined);

    // Clear on cancel/commit removes secret
    await savePendingRecordWorkflow(client, {
      ownerDid,
      protocolId: 'home_warranties_v1',
      draft: { path: 'appliance', data: { item: 'Oven' }, idempotencyKey: 'oven-1' },
      status: 'awaiting-wallet',
    });
    await clearPendingRecordWorkflow(client, ownerDid);
    assert.equal(await loadPendingRecordWorkflow(client, ownerDid), undefined);

    // Error classification distinguishes transient failures from wallet auth expiry
    assert.equal(
      classifyRecordWorkflowError(new BrowserDataError('DWN node timeout', 503), 'active'),
      'temporary-failure',
    );
    assert.equal(classifyRecordWorkflowError(new TypeError('Failed to fetch'), 'active'), 'temporary-failure');
    assert.equal(
      classifyRecordWorkflowError(new BrowserDataError('Renew access', 401), 'expired'),
      'authorization-expired',
    );
    assert.equal(
      classifyRecordWorkflowError(new BrowserDataError('Approve this browser’s access to the protocol', 403), 'active'),
      'authorization-required',
    );
    assert.equal(
      classifyRecordWorkflowError(
        Object.assign(new Error('Invalid field'), {
          status: 400,
          issues: [{ path: '/price', message: 'must be number' }],
        }),
        'active',
      ),
      'validation-error',
    );
  } finally {
    await h.close();
  }
});

test('resolves DWN modules by full module URI, updates @enbox/modules Profile singleton in place, and supports composable uses/$ref modules', async () => {
  const h = await harness();
  try {
    const profileUri = 'https://identity.foundation/modules/profile';
    const watchlistUri = 'https://enbox.id/modules/watchlist';
    const briefingsUri = 'https://enbox.id/modules/watchlist-briefings';
    const driversLicenseUri = 'https://enbox.id/protocols/catalog/drivers-license/v1';
    const identityDocUri = 'https://enbox.id/modules/identity-document';

    // 1. Resolve directory modules directly by full module URI without synthetic slug IDs
    const profileDetail = await h.service.describe(profileUri);
    assert.equal(profileDetail.protocol, profileUri);
    assert.ok(profileDetail.paths.some(p => p.path === 'profile'));

    const dlDetail = await h.service.describe(driversLicenseUri);
    assert.equal(dlDetail.protocol, driversLicenseUri);

    const idDocDetail = await h.service.describe(identityDocUri);
    assert.equal(idDocDetail.protocol, identityDocUri);

    // 2. Composable module (uses + $ref) builds a valid TypedModule with resolved dependency
    const briefingsBundle = await h.service.bundle(briefingsUri);
    const typedBriefings = browserTypedProtocol(briefingsBundle);
    assert.equal(typedBriefings.definition.module, briefingsUri);
    assert.equal((typedBriefings.definition as any).uses?.watchlist, watchlistUri);

    // 3. Authorize and save/update singleton profile on https://identity.foundation/modules/profile
    await h.service.authorize(profileUri);
    const firstSave = await h.service.save(profileUri, {
      path: 'profile',
      data: { displayName: 'Liran', bio: 'Building Enbox' },
      idempotencyKey: 'profile-singleton-1',
    });
    assert.equal(firstSave.committed, true);
    if (!firstSave.committed) return;
    assert.equal((firstSave.record.data as any).displayName, 'Liran');

    // Subsequent save without recordId updates the singleton in place rather than failing $recordLimit
    const secondSave = await h.service.save(profileUri, {
      path: 'profile',
      data: { displayName: 'Liran Cohen', bio: 'Enbox & DWN' },
      idempotencyKey: 'profile-singleton-2',
    });
    assert.equal(secondSave.committed, true);
    if (!secondSave.committed) return;
    assert.equal(secondSave.record.id, firstSave.record.id);
    assert.equal((secondSave.record.data as any).displayName, 'Liran Cohen');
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
      (await directory.describe('contact_v1')).installed,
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
    assert.equal(requests[0].length, 2, 'Initial connect requests only Briand and Profile');
    const profile = requests[0].find(entry => entry.definition.module === ProfileDefinition.module);
    assert.ok(
      profile?.definition && authoredModuleDefinitionsEqual(profile.definition as any, ProfileDefinition),
      'The first wallet request must match the released Profile policy definition.',
    );
    assert.deepEqual(
      requests[0].find(entry => entry.definition.module === APPS_PROTOCOL_URI)?.permissions,
      ['read', 'write', 'delete'],
      'Briand core module grants read/write/delete',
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
    assert.equal(requests[1].length, 2);
    assert.deepEqual(requests[1].find(entry => entry.definition.module === APPS_PROTOCOL_URI)?.permissions, [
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
    await h.service.authorize('bookmarks');
    assert.equal((await entry())?.lastWrite, undefined, 'an empty module has no writes yet');
    const saved = await h.service.save('bookmarks', {
      path: 'bookmark',
      data: { title: 'Directory order', url: 'https://example.com/directory' },
      idempotencyKey: 'directory-last-write-1',
    });
    assert.equal(saved.committed, true);
    if (!saved.committed) return;
    // The module's newest message: the saved record or a later version of it.
    const lastWrite = (await entry())?.lastWrite ?? '';
    assert.ok(lastWrite >= saved.record.updatedAt && Date.parse(lastWrite) > Date.now() - 60_000, lastWrite);
  } finally {
    await h.close();
  }
});

test('appModules keeps packaged collections available if imports fail and marks approved wallet modules', async () => {
  const service = new BrowserProtocolService({
    getEnbox: async () => {
      throw new Error('Network temporarily unavailable');
    },
    authorizeProtocol: async () => {},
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
            query: async (params: { from?: string }) => {
              if (params.from) {
                return {
                  status: { code: options.hostedStatus.code, detail: options.hostedStatus.detail ?? '' },
                  modules: options.hostedStatus.modules ?? [],
                };
              }
              return {
                status: { code: 200, detail: 'OK' },
                modules: [{ definition: BriandProtocol.definition }],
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
        hostedStatus: { code: 200, modules: [{ definition: BriandProtocol.definition }] },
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
        hostedStatus: { code: 200, modules: [{ definition: BriandProtocol.definition }] },
        hasBriandGrant: true,
      });
      assert.equal(await (client as any).coreAccessStatus(fakeEnbox, []), 'ok');
    }

    // 4. Incremental connect(additions) while previous.connection === 'expiring-soon' proactively includes BRIAND_PROTOCOL_URI.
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
      requestedModules[0]!.includes(BRIAND_PROTOCOL_URI),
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

test('importing a bare ModuleDefinition uses definition.metadata defaults and accepts metadata-only re-imports without 409', async () => {
  const h = await harness();
  try {
    const uri = 'https://example.org/modules/book-club/v1';
    const schemaUri = 'https://example.org/modules/book-club/v1/schemas/pick';
    const schemas = {
      [schemaUri]: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    };
    const definitionV1 = {
      module: uri,
      published: false,
      metadata: {
        title: 'Book Club',
        description: 'Monthly club picks and meeting notes.',
        agentGuidance: 'Store one pick record per meeting.',
      },
      types: { pick: { schema: schemaUri, dataFormats: ['application/json'], encryptionRequired: true } },
      structure: { pick: {} },
    };
    const first = await h.service.import({ definition: definitionV1, schemas });
    assert.equal(first.label, 'Book Club');
    assert.equal(first.description, 'Monthly club picks and meeting notes.');
    assert.equal(first.definition.metadata?.agentGuidance, 'Store one pick record per meeting.');

    // Re-importing the exact same policy with updated metadata updates in place instead of throwing 409.
    const definitionV2 = {
      ...definitionV1,
      metadata: {
        title: 'Reading Club',
        description: 'Updated club reading list.',
        agentGuidance: 'Store one pick record per monthly session.',
      },
    };
    const updated = await h.service.import({ definition: definitionV2, schemas });
    assert.equal(updated.id, first.id);
    assert.equal(updated.label, 'Reading Club');
    assert.equal(updated.description, 'Updated club reading list.');
    assert.equal(updated.definition.metadata?.agentGuidance, 'Store one pick record per monthly session.');
  } finally {
    await h.close();
  }
});

test('Finding #14a: chat capture eligibility requires application/json explicitly while preserving manual text/plain reads and legacy omitted-list JSON imports', async () => {
  const h = await harness();
  try {
    const uri = 'https://example.org/modules/plain-and-json/v1';
    const noteSchemaUri = `${uri}/schemas/note`;
    const entrySchemaUri = `${uri}/schemas/entry`;
    const schemas = {
      [noteSchemaUri]: { type: 'string', minLength: 1, maxLength: 500 },
      [entrySchemaUri]: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
        additionalProperties: false,
      },
    };
    const definition = {
      module: uri,
      published: false,
      metadata: { title: 'Plain and JSON', description: 'Mixed plain-text notes and JSON entries.' },
      types: {
        note: { schema: noteSchemaUri, dataFormats: ['text/plain'], encryptionRequired: true },
        entry: { schema: entrySchemaUri, dataFormats: ['application/json'], encryptionRequired: true },
      },
      structure: { note: {}, entry: {} },
    };

    // 1. Import succeeds so manual text/plain reads/writes stay intact,
    //    while derived JSON chat capture excludes `note` and exposes ONLY `entry`!
    const imported = await h.service.import({ definition, schemas });
    const stored = await h.service.bundle(imported.id);
    assert.deepEqual(
      captureDescriptors(stored).map(p => p.path),
      ['entry'],
    );
    assert.deepEqual(
      captureReadablePaths(stored).map(p => p.path),
      ['entry'],
    );

    // Manual save + read of the encrypted text/plain `note` path still works cleanly!
    await h.service.authorize(imported.id);
    const saved = await h.service.save(imported.id, {
      path: 'note',
      data: 'Plain text manual note',
      dataFormat: 'text/plain',
      idempotencyKey: 'plain-note-manual-1',
    });
    assert.equal(saved.committed, true);
    if (!saved.committed) return;
    const loaded = await h.service.getRecord(imported.id, { path: 'note', recordId: saved.record.id });
    assert.equal(loaded.data, 'Plain text manual note');

    // 3. Legacy omitted capturePaths AND omitted dataFormats (defaults to application/json) remains eligible!
    const legacyUri = 'https://example.org/modules/legacy-default-json/v1';
    const legacySchemaUri = `${legacyUri}/schemas/item`;
    const legacyBundle: ProtocolBundle = {
      id: 'custom_legacy_default',
      label: 'Legacy Default JSON',
      description: 'Omitted dataFormats and capturePaths.',
      source: 'imported',
      definition: {
        module: legacyUri,
        published: false,
        types: { item: { schema: legacySchemaUri, encryptionRequired: true } },
        structure: { item: {} },
      },
      schemas: {
        [legacySchemaUri]: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      },
    };
    assert.deepEqual(
      captureDescriptors(legacyBundle).map(p => p.path),
      ['item'],
    );
  } finally {
    await h.close();
  }
});

test('Recheck #2 & #S4: concurrent browser importers collapse identical catalog writes to one entry, allow later metadata edits, and abort on mid-import wallet switch', async () => {
  const h = await harness();
  try {
    const uri = 'https://briand.app/modules/private/mconcurrent0000000000001/v1';
    const schemaUri = `${uri}/schemas/entry`;
    const schemas = {
      [schemaUri]: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    };
    const definition = {
      module: uri,
      published: false,
      metadata: { title: 'Concurrent Catalog', description: 'Initial description.' },
      types: { entry: { schema: schemaUri, dataFormats: ['application/json'], encryptionRequired: true } },
      structure: { entry: {} },
    };

    // Simulate two separate tabs / BrowserProtocolService instances racing against the same DWN.
    const tabA = new BrowserProtocolService(h.options);
    const tabB = new BrowserProtocolService(h.options);
    const [resA, resB] = await Promise.all([
      tabA.import({ definition, schemas }),
      tabB.import({ definition, schemas }),
    ]);
    assert.equal(resA.id, resB.id);
    assert.equal(resA.label, 'Concurrent Catalog');

    // Verify only ONE physical catalog record remains in the DWN for this URI!
    const hashed = await (await import('@briand/shared/capability-contract')).sha256Hex('import:' + uri);
    const physical = await h.api.using(DataProtocol).records.query('catalog', {
      from: h.api.connectedDid,
      filter: { tags: { key: hashed } },
      pagination: { limit: 10 },
    });
    assert.equal(
      physical.records.length,
      1,
      'concurrent identical imports must leave exactly one physical catalog entry',
    );

    // A subsequent metadata-only edit succeeds cleanly without 409 conflict!
    const edited = await tabB.import({
      definition: {
        ...definition,
        metadata: { title: 'Concurrent Catalog Renamed', description: 'Updated description.' },
      },
      schemas,
    });
    assert.equal(edited.label, 'Concurrent Catalog Renamed');

    // Mid-import wallet switch MUST abort with 409 before writing to the new wallet!
    let switched = false;
    const otherWallet = { connectedDid: 'did:jwk:switched-owner', delegateDid: 'did:jwk:switched-delegate' } as Enbox;
    const switchService = new BrowserProtocolService({
      ...h.options,
      getEnbox: async () => (switched ? otherWallet : h.api),
      validateSchema: async (...args) => {
        const out = await validateImportedSchema(...args);
        switched = true;
        return out;
      },
    });
    await assert.rejects(
      () =>
        switchService.import({
          definition: { ...definition, module: 'https://briand.app/modules/private/mswitched000000000000001/v1' },
          schemas,
        }),
      /connected wallet changed/,
    );
  } finally {
    await h.close();
  }
});
