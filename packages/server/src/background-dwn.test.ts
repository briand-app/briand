import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DwnInterface, DwnPermissionGrant, EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { defineModule } from '@enbox/api';
import { normalizeModuleRequests } from '@enbox/auth';
import { MAX_ATTACHMENT_BYTES } from '@briand/shared/attachments';
import {
  attachmentCodec,
  BriandProtocol,
  BRIAND_PROTOCOL_URI,
  MAX_SESSION_DELTA_BYTES,
} from '@briand/shared/briand-protocol';
import { canonicalJson } from '@briand/shared/record-schema';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { DelegatedDwnSessionPool } from './mcp/stores/index.js';
import { createDefaultLocalConnectorEntry } from './mcp/server/index.js';
import { WorkerMachineRuntime } from './worker-machine-runtime.js';
import {
  CANONICAL_STOCKS_PROTOCOL_URI,
  createBackgroundDwnHarness,
  createInProcessDwnRpc,
} from './test-support/background-dwn-harness.js';
import { BrowserDataClient } from '@briand/web/enbox-client';

test('nothing is asked of the DWN before a request: a lost permission is learned from the DWN refusing it', async () => {
  const f = await createBackgroundDwnHarness();
  // What the store asks for each time: false leaves the answer to the request's own reply, true asks first.
  const asked: boolean[] = [];
  let refuse: 'read' | 'write' | undefined,
    standing = true;
  const through = <T extends object>(target: T, swap: (key: PropertyKey, value: unknown) => unknown): T =>
    new Proxy(target, {
      get: (object, key) => {
        const value = Reflect.get(object, key);
        return swap(key, typeof value === 'function' ? value.bind(object) : value);
      },
    });
  const acquire = async (_op?: unknown, verify = false) => {
    asked.push(verify);
    const session = await f.acquire();
    if (verify) {
      if (!standing)
        throw Object.assign(new Error('Allow access to this module in your wallet.'), {
          status: 403,
          code: 'BACKGROUND_PERMISSION_REQUIRED',
        });
      return session;
    }
    if (!refuse) return session;
    // A session whose permission the DWN no longer accepts: it answers the request itself with a refusal.
    const refusing = refuse;
    refuse = undefined;
    const enbox = through(session.enbox, (key, value) => {
      if (key === 'dwn' && refusing === 'read')
        return through(value as object, (name, records) =>
          name === 'records'
            ? through(records as object, (method, original) =>
                method === 'query' ? async () => ({ status: { code: 401, detail: 'grant revoked' } }) : original,
              )
            : records,
        );
      if (key === 'agent' && refusing === 'write')
        return through(value as object, (name, permissions) =>
          name === 'permissions'
            ? through(permissions as object, (method, original) =>
                method === 'getPermissionForRequest'
                  ? async () => {
                      throw Object.assign(new Error('No grant.'), { name: 'PermissionGrantNotFoundError' });
                    }
                  : original,
              )
            : permissions,
        );
      return value;
    });
    return { ...session, enbox };
  };
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'refusal-outbox.sqlite'),
    acquire,
    resolveBundle: async () => f.stockBundle,
  });
  const query = { operation: 'query' as const, module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' };
  const write = (name: string) => ({
    operation: 'commit' as const,
    module: CANONICAL_STOCKS_PROTOCOL_URI,
    path: 'watchlist',
    operationId: `refusal:${name}`,
    data: { name },
  });
  const names = async () => (await store.execute(query)).records!.map(record => record.data.name).sort();
  try {
    // Reads, writes and the status check go straight to the request.
    assert.equal((await store.execute(write('ONE'))).committed, true);
    assert.deepEqual(await names(), ['ONE']);
    assert.equal((await store.execute({ operation: 'status' })).ready, true);
    assert.deepEqual(asked, [false, false, false]);
    // The one operation whose purpose is to ask, asks.
    asked.length = 0;
    assert.equal(
      (await store.execute({ operation: 'check-access', module: CANONICAL_STOCKS_PROTOCOL_URI, access: 'read' })).ready,
      true,
    );
    assert.deepEqual(asked, [true]);

    // The DWN refuses a read. Only now is it asked which session still stands, and the read is made again.
    asked.length = 0;
    refuse = 'read';
    assert.deepEqual(await names(), ['ONE']);
    assert.deepEqual(asked, [false, true]);
    // When no session stands, the DWN's refusal is what the caller is told, and the owner is asked for access.
    asked.length = 0;
    refuse = 'read';
    standing = false;
    await assert.rejects(
      store.execute(query),
      (error: Error & { code?: string }) =>
        error.code === 'BACKGROUND_PERMISSION_REQUIRED' && /expired or was revoked/.test(error.message),
    );
    assert.deepEqual(asked, [false, true]);

    // A write refused before anything was sent is made on the session that stands, like a read.
    asked.length = 0;
    refuse = 'write';
    standing = true;
    assert.equal((await store.execute(write('TWO'))).committed, true);
    assert.deepEqual(asked, [false, true]);
    assert.deepEqual(await names(), ['ONE', 'TWO']);
    // With no session standing, the write is refused and nothing is written.
    asked.length = 0;
    refuse = 'write';
    standing = false;
    await assert.rejects(
      store.execute(write('THREE')),
      (error: Error & { code?: string }) =>
        error.code === 'BACKGROUND_PERMISSION_REQUIRED' && /expired or was revoked/.test(error.message),
    );
    assert.deepEqual(asked, [false, true]);
    standing = true;
    assert.deepEqual(await names(), ['ONE', 'TWO'], 'nothing was written');
  } finally {
    store.close();
    await f.close();
  }
});

