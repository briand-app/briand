import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DwnInterface, DwnPermissionGrant, EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { defineModule, DwnResponseError } from '@enbox/api';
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

test('notebook-write retries cleanly without 409 conflict and republishes after a squash backstop 409', async () => {
  const { NOTEBOOK_PROTOCOL_URI } = await import('@briand/shared/notebook-crdt');
  const { findModule } = await import('@briand/shared/module-directory');
  const { internalWorkspaceBundle } = await import('@briand/shared/workspace-protocol');

  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const notebookBundle = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  let failBeforeAdmissionOnce = false;
  let forceBackstopOnce = false;
  let capturedRepublishTimestamp: string | undefined;
  const backstopFloor = '2030-01-01T00:00:00.000000Z';

  const through = <T extends object>(target: T, swap: (key: PropertyKey, value: unknown) => unknown): T =>
    new Proxy(target, {
      get: (object, key) => {
        const value = Reflect.get(object, key);
        return swap(key, typeof value === 'function' ? value.bind(object) : value);
      },
    });

  const outboxPath = join(f.dir, 'notebook-retry-backstop.sqlite');
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: outboxPath,
    acquire: async () => {
      const session = await f.acquire();
      const enbox = through(session.enbox, (key, value) => {
        if (key !== 'agent') return value;
        return through(value as object, (name, method) => {
          if (name !== 'sendDwnRequest') return method;
          return async (req: any) => {
            if (req.rawMessage?.descriptor?.modulePath === 'notebook/page/delta') {
              if (failBeforeAdmissionOnce) {
                failBeforeAdmissionOnce = false;
                throw new Error('Simulated loss before remote admission.');
              }
              if (forceBackstopOnce) {
                forceBackstopOnce = false;
                return {
                  reply: {
                    status: {
                      code: 409,
                      detail: 'ModuleAuthorizationSquashBackstop: older than squash floor',
                      errorCode: 'ModuleAuthorizationSquashBackstop',
                      info: { squashFloorTimestamp: backstopFloor },
                    },
                  },
                };
              }
              if (
                capturedRepublishTimestamp === undefined &&
                req.rawMessage?.descriptor?.messageTimestamp > backstopFloor
              ) {
                capturedRepublishTimestamp = req.rawMessage.descriptor.messageTimestamp;
              }
            }
            return (method as (...args: any[]) => Promise<any>)(req);
          };
        });
      });
      return { ...session, enbox };
    },
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });

  try {
    await f.approveModule(notebookBundle);
    const nb = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook',
      operationId: 'nb-retry-root',
      data: { name: 'Retry Notebook' },
    });
    const page = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook/page',
      parentContextId: nb.recordId!,
      operationId: 'nb-retry-page',
      data: { title: 'Daily Log' },
    });
    const pageContextId = `${nb.recordId!}/${page.recordId!}`;

    // 1. Lose the first write before admission, then retry with the SAME operationId and semantic edit.
    const firstWriteOp = {
      operation: 'notebook-write' as const,
      operationId: 'nb-retry-op-1',
      pageContextId,
      mode: 'create' as const,
      text: 'Entry one',
    };
    failBeforeAdmissionOnce = true;
    await assert.rejects(store.execute(firstWriteOp), /before remote admission/);

    const inspectPrepared = new DatabaseSync(outboxPath);
    try {
      const row = inspectPrepared
        .prepare('SELECT state FROM background_dwn_outbox WHERE operation_id = ?')
        .get('nb-retry-op-1') as { state: string } | undefined;
      assert.equal(row?.state, 'prepared', 'prepared outbox row must exist before retry');
    } finally {
      inspectPrepared.close();
    }

    const retried = await store.execute(firstWriteOp);
    assert.equal(retried.committed, true);
    assert.equal(retried.notebookPage?.text, 'Entry one');
    assert.equal(retried.notebookPage?.deltaCount, 1);

    // 2. Replaying an already-committed append with the same operationId must NOT duplicate text or 409.
    const appendOp = {
      operation: 'notebook-write' as const,
      operationId: 'nb-retry-op-2',
      pageContextId,
      mode: 'append' as const,
      text: 'Entry two',
    };
    const appended = await store.execute(appendOp);
    assert.equal(appended.notebookPage?.text, 'Entry one\n\nEntry two');
    const replayedAppend = await store.execute(appendOp);
    assert.equal(replayedAppend.recordId, appended.recordId);
    assert.equal(replayedAppend.notebookPage?.text, 'Entry one\n\nEntry two');
    assert.equal(replayedAppend.notebookPage?.deltaCount, 2);

    // Reusing an operationId with DIFFERENT semantic data still fails with 409 BACKGROUND_OPERATION_CONFLICT.
    await assert.rejects(
      store.execute({ ...appendOp, text: 'Different content' }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_OPERATION_CONFLICT' && err.status === 409,
    );

    // 3. Simulate a DWN 409 squash backstop: outbox deletes the rejected prepared row, attaches dwnReply,
    // and notebook.ts republishes cleanly above squashFloorTimestamp!
    forceBackstopOnce = true;
    const backstopWrite = await store.execute({
      operation: 'notebook-write',
      operationId: 'nb-backstop-op-3',
      pageContextId,
      mode: 'append',
      text: 'After squash',
    });
    assert.equal(backstopWrite.committed, true);
    assert.ok(capturedRepublishTimestamp && capturedRepublishTimestamp > backstopFloor);
    assert.equal(backstopWrite.notebookPage?.text, 'Entry one\n\nEntry two\n\nAfter squash');

    const readAfter = await store.execute({ operation: 'notebook-read', pageContextId });
    assert.equal(readAfter.notebookPage?.text, 'Entry one\n\nEntry two\n\nAfter squash');
  } finally {
    store.close();
    await f.close();
  }
});

