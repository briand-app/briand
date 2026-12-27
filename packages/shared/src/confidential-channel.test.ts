import assert from 'node:assert/strict';
import test from 'node:test';
import { generateWorkspaceUserKey } from './briand-private-protocol.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  MAX_ENVELOPE_CIPHERTEXT_CHARS,
  MAX_EVENT_SUMMARY_BYTES,
  MAX_RPC_REASSEMBLED_BYTES,
  MAX_WS_FRAME_BYTES,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  RPC_CHUNK_PLAINTEXT_BYTES,
  computeDeviceJoinKUserProof,
  computeReportDataCommitment,
  constantTimeEqual,
  createConfidentialChannel,
  decryptQueueEnvelope,
  encryptQueueEnvelope,
  generateChallengeB,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  unsealWorkerCredentials,
  verifyDeviceJoinKUserProof,
} from './confidential-channel.js';

const SAMPLE_QUOTE_HASH = 'a'.repeat(64);
const ALT_QUOTE_HASH = 'b'.repeat(64);

async function makePair() {
  const browserKeys = await generateX25519RawKeyPair();
  const workerKeys = await generateX25519RawKeyPair();
  const challengeB = generateChallengeB();
  const sessionId = 'sess-0194f000-test';
  const browserBinding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId,
    quoteHash: SAMPLE_QUOTE_HASH,
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    pkW: workerKeys.publicKeyBase64Url,
    role: 'browser',
    peerRole: 'worker',
  };
  const workerBinding: ConfidentialChannelBinding = {
    ...browserBinding,
    role: 'worker',
    peerRole: 'browser',
  };
  return { browserKeys, workerKeys, browserBinding, workerBinding };
}

test('computeReportDataCommitment binds all fields and exposes PK_W in bytes 32..64', async () => {
  const { browserKeys, workerKeys, browserBinding } = await makePair();
  const rd = await computeReportDataCommitment({
    challengeB: browserBinding.challengeB,
    pkB: browserKeys.publicKeyRaw,
    pkW: workerKeys.publicKeyRaw,
    sessionId: browserBinding.sessionId,
    role: 'worker',
  });
  assert.equal(rd.byteLength, 64);
  assert.equal(constantTimeEqual(rd.subarray(32, 64), workerKeys.publicKeyRaw), true);

  const rdOtherSession = await computeReportDataCommitment({
    challengeB: browserBinding.challengeB,
    pkB: browserKeys.publicKeyRaw,
    pkW: workerKeys.publicKeyRaw,
    sessionId: 'sess-other',
    role: 'worker',
  });
  assert.equal(constantTimeEqual(rd.subarray(0, 32), rdOtherSession.subarray(0, 32)), false);

  const rdOtherRole = await computeReportDataCommitment({
    challengeB: browserBinding.challengeB,
    pkB: browserKeys.publicKeyRaw,
    pkW: workerKeys.publicKeyRaw,
    sessionId: browserBinding.sessionId,
    role: 'key-locker',
  });
  assert.equal(constantTimeEqual(rd.subarray(0, 32), rdOtherRole.subarray(0, 32)), false);
});

test('bidirectional channel enforces transcript binding, monotonic seq, direction, role, and zeroize', async () => {
  const { browserKeys, workerKeys, browserBinding, workerBinding } = await makePair();
  const browser = await createConfidentialChannel({
    binding: browserBinding,
    localPrivateKey: browserKeys.privateKey,
    isInitiator: true,
  });
  const worker = await createConfidentialChannel({
    binding: workerBinding,
    localPrivateKey: workerKeys.privateKey,
    isInitiator: false,
  });

  // Mutual handshake confirmation tags
  assert.equal(await worker.verifyConfirmTag(await browser.confirmTag()), true);
  assert.equal(await browser.verifyConfirmTag(await worker.confirmTag()), true);
  // Reflecting own confirm tag must fail
  assert.equal(await browser.verifyConfirmTag(await browser.confirmTag()), false);

  // Bidirectional frame exchange
  const f0 = await browser.sealFrame('job_submit', { text: 'hello enclave' });
  assert.equal(f0.seq, 0);
  assert.equal(f0.direction, 'i2r');
  const opened0 = await worker.openFrame<{ text: string }>(f0);
  assert.equal(opened0.type, 'job_submit');
  assert.deepEqual(opened0.payload, { text: 'hello enclave' });

  const r0 = await worker.sealFrame('job_ack', { ok: true });
  assert.equal(r0.seq, 0);
  assert.equal(r0.direction, 'r2i');
  assert.deepEqual((await browser.openFrame(r0)).payload, { ok: true });

  const f1 = await browser.sealFrame('ping', { n: 1 });
  const f2 = await browser.sealFrame('ping', { n: 2 });

  // Replay rejected
  await assert.rejects(() => worker.openFrame(f0), /replay|sequence/i);
  // Out-of-order / skipped frame rejected without advancing seq
  await assert.rejects(() => worker.openFrame(f2), /replay|sequence/i);
  assert.equal(worker.getNextRecvSeq(), 1);
  // Valid f1 still succeeds after rejected bad frames
  assert.deepEqual((await worker.openFrame(f1)).payload, { n: 1 });
  // Swapped frame type rejected by AAD
  await assert.rejects(() => worker.openFrame({ ...f2, type: 'evil' }));
  // Direction reflection rejected
  await assert.rejects(() => browser.openFrame(f2), /direction/i);
  // Role swap rejected
  await assert.rejects(() => worker.openFrame({ ...f2, senderRole: 'mcp-ingress' }), /senderRole/i);
  // Session swap rejected
  await assert.rejects(() => worker.openFrame({ ...f2, sessionId: 'sess-other' }), /sessionId/i);

  // Mismatched quoteHash derives incompatible keys
  const mismatchedWorker = await createConfidentialChannel({
    binding: { ...workerBinding, quoteHash: ALT_QUOTE_HASH },
    localPrivateKey: workerKeys.privateKey,
    isInitiator: false,
  });
  const freshFrame = await browser.sealFrame('secret', { v: 1 });
  await assert.rejects(() => mismatchedWorker.openFrame(freshFrame));

  // Zeroized channel refuses operations
  browser.zeroize();
  await assert.rejects(() => browser.sealFrame('after_close', {}), /zeroized/i);
});

