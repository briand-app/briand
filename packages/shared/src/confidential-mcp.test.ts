import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeBase64Url, generateChallengeB, generateX25519RawKeyPair } from './confidential-channel.js';
import {
  buildMcpTunnelAad,
  computeWorkerOAuthApprovalChallenge,
  deriveMcpTunnelSessionKey,
  importMcpTunnelAesKey,
  isValidAccountId,
  isValidWorkerOAuthApprovalPayload,
  isValidWorkspaceId,
  MCP_TUNNEL_MAX_SKEW_MS,
  openMcpTunnelFrame,
  sealMcpTunnelFrame,
  type McpTunnelRequestPayload,
  type McpTunnelResponsePayload,
  type WorkerOAuthApprovalPayload,
} from './confidential-mcp.js';

const sampleApproval: WorkerOAuthApprovalPayload = {
  v: 1,
  transactionId: 'tx_abc123def456',
  workspaceId: 'ws_0123456789abcdef0123456789abcdef',
  accountId: 'ac_0123456789abcdef0123456789abcdef',
  entryId: 'conn_1234',
  clientId: 'https://claude.ai/oauth/client-metadata.json',
  grantGeneration: 1,
  grantedScopes: ['memory:read', 'memory:propose'],
  spiffeId: 'spiffe://enbox.id/owner/0123456789abcdef/connector/claude',
  issuedAtMs: 1_767_000_000_000,
};