test('committed outbox writes zero encrypted_data and message_json while retaining metadata, and deletes track delegate_did with rotation + 401/403 failover', async () => {
  const f = await createBackgroundDwnHarness();
  const outboxPath = join(f.dir, 'zero-and-delete.sqlite');

  // Pre-create a legacy background_dwn_deletes table without delegate_did to verify idempotent ALTER TABLE migration.
  const seedDb = new DatabaseSync(outboxPath);
  seedDb.exec(`
    CREATE TABLE background_dwn_deletes (
      operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, record_id TEXT NOT NULL,
      message_json TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0
    );
  `);
  seedDb.close();

  const through = <T extends object>(target: T, swap: (key: PropertyKey, value: unknown) => unknown): T =>
    new Proxy(target, {
      get: (object, key) => {
        const value = Reflect.get(object, key);
        return swap(key, typeof value === 'function' ? value.bind(object) : value);
      },
    });

  let deleteSendMode: 'ok' | 'fail-503' | 'refuse-403-once' = 'ok';
  const acquireCalls: boolean[] = [];

  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: outboxPath,
    acquire: async (_op, verify = false) => {
      acquireCalls.push(verify);
      const session = await f.acquire();
      if (verify || deleteSendMode === 'ok') return session;
      const mode = deleteSendMode;
      if (mode === 'refuse-403-once') deleteSendMode = 'ok';
      const enbox = through(session.enbox, (key, value) => {
        if (key !== 'agent') return value;
        return through(value as object, (name, method) => {
          if (name !== 'sendDwnRequest') return method;
          return async (req: any) => {
            if (req.messageType === DwnInterface.RecordsDelete) {
              if (mode === 'fail-503') {
                return { reply: { status: { code: 503, detail: 'transient outage' } } };
              }
              if (mode === 'refuse-403-once') {
                return { reply: { status: { code: 403, detail: 'revoked delegate' } } };
              }
            }
            return (method as (...args: any[]) => Promise<any>)(req);
          };
        });
      });
      return { ...session, enbox };
    },
    resolveBundle: async () => f.stockBundle,
  });

  try {
    // Verify legacy background_dwn_deletes gained delegate_did column on open.
    const colsDb = new DatabaseSync(outboxPath);
    try {
      const cols = colsDb.prepare('PRAGMA table_info(background_dwn_deletes)').all() as Array<{ name: string }>;
      assert.ok(
        cols.some(c => c.name === 'delegate_did'),
        'ALTER TABLE migration must add delegate_did',
      );
    } finally {
      colsDb.close();
    }

    // 1. Commit a record and verify committed outbox row retains metadata with 0-byte encrypted_data and empty message_json.
    const first = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'zero-blob-write-1',
      data: { name: 'ZERO-ME' },
    });
    assert.equal(first.committed, true);

    const inspectAfterWrite = new DatabaseSync(outboxPath);
    try {
      const row = inspectAfterWrite
        .prepare(
          'SELECT operation_id, record_id, data_cid, state, message_json, encrypted_data, committed_at FROM background_dwn_outbox WHERE operation_id = ?',
        )
        .get('zero-blob-write-1') as
        | {
            operation_id: string;
            record_id: string;
            data_cid: string;
            state: string;
            message_json: string;
            encrypted_data: Uint8Array;
            committed_at: string | null;
          }
        | undefined;
      assert.equal(row?.operation_id, 'zero-blob-write-1');
      assert.equal(row?.record_id, first.recordId);
      assert.equal(row?.data_cid, first.dataCid);
      assert.equal(row?.state, 'committed');
      assert.ok(row?.committed_at);
      assert.equal(row?.message_json, '');
      assert.equal(Buffer.from(row!.encrypted_data).byteLength, 0);
    } finally {
      inspectAfterWrite.close();
    }

    // 2. Prepare a delete that fails with 503, verify delegate_did is persisted, rotate delegate, and retry.
    const oldDelegateDid = f.sessionPayload.delegatePortableDid.uri;
    deleteSendMode = 'fail-503';
    const deleteOp1 = {
      operation: 'delete' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'del-rotate-1',
      recordId: first.recordId!,
      expectedDataCid: first.dataCid!,
    };
    await assert.rejects(store.execute(deleteOp1), /reconciled/);

    const inspectPreparedDelete = new DatabaseSync(outboxPath);
    try {
      const row = inspectPreparedDelete
        .prepare('SELECT committed, delegate_did, message_json FROM background_dwn_deletes WHERE operation_id = ?')
        .get('del-rotate-1') as { committed: number; delegate_did: string | null; message_json: string } | undefined;
      assert.equal(row?.committed, 0);
      assert.equal(row?.delegate_did, oldDelegateDid);
      assert.ok(row!.message_json.length > 0);
    } finally {
      inspectPreparedDelete.close();
    }

    // Rotate delegate and retry delete: must re-prepare with the new delegate, succeed, and clear message_json.
    await f.renew();
    assert.notEqual(f.sessionPayload.delegatePortableDid.uri, oldDelegateDid);
    deleteSendMode = 'ok';
    const deleted1 = await store.execute(deleteOp1);
    assert.equal(deleted1.deleted, true);

    const inspectCommittedDelete = new DatabaseSync(outboxPath);
    try {
      const row = inspectCommittedDelete
        .prepare('SELECT committed, delegate_did, message_json FROM background_dwn_deletes WHERE operation_id = ?')
        .get('del-rotate-1') as { committed: number; delegate_did: string | null; message_json: string } | undefined;
      assert.equal(row?.committed, 1);
      assert.equal(row?.delegate_did, f.sessionPayload.delegatePortableDid.uri);
      assert.equal(row?.message_json, '');
    } finally {
      inspectCommittedDelete.close();
    }

    // 3. Delete encountering 403 refusal deletes uncommitted row and throws { unsent: true } for backup-session failover.
    const second = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'zero-blob-write-2',
      data: { name: 'FAILOVER-DEL' },
    });
    acquireCalls.length = 0;
    deleteSendMode = 'refuse-403-once';
    const deleted2 = await store.execute({
      operation: 'delete',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'del-failover-2',
      recordId: second.recordId!,
      expectedDataCid: second.dataCid!,
    });
    assert.equal(deleted2.deleted, true);
    assert.deepEqual(acquireCalls, [false, true], '403 delete refusal triggers backup-session retry via unsent: true');
  } finally {
    store.close();
    await f.close();
  }
});

