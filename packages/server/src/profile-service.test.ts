import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Enbox, defineApplicationManifest, getApplicationModuleRequests } from '@enbox/api';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { normalizeModuleRequests, processConnectedGrants } from '@enbox/auth';
import { EnboxRpcClient } from '@enbox/dwn-clients';
import { ProfileDefinition, ProfileModule } from '@enbox/modules';
import type { Memory } from '@briand/web/api';
import { browserData } from '@briand/web/enbox';
import {
  BrowserProfileService,
  extractRealNameFromMemory,
  isNewlyCreatedProfile,
  isPlaceholderDisplayName,
  MAX_AVATAR_BYTES,
  REAL_NAME_SLOT_KEY,
  type UserProfile,
  validateProfileImage,
  validateProfileInput,
} from '@briand/web/profile-service';
import { toDataStream } from './test-support/background-dwn-harness.js';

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

  assert.equal(
    isNewlyCreatedProfile({
      exists: false,
      hasAvatar: false,
      hasHero: false,
      linkCount: 0,
    }),
    true,
  );

  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Keen Lynx' },
      hasAvatar: false,
      hasHero: false,
      linkCount: 0,
    }),
    true,
  );

  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Keen Lynx', bio: 'Building on Enbox.' },
      hasAvatar: false,
      hasHero: false,
      linkCount: 0,
    }),
    false,
  );

  // Enbox Wallet generates avatar & hero images during initial identity creation;
  // those alone must not suppress onboarding when the profile still has a placeholder name.
  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Keen Lynx' },
      hasAvatar: true,
      hasHero: false,
      linkCount: 0,
    }),
    true,
  );

  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Mystic Ember' },
      hasAvatar: true,
      hasHero: true,
      linkCount: 0,
    }),
    true,
  );

  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Mystic Ember' },
      hasAvatar: true,
      hasHero: true,
      linkCount: 1,
    }),
    false,
  );

  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Mystic Ember' },
      hasAvatar: true,
      hasHero: true,
      linkCount: 0,
      realName: 'Liran Cohen',
    }),
    false,
  );

  assert.equal(
    isNewlyCreatedProfile({
      exists: true,
      data: { displayName: 'Liran Cohen' },
      hasAvatar: false,
      hasHero: false,
      linkCount: 0,
    }),
    false,
  );

  assert.equal(extractRealNameFromMemory('Real name: Liran Cohen'), 'Liran Cohen');
  assert.equal(extractRealNameFromMemory(''), '');
});

test('validateProfileInput and validateProfileImage enforce constraints, URL safety, and bounded uploads', () => {
  assert.equal(validateProfileInput({ displayName: '   ' }).valid, false);
  assert.equal(validateProfileInput({ displayName: 'Alex Rivera', website: 'javascript:alert(1)' }).valid, false);
  assert.equal(validateProfileInput({ displayName: 'Alex Rivera', website: 'http://localhost:8080' }).valid, false);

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
      { title: 'Blog', url: 'https://blog.alex.example.com/posts' },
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
    { title: 'Blog', url: 'https://blog.alex.example.com/posts', sortOrder: 1 },
  ]);

  const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
  assert.equal(validateProfileImage(png, MAX_AVATAR_BYTES), png);
  assert.throws(
    () => validateProfileImage(new Blob(['<svg/>'], { type: 'image/svg+xml' }), MAX_AVATAR_BYTES, 'Avatar image'),
    /PNG, JPEG, WebP, or GIF/,
  );
  assert.throws(
    () => validateProfileImage(new Blob([], { type: 'image/png' }), MAX_AVATAR_BYTES, 'Avatar image'),
    /empty/,
  );
  assert.throws(
    () => validateProfileImage(new Blob([new Uint8Array(64)], { type: 'image/webp' }), 32, 'Avatar image'),
    /smaller than/,
  );
});

