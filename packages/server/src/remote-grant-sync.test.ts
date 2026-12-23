import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { mock } from 'node:test';
import { defineApplicationManifest, Enbox, getApplicationModuleRequests } from '@enbox/api';
import { EnboxUserAgent, executeConnectApproval, type EnboxPlatformAgent } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { normalizeModuleRequests, processConnectedGrants } from '@enbox/auth';
import { EnboxRpcClient } from '@enbox/dwn-clients';
import { DataStream } from '@enbox/dwn-sdk-js';
import { ProfileModule } from '@enbox/modules';
import { BriandApplication } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { browserTypedProtocol } from '@briand/web/browser-protocols';
import { BrowserDataClient } from '@briand/web/enbox-client';

const GOALS_BUNDLE = PROTOCOL_CATALOG.find(bundle => bundle.id === 'goals')!;
const GOALS_URI = GOALS_BUNDLE.definition.module;

function makeBrowserAuthStub(params: { agent: EnboxPlatformAgent; ownerDid: string; delegateDid: string }) {
  return {
    agent: params.agent,
    session: { did: params.ownerDid, delegateDid: params.delegateDid, agent: params.agent },
    restoreSession: async () => ({
      did: params.ownerDid,
      delegateDid: params.delegateDid,
      agent: params.agent,
    }),
    getConnectionStatus: async () => ({ state: 'active' as const, expiresAt: '2099-01-01T00:00:00.000Z' }),
    connect: async () => {
      throw new Error('Unexpected interactive connect');
    },
    refresh: async () => {
      throw new Error('Unexpected interactive refresh');
    },
    disconnect: async () => {},
  };
}

async function setupHarnessPair() {
  const ownerDir = await mkdtemp(join(tmpdir(), 'enbox-grant-sync-owner-'));
  const deviceBDir = await mkdtemp(join(tmpdir(), 'enbox-grant-sync-devb-'));
  const deviceADir = await mkdtemp(join(tmpdir(), 'enbox-grant-sync-deva-'));

  const ownerHarness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: ownerDir,
  });
  const deviceBHarness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: deviceBDir,
  });
  const deviceAHarness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: deviceADir,
  });

  const rpc = mock.method(
    EnboxRpcClient.prototype,
    'sendDwnRequest',
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) => {
      const dataStream =
        request.data === undefined
          ? undefined
          : request.data instanceof Readable
            ? (Readable.toWeb(request.data) as ReadableStream<Uint8Array>)
            : request.data instanceof ReadableStream
              ? request.data
              : new Response(request.data).body!;
      return ownerHarness.dwn.processMessage(request.targetDid, request.message, { dataStream });
    },
  );

  await ownerHarness.createAgentDid({ publish: false });
  await deviceBHarness.createAgentDid({ publish: false });
  await deviceAHarness.createAgentDid({ publish: false });

  const ownerIdentity = await ownerHarness.createIdentity({
    name: 'Sync test owner',
    publish: false,
    testDwnUrls: ['https://dwn.grant-sync.test'],
  });
  const ownerDid = ownerIdentity.did.uri;

  for (const agent of [deviceBHarness.agent, deviceAHarness.agent]) {
    const origResolve = agent.did.resolve.bind(agent.did);
    mock.method(agent.did, 'resolve', async (didUri: string) =>
      didUri === ownerDid ? ownerHarness.agent.did.resolve(didUri) : origResolve(didUri),
    );
  }

  return {
    ownerDid,
    ownerHarness,
    deviceBHarness,
    deviceAHarness,
    cleanup: async () => {
      rpc.mock.restore();
      await deviceAHarness.closeStorage();
      await deviceBHarness.closeStorage();
      await ownerHarness.closeStorage();
      await rm(deviceADir, { recursive: true, force: true });
      await rm(deviceBDir, { recursive: true, force: true });
      await rm(ownerDir, { recursive: true, force: true });
    },
  };
}