test('sealWorkerCredentials binds ephemeral sealing to full channel context', async () => {
  const { workerKeys, browserBinding } = await makePair();
  const payload = { kUser: 'deadbeef', keyId: '0123456789abcdef', delegate: 'opaque' };
  const envelope = await sealWorkerCredentials(browserBinding, workerKeys.publicKeyRaw, payload);

  const unsealed = await unsealWorkerCredentials(envelope, workerKeys.privateKey, browserBinding);
  assert.deepEqual(unsealed, payload);

  // Wrong quoteHash, challengeB, sessionId, role, or tampered ciphertext all fail closed.
  await assert.rejects(() =>
    unsealWorkerCredentials(envelope, workerKeys.privateKey, { ...browserBinding, quoteHash: ALT_QUOTE_HASH }),
  );
  await assert.rejects(() =>
    unsealWorkerCredentials(envelope, workerKeys.privateKey, { ...browserBinding, sessionId: 'wrong-session' }),
  );
  await assert.rejects(() =>
    unsealWorkerCredentials(envelope, workerKeys.privateKey, { ...browserBinding, role: 'mcp-ingress' }),
  );
  await assert.rejects(() =>
    unsealWorkerCredentials({ ...envelope, quoteHash: ALT_QUOTE_HASH }, workerKeys.privateKey, browserBinding),
  );
});

test('K_user queue envelopes enforce AAD binding, unique nonces, and keyId mismatch errors', async () => {
  const k1 = await generateWorkspaceUserKey();
  const k2 = await generateWorkspaceUserKey();

  const baseAad = {
    workspace: 'ws-private-1',
    jobId: 'job-101',
    field: 'checkpoint_ct' as const,
    direction: 'worker_to_queue' as const,
  };

  const env1 = await encryptQueueEnvelope(k1.keyBytes, baseAad, { op: 'write-record', step: 1 });
  const env2 = await encryptQueueEnvelope(k1.keyBytes, baseAad, { op: 'write-record', step: 1 });
  assert.notEqual(env1.nonce, env2.nonce);
  assert.equal(env1.keyId, k1.keyId);

  const expected = { ...baseAad, keyId: k1.keyId, version: QUEUE_ENVELOPE_VERSION };
  assert.deepEqual(await decryptQueueEnvelope(k1.keyBytes, env1, expected), { op: 'write-record', step: 1 });

  // Stale K_user raises QueueKeyMismatchError
  await assert.rejects(
    () => decryptQueueEnvelope(k2.keyBytes, env1, expected),
    (err: unknown) => err instanceof QueueKeyMismatchError && err.code === 'KEY_ID_MISMATCH',
  );

  // Field, jobId, workspace, and direction swaps all fail closed
  await assert.rejects(() => decryptQueueEnvelope(k1.keyBytes, env1, { ...expected, field: 'result' }));
  await assert.rejects(() => decryptQueueEnvelope(k1.keyBytes, env1, { ...expected, jobId: 'job-202' }));
  await assert.rejects(() => decryptQueueEnvelope(k1.keyBytes, env1, { ...expected, workspace: 'ws-other' }));
  await assert.rejects(() => decryptQueueEnvelope(k1.keyBytes, env1, { ...expected, direction: 'browser_to_worker' }));

  // Delimiter-injection immunity
  const tricky = await encryptQueueEnvelope(
    k1.keyBytes,
    { workspace: 'a\0b', jobId: 'c', field: 'submission', direction: 'browser_to_worker' },
    { msg: 'hi' },
  );
  await assert.rejects(() =>
    decryptQueueEnvelope(k1.keyBytes, tricky, {
      workspace: 'a',
      jobId: 'b\0c',
      keyId: k1.keyId,
      field: 'submission',
      direction: 'browser_to_worker',
      version: QUEUE_ENVELOPE_VERSION,
    }),
  );
});