test('background writes use real encrypted DWN records and reconcile a lost acknowledgement after reopening the outbox', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => f.stockBundle,
  };
  let store = new BackgroundDwnStore(options);
  try {
    const op = {
      operation: 'commit' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'capture:message-1:watchlist',
      data: { name: 'EXAMPLE' },
    };
    f.loseNextWriteAcknowledgement();
    await assert.rejects(store.execute(op));
    store.close();
    store = new BackgroundDwnStore(options);
    const receipt = await store.execute(op);
    assert.equal(receipt.committed, true);
    assert.ok(receipt.recordId);
    assert.equal(receipt.recordId?.startsWith('dwn-auto-'), false);
    const repeat = await store.execute(op);
    assert.equal(repeat.recordId, receipt.recordId);
    const query = await store.execute({ operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' });
    assert.equal(query.records?.length, 1);
    assert.deepEqual(query.records?.[0].data, op.data);
    const remote = await f.ownerEnbox.dwn.records.read({ filter: { recordId: receipt.recordId } });
    assert.ok(remote.record?.encryption, 'Actual remote record must be encrypted');
    await assert.rejects(store.execute({ ...op, data: { name: 'CHANGED' } }), /different data/);
    await assert.rejects(
      store.execute({ ...op, operationId: 'bad-schema', data: { description: 'Missing required name' } }),
      /module schema/,
    );
    await assert.rejects(
      store.execute({
        ...op,
        operationId: 'stale-update',
        recordId: receipt.recordId,
        expectedDataCid: 'wrong-version',
      }),
      /latest version/,
    );
    const update = await store.execute({
      ...op,
      operationId: 'update:message-2',
      recordId: receipt.recordId,
      expectedDataCid: receipt.dataCid,
      data: { name: 'EXAMPLE', notes: 'Follow earnings' },
    });
    assert.equal(update.recordId, receipt.recordId);
    const updated = await store.execute({
      operation: 'query',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
    });
    assert.equal(updated.records?.length, 1);
    assert.equal(updated.records?.[0].data.notes, 'Follow earnings');
    const { enbox } = await f.acquire();
    const { grant } = await enbox.agent.permissions.getPermissionForRequest({
      connectedDid: f.owner.did.uri,
      delegateDid: enbox.delegateDid!,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      modulePath: 'watchlist',
      delegate: true,
      messageType: DwnInterface.RecordsWrite,
    });
    await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant, store: true });
    await assert.rejects(
      store.execute({ ...op, operationId: 'after-revocation', data: { name: 'REVOKED' } }),
      /revoked|expired|grant|permission/i,
    );
  } finally {
    store.close();
    await f.close();
  }
});