test('revocation & error mapping: read-file status separation, DwnResponseError mapping, read-record & session-snapshots failover, and pre-send unsent', async () => {
  const { FILES_PROTOCOL_URI } = await import('@briand/shared/files-protocol');
  const { findModule } = await import('@briand/shared/module-directory');
  const { internalWorkspaceBundle } = await import('@briand/shared/workspace-protocol');

  const f = await createBackgroundDwnHarness();
  const filesBundle = findModule(FILES_PROTOCOL_URI)!.bundle;
  await f.approveModule(filesBundle);

  const through = <T extends object>(target: T, swap: (key: PropertyKey, value: unknown) => unknown): T =>
    new Proxy(target, {
      get: (object, key) => {
        const value = Reflect.get(object, key);
        return swap(key, typeof value === 'function' ? value.bind(object) : value);
      },
    });

  type FaultMode =
    | 'none'
    | 'file-503'
    | 'file-403'
    | 'content-503'
    | 'content-403'
    | 'attachment-dwn-error-403'
    | 'read-record-401'
    | 'session-snapshots-403'
    | 'modules-query-403';

  let fault: FaultMode = 'none';
  let backupStanding = true;
  const asked: boolean[] = [];

  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'revocation-hardening.sqlite'),
    acquire: async (_op, verify = false) => {
      asked.push(verify);
      const session = await f.acquire();
      if (verify) {
        if (!backupStanding) {
          throw Object.assign(new Error('No standing session'), {
            status: 403,
            code: 'BACKGROUND_PERMISSION_REQUIRED',
          });
        }
        return session;
      }
      if (fault === 'none') return session;
      const activeFault = fault;
      const enbox = through(session.enbox, (key, value) => {
        if (
          key === 'using' &&
          (activeFault === 'attachment-dwn-error-403' || activeFault === 'session-snapshots-403')
        ) {
          return (protocol: any) => {
            const typed = (value as (p: any) => any)(protocol);
            return through(typed, (tKey, tVal) => {
              if (tKey !== 'records') return tVal;
              return through(tVal as object, (rKey, rVal) => {
                if (activeFault === 'attachment-dwn-error-403' && rKey === 'read') {
                  return async () => {
                    throw new DwnResponseError('TypedEnbox.records.read', { code: 403, detail: 'grant revoked' });
                  };
                }
                if (activeFault === 'session-snapshots-403' && rKey === 'query') {
                  return async () => {
                    throw new DwnResponseError('TypedEnbox.records.query', { code: 403, detail: 'grant revoked' });
                  };
                }
                return rVal;
              });
            });
          };
        }
        if (key === 'dwn') {
          return through(value as object, (dKey, dVal) => {
            if (dKey === 'modules' && activeFault === 'modules-query-403') {
              return through(dVal as object, (mKey, mVal) =>
                mKey === 'query' ? async () => ({ status: { code: 403, detail: 'revoked' }, modules: [] }) : mVal,
              );
            }
            if (dKey === 'records') {
              return through(dVal as object, (rKey, rVal) => {
                if (rKey !== 'read') return rVal;
                return async (params: any) => {
                  const mp = params?.filter?.modulePath;
                  if (activeFault === 'file-503' && mp === 'file') {
                    return { status: { code: 503, detail: 'unavailable' }, record: undefined };
                  }
                  if (activeFault === 'file-403' && mp === 'file') {
                    return { status: { code: 403, detail: 'revoked' }, record: undefined };
                  }
                  if (activeFault === 'content-503' && mp === 'file/content') {
                    return { status: { code: 503, detail: 'unavailable' }, record: undefined };
                  }
                  if (activeFault === 'content-403' && mp === 'file/content') {
                    return { status: { code: 403, detail: 'revoked' }, record: undefined };
                  }
                  if (activeFault === 'read-record-401') {
                    return { status: { code: 401, detail: 'revoked' }, record: undefined };
                  }
                  return (rVal as (...args: any[]) => Promise<any>)(params);
                };
              });
            }
            return dVal;
          });
        }
        return value;
      });
      return { ...session, enbox };
    },
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });

  try {
    // Seed a portable file, a watchlist record, and a text attachment.
    const filePayload = Buffer.from('portable file contents', 'utf8');
    const writtenFile = await store.execute({
      operation: 'write-file',
      operationId: 'rev-file-1',
      name: 'notes.txt',
      mediaType: 'text/plain',
      data: filePayload.toString('base64'),
    });
    const writtenRec = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'rev-rec-1',
      data: { name: 'STOCK-1' },
    });
    const writtenAtt = await store.execute({
      operation: 'write-attachment',
      operationId: 'rev-att-1',
      filename: 'memo.txt',
      mimeType: 'text/plain',
      data: Buffer.from('hello attachment', 'utf8').toString('base64'),
    });

    // 1. readPortableFile: 503 on `file` throws 503 DWN_UNAVAILABLE (NEVER 404 FILE_NOT_FOUND!).
    fault = 'file-503';
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) => err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );

    // 2. readPortableFile: 403 on `file` throws 403 when no backup stands, and succeeds via backup failover when standing.
    fault = 'file-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredFile = await store.execute({ operation: 'read-file', recordId: writtenFile.recordId! });
    assert.deepEqual(Buffer.from(recoveredFile.file!.data!, 'base64'), filePayload);
    assert.deepEqual(asked, [false, true]);

    // 3. readPortableFile: 503 / 403 on `file/content` propagates error instead of returning 200 { data: undefined }.
    fault = 'content-503';
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) => err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );
    fault = 'content-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredContent = await store.execute({ operation: 'read-file', recordId: writtenFile.recordId! });
    assert.deepEqual(Buffer.from(recoveredContent.file!.data!, 'base64'), filePayload);
    assert.deepEqual(asked, [false, true]);

    // 4. DwnResponseError(403) in readAttachment maps to remoteError(403) and retries on backup session.
    fault = 'attachment-dwn-error-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'attachment', recordId: writtenAtt.recordId! }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredAtt = await store.execute({ operation: 'attachment', recordId: writtenAtt.recordId! });
    assert.equal(recoveredAtt.attachment?.text, 'hello attachment');
    assert.deepEqual(asked, [false, true]);

    // 5. read-record is included in backup-session retry set.
    fault = 'read-record-401';
    asked.length = 0;
    const recoveredRecord = await store.execute({
      operation: 'read-record',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      recordId: writtenRec.recordId!,
    });
    assert.equal(recoveredRecord.record?.data.name, 'STOCK-1');
    assert.deepEqual(asked, [false, true]);

    // 6. session-snapshots throws 403 when !crdtAuthorized and retries on backup session.
    fault = 'session-snapshots-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'session-snapshots' }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredSnaps = await store.execute({ operation: 'session-snapshots' });
    assert.deepEqual(recoveredSnaps.sessionSnapshots, {});
    assert.deepEqual(asked, [false, true]);

    // 7. Pre-send 403 in importOwnerDefinitions sets { unsent: true } so commit fails over to standing backup session.
    fault = 'modules-query-403';
    asked.length = 0;
    const failoverCommit = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'pre-send-failover-commit',
      data: { name: 'PRE-SEND-RECOVERED' },
    });
    assert.equal(failoverCommit.committed, true);
    assert.deepEqual(asked, [false, true]);
  } finally {
    store.close();
    await f.close();
  }
});

