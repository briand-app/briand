import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DwnInterface, EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { defineApplicationManifest, Enbox, getApplicationModuleRequests } from '@enbox/api';
import { normalizeModuleRequests } from '@enbox/auth';
import { Convert } from '@enbox/common';
import type {
  DidRpcRequest,
  DidRpcResponse,
  DwnReplicationApplyRequest,
  DwnRpcRequest,
  DwnRpcResponse,
  EnboxRpc,
  ServerInfo,
} from '@enbox/dwn-clients';
import { DataStream, type GenericMessage, type ReplicationApplyResult } from '@enbox/dwn-sdk-js';
import { findModule } from '@briand/shared/module-directory';
import { typedProtocol } from './protocols.js';

const REMOTE_DWN_URL = 'https://owner-dwn.microapp-sync.test/dwn';

async function toDataStream(data: unknown): Promise<ReadableStream<Uint8Array> | undefined> {
  if (data === undefined || data === null) return undefined;
  if (data instanceof Uint8Array) return DataStream.fromBytes(data);
  if (data instanceof ArrayBuffer) return DataStream.fromBytes(new Uint8Array(data));
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return DataStream.fromBytes(new Uint8Array(await data.arrayBuffer()));
  }
  if (typeof data === 'string') return DataStream.fromBytes(new TextEncoder().encode(data));
  if (typeof (data as ReadableStream<Uint8Array>).getReader === 'function') {
    const bytes = await DataStream.toBytes(data as ReadableStream<Uint8Array>);
    return DataStream.fromBytes(bytes);
  }
  throw new Error(`Unsupported DWN RPC data payload: ${typeof data}`);
}

function normalizeRawDwnMessage(message: unknown): GenericMessage {
  if (
    message &&
    typeof message === 'object' &&
    typeof (message as { toJSON?: unknown }).toJSON === 'function'
  ) {
    const serialized = (message as { toJSON: () => unknown }).toJSON();
    return (typeof serialized === 'string' ? JSON.parse(serialized) : serialized) as GenericMessage;
  }
  return structuredClone(message) as GenericMessage;
}