test('the approved browser delegate is sealed to the worker without another wallet approval', async () => {
  const f = await createBackgroundDwnHarness();
  const runtime = new WorkerMachineRuntime({
    ownerDid: f.owner.did.uri,
    machineId: 'one-approval-machine',
    dataDir: join(f.dir, 'one-approval-worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const { enbox } = await f.acquire();
  let walletCalls = 0;
  const auth = {
    session: { did: enbox.connectedDid, delegateDid: enbox.delegateDid, agent: enbox.agent },
    agent: enbox.agent,
    getConnectionStatus: async () => ({ state: 'active' }),
    connect: async () => {
      walletCalls++;
      throw new Error('Unexpected second approval');
    },
    refresh: async () => {
      walletCalls++;
      throw new Error('Unexpected second approval');
    },
  };
  const client = new BrowserDataClient({ createAuth: async () => auth as any });
  (client as any).enbox = enbox;
  (client as any).snapshot = {
    phase: 'connected',
    did: enbox.connectedDid,
    delegateDid: enbox.delegateDid,
    connection: 'active',
  };
  (client as any).initialized = Promise.resolve(client.getSnapshot());
  try {
    const key = (await runtime.getPublicKeys()).enclavePublicKeyJwk;
    const sealed = await client.sealWorkspaceSession(runtime.machineId, key, 1);
    assert.equal(walletCalls, 0);
    assert.equal(
      JSON.stringify(sealed).includes('privateKeys'),
      false,
      'Only ciphertext can be sent through the gateway.',
    );
    await runtime.storeDelegatedReadSession({ contextId: BACKGROUND_CONTEXT_ID, ...sealed });
    assert.equal((await runtime.executeBackgroundData({ operation: 'status' }, Date.now() + 30000)).ready, true);
    // The time spent validating the wallet session is reported apart from the operation, for the gateway's logs.
    const timing: { sessionMs?: number } = {};
    await runtime.executeBackgroundData({ operation: 'status' }, Date.now() + 30000, timing);
    assert.ok(Number.isFinite(timing.sessionMs) && timing.sessionMs! >= 0);
    assert.equal(
      (
        await runtime.executeBackgroundData(
          { operation: 'check-access', module: BRIAND_PROTOCOL_URI, access: 'read' },
          Date.now() + 30000,
        )
      ).ready,
      true,
    );
    await assert.rejects(
      runtime.executeBackgroundData(
        { operation: 'check-access', module: BRIAND_PROTOCOL_URI, access: 'delete' },
        Date.now() + 30000,
      ),
      /permission|access/i,
    );
    assert.equal(
      (
        await runtime.executeBackgroundData(
          {
            operation: 'commit',
            module: CANONICAL_STOCKS_PROTOCOL_URI,
            path: 'watchlist',
            operationId: 'single-approval-save',
            data: { name: 'ONE' },
          },
          Date.now() + 30000,
        )
      ).committed,
      true,
    );
    const saved = await runtime.executeBackgroundData(
      { operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' },
      Date.now() + 30000,
    );
    assert.deepEqual(
      saved.records?.map(record => record.data),
      [{ name: 'ONE' }],
      'The exported browser signer must also decrypt the encrypted records it writes.',
    );
    const legacyPayload = {
      ...f.sessionPayload,
      delegatePortableDid: {
        ...f.sessionPayload.delegatePortableDid,
        privateKeys: f.sessionPayload.delegatePortableDid.privateKeys?.filter(key => key.crv !== 'X25519'),
      },
    };
    const legacyEnvelope = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: runtime.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      sessionPayload: legacyPayload,
      machinePublicKeyJwk: key,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: f.allowedModules,
      envelope: legacyEnvelope,
    });
    assert.deepEqual(
      (
        await runtime.executeBackgroundData(
          { operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' },
          Date.now() + 30000,
        )
      ).records?.map(record => record.data),
      [{ name: 'ONE' }],
      'Already-enrolled signing-only exports recover without another approval.',
    );
    assert.equal(walletCalls, 0);
  } finally {
    await runtime.close();
    await f.close();
  }
});

test('a new browser connection keeps earlier module grants and stopping work clears every retained delegate', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    machineId: 'shared-briand-connection',
    dataDir: join(f.dir, 'shared-connection'),
    useBwrap: false as const,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  };
  let runtime = new WorkerMachineRuntime(options);
  try {
    const key = (await runtime.getPublicKeys()).enclavePublicKeyJwk;
    const old = f.sessionPayload;
    const first = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: options.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      sessionPayload: old,
      machinePublicKeyJwk: key,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      allowedProtocols: f.allowedModules,
      envelope: first,
    });
    await f.renew();
    const scopes = f.allowedModules.filter(uri => uri !== CANONICAL_STOCKS_PROTOCOL_URI);
    const next = {
      ...f.sessionPayload,
      scopeProtocols: scopes,
      delegateGrants: f.sessionPayload.delegateGrants.filter(message => {
        const grant = DwnPermissionGrant.parse(message);
        return !('module' in grant.scope) || grant.scope.module !== CANONICAL_STOCKS_PROTOCOL_URI;
      }),
    };
    const second = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: options.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      sessionPayload: next,
      machinePublicKeyJwk: key,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: scopes,
      envelope: second,
    });
    await runtime.close();
    runtime = new WorkerMachineRuntime(options);
    assert.ok(
      (await runtime.executeBackgroundData({ operation: 'status' }, Date.now() + 30000)).modules?.includes(
        CANONICAL_STOCKS_PROTOCOL_URI,
      ),
    );
    assert.equal(
      (
        await runtime.executeBackgroundData(
          {
            operation: 'commit',
            module: CANONICAL_STOCKS_PROTOCOL_URI,
            path: 'watchlist',
            operationId: 'preserved-approval',
            data: { name: 'KEPT' },
          },
          Date.now() + 30000,
        )
      ).committed,
      true,
    );
    const grant = old.delegateGrants
      .map(message => DwnPermissionGrant.parse(message))
      .find(
        grant =>
          grant.scope.interface === 'Records' &&
          grant.scope.method === 'Write' &&
          grant.scope.module === CANONICAL_STOCKS_PROTOCOL_URI,
      )!;
    await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant, store: true });
    await assert.rejects(
      runtime.executeBackgroundData(
        {
          operation: 'commit',
          module: CANONICAL_STOCKS_PROTOCOL_URI,
          path: 'watchlist',
          operationId: 'revoked-previous-approval',
          data: { name: 'BLOCKED' },
        },
        Date.now() + 30000,
      ),
      /permission|grant|access/i,
    );
    // Reads are not checked in advance at all: the owner's DWN itself refuses one whose permission was revoked.
    assert.ok(
      (
        await runtime.executeBackgroundData(
          { operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' },
          Date.now() + 30000,
        )
      ).records!.length >= 1,
    );
    for (const read of old.delegateGrants
      .map(message => DwnPermissionGrant.parse(message))
      .filter(
        grant =>
          grant.scope.interface === 'Records' &&
          ['Query', 'Read'].includes(grant.scope.method) &&
          grant.scope.module === CANONICAL_STOCKS_PROTOCOL_URI,
      )) {
      await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant: read, store: true });
    }
    await assert.rejects(
      runtime.executeBackgroundData(
        { operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' },
        Date.now() + 30000,
      ),
      // This wording is the store's report of the DWN's own refusal, not of a check made beforehand.
      (error: Error & { code?: string }) =>
        error.code === 'BACKGROUND_PERMISSION_REQUIRED' && /expired or was revoked/.test(error.message),
    );
    await runtime.evictDelegatedReadSession(BACKGROUND_CONTEXT_ID);
    await assert.rejects(
      runtime.executeBackgroundData({ operation: 'status' }, Date.now() + 30000),
      /revoked|connect|missing/i,
    );
  } finally {
    await runtime.close();
    await f.close();
  }
});