test('shared framing constants and device_join K_user HMAC proof', async () => {
  assert.equal(MAX_WS_FRAME_BYTES, 1024 * 1024);
  assert.equal(MAX_ENVELOPE_CIPHERTEXT_CHARS, 768 * 1024);
  assert.equal(RPC_CHUNK_PLAINTEXT_BYTES, 256 * 1024);
  assert.equal(MAX_RPC_REASSEMBLED_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_EVENT_SUMMARY_BYTES, 128 * 1024);

  const k1 = await generateWorkspaceUserKey();
  const k2 = await generateWorkspaceUserKey();
  const input = {
    sessionId: 'sess-join-1',
    deviceId: 'dv_abc123_deadbeef1234',
    challengeB: generateChallengeB(),
    pkB: (await generateX25519RawKeyPair()).publicKeyBase64Url,
    pkW: (await generateX25519RawKeyPair()).publicKeyBase64Url,
    delegateDid: 'did:jwk:eyJjcnYiOiJFZDI1NTE5IiwidCI6InRlc3QifQ',
  };

  const proof = await computeDeviceJoinKUserProof(k1.keyBytes, input);
  assert.equal(await verifyDeviceJoinKUserProof(k1.keyBytes, input, proof), true);
  // Wrong K_user fails
  assert.equal(await verifyDeviceJoinKUserProof(k2.keyBytes, input, proof), false);
  // Any mutated field fails
  assert.equal(await verifyDeviceJoinKUserProof(k1.keyBytes, { ...input, deviceId: 'dv_other' }, proof), false);
  assert.equal(await verifyDeviceJoinKUserProof(k1.keyBytes, { ...input, delegateDid: 'did:jwk:other' }, proof), false);
  // Malformed proof fails closed
  assert.equal(await verifyDeviceJoinKUserProof(k1.keyBytes, input, ''), false);
  assert.equal(await verifyDeviceJoinKUserProof(k1.keyBytes, input, 'not-32-bytes'), false);
});

test('concurrent openFrame and sealFrame calls are strictly serialized', async () => {
  const { browserKeys, workerKeys, browserBinding, workerBinding } = await makePair();
  const browser = await createConfidentialChannel({
    binding: browserBinding,
    localPrivateKey: browserKeys.privateKey,
    isInitiator: true,
  });
  const worker = await createConfidentialChannel({
    binding: workerBinding,
    localPrivateKey: workerKeys.privateKey,
    isInitiator: false,
  });

  // Concurrent sealFrame calls assign strictly sequential unique seq numbers
  const sealed = await Promise.all([
    browser.sealFrame('msg', { i: 0 }),
    browser.sealFrame('msg', { i: 1 }),
    browser.sealFrame('msg', { i: 2 }),
    browser.sealFrame('msg', { i: 3 }),
  ]);
  assert.deepEqual(
    sealed.map(f => f.seq),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    sealed.map(f => f.direction),
    ['i2r', 'i2r', 'i2r', 'i2r'],
  );

  // Concurrent duplicate seq=0 replay succeeds exactly once and rejects the duplicate
  const dupResults = await Promise.allSettled([worker.openFrame(sealed[0]), worker.openFrame(sealed[0])]);
  assert.equal(dupResults.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(dupResults.filter(r => r.status === 'rejected').length, 1);
  assert.equal(worker.getNextRecvSeq(), 1);

  // Rejected frame does not poison queue: concurrent pipelined frames succeed cleanly in order
  const bad = { ...sealed[1], ciphertext: sealed[2].ciphertext };
  await assert.rejects(() => worker.openFrame(bad));
  assert.equal(worker.getNextRecvSeq(), 1);

  const pipelined = await Promise.all([
    worker.openFrame<{ i: number }>(sealed[1]),
    worker.openFrame<{ i: number }>(sealed[2]),
    worker.openFrame<{ i: number }>(sealed[3]),
  ]);
  assert.deepEqual(
    pipelined.map(r => [r.seq, r.payload.i]),
    [
      [1, 1],
      [2, 2],
      [3, 3],
    ],
  );
  assert.equal(worker.getNextRecvSeq(), 4);

  // Serialization failure inside sealFrame MUST NOT advance nextSendSeq or desync channel
  const seqBeforeError = browser.getNextSendSeq();
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await assert.rejects(() => browser.sealFrame('bad_undef', undefined));
  await assert.rejects(() => browser.sealFrame('bad_circ', circular));
  assert.equal(browser.getNextSendSeq(), seqBeforeError);
  const recovery = await browser.sealFrame('ok', { recovered: true });
  assert.equal(recovery.seq, seqBeforeError);
  const openedRecovery = await worker.openFrame<{ recovered: boolean }>(recovery);
  assert.deepEqual(openedRecovery.payload, { recovered: true });
});