function createInProcessDwnRpc(remoteHarness: PlatformAgentTestHarness): EnboxRpc {
  return {
    get transportProtocols() {
      return ['http:', 'https:'];
    },
    async sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse> {
      const rawMessage = normalizeRawDwnMessage(request.message);
      const dataStream = await toDataStream(request.data);
      const reply = await remoteHarness.dwn.processMessage(
        request.targetDid,
        rawMessage,
        dataStream ? { dataStream } : undefined,
      );
      return reply as DwnRpcResponse;
    },
    async applyReplicatedMessage(request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult> {
      const rawMessage = normalizeRawDwnMessage(request.message);
      const dataStream = await toDataStream(request.data);
      return remoteHarness.dwn.applyReplicatedMessage(request.targetDid, rawMessage, {
        ...(dataStream ? { dataStream } : {}),
        ...(request.ancestryOnly ? { ancestryOnly: true } : {}),
      });
    },
    async sendDidRequest(_request: DidRpcRequest): Promise<DidRpcResponse> {
      return { ok: false, status: { code: 501, message: 'Not implemented in test harness' } };
    },
    async getServerInfo(dwnUrl: string): Promise<ServerInfo> {
      return {
        maxFileSize: 10 * 1024 * 1024,
        registrationRequirements: [],
        server: 'in-process-test-dwn',
        sdkVersion: '0.4.32',
        url: dwnUrl,
        version: '0.4.32',
        webSocketSupport: false,
      };
    },
    async close(): Promise<void> {},
  };
}

async function withEventsSyncHarness(
  fn: (ctx: {
    app: PlatformAgentTestHarness;
    remote: PlatformAgentTestHarness;
    ownerDid: string;
    eventsUri: string;
    typedEvents: ReturnType<typeof typedProtocol>;
    appEnbox: Enbox;
    ownerEnbox: Enbox;
  }) => Promise<void>,
) {
  const remoteDir = await mkdtemp(join(tmpdir(), 'enbox-microapp-remote-'));
  const appDir = await mkdtemp(join(tmpdir(), 'enbox-microapp-local-'));

  const remote = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: remoteDir,
  });
  const app = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: appDir,
  });

  try {
    await remote.createAgentDid({ publish: false });
    await app.createAgentDid({ publish: false });

    const remoteRpc = createInProcessDwnRpc(remote);
    remote.agent.rpc = remoteRpc;
    app.agent.rpc = remoteRpc;

    const owner = await remote.createIdentity({
      name: 'Events Owner',
      publish: false,
      testDwnUrls: [REMOTE_DWN_URL],
    });

    await app.agent.did.pinResolution(owner.did.uri, {
      didDocument: owner.did.document,
      didResolutionMetadata: {},
      didDocumentMetadata: owner.did.metadata,
    });

    const eventsEntry = findModule('events');
    assert.ok(eventsEntry, 'Expected canonical events module in directory.');
    const typedEvents = typedProtocol(eventsEntry.bundle);
    const eventsUri = eventsEntry.bundle.definition.module;

    const manifest = defineApplicationManifest({
      modules: [{ module: typedEvents, permissions: ['read', 'write'] }],
    });
    const approval = await executeConnectApproval({
      agent: remote.agent,
      providerDid: owner.did.uri,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://briand-apps.pages.dev',
      request: {
        appName: 'Events Planner',
        permissionRequests: normalizeModuleRequests(getApplicationModuleRequests(manifest)),
      },
    });

    const delegatePortableDid = approval.delegatePortableDid!;
    const delegateDid = delegatePortableDid.uri;
    const delegateGrants = approval.delegateGrants ?? [];
    assert.ok(delegateGrants.length > 0);

    await app.agent.identity.import({
      portableIdentity: {
        portableDid: delegatePortableDid,
        metadata: {
          connectedDid: owner.did.uri,
          name: 'Events App Delegate',
          uri: delegateDid,
          tenant: app.agent.agentDid.uri,
        },
      },
    });
    for (const grantMessage of delegateGrants) {
      const { encodedData, ...rawMessage } = grantMessage as { encodedData: string; [key: string]: unknown };
      const grantBytes = new Uint8Array(Convert.base64Url(encodedData).toUint8Array());
      const delegateReply = await app.agent.processDwnRequest({
        store: true,
        author: delegateDid,
        target: delegateDid,
        messageType: DwnInterface.RecordsWrite,
        signAsOwner: true,
        rawMessage: rawMessage as any,
        dataStream: new Blob([grantBytes]),
      });
      assert.ok([202, 409].includes(delegateReply.reply.status.code));
      const connectedReply = await app.agent.dwn.processRawMessage(owner.did.uri, rawMessage as any, {
        dataStream: DataStream.fromBytes(grantBytes),
      });
      assert.ok([202, 409].includes(connectedReply.status.code));
    }
    await app.agent.permissions.clear();
    await app.agent.sync.setIdentityOptions({
      did: owner.did.uri,
      options: { delegateDid, modules: [eventsUri] },
    });

    await app.agent.sync.sync('pull', { did: owner.did.uri });

    const appEnbox = new Enbox({
      agent: app.agent,
      connectedDid: owner.did.uri,
      delegateDid,
    });
    const ownerEnbox = new Enbox({
      agent: remote.agent,
      connectedDid: owner.did.uri,
    });

    await fn({
      app,
      remote,
      ownerDid: owner.did.uri,
      eventsUri,
      typedEvents,
      appEnbox,
      ownerEnbox,
    });
  } finally {
    await app.clearStorage().catch(() => {});
    await app.closeStorage().catch(() => {});
    await remote.clearStorage().catch(() => {});
    await remote.closeStorage().catch(() => {});
    await rm(appDir, { recursive: true, force: true });
    await rm(remoteDir, { recursive: true, force: true });
  }
}