test('an account worker restores its sealed background delegate after restart without any worker slots or browser', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    machineId: 'background-machine',
    dataDir: join(f.dir, 'machine'),
    useBwrap: false as const,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  };
  let runtime = new WorkerMachineRuntime(options);
  try {
    const keys = await runtime.getPublicKeys();
    const envelope = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: options.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      sessionPayload: f.sessionPayload,
      machinePublicKeyJwk: keys.enclavePublicKeyJwk,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      allowedProtocols: f.allowedModules,
      envelope,
    });
    const resealed = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: options.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      sessionPayload: f.sessionPayload,
      machinePublicKeyJwk: keys.enclavePublicKeyJwk,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      allowedProtocols: f.allowedModules,
      envelope: resealed,
    });
    await runtime.close();
    runtime = new WorkerMachineRuntime(options);
    const result = await runtime.executeBackgroundData(
      {
        operation: 'commit',
        module: CANONICAL_STOCKS_PROTOCOL_URI,
        path: 'watchlist',
        operationId: 'after-worker-restart',
        data: { name: 'RESTART' },
      },
      Date.now() + 30_000,
    );
    assert.equal(result.committed, true);
    await runtime.evictDelegatedReadSession(BACKGROUND_CONTEXT_ID);
    await runtime.close();
    runtime = new WorkerMachineRuntime(options);
    await assert.rejects(
      runtime.storeDelegatedReadSession({
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 1,
        allowedProtocols: f.allowedModules,
        envelope,
      }),
      /revoked/,
    );
    await assert.rejects(
      runtime.executeBackgroundData(
        { operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' },
        Date.now() + 30_000,
      ),
      /missing or superseded|revoked or replaced/,
    );
  } finally {
    await runtime.close();
    await f.close();
  }
});

test('a prepared encrypted write can reconcile after explicit grant renewal, while forgotten work cannot replay', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'renewal-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => f.stockBundle,
  };
  let store = new BackgroundDwnStore(options);
  try {
    const operation = {
      operation: 'commit' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'prepared-before-renewal',
      sourceJobId: 'job-renewal',
      data: { name: 'RENEWED' },
    };
    f.loseNextWriteBeforeAdmission();
    await assert.rejects(store.execute(operation), /before remote admission/);
    const { enbox } = await f.acquire();
    const { grant } = await enbox.agent.permissions.getPermissionForRequest({
      connectedDid: f.owner.did.uri,
      delegateDid: enbox.delegateDid!,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      modulePath: 'watchlist',
      delegate: true,
      messageType: DwnInterface.RecordsWrite,
    });
    await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant, store: true });
    await assert.rejects(store.execute(operation), /revoked|expired|grant|permission/i);
    await f.renew();
    store.close();
    store = new BackgroundDwnStore(options);
    const committed = await store.execute(operation);
    assert.equal(committed.committed, true);
    assert.equal(
      (await store.execute({ operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' })).records
        ?.length,
      1,
    );
    store.forget([], ['job-renewal']);
    await assert.rejects(store.execute(operation), /forgotten/);
    await assert.rejects(store.execute({ ...operation, sourceJobId: 'different-job' }), /forgotten/);
  } finally {
    store.close();
    await f.close();
  }
});