test('BrowserProfileService loads, saves, notifies subscribers, and manages images, multi-links, and private realName memory', async () => {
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
      const dataStream = await toDataStream(request.data);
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
    const profileService = new BrowserProfileService();
    const notified: UserProfile[] = [];
    const unsubscribe = profileService.subscribe(ownerDid, profile => notified.push(profile));
    const mocks = [
      mock.method(browserData, 'localAccess', async () => owner),
      mock.method(browserData, 'access', async () => owner),
      mock.method(browserData, 'memories', async () => [...storedMemories]),
      mock.method(browserData, 'createDurable', async (_type: string, data: Record<string, unknown>) => {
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
      }),
      mock.method(browserData, 'supersedeMemory', async (predecessorId: string, nextData: Record<string, unknown>) => {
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
      }),
      mock.method(browserData, 'hideMemory', async (id: string) => {
        const idx = storedMemories.findIndex(item => item.id === id);
        const [removed] = idx >= 0 ? storedMemories.splice(idx, 1) : [];
        return removed;
      }),
      mock.method(browserData, 'flushPending', async () => ({ remaining: 0 })),
      mock.method(browserData, 'buildBrowserProvenance', async () => ({
        spiffeId: 'spiffe://enbox.local/coordinator/test',
        workloadKind: 'coordinator',
        originClass: 'user',
        recordedAt: new Date().toISOString(),
      })),
    ];

    try {
      const initial = await profileService.load(ownerDid);
      assert.ok(initial);
      assert.equal(initial.exists, false);
      assert.equal(initial.isNewlyCreated, true);

      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
      const jpgBytes = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
      const created = await profileService.save(
        ownerDid,
        {
          displayName: 'Alex Rivera',
          realName: 'Alexandra Rivera',
          pronouns: 'they/them',
          tagline: 'Local-first builder',
          bio: 'Working on portable personal clouds.',
          location: 'San Francisco',
          website: 'alex.example.test',
          avatarFile: new Blob([pngBytes], { type: 'image/png' }),
          heroFile: new Blob([jpgBytes], { type: 'image/jpeg' }),
          links: [
            { title: 'GitHub', url: 'https://github.com/alex' },
            { title: 'Notes', url: 'notes.alex.example.test' },
          ],
        },
        initial,
      );

      assert.equal(created.exists, true);
      assert.equal(created.isNewlyCreated, false);
      assert.equal(created.data.displayName, 'Alex Rivera');
      assert.equal(created.realName, 'Alexandra Rivera');
      assert.equal(notified.length, 1);
      assert.equal(notified[0].data.displayName, 'Alex Rivera');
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
      assert.equal(reloaded.links.length, 2);
      assert.equal(reloaded.links[0].title, 'GitHub');
      assert.equal(reloaded.links[1].title, 'Notes');
      assert.equal(reloaded.links[1].url, 'https://notes.alex.example.test');

      // Update singleton profile & avatar (including MIME format change PNG -> JPEG) and edit/remove links.
      const updatedAvatarJpg = new Uint8Array([255, 216, 255, 224, 0, 16, 9, 9, 9, 9]);
      const updated = await profileService.save(
        ownerDid,
        {
          displayName: 'Alex R.',
          realName: 'Alexandra Maria Rivera',
          tagline: 'Updated tagline',
          avatarFile: new Blob([updatedAvatarJpg], { type: 'image/jpeg' }),
          links: [
            { recordId: reloaded.links[0].recordId, title: 'GitHub Profile', url: 'https://github.com/alex' },
            { title: 'Portfolio', url: 'https://alex.example.test/work' },
          ],
          removedLinkIds: [reloaded.links[1].recordId!],
        },
        reloaded,
      );

      assert.equal(updated.recordId, created.recordId);
      assert.equal(updated.contextId, created.contextId);
      assert.equal(updated.data.displayName, 'Alex R.');
      assert.equal(updated.realName, 'Alexandra Maria Rivera');
      assert.equal(notified.length, 2);
      assert.equal(storedMemories[0].content, 'Real name: Alexandra Maria Rivera');

      const finalLoad = await profileService.load(ownerDid);
      assert.ok(finalLoad);
      assert.equal(finalLoad.data.displayName, 'Alex R.');
      assert.equal(finalLoad.data.tagline, 'Updated tagline');
      assert.equal(finalLoad.avatarFormat, 'image/jpeg');
      assert.deepEqual(new Uint8Array(await finalLoad.avatarBlob!.arrayBuffer()), updatedAvatarJpg);
      assert.deepEqual(
        finalLoad.links.map(item => ({ title: item.title, url: item.url })),
        [
          { title: 'GitHub Profile', url: 'https://github.com/alex' },
          { title: 'Portfolio', url: 'https://alex.example.test/work' },
        ],
      );

      // Load failures return null so onboarding never misfires.
      mocks[0].mock.mockImplementation(async () => {
        throw new Error('Store unavailable');
      });
      assert.equal(await profileService.load(ownerDid), null);
    } finally {
      unsubscribe();
      for (const m of mocks) m.mock.restore();
    }
  } finally {
    rpc.mock.restore();
    await harness.closeStorage();
    await rm(directory, { recursive: true, force: true });
  }
});