test('events micro-dapp local writes avoid ModuleAuthorizationEncryptionRoleAudienceMissing and replicate cleanly', async () => {
  await withEventsSyncHarness(async ({ app, ownerDid, eventsUri, typedEvents, appEnbox, ownerEnbox }) => {
    // 1. Reproduce the regression: sending directly to the remote DWN with `from:`
    //    writes $encryptionControl/audience only to the local DWN and fails remotely.
    await assert.rejects(
      () => appEnbox.using(typedEvents).records.create('event', {
        from: ownerDid,
        data: {
          title: 'Direct Remote Event',
          startsAt: '2026-11-24T09:00:00Z',
          endsAt: '2026-11-24T10:00:00Z',
          timeZone: 'UTC',
          state: 'planned',
        },
      }),
      /ModuleAuthorizationEncryptionRoleAudienceMissing/,
    );

    // 2. Fixed local create (without `from:`) succeeds against the local DWN.
    const created = await appEnbox.using(typedEvents).records.create('event', {
      data: {
        title: 'Product Sync',
        startsAt: '2026-11-24T10:00:00Z',
        endsAt: '2026-11-24T11:00:00Z',
        timeZone: 'UTC',
        state: 'confirmed',
      },
    });
    assert.ok(created.id);

    // 3. Local query (without `from:`) reads and decrypts the new event immediately.
    const localAfterCreate = await appEnbox.dwn.records.query({
      filter: { module: eventsUri, modulePath: 'event' },
    });
    assert.equal(localAfterCreate.status.code, 200);
    assert.equal(localAfterCreate.records.length, 1);
    assert.equal((await localAfterCreate.records[0].data.json() as any).title, 'Product Sync');

    // 4. Local update matching host.ts read + raw write (without `from:`) succeeds.
    const localRead = await appEnbox.dwn.records.read({
      filter: { module: eventsUri, modulePath: 'event', recordId: created.id },
    });
    assert.equal(localRead.status.code, 200);
    assert.ok(localRead.record);
    const raw = localRead.record.rawMessage;
    assert.equal(raw.descriptor.method, 'Write');
    const updatedWrite = await appEnbox.dwn.records.write({
      recordId: localRead.record.id,
      module: eventsUri,
      modulePath: 'event',
      schema: raw.descriptor.schema,
      dataFormat: raw.descriptor.dataFormat,
      dateCreated: localRead.record.dateCreated,
      recipient: localRead.record.recipient,
      published: raw.descriptor.published,
      datePublished: raw.descriptor.datePublished,
      tags: localRead.record.tags,
      data: new Blob([JSON.stringify({
        title: 'Product Sync (Rescheduled)',
        startsAt: '2026-11-24T11:00:00Z',
        endsAt: '2026-11-24T12:00:00Z',
        timeZone: 'UTC',
        state: 'confirmed',
      })], { type: 'application/json' }),
    });
    assert.ok(updatedWrite.status.code >= 200 && updatedWrite.status.code < 300);

    // 5. Push sync orders $encryptionControl/audience before the encrypted event
    //    records and replicates cleanly to the owner's remote DWN.
    await app.agent.sync.sync('push', { did: ownerDid });

    const remoteAfterPush = await ownerEnbox.dwn.records.query({
      filter: { module: eventsUri, modulePath: 'event' },
    });
    assert.equal(remoteAfterPush.status.code, 200);
    assert.equal(remoteAfterPush.records.length, 1);
    assert.equal(
      (await remoteAfterPush.records[0].data.json() as any).title,
      'Product Sync (Rescheduled)',
    );

    // 6. Owner writes an event remotely -> pull sync makes it visible locally.
    await ownerEnbox.using(typedEvents).records.create('event', {
      data: {
        title: 'Remote Owner Event',
        startsAt: '2026-11-25T15:00:00Z',
        endsAt: '2026-11-25T16:00:00Z',
        timeZone: 'UTC',
        state: 'planned',
      },
    });
    await app.agent.sync.sync('pull', { did: ownerDid });

    const localAfterPull = await appEnbox.dwn.records.query({
      filter: { module: eventsUri, modulePath: 'event' },
    });
    assert.equal(localAfterPull.status.code, 200);
    const localTitles = (await Promise.all(
      localAfterPull.records.map(async record => (await record.data.json() as any).title),
    )).sort();
    assert.deepEqual(localTitles, ['Product Sync (Rescheduled)', 'Remote Owner Event']);
  });
});