test('write-attachment stores encrypted binary images compatible with AttachmentProtocol and idempotent outbox replay', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'attachment-write-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => f.stockBundle,
  };
  const store = new BackgroundDwnStore(options);
  const samplePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=',
    'base64',
  );
  try {
    const first = await store.execute({
      operation: 'write-attachment',
      operationId: 'bg-attach-1',
      filename: 'id-portrait.png',
      mimeType: 'image/png',
      data: samplePng.toString('base64'),
    });
    assert.equal(first.committed, true);
    assert.ok(first.recordId);
    assert.equal(first.attachmentRef?.filename, 'id-portrait.png');
    assert.equal(first.attachmentRef?.mimeType, 'image/png');
    assert.equal(first.attachmentRef?.size, samplePng.byteLength);

    // Replaying the same operationId returns the exact existing recordId.
    const replay = await store.execute({
      operation: 'write-attachment',
      operationId: 'bg-attach-1',
      filename: 'id-portrait.png',
      mimeType: 'image/png',
      data: samplePng.toString('base64'),
    });
    assert.equal(replay.recordId, first.recordId);

    // Non-image data is refused cleanly.
    await assert.rejects(
      store.execute({
        operation: 'write-attachment',
        operationId: 'bg-attach-bad',
        filename: 'evil.png',
        mimeType: 'image/png',
        data: Buffer.from('<script>alert(1)</script>').toString('base64'),
      }),
      /valid PNG, JPEG, WebP, or GIF/i,
    );

    // Worker attachment read matches byte-for-byte.
    const readBack = await store.execute({ operation: 'attachment', recordId: first.recordId! });
    assert.equal(readBack.attachment?.filename, 'id-portrait.png');
    assert.equal(readBack.attachment?.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(readBack.attachment!.data!, 'base64'), samplePng);

    // Owner's BriandProtocol client can also decrypt & read it directly (matching browserAttachments.read).
    const ownerRecord = await f.ownerEnbox
      .using(BriandProtocol)
      .records.read('attachment', { from: f.owner.did.uri, filter: { recordId: first.recordId! } });
    assert.ok(ownerRecord);
    const decoded = await ownerRecord.value();
    assert.equal(decoded.filename, 'id-portrait.png');
    assert.equal(decoded.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(await decoded.blob.arrayBuffer()), samplePng);

    // UTF-8 CSV & JSON attachments write cleanly, refuse active HTML/SVG/NUL bytes, and rawTextMaxBytes reads past 20k chars.
    const bigCsvLines = [
      'symbol,shares,price',
      ...Array.from({ length: 1400 }, (_, idx) => `SYM${String(idx).padStart(4, '0')},${idx + 1},123.45`),
    ];
    const bigCsv = bigCsvLines.join('\n') + '\n';
    assert.ok(bigCsv.length > 25_000);

    const writtenCsv = await store.execute({
      operation: 'write-attachment',
      operationId: 'bg-attach-csv-1',
      filename: 'holdings-export.csv',
      mimeType: 'text/csv',
      data: Buffer.from(bigCsv, 'utf8').toString('base64'),
    });
    assert.equal(writtenCsv.committed, true);
    assert.equal(writtenCsv.attachmentRef?.mimeType, 'text/csv');

    const defaultRead = await store.execute({ operation: 'attachment', recordId: writtenCsv.recordId! });
    assert.equal(defaultRead.attachment?.text?.length, 20_000, 'default chat read remains capped at 20,000 chars');

    const fullRead = await store.execute({
      operation: 'attachment',
      recordId: writtenCsv.recordId!,
      rawTextMaxBytes: 512 * 1024,
    });
    assert.equal(fullRead.attachment?.text, bigCsv, 'rawTextMaxBytes returns full UTF-8 CSV for run_code');

    for (const bad of [
      { filename: 'page.html', mimeType: 'text/html', data: '<h1>hi</h1>' },
      { filename: 'chart.svg', mimeType: 'image/svg+xml', data: '<svg></svg>' },
      { filename: 'nul.csv', mimeType: 'text/csv', data: 'a,b\x00c' },
    ]) {
      await assert.rejects(
        store.execute({
          operation: 'write-attachment',
          operationId: `bg-attach-reject-${bad.filename}`,
          filename: bad.filename,
          mimeType: bad.mimeType,
          data: Buffer.from(bad.data, 'utf8').toString('base64'),
        }),
        /PNG|UTF-8/i,
      );
    }
  } finally {
    store.close();
    await f.close();
  }
});