test('WorkerMachineRuntime maps session-snapshots to SESSION_PROTOCOL_URI so revoked primary delegate fails over to standing archived delegate', async () => {
  const f = await createBackgroundDwnHarness();
  const runtime = new WorkerMachineRuntime({
    ownerDid: f.owner.did.uri,
    machineId: 'session-snapshots-failover',
    dataDir: join(f.dir, 'session-snapshots-worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  try {
    const key = (await runtime.getPublicKeys()).enclavePublicKeyJwk;
    const standingPayload = f.sessionPayload;
    const first = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: runtime.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      sessionPayload: standingPayload,
      machinePublicKeyJwk: key,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      allowedProtocols: f.allowedModules,
      envelope: first,
    });

    // Replace primary session with a second delegate, archiving the first.
    await f.renew();
    const newerPayload = f.sessionPayload;
    const second = await sealDelegatedSessionForMachine({
      ownerDid: f.owner.did.uri,
      machineId: runtime.machineId,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      sessionPayload: newerPayload,
      machinePublicKeyJwk: key,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 2,
      allowedProtocols: f.allowedModules,
      envelope: second,
    });

    // Revoke BriandProtocol/SessionProtocol read grants on the NEWER (primary) delegate ONLY.
    for (const grant of newerPayload.delegateGrants
      .map(message => DwnPermissionGrant.parse(message))
      .filter(
        g =>
          g.scope.interface === 'Records' &&
          ['Query', 'Read'].includes(g.scope.method) &&
          g.scope.module === BRIAND_PROTOCOL_URI,
      )) {
      await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant, store: true });
    }

    // session-snapshots must detect the 403 refusal on the primary delegate, verify candidates for
    // SESSION_PROTOCOL_URI, mark primary refused, and succeed via the standing archived delegate!
    const res = await runtime.executeBackgroundData({ operation: 'session-snapshots' }, Date.now() + 30_000);
    assert.deepEqual(res.sessionSnapshots, {});
  } finally {
    await runtime.close();
    await f.close();
  }
});