test('BrowserProfileService loads and saves wallet-created placeholder profiles bidirectionally through a delegated session', async () => {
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
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) =>
      ownerHarness.dwn.processMessage(request.targetDid, request.message, {
        dataStream: await toDataStream(request.data),
      }),
  );
  const rpcApply = mock.method(
    EnboxRpcClient.prototype,
    'applyReplicatedMessage',
    async (request: Parameters<EnboxRpcClient['applyReplicatedMessage']>[0]) =>
      ownerHarness.dwn.applyReplicatedMessage(
        request.targetDid,
        request.message as Parameters<typeof ownerHarness.dwn.applyReplicatedMessage>[1],
        {
          dataStream: await toDataStream(request.data),
          ...(request.ancestryOnly ? { ancestryOnly: true } : {}),
        },
      ),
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

    // Simulate Enbox Wallet auto-identity creation: placeholder name + unpublished generated avatar & hero.
    const ownerTyped = owner.using(ProfileModule);
    const createdRoot = await ownerTyped.records.set('profile', {
      data: { displayName: 'Mystic Ember' },
      published: true,
    });
    const avatarBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const heroBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 5, 6, 7, 8]);
    const createdAvatar = await ownerTyped.records.set('profile/avatar', {
      within: createdRoot.contextId,
      data: new Blob([avatarBytes], { type: 'image/png' }),
    });
    const createdHero = await ownerTyped.records.set('profile/hero', {
      within: createdRoot.contextId,
      data: new Blob([heroBytes], { type: 'image/png' }),
    });

    // Connect a separate browser delegate with Profile read+write access and register SDK sync.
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
    await delegateHarness.agent.sync.setIdentityOptions({
      did: ownerDid,
      options: {
        delegateDid: approval.delegateDid,
        modules: [ProfileDefinition.module],
      },
    });

    const delegateEnbox = new Enbox({
      agent: delegateHarness.agent,
      connectedDid: ownerDid,
      delegateDid: approval.delegateDid,
    });
    await delegateEnbox.modules.ensureReady({ application: appManifest });

    const profileService = new BrowserProfileService();
    const mocks = [
      mock.method(browserData, 'localAccess', async () => delegateEnbox),
      mock.method(browserData, 'access', async () => delegateEnbox),
      mock.method(browserData, 'memories', async () => []),
      mock.method(browserData, 'flushPending', async () => ({ remaining: 0 })),
    ];

    try {
      // Pull wallet-created placeholder profile into the delegate's synced local DWN and load once.
      await delegateHarness.agent.sync.sync('pull', { did: ownerDid });
      const loaded = await profileService.load(ownerDid);
      assert.ok(loaded);
      assert.equal(loaded.exists, true);
      assert.equal(loaded.data.displayName, 'Mystic Ember');
      assert.equal(loaded.isPlaceholderDisplayName, true);
      assert.ok(loaded.avatarBlob);
      assert.ok(loaded.heroBlob);
      assert.equal(loaded.isNewlyCreated, true);

      // Updating from Briand updates singletons in place via typed records.set() and pushes back to the wallet.
      const updatedAvatarBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
      const updatedHeroBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 4, 3, 2, 1]);
      const updated = await profileService.save(
        ownerDid,
        {
          displayName: 'Liran',
          tagline: 'Building on Enbox',
          avatarFile: new Blob([updatedAvatarBytes], { type: 'image/png' }),
          heroFile: new Blob([updatedHeroBytes], { type: 'image/png' }),
        },
        loaded,
      );
      assert.equal(updated.recordId, loaded.recordId);
      assert.equal(updated.avatarRecordId, createdAvatar.id);
      assert.equal(updated.heroRecordId, createdHero.id);
      assert.equal(updated.isNewlyCreated, false);
      assert.equal(updated.data.displayName, 'Liran');

      // Explicit push verifies delegated writes sync back to the owner's remote DWN.
      await delegateHarness.agent.sync.sync('push', { did: ownerDid });
      const ownerView = (
        await ownerTyped.records.query('profile', {
          materialize: { children: ['profile/avatar', 'profile/hero'] },
          pagination: { limit: 1 },
        })
      ).records[0];
      assert.ok(ownerView);
      assert.equal(ownerView.value.displayName, 'Liran');
      assert.deepEqual(new Uint8Array(await ownerView.children.avatar!.value.arrayBuffer()), updatedAvatarBytes);
      assert.deepEqual(new Uint8Array(await ownerView.children.hero!.value.arrayBuffer()), updatedHeroBytes);

      // A subsequent edit on the wallet side is visible after pull + one-shot load().
      await ownerTyped.records.set('profile', {
        data: { displayName: 'Liran Cohen', tagline: 'Edited in wallet' },
        published: true,
      });
      await delegateHarness.agent.sync.sync('pull', { did: ownerDid });
      const afterWalletEdit = await profileService.load(ownerDid);
      assert.ok(afterWalletEdit);
      assert.equal(afterWalletEdit.data.displayName, 'Liran Cohen');
      assert.equal(afterWalletEdit.data.tagline, 'Edited in wallet');
    } finally {
      for (const m of mocks) m.mock.restore();
    }
  } finally {
    rpcApply.mock.restore();
    rpc.mock.restore();
    await delegateHarness.closeStorage();
    await ownerHarness.closeStorage();
    await rm(delegateDir, { recursive: true, force: true });
    await rm(ownerDir, { recursive: true, force: true });
  }
});

