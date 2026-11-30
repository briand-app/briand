import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Enbox, defineApplicationManifest, getApplicationModuleRequests } from '@enbox/api';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { normalizeModuleRequests, processConnectedGrants } from '@enbox/auth';
import { EnboxRpcClient } from '@enbox/dwn-clients';
import { ProfileDefinition, ProfileModule } from '@enbox/modules';
import type { Memory } from '@briand/web/api';
import {
  BrowserProfileService,
  extractRealNameFromMemory,
  isNewlyCreatedProfile,
  isPlaceholderDisplayName,
  REAL_NAME_SLOT_KEY,
  validateProfileInput,
} from '@briand/web/profile-service';

test('detects placeholder display names and newly-created profiles accurately', () => {
  assert.equal(isPlaceholderDisplayName(''), true);
  assert.equal(isPlaceholderDisplayName('Default'), true);
  assert.equal(isPlaceholderDisplayName('Keen Lynx'), true);
  assert.equal(isPlaceholderDisplayName('Silver Otter'), true);
  assert.equal(isPlaceholderDisplayName('Mystic Ember'), true);
  assert.equal(isPlaceholderDisplayName('Curious Panda'), true);
  assert.equal(isPlaceholderDisplayName('Radiant Prism'), true);
  assert.equal(isPlaceholderDisplayName('Serene Cedar'), true);
  assert.equal(isPlaceholderDisplayName('Stellar Nova'), true);
  assert.equal(isPlaceholderDisplayName('Lucid Quill'), true);
  assert.equal(isPlaceholderDisplayName('Liran Cohen'), false);
  assert.equal(isPlaceholderDisplayName('Alex Rivera'), false);

  assert.equal(isNewlyCreatedProfile({
    exists: false,
    hasAvatar: false,
    hasHero: false,
    linkCount: 0,
  }), true);

  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Keen Lynx' },
    hasAvatar: false,
    hasHero: false,
    linkCount: 0,
  }), true);

  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Keen Lynx', bio: 'Building on Enbox.' },
    hasAvatar: false,
    hasHero: false,
    linkCount: 0,
  }), false);

  // Enbox Wallet generates avatar & hero images during initial identity creation;
  // those alone must not suppress onboarding when the profile still has a placeholder name.
  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Keen Lynx' },
    hasAvatar: true,
    hasHero: false,
    linkCount: 0,
  }), true);

  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Mystic Ember' },
    hasAvatar: true,
    hasHero: true,
    linkCount: 0,
  }), true);

  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Mystic Ember' },
    hasAvatar: true,
    hasHero: true,
    linkCount: 1,
  }), false);

  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Mystic Ember' },
    hasAvatar: true,
    hasHero: true,
    linkCount: 0,
    realName: 'Liran Cohen',
  }), false);

  assert.equal(isNewlyCreatedProfile({
    exists: true,
    data: { displayName: 'Liran Cohen' },
    hasAvatar: false,
    hasHero: false,
    linkCount: 0,
  }), false);

  assert.equal(extractRealNameFromMemory('Real name: Liran Cohen'), 'Liran Cohen');
  assert.equal(extractRealNameFromMemory(''), '');
});

test('validateProfileInput enforces constraints, normalizes URLs, and never leaks realName into profileData', () => {
  const missingName = validateProfileInput({ displayName: '   ' });
  assert.equal(missingName.valid, false);

  const badUrl = validateProfileInput({
    displayName: 'Alex Rivera',
    website: 'javascript:alert(1)',
  });
  assert.equal(badUrl.valid, false);

  const valid = validateProfileInput({
    displayName: '  Alex Rivera  ',
    realName: '  Alexandra Rivera  ',
    pronouns: ' she/they ',
    tagline: ' Building local-first tools ',
    bio: ' Passionate about user-owned data. ',
    location: ' Tel Aviv ',
    website: 'alex.example.com',
    links: [
      { title: 'GitHub', url: 'github.com/alex' },
      { title: '  ', url: '  ' },
    ],
  });
  assert.equal(valid.valid, true);
  if (!valid.valid) return;

  assert.equal(valid.realName, 'Alexandra Rivera');
  assert.equal('realName' in valid.profileData, false, 'realName must stay private and never enter public profileData');
  assert.deepEqual(valid.profileData, {
    displayName: 'Alex Rivera',
    bio: 'Passionate about user-owned data.',
    tagline: 'Building local-first tools',
    location: 'Tel Aviv',
    website: 'https://alex.example.com',
    pronouns: 'she/they',
  });
  assert.deepEqual(valid.links, [
    { title: 'GitHub', url: 'https://github.com/alex', sortOrder: 0 },
  ]);
});