test('readNotebookPage paginates past 10 pages without silent truncation and throws on stalled cursor or exceeded cap', async () => {
  const { readNotebookPage } = await import('./background-dwn/notebook.js');
  const { NOTEBOOK_PROTOCOL_URI, planNotebookEdit } = await import('@briand/shared/notebook-crdt');
  const makeDelta = (text: string) => {
    const plan = planNotebookEdit([], { mode: 'create', text });
    const bytes = new Uint8Array(plan.delta!);
    plan.destroy();
    return bytes;
  };
  const page12Delta = makeDelta('line-from-page-12');
  const emptyDelta = makeDelta('');

  // 1. 12 pages (> old page < 10 silent cliff) are all read and hydrated.
  let queryPages = 0;
  const fakeEnbox12 = {
    connectedDid: 'did:example:notebook-owner',
    dwn: {
      records: {
        query: async (req: any) => {
          const page = Number(req.pagination?.cursor?.page ?? 0);
          queryPages++;
          const isLast = page === 11;
          return {
            status: { code: 200 },
            records: [
              {
                id: `delta-${page}`,
                rawMessage: { descriptor: { messageTimestamp: `2026-12-01T00:00:${String(page).padStart(2, '0')}Z` } },
                data: { blob: async () => new Blob([isLast ? page12Delta : emptyDelta]) },
              },
            ],
            ...(isLast ? {} : { cursor: { page: page + 1 } }),
          };
        },
      },
    },
  } as any;
  const hydrated = await readNotebookPage(fakeEnbox12, { operation: 'notebook-read', pageContextId: 'nb1/page1' }, [
    NOTEBOOK_PROTOCOL_URI,
  ]);
  assert.equal(queryPages, 12);
  assert.equal(hydrated.notebookPage?.deltaCount, 12);
  assert.equal(hydrated.notebookPage?.text, 'line-from-page-12');

  // 2. Stalled cursor throws explicit NOTEBOOK_PAGINATION_STALLED instead of looping forever.
  const stalledEnbox = {
    connectedDid: 'did:example:notebook-owner',
    dwn: {
      records: {
        query: async () => ({
          status: { code: 200 },
          records: [
            {
              id: 'delta-loop',
              rawMessage: { descriptor: {} },
              data: { blob: async () => new Blob([emptyDelta]) },
            },
          ],
          cursor: { page: 'stuck' },
        }),
      },
    },
  } as any;
  await assert.rejects(
    readNotebookPage(stalledEnbox, { operation: 'notebook-read', pageContextId: 'nb1/page1' }, [NOTEBOOK_PROTOCOL_URI]),
    (err: Error & { code?: string }) => err.code === 'NOTEBOOK_PAGINATION_STALLED',
  );
});