test('syncRemoteGrants adopts owner-minted encrypted grants without another wallet prompt', async () => {
  const env = await setupHarnessPair();
  try {
    const { ownerDid, ownerHarness, deviceBHarness } = env;
    const ownerEnbox = new Enbox({ agent: ownerHarness.agent, connectedDid: ownerDid });
    const goalsTyped = browserTypedProtocol(GOALS_BUNDLE);

    // Install base modules + encrypted Goals module on owner DWN and write an encrypted record.
    const ownerBaseApp = defineApplicationManifest({
      modules: [
        ...BriandApplication.modules,
        { module: ProfileModule, permissions: ['read', 'write'] },
        { module: goalsTyped, permissions: ['read', 'write', 'delete'] },
      ],
    });
    await ownerEnbox.modules.ensureReady({ application: ownerBaseApp });

    const createdGoal = await ownerEnbox.using(goalsTyped).records.create('goal', {
      from: ownerDid,
      data: { name: 'Secret Sanctuary Goal', state: 'active' },
    });
    assert.ok(createdGoal.encryption, 'Owner goal record must be encrypted at rest');

    // Device B initially connects with only base modules (Assistant + Profile, NO Goals).
    const baseManifest = defineApplicationManifest({
      modules: [...BriandApplication.modules, { module: ProfileModule, permissions: ['read', 'write'] }],
    });
    const baseApproval = await executeConnectApproval({
      agent: ownerHarness.agent,
      providerDid: ownerDid,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand',
        permissionRequests: normalizeModuleRequests(getApplicationModuleRequests(baseManifest)),
      },
    });
    await deviceBHarness.agent.identity.import({
      portableIdentity: {
        portableDid: baseApproval.delegatePortableDid!,
        metadata: {
          connectedDid: ownerDid,
          name: 'Default',
          uri: baseApproval.delegatePortableDid!.uri,
          tenant: deviceBHarness.agent.agentDid.uri,
        },
      },
    });
    await processConnectedGrants({
      agent: deviceBHarness.agent as EnboxUserAgent,
      connectedDid: ownerDid,
      delegateDid: baseApproval.delegateDid,
      grants: baseApproval.delegateGrants!,
    });

    const client = new BrowserDataClient({
      createAuth: async () =>
        makeBrowserAuthStub({
          agent: deviceBHarness.agent,
          ownerDid,
          delegateDid: baseApproval.delegateDid,
        }) as any,
    });
    await client.initialize();

    assert.equal(await client.isAuthorized(GOALS_URI, 'read'), false);
    assert.equal(
      (await client.approvedBundles()).some(b => b.definition.module === GOALS_URI),
      false,
    );

    // Wallet cross-device approval (inheritance / fan-out) mints Goals grants + wrappedGrantKeys
    // directly on the owner DWN for Device B's delegateDid without touching Device B directly.
    const goalsManifest = defineApplicationManifest({
      modules: [{ module: goalsTyped, permissions: ['read', 'write', 'delete'] }],
    });
    await executeConnectApproval({
      agent: ownerHarness.agent,
      providerDid: ownerDid,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand',
        delegateDid: baseApproval.delegateDid,
        permissionRequests: normalizeModuleRequests(getApplicationModuleRequests(goalsManifest)),
      },
    });

    const notifications: string[][] = [];
    client.subscribeGrants(mods => notifications.push(mods));

    const firstSync = await client.syncRemoteGrants({ force: true });
    assert.ok(firstSync.addedModules.includes(GOALS_URI));
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].includes(GOALS_URI));

    const bundles = await client.approvedBundles();
    const adoptedGoals = bundles.find(b => b.definition.module === GOALS_URI);
    assert.equal(adoptedGoals?.walletAccess, 'delete');
    assert.equal(await client.isAuthorized(GOALS_URI, 'read'), true);
    assert.equal(await client.isAuthorized(GOALS_URI, 'write'), true);
    assert.equal(await client.isAuthorized(GOALS_URI, 'delete'), true);

    // Device B reads & decrypts Owner's previously written encrypted goal record.
    const deviceBEnbox = await client.access(ownerDid);
    const queried = await deviceBEnbox.using(goalsTyped).records.query('goal', { from: ownerDid });
    assert.equal(queried.records.length, 1);
    const decrypted = (await queried.records[0].value()) as { name?: string; state?: string };
    assert.equal(decrypted.name, 'Secret Sanctuary Goal');
    assert.equal(decrypted.state, 'active');

    // Device B writes a new encrypted goal record back to Owner's DWN.
    const written = await deviceBEnbox.using(goalsTyped).records.create('goal', {
      from: ownerDid,
      data: { name: 'Cross-Device Verified', state: 'planned' },
    });
    assert.ok(written.encryption, 'Delegate goal write must also be encrypted');

    const ownerRead = await ownerEnbox.using(goalsTyped).records.query('goal', { from: ownerDid });
    const ownerNames = await Promise.all(
      ownerRead.records.map(async r => ((await r.value()) as { name?: string }).name),
    );
    assert.ok(ownerNames.includes('Cross-Device Verified'));

    // Sealing for background worker now includes the newly adopted Goals collection.
    const machineJwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({
      format: 'jwk',
    }) as JsonWebKey;
    const sealed = await client.sealWorkspaceSession('machine-1', machineJwk, 1);
    assert.ok(sealed.allowedProtocols.includes(GOALS_URI));

    // Re-running syncRemoteGrants is idempotent and does not re-notify.
    const secondSync = await client.syncRemoteGrants({ force: true });
    assert.deepEqual(secondSync.addedModules, []);
    assert.equal(notifications.length, 1);
  } finally {
    await env.cleanup();
  }
});