test('BrowserProfileService loads, creates, and updates singleton profile, images, links, and private realName memory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'enbox-profile-service-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: directory,
  });
  const rpc = mock.method(
    EnboxRpcClient.prototype,
    'sendDwnRequest',
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) => {
      const dataStream = request.data === undefined
        ? undefined
        : request.data instanceof Readable
          ? (Readable.toWeb(request.data) as ReadableStream<Uint8Array>)
          : new Response(request.data).body!;
      return harness.dwn.processMessage(request.targetDid, request.message, { dataStream });
    },
  );

  try {
    await harness.createAgentDid({ publish: false });
    const identity = await harness.createIdentity({
      name: 'Profile owner',
      publish: false,
      testDwnUrls: ['https://dwn.profile.test'],
    });
    const ownerDid = identity.did.uri;
    const owner = new Enbox({ agent: harness.agent, connectedDid: ownerDid });
    const configured = await owner.dwn.modules.configure({ definition: ProfileDefinition });
    assert.equal(configured.status.code, 202);
    const remote = await harness.dwn.processMessage(ownerDid, configured.module!.toJSON());
    assert.ok([202, 409].includes(remote.status.code));

    const storedMemories: Memory[] = [];
    const profileService = new BrowserProfileService({
      localAccess: async () => owner,
      writeAccess: async () => owner,
      memories: async () => [...storedMemories],
      createMemory: async data => {
        const mem: Memory = {
          id: `mem-${storedMemories.length + 1}`,
          content: String(data.content),
          category: String(data.category ?? 'profile'),
          kind: 'fact',
          slotKey: String(data.slotKey ?? ''),
          status: 'confirmed',
          updatedAt: new Date().toISOString(),
        };
        storedMemories.push(mem);
        return mem;
      },
      supersedeMemory: async (predecessorId, nextData) => {
        const idx = storedMemories.findIndex(item => item.id === predecessorId);
        const created: Memory = {
          id: `mem-${storedMemories.length + 1}`,
          content: String(nextData.content),
          category: 'profile',
          kind: 'fact',
          slotKey: REAL_NAME_SLOT_KEY,
          status: 'confirmed',
          updatedAt: new Date().toISOString(),
        };
        if (idx >= 0) storedMemories.splice(idx, 1, created);
        else storedMemories.push(created);
        return { created };
      },
      hideMemory: async id => {
        const idx = storedMemories.findIndex(item => item.id === id);
        const [removed] = idx >= 0 ? storedMemories.splice(idx, 1) : [];
        return removed;
      },
      flushPending: async () => {},
      buildProvenance: async () => ({
        spiffeId: 'spiffe://enbox.local/coordinator/test',
        workloadKind: 'coordinator',
        originClass: 'user',
        recordedAt: new Date().toISOString(),
      }),
    });

    const initial = await profileService.load(ownerDid);
    assert.ok(initial);
    assert.equal(initial.exists, false);
    assert.equal(initial.isNewlyCreated, true);

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const jpgBytes = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
    const created = await profileService.save(ownerDid, {
      displayName: 'Alex Rivera',
      realName: 'Alexandra Rivera',
      pronouns: 'they/them',
      tagline: 'Local-first builder',
      bio: 'Working on portable personal clouds.',
      location: 'San Francisco',
      website: 'alex.example.test',
      avatarFile: new Blob([pngBytes], { type: 'image/png' }),
      heroFile: new Blob([jpgBytes], { type: 'image/jpeg' }),
      links: [{ title: 'GitHub', url: 'https://github.com/alex' }],
    }, initial);

    assert.equal(created.exists, true);
    assert.equal(created.isNewlyCreated, false);
    assert.equal(created.data.displayName, 'Alex Rivera');
    assert.equal(created.realName, 'Alexandra Rivera');
    assert.equal(storedMemories.length, 1);
    assert.equal(storedMemories[0].content, 'Real name: Alexandra Rivera');

    const reloaded = await profileService.load(ownerDid);
    assert.ok(reloaded);
    assert.equal(reloaded.recordId, created.recordId);
    assert.equal(reloaded.contextId, created.contextId);
    assert.equal(reloaded.isNewlyCreated, false);
    assert.equal(reloaded.data.displayName, 'Alex Rivera');
    assert.equal(reloaded.data.website, 'https://alex.example.test');
    assert.equal(reloaded.realName, 'Alexandra Rivera');
    assert.ok(reloaded.avatarBlob);
    assert.deepEqual(new Uint8Array(await reloaded.avatarBlob.arrayBuffer()), pngBytes);
    assert.ok(reloaded.heroBlob);
    assert.deepEqual(new Uint8Array(await reloaded.heroBlob.arrayBuffer()), jpgBytes);
    assert.equal(reloaded.links.length, 1);
    assert.equal(reloaded.links[0].title, 'GitHub');

    // Update singleton profile & avatar in place without violating $recordLimit: { max: 1 }.
    const updatedPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9, 9]);
    const updated = await profileService.save(ownerDid, {
      displayName: 'Alex R.',
      realName: 'Alexandra Maria Rivera',
      tagline: 'Updated tagline',
      avatarFile: new Blob([updatedPng], { type: 'image/png' }),
      links: [
        { recordId: reloaded.links[0].recordId, title: 'GitHub Profile', url: 'https://github.com/alex' },
      ],
    }, reloaded);

    assert.equal(updated.recordId, created.recordId);
    assert.equal(updated.contextId, created.contextId);
    assert.equal(updated.data.displayName, 'Alex R.');
    assert.equal(updated.realName, 'Alexandra Maria Rivera');
    assert.equal(storedMemories[0].content, 'Real name: Alexandra Maria Rivera');

    const finalLoad = await profileService.load(ownerDid);
    assert.ok(finalLoad);
    assert.equal(finalLoad.data.displayName, 'Alex R.');
    assert.equal(finalLoad.data.tagline, 'Updated tagline');
    assert.equal(finalLoad.links.length, 1);
    assert.equal(finalLoad.links[0].title, 'GitHub Profile');
    assert.deepEqual(new Uint8Array(await finalLoad.avatarBlob!.arrayBuffer()), updatedPng);

    // Offline/unreachable remote DWN must return null so onboarding never misfires.
    const offlineApi = {
      connectedDid: ownerDid,
      dwn: { records: { query: async () => ({ records: [] }) } },
      using: () => ({
        records: {
          query: async (_path: string, opts?: { from?: string }) => {
            if (opts?.from) throw new Error('Network offline');
            return { records: [] };
          },
        },
      }),
    } as unknown as Enbox;
    const offlineService = new BrowserProfileService({
      localAccess: async () => offlineApi,
      memories: async () => [],
    });
    assert.equal(await offlineService.load(ownerDid), null);
  } finally {
    rpc.mock.restore();
    await harness.closeStorage();
    await rm(directory, { recursive: true, force: true });
  }
});