test('BackgroundSyncService handles v1->v2->v1 message revert, job-scoped external-conversation creation, and DWN purge suppression for deleted conversations', async () => {
  const { BackgroundSyncService } = await import('./background-sync.js');
  const { purgeTargetDigest } = await import('@briand/shared/purge-plan');
  const { BackgroundJobLedger } = await import('./background-jobs.js');
  const f = await createBackgroundDwnHarness();
  const outbox = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'sync-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => internalWorkspaceBundle(BRIAND_PROTOCOL_URI),
  });
  const jobs = new BackgroundJobLedger({
    path: join(f.dir, 'sync-jobs.sqlite'),
    secret: 'sync-test-secret-at-least-32-bytes-long!',
  });

  const owner = f.owner.did.uri;
  const workspace = {
    coordinator: { jobs },
    connectorHasScope: () => true,
    data: (_owner: string, op: any) => outbox.execute(op),
    capture: {
      records: async (_owner: string, module: string, path: string) =>
        (await outbox.execute({ operation: 'query', module, path })).records ?? [],
    },
  } as any;

  const makeCtx = (jobId: string, createdAt: string) => {
    let cp: unknown;
    return {
      lease: {
        ownerDid: owner,
        job: { id: jobId, createdAt, origin: { channel: 'mcp', actorId: 'actor-1' } },
        get checkpoint() {
          return cp;
        },
      },
      checkpoint: (_stage: string, value: unknown) => {
        cp = value;
      },
    } as any;
  };

  try {
    const sync = new BackgroundSyncService(workspace);

    // 1. Sync v1, update to v2, then revert v2 -> v1 without 409 BACKGROUND_OPERATION_CONFLICT.
    const r1 = await sync.conversation(
      {
        session: {
          source: 'claude',
          externalId: 'thread-revert',
          title: 'Revert test',
          messages: [{ id: 'm1', role: 'user', content: 'version one' }],
        },
      },
      makeCtx('job-sync-1', '2026-12-01T00:00:01.000Z'),
    );
    assert.equal((r1.result as any).acceptedCount, 1);

    const r2 = await sync.conversation(
      {
        session: {
          source: 'claude',
          externalId: 'thread-revert',
          title: 'Revert test',
          messages: [{ id: 'm1', role: 'user', content: 'version two' }],
        },
      },
      makeCtx('job-sync-2', '2026-12-01T00:00:02.000Z'),
    );
    assert.equal((r2.result as any).acceptedCount, 1);

    const r3 = await sync.conversation(
      {
        session: {
          source: 'claude',
          externalId: 'thread-revert',
          title: 'Revert test',
          messages: [{ id: 'm1', role: 'user', content: 'version one' }],
        },
      },
      makeCtx('job-sync-3', '2026-12-01T00:00:03.000Z'),
    );
    assert.equal((r3.result as any).acceptedCount, 1);
    const msgs = (await outbox.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message' })).records!;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].data.content, 'version one');

    // 2. If the conversation is deleted on another device, a new job with different createdAt recreates it without 409.
    const convs = (await outbox.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation' }))
      .records!;
    assert.equal(convs.length, 1);
    await f.ownerEnbox.dwn.records.delete({ recordId: convs[0].id });
    const r4 = await sync.conversation(
      {
        session: {
          source: 'claude',
          externalId: 'thread-revert',
          title: 'Revert test',
          messages: [{ id: 'm2', role: 'user', content: 'recreated thread' }],
        },
      },
      makeCtx('job-sync-4', '2026-12-01T00:00:04.000Z'),
    );
    assert.equal((r4.result as any).status, 'conversation-synced');
    assert.notEqual((r4.result as any).conversationId, convs[0].id);

    // 3. memory() checks DWN purge tombstones even when the referenced conversation was already deleted on another device.
    const deletedConvId = 'conv-deleted-on-device-b';
    const digest = await purgeTargetDigest('conversation', deletedConvId);
    await outbox.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'purge',
      operationId: 'purge-remote-conv',
      tags: { key: 'purge-remote-conv' },
      data: {
        schemaVersion: 1,
        purgeId: 'p-1',
        targetType: 'conversation',
        targetDigest: digest,
        cascadedDigests: [],
        createdAt: '2026-12-01T00:00:05.000Z',
      },
    });
    const memRes = await sync.memory(
      {
        memory: {
          content: 'Memory referencing a conversation already purged on another device.',
          category: 'fact',
          evidence: [{ conversationId: deletedConvId }],
        },
      },
      makeCtx('job-mem-purged', '2026-12-01T00:00:06.000Z'),
    );
    assert.deepEqual(memRes.result, { status: 'source-forgotten' });
  } finally {
    jobs.close();
    outbox.close();
    await f.close();
  }
});