test('events micro-dapp batched parentId queries handle >50 parents cleanly without cross-parent leakage', async () => {
  await withEventsSyncHarness(async ({ eventsUri, typedEvents, appEnbox }) => {
    const events: Array<{ id: string; contextId: string }> = [];
    for (let i = 0; i < 66; i++) {
      const created = await appEnbox.using(typedEvents).records.create('event', {
        data: {
          title: `Event ${i}`,
          startsAt: '2026-11-24T10:00:00Z',
          endsAt: '2026-11-24T11:00:00Z',
          timeZone: 'UTC',
          state: 'confirmed',
        },
      });
      events.push({ id: created.id, contextId: created.contextId! });
    }

    await appEnbox.using(typedEvents).records.create('event/response', {
      parentContextId: events[0].contextId,
      data: { response: 'accepted', respondedAt: '2026-11-24T09:00:00Z', comment: 'chunk1' },
    });
    await appEnbox.using(typedEvents).records.create('event/response', {
      parentContextId: events[54].contextId,
      data: { response: 'tentative', respondedAt: '2026-11-24T09:05:00Z', comment: 'chunk2' },
    });
    await appEnbox.using(typedEvents).records.create('event/response', {
      parentContextId: events[65].contextId,
      data: { response: 'declined', respondedAt: '2026-11-24T09:10:00Z', comment: 'excluded' },
    });
    await appEnbox.using(typedEvents).records.create('event/exception', {
      parentContextId: events[54].contextId,
      data: { cancelled: true },
    });
    await appEnbox.using(typedEvents).records.create('event/exception', {
      parentContextId: events[65].contextId,
      data: { cancelled: false, location: 'Excluded Room' },
    });

    const first65 = events.slice(0, 65).map(item => item.id);
    const allowedSet = new Set(events.slice(0, 65).map(item => item.contextId));

    const queryChunked = async (modulePath: string) => {
      const rows: any[] = [];
      for (let i = 0; i < first65.length; i += 50) {
        const chunk = first65.slice(i, i + 50);
        const page = await appEnbox.dwn.records.query({
          filter: { module: eventsUri, modulePath, parentId: chunk },
          pagination: { limit: 100 },
        });
        assert.equal(page.status.code, 200);
        for (const record of page.records) {
          const parentContext = record.contextId?.split('/').slice(0, -1).join('/');
          if (parentContext && allowedSet.has(parentContext)) rows.push(await record.data.json());
        }
      }
      return rows;
    };

    const responses = await queryChunked('event/response');
    assert.deepEqual(
      responses.map(row => row.comment).sort(),
      ['chunk1', 'chunk2'],
    );
    const exceptions = await queryChunked('event/exception');
    assert.equal(exceptions.length, 1);
    assert.equal(exceptions[0].cancelled, true);
  });
});

test('microapp host template uses local synced DWN for records and listens to real sync events', async () => {
  const { MICROAPP_TEMPLATE_URL } = await import('@briand/microapp-runtime');
  const hostSource = readFileSync(new URL('src/host.ts', MICROAPP_TEMPLATE_URL), 'utf8');
  const bridgeSource = readFileSync(new URL('src/bridge.ts', MICROAPP_TEMPLATE_URL), 'utf8');

  assert.doesNotMatch(
    hostSource,
    /(?:records\.(?:query|read|create|write)|\.dwn\.records\.\w+)\s*\([^)]*\bfrom\s*:/s,
    'microapp host must not bypass the synced local DWN with `from:` on record operations',
  );
  assert.doesNotMatch(hostSource, /\breconcile:completed\b/);
  for (const eventType of [
    'delivery:applied',
    'pull:currentness-change',
    'checkpoint:pull-advance',
    'link:status-change',
  ]) {
    assert.match(hostSource, new RegExp(eventType.replace(':', '\\:')));
  }
  assert.match(hostSource, /isGrantRevoked\([^)]*remote:\s*true/);
  assert.match(hostSource, /\blistRpcCount\b/);
  assert.match(hostSource, /\bparentContextIds\b/);
  assert.match(hostSource, /\bPARENT_BATCH_SIZE\b/);
  assert.match(hostSource, /parentId:\s*chunk/);
  assert.match(bridgeSource, /\bparentContextIds\b/);
  assert.match(bridgeSource, /if \(silent && previous\.key === active && previous\.loaded/);
});