test('BrowserProfileService loads and updates wallet-created placeholder profiles through a delegated session', async () => {
  const ownerDir = await mkdtemp(join(tmpdir(), 'enbox-profile-owner-'));
  const delegateDir = await mkdtemp(join(tmpdir(), 'enbox-profile-delegate-'));
  const ownerHarness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: ownerDir,
  });
  const delegateHarness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: delegateDir,
  });
  const rpc = mock.method(
    EnboxRpcClient.prototype,
    'sendDwnRequest',
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) => {
      const dataStream = request.data === undefined
        ? undefined
        : request.data instanceof Readable
          ? (Readable.toWeb(request.data) as ReadableStream<Uint8Array>)
          : new Response(request.data).body!;
      return ownerHarness.dwn.processMessage(request.targetDid, request.message, { dataStream });
    },
  );

  try {
    await ownerHarness.createAgentDid({ publish: false });
    await delegateHarness.createAgentDid({ publish: false });
    const identity = await ownerHarness.createIdentity({
      name: 'Mystic Ember',
      publish: false,
      testDwnUrls: ['https://dwn.profile-delegate.test'],
    });
    const ownerDid = identity.did.uri;
    const origDelegateResolve = delegateHarness.agent.did.resolve.bind(delegateHarness.agent.did);
    mock.method(delegateHarness.agent.did, 'resolve', async (didUri: string) =>
      didUri === ownerDid ? ownerHarness.agent.did.resolve(didUri) : origDelegateResolve(didUri),
    );
    const owner = new Enbox({ agent: ownerHarness.agent, connectedDid: ownerDid });
    const configured = await owner.dwn.modules.configure({ definition: ProfileDefinition });
    assert.equal(configured.status.code, 202);
    const remoteCfg = await ownerHarness.dwn.processMessage(ownerDid, configured.module!.toJSON());
    assert.ok([202, 409].includes(remoteCfg.status.code));

    // Simulate Enbox Wallet auto-identity creation: placeholder name + generated avatar & hero.
    const ownerTyped = owner.using(ProfileModule);
    const createdRoot = await ownerTyped.records.create('profile', {
      from: ownerDid,
      data: { displayName: 'Mystic Ember' },
      published: true,
    });
    const avatarBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const heroBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 5, 6, 7, 8]);
    await ownerTyped.records.create('profile/avatar', {
      from: ownerDid,
      parentContextId: createdRoot.contextId,
      data: new Blob([avatarBytes], { type: 'image/png' }),
      published: true,
    });
    await ownerTyped.records.create('profile/hero', {
      from: ownerDid,
      parentContextId: createdRoot.contextId,
      data: new Blob([heroBytes], { type: 'image/png' }),
      published: true,
    });

    // Connect a separate browser delegate with Profile read+write access.
    const appManifest = defineApplicationManifest({
      modules: [{ module: ProfileModule, permissions: ['read', 'write'] }],
    });
    const approval = await executeConnectApproval({
      agent: ownerHarness.agent,
      providerDid: ownerDid,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand',
        permissionRequests: normalizeModuleRequests(getApplicationModuleRequests(appManifest)),
      },
    });
    await delegateHarness.agent.identity.import({
      portableIdentity: {
        portableDid: approval.delegatePortableDid!,
        metadata: {
          connectedDid: ownerDid,
          name: 'Default',
          uri: approval.delegatePortableDid!.uri,
          tenant: delegateHarness.agent.agentDid.uri,
        },
      },
    });
    await processConnectedGrants({
      agent: delegateHarness.agent as EnboxUserAgent,
      connectedDid: ownerDid,
      delegateDid: approval.delegateDid,
      grants: approval.delegateGrants!,
    });

    const delegateEnbox = new Enbox({
      agent: delegateHarness.agent,
      connectedDid: ownerDid,
      delegateDid: approval.delegateDid,
    });
    await delegateEnbox.modules.ensureReady({ application: appManifest });

    const profileService = new BrowserProfileService({
      localAccess: async () => delegateEnbox,
      writeAccess: async () => delegateEnbox,
      memories: async () => [],
      flushPending: async () => {},
    });

    const loaded = await profileService.load(ownerDid);
    assert.ok(loaded);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.data.displayName, 'Mystic Ember');
    assert.equal(loaded.isPlaceholderDisplayName, true);
    assert.ok(loaded.avatarBlob);
    assert.ok(loaded.heroBlob);
    assert.equal(loaded.isNewlyCreated, true);

    const updated = await profileService.save(ownerDid, {
      displayName: 'Liran',
      tagline: 'Building on Enbox',
    }, loaded);
    assert.equal(updated.recordId, loaded.recordId);
    assert.equal(updated.isNewlyCreated, false);
    assert.equal(updated.data.displayName, 'Liran');
  } finally {
    rpc.mock.restore();
    await delegateHarness.closeStorage();
    await ownerHarness.closeStorage();
    await rm(delegateDir, { recursive: true, force: true });
    await rm(ownerDir, { recursive: true, force: true });
  }
});