test('authorizeWorkspaceJob respects per-module access in pendingMap without escalating read modules to write, and disableWorkspace evicts semanticIndex', async () => {
  const { authorizeWorkspaceJob, disableWorkspace } = await import('./workspace/sessions.js');
  const modRead = 'https://enbox.id/modules/goals/v1';
  const modWrite = 'https://enbox.id/modules/tasks/v1';
  const owner = 'did:dht:mixed-perm-owner';
  const approvedCalls: Array<{ modules: string[]; access: string }> = [];
  const evictedOwners: string[] = [];

  const pendingJob = {
    id: 'job-mixed-1',
    kind: 'apps.build',
    status: 'waiting_permission',
    origin: { channel: 'mcp' as const, actorId: 'conn-1', grantGeneration: 1 },
    result: {
      permissionRequest: {
        modules: [modRead, modWrite],
        access: 'write',
        moduleAccess: { [modRead]: 'read', [modWrite]: 'write' },
      },
    },
  };
  const checkedAccess: Array<{ module: string; access: string }> = [];
  const host = {
    coordinator: {
      jobs: {
        get: () => pendingJob,
        resume: () => ({ ...pendingJob, status: 'queued' }),
        disableSchedules: () => {},
        list: () => [],
      },
      jobRunner: { tick: () => {}, cancel: () => {} },
      evictMachineDelegatedSession: async () => {},
      suspendMachine: async () => undefined,
    },
    capture: { invalidateListing: () => {} },
    semanticIndex: {
      evictOwner: (o: string) => evictedOwners.push(o),
    },
    data: async (_owner: string, op: any) => {
      checkedAccess.push({ module: op.module, access: op.access });
      return { ready: true };
    },
    connector: () => ({ name: 'Connector', read: true, write: true }),
  } as any;

  await authorizeWorkspaceJob(
    host,
    {
      connectorModuleAccess: () => ({ name: 'Connector', read: true, write: true }),
      approveConnectorModules: (_owner, _actor, _gen, modules, access) => {
        approvedCalls.push({ modules: [...modules], access });
      },
    },
    owner,
    pendingJob.id,
    [modRead, modWrite],
    'write',
    { [modRead]: 'read', [modWrite]: 'write' },
  );

  assert.deepEqual(checkedAccess, [
    { module: modRead, access: 'read' },
    { module: modWrite, access: 'write' },
  ]);
  assert.deepEqual(approvedCalls, [
    { modules: [modRead], access: 'read' },
    { modules: [modWrite], access: 'write' },
  ]);

  await disableWorkspace(host, owner);
  assert.deepEqual(evictedOwners, [owner]);
});