test('Step 5 (Topic 5): portable files/v1 write-file, promote-attachment-to-file, read-file, idempotent replay, and XSS MIME guardrails', async () => {
  const { FILES_PROTOCOL_URI, isSafeInlineImageMime, moduleUsesFileLinks } = await import(
    '@briand/shared/files-protocol'
  );
  const { findModule } = await import('@briand/shared/module-directory');
  const { internalWorkspaceBundle } = await import('@briand/shared/workspace-protocol');
  assert.equal(isSafeInlineImageMime('image/png'), true);
  assert.equal(isSafeInlineImageMime('image/jpeg'), true);
  assert.equal(isSafeInlineImageMime('image/webp'), true);
  assert.equal(isSafeInlineImageMime('image/gif'), true);
  assert.equal(isSafeInlineImageMime('image/svg+xml'), false);
  assert.equal(isSafeInlineImageMime('text/html'), false);
  assert.equal(isSafeInlineImageMime('application/pdf'), false);
  assert.equal(moduleUsesFileLinks(findModule('identity-documents')!.bundle), true);
  assert.equal(moduleUsesFileLinks(findModule('receipts')!.bundle), true);

  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const filesBundle = findModule(FILES_PROTOCOL_URI)!.bundle;
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'files-v1-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  try {
    await f.approveModule(filesBundle);
    const pdfBytes = Buffer.from('%PDF-1.4\n% portable receipt fixture\n', 'utf8');
    const written = await store.execute({
      operation: 'write-file',
      operationId: 'portable-pdf-1',
      name: 'receipt-2026.pdf',
      mediaType: 'application/pdf',
      data: pdfBytes.toString('base64'),
      description: 'Hardware store receipt.',
    });
    assert.equal(written.committed, true);
    assert.equal(written.fileRef?.moduleUri, FILES_PROTOCOL_URI);
    assert.equal(written.fileRef?.modulePath, 'file');
    assert.ok(written.fileRef?.recordId && written.fileRef?.contentRecordId);
    assert.equal(written.fileRef?.byteLength, pdfBytes.byteLength);

    // Idempotent replay with same operationId returns the exact same fileRef.
    const replay = await store.execute({
      operation: 'write-file',
      operationId: 'portable-pdf-1',
      name: 'receipt-2026.pdf',
      mediaType: 'application/pdf',
      data: pdfBytes.toString('base64'),
      description: 'Hardware store receipt.',
    });
    assert.equal(replay.fileRef?.recordId, written.fileRef?.recordId);
    assert.equal(replay.fileRef?.contentRecordId, written.fileRef?.contentRecordId);

    // O(1) exists check finds the portable file record cleanly!
    const existsRes = await store.execute({
      operation: 'exists',
      module: FILES_PROTOCOL_URI,
      recordId: written.fileRef!.recordId,
      path: 'file',
    });
    assert.equal(existsRes.exists, true);

    // Read-file returns decrypted metadata + exact byte-for-byte payload.
    const readBack = await store.execute({ operation: 'read-file', recordId: written.fileRef!.recordId });
    assert.equal(readBack.file?.name, 'receipt-2026.pdf');
    assert.equal(readBack.file?.mediaType, 'application/pdf');
    assert.deepEqual(Buffer.from(readBack.file!.data!, 'base64'), pdfBytes);

    // Promote an encrypted chat attachment directly to portable files/v1 inside the worker.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49,
      0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
      0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const att = await store.execute({
      operation: 'write-attachment',
      operationId: 'att-to-promote-1',
      filename: 'warranty-card.png',
      mimeType: 'image/png',
      data: pngBytes.toString('base64'),
    });
    const promoted = await store.execute({
      operation: 'promote-attachment-to-file',
      operationId: 'promote-att-1',
      attachmentRecordId: att.recordId!,
      description: 'Promoted warranty photo.',
    });
    assert.equal(promoted.fileRef?.moduleUri, FILES_PROTOCOL_URI);
    assert.equal(promoted.fileRef?.name, 'warranty-card.png');
    assert.equal(promoted.fileRef?.mediaType, 'image/png');
    const promotedRead = await store.execute({ operation: 'read-file', recordId: promoted.fileRef!.recordId });
    assert.deepEqual(Buffer.from(promotedRead.file!.data!, 'base64'), pngBytes);
  } finally {
    store.close();
    await f.close();
  }
});

test('Step 6 (Topic 6A): native @enbox/crdt/yjs1 Notebook read/create/append/replace interoperates cleanly with notesd CollabDoc', async () => {
  const { createYjs1Doc } = await import('@enbox/crdt/yjs1');
  const { NOTEBOOK_PROTOCOL_URI } = await import('@briand/shared/notebook-crdt');
  const { findModule } = await import('@briand/shared/module-directory');
  const { internalWorkspaceBundle } = await import('@briand/shared/workspace-protocol');

  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const notebookBundle = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'notebook-crdt-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  try {
    await f.approveModule(notebookBundle);
    // 1. Create a notebook and page JSON container.
    const nb = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook',
      operationId: 'nb-create-1',
      data: { name: 'Field Notes' },
    });
    const page = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook/page',
      parentContextId: nb.recordId!,
      operationId: 'nb-page-1',
      data: { title: 'Architecture Ideas' },
    });
    const pageContextId = `${nb.recordId!}/${page.recordId!}`;

    // 2. Briand writes initial Markdown via notebook-write (create).
    const w1 = await store.execute({
      operation: 'notebook-write',
      operationId: 'nb-delta-1',
      pageContextId,
      mode: 'create',
      text: '# Architecture\n\nInitial outline.',
    });
    assert.equal(w1.committed, true);
    assert.equal(w1.notebookPage?.text, '# Architecture\n\nInitial outline.');
    assert.equal(w1.notebookPage?.deltaCount, 1);

    // 3. Simulate a concurrent edit made by `notesd` using `@enbox/crdt/yjs1` CollabDoc directly!
    const notesdDoc = createYjs1Doc();
    const rawDeltas1 = await f.ownerEnbox.dwn.records.query({
      from: f.owner.did.uri,
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
    });
    assert.equal(rawDeltas1.records.length, 1);
    notesdDoc.applyDurable(new Uint8Array(await (await rawDeltas1.records[0].data.blob()).arrayBuffer()), {
      recordId: rawDeltas1.records[0].id,
    });
    assert.equal(notesdDoc.getText(), '# Architecture\n\nInitial outline.', 'notesd hydrates Briand delta verbatim');

    notesdDoc.insertText(notesdDoc.getText().length, '\n- Added from notesd');
    const notesdPlan = notesdDoc.planFlush({ canSnapshot: false });
    assert.notEqual(notesdPlan.kind, 'noop');
    if (notesdPlan.kind !== 'noop') {
      const createdFromNotesd = await f.ownerEnbox.dwn.records.write({
        from: f.owner.did.uri,
        data: new Blob([new Uint8Array(notesdPlan.delta)], { type: 'application/octet-stream' }),
        dataFormat: 'application/octet-stream',
        module: NOTEBOOK_PROTOCOL_URI,
        modulePath: 'notebook/page/delta',
        parentContextId: pageContextId,
      });
      assert.equal(createdFromNotesd.status.code, 202);
    }
    notesdDoc.destroy();

    // 4. Briand reads the merged CRDT state including notesd's edit, then appends another line!
    const readMerged = await store.execute({ operation: 'notebook-read', pageContextId });
    assert.equal(readMerged.notebookPage?.text, '# Architecture\n\nInitial outline.\n- Added from notesd');
    assert.equal(readMerged.notebookPage?.deltaCount, 2);

    const w2 = await store.execute({
      operation: 'notebook-write',
      operationId: 'nb-delta-2',
      pageContextId,
      mode: 'append',
      text: '- Appended by Briand',
    });
    assert.equal(
      w2.notebookPage?.text,
      '# Architecture\n\nInitial outline.\n- Added from notesd\n\n- Appended by Briand',
    );
    assert.equal(w2.notebookPage?.deltaCount, 3);

    // 5. Verify a fresh notesd CollabDoc hydrates all 3 deltas cleanly with zero corruption!
    const verifyDoc = createYjs1Doc();
    const rawDeltasFinal = await f.ownerEnbox.dwn.records.query({
      from: f.owner.did.uri,
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
    });
    assert.equal(rawDeltasFinal.records.length, 3);
    for (const rec of rawDeltasFinal.records) {
      verifyDoc.applyDurable(new Uint8Array(await (await rec.data.blob()).arrayBuffer()), { recordId: rec.id });
    }
    assert.equal(
      verifyDoc.getText(),
      '# Architecture\n\nInitial outline.\n- Added from notesd\n\n- Appended by Briand',
    );
    verifyDoc.destroy();
  } finally {
    store.close();
    await f.close();
  }
});