async function withColdDelegateProfileFixture(
  run: (ctx: {
    ownerDid: string;
    ownerTyped: ReturnType<Enbox['using']>;
    delegateHarness: PlatformAgentTestHarness;
    delegateEnbox: Enbox;
    createdRoot: { id: string; contextId: string };
    existingLink: { id: string };
    profileService: BrowserProfileService;
  }) => Promise<void>,
) {
  const ownerDir = await mkdtemp(join(tmpdir(), 'enbox-profile-cold-owner-'));
  const delegateDir = await mkdtemp(join(tmpdir(), 'enbox-profile-cold-delegate-'));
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
    async (request: Parameters<EnboxRpcClient['sendDwnRequest']>[0]) =>
      ownerHarness.dwn.processMessage(request.targetDid, request.message, {
        dataStream: await toDataStream(request.data),
      }),
  );
  const rpcApply = mock.method(
    EnboxRpcClient.prototype,
    'applyReplicatedMessage',
    async (request: Parameters<EnboxRpcClient['applyReplicatedMessage']>[0]) =>
      ownerHarness.dwn.applyReplicatedMessage(
        request.targetDid,
        request.message as Parameters<typeof ownerHarness.dwn.applyReplicatedMessage>[1],
        {
          dataStream: await toDataStream(request.data),
          ...(request.ancestryOnly ? { ancestryOnly: true } : {}),
        },
      ),
  );

  try {
    await ownerHarness.createAgentDid({ publish: false });
    await delegateHarness.createAgentDid({ publish: false });
    const identity = await ownerHarness.createIdentity({
      name: 'Mystic Ember',
      publish: false,
      testDwnUrls: ['https://dwn.profile-cold.test'],
    });
    const ownerDid = identity.did.uri;
    const origDelegateResolve = delegateHarness.agent.did.resolve.bind(delegateHarness.agent.did);
    mock.method(delegateHarness.agent.did, 'resolve', async (didUri: string) =>
      didUri === ownerDid ? ownerHarness.agent.did.resolve(didUri) : origDelegateResolve(didUri),
    );
    const owner = new Enbox({ agent: ownerHarness.agent, connectedDid: ownerDid });
    const configured = await owner.dwn.modules.configure({ definition: ProfileDefinition });
    assert.equal(configured.status.code, 202);

    const ownerTyped = owner.using(ProfileModule);
    const createdRoot = await ownerTyped.records.set('profile', {
      data: { displayName: 'Mystic Ember' },
      published: true,
    });
    const existingLink = await ownerTyped.records.create('profile/link', {
      parentContextId: createdRoot.contextId,
      data: { title: 'Blog', url: 'https://example.org/', sortOrder: 0 },
      published: true,
    });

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
    await delegateHarness.agent.sync.setIdentityOptions({
      did: ownerDid,
      options: {
        delegateDid: approval.delegateDid,
        modules: [ProfileDefinition.module],
      },
    });

    const delegateEnbox = new Enbox({
      agent: delegateHarness.agent,
      connectedDid: ownerDid,
      delegateDid: approval.delegateDid,
    });
    await delegateEnbox.modules.ensureReady({ application: appManifest });

    const profileService = new BrowserProfileService();
    const mocks = [
      mock.method(browserData, 'localAccess', async () => delegateEnbox),
      mock.method(browserData, 'access', async () => delegateEnbox),
      mock.method(browserData, 'memories', async () => []),
      mock.method(browserData, 'flushPending', async () => ({ remaining: 0 })),
    ];
    try {
      await run({
        ownerDid,
        ownerTyped: ownerTyped as unknown as ReturnType<Enbox['using']>,
        delegateHarness,
        delegateEnbox,
        createdRoot: { id: createdRoot.id, contextId: createdRoot.contextId },
        existingLink: { id: existingLink.id },
        profileService,
      });
    } finally {
      for (const m of mocks) m.mock.restore();
    }
  } finally {
    rpcApply.mock.restore();
    rpc.mock.restore();
    await delegateHarness.closeStorage();
    await ownerHarness.closeStorage();
    await rm(delegateDir, { recursive: true, force: true });
    await rm(ownerDir, { recursive: true, force: true });
  }
}