test('isValidWorkspaceId and isValidAccountId enforce strict ws_/ac_ 32-hex format', () => {
  assert.equal(isValidWorkspaceId('ws_0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidWorkspaceId('did:dht:abc123456789'), false);
  assert.equal(isValidWorkspaceId('ws_short'), false);
  assert.equal(isValidWorkspaceId('../escape'), false);

  assert.equal(isValidAccountId('ac_0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidAccountId('acct_12345678'), false);
  assert.equal(isValidAccountId('did:dht:abc123456789'), false);
  assert.equal(isValidAccountId('ac_0123456789ABCDEF0123456789ABCDEF'), false);
});

test('computeWorkerOAuthApprovalChallenge is deterministic, 32-byte base64url, and detects any tamper', async () => {
  assert.equal(isValidWorkerOAuthApprovalPayload(sampleApproval), true);
  const approvalChallenge = generateChallengeB();

  const reordered = {
    issuedAtMs: sampleApproval.issuedAtMs,
    spiffeId: sampleApproval.spiffeId,
    grantedScopes: [...sampleApproval.grantedScopes],
    grantGeneration: sampleApproval.grantGeneration,
    clientId: sampleApproval.clientId,
    entryId: sampleApproval.entryId,
    accountId: sampleApproval.accountId,
    workspaceId: sampleApproval.workspaceId,
    transactionId: sampleApproval.transactionId,
    v: 1 as const,
  };

  const c1 = await computeWorkerOAuthApprovalChallenge(approvalChallenge, sampleApproval);
  const c2 = await computeWorkerOAuthApprovalChallenge(approvalChallenge, reordered);
  assert.equal(c1, c2);
  assert.equal(decodeBase64Url(c1).byteLength, 32);

  const cTamperedScope = await computeWorkerOAuthApprovalChallenge(approvalChallenge, {
    ...sampleApproval,
    grantedScopes: ['memory:read', 'apps:manage'],
  });
  const cTamperedChallenge = await computeWorkerOAuthApprovalChallenge(generateChallengeB(), sampleApproval);
  assert.notEqual(c1, cTamperedScope);
  assert.notEqual(c1, cTamperedChallenge);
});

test('deriveMcpTunnelSessionKey, importMcpTunnelAesKey, and reqId+tsMs seal/open reject all-zero keys and tampering', async () => {
  assert.equal(MCP_TUNNEL_MAX_SKEW_MS, 60_000);
  const ingressKp = await generateX25519RawKeyPair();
  const workerKp = await generateX25519RawKeyPair();
  const ingressChallenge = generateChallengeB();
  const challengeW = generateChallengeB();
  const tunnelId = 'tun_0123456789abcdef';
  const workerSessionId = 'sess_worker_1';
  const ingressNodeId = 'mi_0123456789abcdef01234567';
  const reqId = 'req_nonce_0123456789abcdef';
  const tsMs = 1_767_000_000_123;

  const ingressKey = await deriveMcpTunnelSessionKey({
    localPrivateKey: ingressKp.privateKey,
    peerPublicKey: workerKp.publicKeyBase64Url,
    ingressChallenge,
    challengeW,
    tunnelId,
    workerSessionId,
    ingressNodeId,
  });
  const workerKey = await deriveMcpTunnelSessionKey({
    localPrivateKey: workerKp.privateKey,
    peerPublicKey: ingressKp.publicKeyBase64Url,
    ingressChallenge,
    challengeW,
    tunnelId,
    workerSessionId,
    ingressNodeId,
  });
  assert.equal(ingressKey.byteLength, 32);
  assert.deepEqual(ingressKey, workerKey);

  // All-zero raw Uint8Array keys MUST be rejected fail-closed!
  const zeroKey = new Uint8Array(32);
  await assert.rejects(() => importMcpTunnelAesKey(zeroKey), /must not be all zeros/);
  await assert.rejects(() =>
    sealMcpTunnelFrame(zeroKey, { tunnelId, reqId, tsMs, direction: 'req', payload: { ok: true } }),
  );

  // Delimiter injection and invalid timestamps fail closed in AAD builder
  assert.throws(() => buildMcpTunnelAad('req', tunnelId, '', tsMs), /Invalid reqId/);
  assert.throws(() => buildMcpTunnelAad('req', tunnelId, 'bad|id', tsMs), /must not contain/);
  assert.throws(() => buildMcpTunnelAad('req', 'bad|tun', reqId, tsMs), /must not contain/);
  assert.throws(() => buildMcpTunnelAad('req', tunnelId, reqId, 0), /Invalid MCP tunnel timestamp/);
  assert.throws(() => buildMcpTunnelAad('req', tunnelId, reqId, -1), /Invalid MCP tunnel timestamp/);
  assert.throws(() => buildMcpTunnelAad('req', tunnelId, reqId, Number.NaN), /Invalid MCP tunnel timestamp/);

  // importMcpTunnelAesKey returns a non-extractable CryptoKey and immediately zeroes the raw buffer
  const ingressAesKey = await importMcpTunnelAesKey(ingressKey);
  assert.deepEqual(ingressKey, new Uint8Array(32));

  const reqPayload: McpTunnelRequestPayload = {
    requestId: 'req_1',
    entryId: 'conn_1234',
    grantGeneration: 1,
    clientId: 'dcr1_client_1',
    scope: 'memory:read',
    sub: 'sub_0123456789abcdef0123456789abcdef',
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  };
  const reqEnv = await sealMcpTunnelFrame(ingressAesKey, {
    tunnelId,
    reqId,
    tsMs,
    direction: 'req',
    payload: reqPayload,
  });
  assert.equal(reqEnv.tunnelId, tunnelId);
  assert.equal(reqEnv.reqId, reqId);
  assert.equal(reqEnv.tsMs, tsMs);

  const openedReq = await openMcpTunnelFrame<McpTunnelRequestPayload>(workerKey, reqEnv, {
    tunnelId,
    reqId,
    tsMs,
    direction: 'req',
  });
  assert.deepEqual(openedReq, reqPayload);

  // Direction, reqId, tsMs, tunnelId, and ciphertext tampering must all fail closed
  await assert.rejects(() => openMcpTunnelFrame(workerKey, reqEnv, { tunnelId, reqId, tsMs, direction: 'res' }));
  await assert.rejects(() =>
    openMcpTunnelFrame(workerKey, reqEnv, { tunnelId, reqId: 'other_req', tsMs, direction: 'req' }),
  );
  await assert.rejects(() =>
    openMcpTunnelFrame(
      workerKey,
      { ...reqEnv, reqId: 'other_req' },
      { tunnelId, reqId: 'other_req', tsMs, direction: 'req' },
    ),
  );
  await assert.rejects(() =>
    openMcpTunnelFrame(workerKey, { ...reqEnv, tsMs: tsMs + 1 }, { tunnelId, reqId, tsMs: tsMs + 1, direction: 'req' }),
  );
  await assert.rejects(() =>
    openMcpTunnelFrame(
      workerKey,
      { ...reqEnv, tunnelId: 'tun_other' },
      { tunnelId: 'tun_other', reqId, tsMs, direction: 'req' },
    ),
  );

  // Round-trip response frame on the same reqId + tsMs with direction='res'
  const resPayload: McpTunnelResponsePayload = {
    requestId: 'req_1',
    status: 200,
    headers: { 'MCP-Protocol-Version': '2025-11-25' },
    body: { jsonrpc: '2.0', id: 1, result: { tools: [] } },
  };
  const resEnv = await sealMcpTunnelFrame(workerKey, {
    tunnelId,
    reqId,
    tsMs,
    direction: 'res',
    payload: resPayload,
  });
  const openedRes = await openMcpTunnelFrame<McpTunnelResponsePayload>(ingressAesKey, resEnv, {
    tunnelId,
    reqId,
    tsMs,
    direction: 'res',
  });
  assert.deepEqual(openedRes, resPayload);

  // Different session binding produces different key
  const otherKey = await deriveMcpTunnelSessionKey({
    localPrivateKey: workerKp.privateKey,
    peerPublicKey: ingressKp.publicKeyBase64Url,
    ingressChallenge,
    challengeW,
    tunnelId,
    workerSessionId: 'sess_worker_2',
    ingressNodeId,
  });
  assert.notDeepEqual(workerKey, otherKey);
});