test('upgrade compatibility: wallets installed with main BriandProtocol definition pass write checks and write/read conversations and app versions without reconnecting', async () => {
  // Exact BriandProtocol.definition from main (d02fbf1), including retired appSuggestion path.
  const mainBriandDefinition = {
    module: BRIAND_PROTOCOL_URI,
    published: false,
    types: {
      conversation: {
        schema: 'https://briand.app/schemas/conversation/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      message: {
        schema: 'https://briand.app/schemas/message/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      memory: {
        schema: 'https://briand.app/schemas/memory/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      trace: {
        schema: 'https://briand.app/schemas/trace/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      feedback: {
        schema: 'https://briand.app/schemas/feedback/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      attachment: {
        schema: 'https://briand.app/schemas/attachment/v1',
        dataFormats: ['application/octet-stream'],
        encryptionRequired: true,
      },
      session: {
        schema: 'https://briand.app/schemas/session-anchor/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      delta: { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      catalog: {
        schema: 'https://briand.app/schemas/catalog/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      opReceipt: {
        schema: 'https://briand.app/schemas/op-receipt/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      purge: {
        schema: 'https://briand.app/schemas/purge/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      policy: {
        schema: 'https://briand.app/schemas/policy/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      review: {
        schema: 'https://briand.app/schemas/review/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      receipt: {
        schema: 'https://briand.app/schemas/receipt/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      app: { schema: 'https://briand.app/schemas/app/v1', dataFormats: ['application/json'], encryptionRequired: true },
      appVersion: {
        schema: 'https://briand.app/schemas/app-version/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      appSuggestion: {
        schema: 'https://briand.app/schemas/app-suggestion/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: {
      conversation: { $size: { max: 65_536 } },
      message: { $size: { max: 1_048_576 } },
      memory: { $size: { max: 65_536 } },
      trace: { $size: { max: 2_097_152 }, $tags: { $allowUndefinedTags: true } },
      feedback: { $size: { max: 65_536 }, $tags: { $allowUndefinedTags: true } },
      attachment: {
        $immutable: true,
        $size: { max: attachmentCodec.maxEncodedBytesFor(MAX_ATTACHMENT_BYTES) },
        $tags: { $allowUndefinedTags: false, uploadId: { type: 'string' as const, minLength: 16, maxLength: 128 } },
      },
      session: {
        $immutable: true,
        $size: { max: 8192 },
        $tags: {
          $requiredTags: ['conversationKey'],
          $allowUndefinedTags: false,
          conversationKey: { type: 'string' as const, minLength: 64, maxLength: 64 },
        },
        delta: { $immutable: true, $size: { max: MAX_SESSION_DELTA_BYTES } },
      },
      catalog: {
        $size: { max: 262_144 },
        $tags: { $requiredTags: ['key'], $allowUndefinedTags: false, key: { type: 'string' as const } },
      },
      opReceipt: {
        $size: { max: 65_536 },
        $tags: { $requiredTags: ['key'], $allowUndefinedTags: false, key: { type: 'string' as const } },
      },
      purge: {
        $size: { max: 65_536 },
        $tags: { $requiredTags: ['key'], $allowUndefinedTags: false, key: { type: 'string' as const } },
      },
      policy: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      review: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      receipt: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      app: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      appVersion: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      appSuggestion: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
    },
  };

  assert.equal(
    canonicalJson(BriandProtocol.definition),
    canonicalJson(mainBriandDefinition),
    'BriandProtocol.definition must remain byte-identical to main (d02fbf1)',
  );

  const runForInstalledDefinition = async (installedModule: ReturnType<typeof defineModule>) => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-protocol-upgrade-'));
    const harness = await PlatformAgentTestHarness.setup({
      agentClass: EnboxUserAgent,
      agentStores: 'memory',
      testDataLocation: dir,
    });
    await harness.createAgentDid({ publish: false });
    const endpoint = 'https://upgrade-check.storage.test/dwn';
    const rpc = createInProcessDwnRpc(harness);
    harness.agent.rpc = rpc;
    const owner = await harness.createIdentity({ name: 'Upgrade owner', publish: false, testDwnUrls: [endpoint] });
    const approval = await executeConnectApproval({
      agent: harness.agent,
      providerDid: owner.did.uri,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://briand.app',
      request: {
        appName: 'Briand upgrade check',
        permissionRequests: normalizeModuleRequests([
          { module: installedModule, permissions: ['read', 'write', 'delete'] as const },
        ]),
      },
    });
    const entry = await createDefaultLocalConnectorEntry({
      ownerDid: owner.did.uri,
      clientId: BACKGROUND_CONTEXT_ID,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
    });
    entry.entryId = BACKGROUND_CONTEXT_ID;
    const pool = new DelegatedDwnSessionPool({
      didResolver: harness.agent.did,
      rpcClient: rpc,
      backgroundWrites: true,
      additionalModules: [{ module: BriandProtocol, permissions: ['read', 'write', 'delete'] as const }],
    });
    const sessionPayload = {
      ownerDid: owner.did.uri,
      providerDid: owner.did.uri,
      delegatePortableDid: approval.delegatePortableDid!,
      delegateGrants: approval.delegateGrants!,
      sessionRevocations: approval.sessionRevocations ?? [],
      dwnEndpoints: [endpoint],
      scopeProtocols: [BRIAND_PROTOCOL_URI],
      createdAt: new Date().toISOString(),
    };
    const store = new BackgroundDwnStore({
      ownerDid: owner.did.uri,
      path: join(dir, 'upgrade-outbox.sqlite'),
      acquire: async () => {
        const handle = await pool.acquireHandle(entry, {
          ...sessionPayload,
          entryId: entry.entryId,
          clientId: entry.clientId,
          grantGeneration: 1,
          allowedProtocols: [BRIAND_PROTOCOL_URI],
          allowedMemoryScopes: entry.allowedMemoryScopes,
          sealedAt: new Date().toISOString(),
        });
        return { enbox: handle.enbox, allowedModules: [BRIAND_PROTOCOL_URI] };
      },
      resolveBundle: async uri => internalWorkspaceBundle(uri),
    });
    return {
      store,
      close: async () => {
        store.close();
        await pool.close();
        await harness.closeStorage();
        await rm(dir, { recursive: true, force: true });
      },
    };
  };

  // 1. Existing wallet installed from main passes write access check and writes/reads conversation + appVersion.
  const mainModule = defineModule({
    definition: mainBriandDefinition,
    codecs: BriandProtocol.codecs,
  });
  const upgraded = await runForInstalledDefinition(mainModule);
  try {
    const access = await upgraded.store.execute({
      operation: 'check-access',
      module: BRIAND_PROTOCOL_URI,
      access: 'write',
    });
    assert.equal(access.ready, true);

    const convWrite = await upgraded.store.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'conversation',
      operationId: 'upgrade-conv-1',
      data: { title: 'Post-upgrade chat', createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z' },
    });
    assert.equal(convWrite.committed, true);
    const convRead = await upgraded.store.execute({
      operation: 'read-record',
      module: BRIAND_PROTOCOL_URI,
      path: 'conversation',
      recordId: convWrite.recordId!,
    });
    assert.equal(convRead.record?.data.title, 'Post-upgrade chat');

    const versionWrite = await upgraded.store.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'appVersion',
      operationId: 'upgrade-app-ver-1',
      data: { appId: 'app-upgrade-check', versionId: `v-${'a'.repeat(40)}`, artifactDigest: 'digest-1' },
    });
    assert.equal(versionWrite.committed, true);
    const versionRead = await upgraded.store.execute({
      operation: 'read-record',
      module: BRIAND_PROTOCOL_URI,
      path: 'appVersion',
      recordId: versionWrite.recordId!,
    });
    assert.equal(versionRead.record?.data.appId, 'app-upgrade-check');
  } finally {
    await upgraded.close();
  }

  // 2. Exact-definition check is preserved: a genuinely mismatched wallet definition still throws BACKGROUND_MODULE_OUTDATED.
  const { appSuggestion: _omittedType, ...reducedTypes } = mainBriandDefinition.types;
  const { appSuggestion: _omittedStruct, ...reducedStructure } = mainBriandDefinition.structure;
  const { appSuggestion: _omittedCodec, ...reducedCodecs } = BriandProtocol.codecs;
  const mismatchedModule = defineModule({
    definition: { ...mainBriandDefinition, types: reducedTypes, structure: reducedStructure },
    codecs: reducedCodecs,
  });
  const mismatched = await runForInstalledDefinition(mismatchedModule);
  try {
    await assert.rejects(
      mismatched.store.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'mismatch-conv-1',
        data: { title: 'Should fail' },
      }),
      (err: Error & { code?: string }) => err.code === 'BACKGROUND_MODULE_OUTDATED',
    );
  } finally {
    await mismatched.close();
  }
});