test('BrowserProfileService pulls before saving a remotely loaded profile and retains singleton and link IDs', async () => {
  await withColdDelegateProfileFixture(
    async ({ ownerDid, ownerTyped, delegateHarness, createdRoot, existingLink, profileService }) => {
      const notified: UserProfile[] = [];
      const unsub = profileService.subscribe(ownerDid, profile => notified.push(profile));
      try {
        // Load via remote fallback WITHOUT any prior sync pull.
        const loaded = await profileService.load(ownerDid);
        assert.ok(loaded?.exists);
        assert.equal(loaded.recordId, createdRoot.id);
        assert.equal(loaded.links[0]?.recordId, existingLink.id);

        const saved = await profileService.save(ownerDid, { displayName: 'Test user', links: loaded.links }, loaded);
        assert.equal(saved.recordId, createdRoot.id);
        assert.equal(saved.links[0]?.recordId, existingLink.id);
        assert.equal(notified.length, 1);

        await delegateHarness.agent.sync.sync('push', { did: ownerDid });
        const roots = await (ownerTyped as any).records.query('profile', {
          materialize: true,
          pagination: { limit: 20 },
        });
        assert.equal(roots.records.length, 1);
        assert.equal(roots.records[0].record.id, createdRoot.id);
        assert.equal(roots.records[0].value.displayName, 'Test user');
      } finally {
        unsub();
      }
    },
  );
});

test('BrowserProfileService rejects with a retryable syncing error when local profile records remain unavailable after pull', async () => {
  await withColdDelegateProfileFixture(
    async ({ ownerDid, ownerTyped, delegateHarness, delegateEnbox, createdRoot, profileService }) => {
      const notified: UserProfile[] = [];
      const unsub = profileService.subscribe(ownerDid, profile => notified.push(profile));
      const pullFail = mock.method(delegateHarness.agent.sync, 'sync', async (direction: string) => {
        if (direction === 'pull') throw new Error('Simulated offline pull');
      });
      try {
        const loaded = await profileService.load(ownerDid);
        assert.ok(loaded?.exists);
        assert.equal(loaded.recordId, createdRoot.id);

        await assert.rejects(
          () => profileService.save(ownerDid, { displayName: 'Should not duplicate', links: loaded.links }, loaded),
          /still syncing/i,
        );
        assert.equal(notified.length, 0);

        const localRoots = await delegateEnbox
          .using(ProfileModule)
          .records.query('profile', { pagination: { limit: 10 } });
        assert.equal(localRoots.records.length, 0, 'Must never create a duplicate local singleton root');
        const ownerRoots = await (ownerTyped as any).records.query('profile', {
          materialize: true,
          pagination: { limit: 10 },
        });
        assert.equal(ownerRoots.records.length, 1);
        assert.equal(ownerRoots.records[0].value.displayName, 'Mystic Ember');
      } finally {
        pullFail.mock.restore();
        unsub();
      }
    },
  );
});