test('revoking one device delegate preserves encrypted access on sibling device', async () => {
  const env = await setupHarnessPair();
  try {
    const { ownerDid, ownerHarness, deviceAHarness, deviceBHarness } = env;
    const ownerEnbox = new Enbox({ agent: ownerHarness.agent, connectedDid: ownerDid });
    const goalsTyped = browserTypedProtocol(GOALS_BUNDLE);

    const fullApp = defineApplicationManifest({
      modules: [
        ...BriandApplication.modules,
        { module: ProfileModule, permissions: ['read', 'write'] },
        { module: goalsTyped, permissions: ['read', 'write'] },
      ],
    });
    await ownerEnbox.modules.ensureReady({ application: fullApp });
    await ownerEnbox.using(goalsTyped).records.create('goal', {
      from: ownerDid,
      data: { name: 'Shared Sanctuary', state: 'active' },
    });

    const goalsOnlyApp = defineApplicationManifest({
      modules: [{ module: goalsTyped, permissions: ['read', 'write'] }],
    });

    // Connect Device A with Assistant + Profile, then fan-out Goals to Device A before initialize().
    const devABase = await executeConnectApproval({
      agent: ownerHarness.agent,
      providerDid: ownerDid,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand',
        permissionRequests: normalizeModuleRequests(
          getApplicationModuleRequests(
            defineApplicationManifest({
              modules: [...BriandApplication.modules, { module: ProfileModule, permissions: ['read', 'write'] }],
            }),
          ),
        ),
      },
    });
    await executeConnectApproval({
      agent: ownerHarness.agent,
      providerDid: ownerDid,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand',
        delegateDid: devABase.delegateDid,
        permissionRequests: normalizeModuleRequests(getApplicationModuleRequests(goalsOnlyApp)),
      },
    });
    await deviceAHarness.agent.identity.import({
      portableIdentity: {
        portableDid: devABase.delegatePortableDid!,
        metadata: {
          connectedDid: ownerDid,
          name: 'Device A',
          uri: devABase.delegatePortableDid!.uri,
          tenant: deviceAHarness.agent.agentDid.uri,
        },
      },
    });
    await processConnectedGrants({
      agent: deviceAHarness.agent as EnboxUserAgent,
      connectedDid: ownerDid,
      delegateDid: devABase.delegateDid,
      grants: devABase.delegateGrants!,
    });

    // Connect Device B with full access (simulating the primary device).
    const devBApproval = await executeConnectApproval({
      agent: ownerHarness.agent,
      providerDid: ownerDid,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand',
        permissionRequests: normalizeModuleRequests(getApplicationModuleRequests(fullApp)),
      },
    });
    await deviceBHarness.agent.identity.import({
      portableIdentity: {
        portableDid: devBApproval.delegatePortableDid!,
        metadata: {
          connectedDid: ownerDid,
          name: 'Device B',
          uri: devBApproval.delegatePortableDid!.uri,
          tenant: deviceBHarness.agent.agentDid.uri,
        },
      },
    });
    await processConnectedGrants({
      agent: deviceBHarness.agent as EnboxUserAgent,
      connectedDid: ownerDid,
      delegateDid: devBApproval.delegateDid,
      grants: devBApproval.delegateGrants!,
    });

    // initialize() automatically runs syncRemoteGrants and adopts Goals without another call.
    const clientA = new BrowserDataClient({
      createAuth: async () =>
        makeBrowserAuthStub({ agent: deviceAHarness.agent, ownerDid, delegateDid: devABase.delegateDid }) as any,
    });
    await clientA.initialize();
    assert.equal(await clientA.isAuthorized(GOALS_URI, 'read'), true);
    assert.deepEqual((await clientA.syncRemoteGrants({ force: true })).addedModules, []);

    // Owner revokes Device B's Goals grants only.
    const devBGrants = await ownerHarness.agent.permissions.fetchGrants({
      author: ownerDid,
      target: ownerDid,
      grantee: devBApproval.delegateDid,
      module: GOALS_URI,
    });
    assert.ok(devBGrants.length > 0);
    for (const { grant } of devBGrants) {
      const revocation = await ownerHarness.agent.permissions.createRevocation({
        author: ownerDid,
        grant,
        store: true,
      });
      await ownerHarness.dwn.processMessage(ownerDid, revocation.message, {
        dataStream: DataStream.fromBytes(Uint8Array.from(Buffer.from(revocation.message.encodedData, 'base64url'))),
      });
    }

    // Device B no longer sees active Goals grants on remote DWN.
    const remainingRemoteB = await deviceBHarness.agent.permissions.fetchGrants({
      author: devBApproval.delegateDid,
      target: ownerDid,
      grantee: devBApproval.delegateDid,
      grantor: ownerDid,
      remote: true,
      activeOnly: true,
      checkRevoked: true,
    });
    assert.equal(
      remainingRemoteB.some(g => 'module' in g.grant.scope && g.grant.scope.module === GOALS_URI),
      false,
    );

    // Sibling Device A still queries & decrypts Owner's encrypted Goals record unaffected.
    const enboxA = await clientA.access(ownerDid);
    const goalsA = await enboxA.using(goalsTyped).records.query('goal', { from: ownerDid });
    assert.equal(goalsA.records.length, 1);
    assert.equal(((await goalsA.records[0].value()) as { name?: string }).name, 'Shared Sanctuary');
  } finally {
    await env.cleanup();
  }
});