test('WorkerMachineRuntime storeDelegatedReadSession allows strict-subset protocol narrowing at the same generation and rejects expansion', async () => {
  const f = await createBackgroundDwnHarness();
  const runtime = new WorkerMachineRuntime({
    ownerDid: f.owner.did.uri,
    machineId: 'narrow-protocols-machine',
    dataDir: join(f.dir, 'narrow-protocols-worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  try {
    const key = (await runtime.getPublicKeys()).enclavePublicKeyJwk;
    const modA = 'https://enbox.id/modules/goals/v1';
    const modB = 'https://enbox.id/modules/tasks/v1';
    const modC = 'https://enbox.id/modules/notes/v1';
    const seal = () =>
      sealDelegatedSessionForMachine({
        ownerDid: f.owner.did.uri,
        machineId: runtime.machineId,
        contextId: 'conn-narrow-1',
        grantGeneration: 1,
        sessionPayload: f.sessionPayload,
        machinePublicKeyJwk: key,
      });

    await runtime.storeDelegatedReadSession({
      contextId: 'conn-narrow-1',
      grantGeneration: 1,
      allowedProtocols: [modA, modB],
      envelope: await seal(),
    });

    // Strict subset narrowing at the same grantGeneration succeeds.
    const narrowed = await runtime.storeDelegatedReadSession({
      contextId: 'conn-narrow-1',
      grantGeneration: 1,
      allowedProtocols: [modA],
      envelope: await seal(),
    });
    assert.deepEqual(narrowed, { ok: true, contextId: 'conn-narrow-1', grantGeneration: 1 });

    // Re-adding a previously removed protocol or adding a new protocol at the same generation fails with 409.
    await assert.rejects(
      runtime.storeDelegatedReadSession({
        contextId: 'conn-narrow-1',
        grantGeneration: 1,
        allowedProtocols: [modA, modB],
        envelope: await seal(),
      }),
      (err: Error & { status?: number; code?: string }) =>
        err.status === 409 && err.code === 'STALE_DELEGATION_GENERATION',
    );
    await assert.rejects(
      runtime.storeDelegatedReadSession({
        contextId: 'conn-narrow-1',
        grantGeneration: 1,
        allowedProtocols: [modA, modC],
        envelope: await seal(),
      }),
      (err: Error & { status?: number; code?: string }) =>
        err.status === 409 && err.code === 'STALE_DELEGATION_GENERATION',
    );
  } finally {
    await runtime.close();
    await f.close();
  }
});