test('disconnect or account switch during in-flight syncRemoteGrants fences bundle writes and clears remoteGrantSyncInFlight', async () => {
  const secrets = new Map<string, Uint8Array>();
  let releaseFetchA!: () => void;
  const fetchAGate = new Promise<void>(resolve => {
    releaseFetchA = resolve;
  });
  let fetchAEntered!: () => void;
  const fetchAEnteredPromise = new Promise<void>(resolve => {
    fetchAEntered = resolve;
  });
  let fetchBCalls = 0;

  const ownerA = 'did:dht:account-a';
  const ownerB = 'did:dht:account-b';
  let currentSession: { did: string; delegateDid: string; agent: any } | undefined;

  const makeFakeAgent = (owner: string) => ({
    secrets: {
      get: async (key: string) => secrets.get(key),
      put: async (key: string, value: Uint8Array) => {
        secrets.set(key, value);
      },
    },
    permissions: {
      fetchGrants: async (opts: { remote?: boolean }) => {
        if (owner === ownerA && opts.remote) {
          fetchAEntered();
          await fetchAGate;
          return [
            {
              message: { recordId: 'grant-a-1' },
              grant: {
                dateExpires: '2099-01-01T00:00:00.000Z',
                scope: { interface: 'Records', method: 'Write', module: GOALS_URI },
              },
            },
          ];
        }
        if (owner === ownerB && opts.remote) {
          fetchBCalls += 1;
          return [];
        }
        return [];
      },
      clear: async () => {},
    },
  });

  const agentA = makeFakeAgent(ownerA);
  const agentB = makeFakeAgent(ownerB);
  const authStub: any = {
    get agent() {
      return currentSession?.agent ?? agentA;
    },
    get session() {
      return currentSession;
    },
    restoreSession: async () => currentSession,
    getConnectionStatus: async () => ({ state: 'active' as const, expiresAt: '2099-01-01T00:00:00.000Z' }),
    disconnect: async () => {
      currentSession = undefined;
    },
  };

  currentSession = { did: ownerA, delegateDid: 'did:jwk:del-a', agent: agentA };
  const client = new BrowserDataClient({ createAuth: async () => authStub });
  const internal = client as any;
  const apiA: any = { connectedDid: ownerA, delegateDid: 'did:jwk:del-a', agent: agentA, close() {} };
  const apiB: any = { connectedDid: ownerB, delegateDid: 'did:jwk:del-b', agent: agentB, close() {} };
  internal.enbox = apiA;
  internal.snapshot = { phase: 'connected', did: ownerA, delegateDid: 'did:jwk:del-a', connection: 'active' };
  internal.initialized = Promise.resolve(internal.snapshot);

  const grantEvents: string[][] = [];
  client.subscribeGrants(mods => grantEvents.push(mods));

  // Start Account A's remote grant sync and pause while fetchGrants is in flight.
  const syncAPromise = client.syncRemoteGrants({ api: apiA, force: true });
  await fetchAEnteredPromise;

  // Disconnect Account A (must clear remoteGrantSyncInFlight) and switch to Account B.
  await client.disconnect({ force: true });
  assert.equal(internal.remoteGrantSyncInFlight, undefined);

  currentSession = { did: ownerB, delegateDid: 'did:jwk:del-b', agent: agentB };
  internal.enbox = apiB;
  internal.snapshot = { phase: 'connected', did: ownerB, delegateDid: 'did:jwk:del-b', connection: 'active' };

  // Account B must start its own sync immediately without reusing Account A's promise!
  const syncBRes = await client.syncRemoteGrants({ api: apiB, force: true });
  assert.deepEqual(syncBRes.addedModules, []);
  assert.equal(fetchBCalls, 1);

  // Now let Account A's stale fetchGrants finish -> MUST NOT write Account A's Goals bundle into Account B's secrets or emit grant events!
  releaseFetchA();
  const syncARes = await syncAPromise;
  assert.deepEqual(syncARes.addedModules, []);
  assert.equal(grantEvents.length, 0);
  assert.deepEqual(await client.approvedBundles(), []);
});
