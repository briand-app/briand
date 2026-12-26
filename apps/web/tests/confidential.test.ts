import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIVATE_IFRAME_CSP, buildPrivatePreviewSrcDoc } from '../src/apps/AppLiveFrame';
import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import {
  ConfidentialEgressBlockedError,
  assertConfidentialUrlAllowed,
  isConfidentialRequestAllowed,
  setConfidentialApiOriginForTesting,
  setConfidentialModeForTesting,
  setImageBuildTimeForTesting,
  setPinnedManifestKeysForTesting,
} from '../src/confidential/config';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  BriandPrivateProtocol,
  CONFIDENTIAL_CHANNEL_VERSION,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  WorkspaceSecretsProtocol,
  checkClockSanity,
  computeReportDataCommitment,
  createConfidentialChannel,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encodeLengthPrefixed,
  encryptQueueEnvelope,
  generateWorkspaceUserKey,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  selectCanonicalUserKeyRecord,
  standardAppHasSharedAccessWarning,
  unsealWorkerCredentials,
  validateWorkspaceUserKeyRecord,
  type AttestationEvidenceBundle,
  type ConfidentialChannelBinding,
  type ConfidentialChannelFrame,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
  type TdxVerifierBackend,
} from '../src/confidential/contracts';
import { ConfidentialTransport, resolveOpaqueWorkspaceId, type WebSocketLike } from '../src/confidential/transport';
import {
  setTdxVerifierBackendForTesting,
  verificationStore,
  verifyWorkerAttestation,
} from '../src/confidential/verifier';

const NOW_SEC = Math.floor(Date.parse('2026-12-26T04:00:00Z') / 1000);
const BUILD_SEC = Math.floor(Date.parse('2026-12-20T00:00:00Z') / 1000);

async function makeSignedManifest(overrides: Partial<ReleaseManifestPayload> = {}): Promise<{
  manifest: SignedReleaseManifest;
  pinnedKey: PinnedManifestPublicKey;
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const payload: ReleaseManifestPayload = {
    schemaVersion: 1,
    channel: 'private-prod',
    version: '0.1.0',
    imageBuildTimeSeconds: BUILD_SEC,
    expiresAtSeconds: NOW_SEC + 86_400,
    mrTd: 'aa'.repeat(48),
    rtMrs: {
      rtMr0: '11'.repeat(48),
      rtMr1: '22'.repeat(48),
      rtMr2: '33'.repeat(48),
      rtMr3: '44'.repeat(48),
    },
    allowedProjects: ['enbox-517120'],
    allowedZones: ['us-central1-a'],
    expectedCmdlineHash: 'cc'.repeat(32),
    expectedVerityRootHash: 'dd'.repeat(32),
    buildFingerprint: 'sha256:test-fingerprint',
    ...overrides,
  };
  const canonical = encodeLengthPrefixed('briand-release-manifest-v1', JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, canonical as BufferSource));
  return {
    manifest: { keyId: 'rel-key-1', payload, signature: toBase64Url(sig) },
    pinnedKey: { keyId: 'rel-key-1', publicKeyBase64Url: toBase64Url(rawPub) },
  };
}

function makeMockVerifierBackend(
  reportData: Uint8Array,
  overrides: Partial<{
    debug: boolean;
    perfmon: boolean;
    septVeDisable: boolean;
    mrTd: string;
    rtMr3: string;
    cmdlineHash: string;
    verityRootHash: string;
    fail: { code: string; reason: string };
  }> = {},
): TdxVerifierBackend {
  return {
    async verifyQuote() {
      if (overrides.fail) return { ok: false, ...overrides.fail };
      return {
        ok: true,
        tcbStatus: 'UpToDate',
        advisoryIds: [],
        mrTd: overrides.mrTd ?? 'aa'.repeat(48),
        mrOwner: 'enbox-517120/us-central1-a/1234567890',
        rtMrs: {
          rtMr0: '11'.repeat(48),
          rtMr1: '22'.repeat(48),
          rtMr2: '33'.repeat(48),
          rtMr3: overrides.rtMr3 ?? '44'.repeat(48),
        },
        reportData,
        tdAttributes: {
          debug: overrides.debug ?? false,
          perfmon: overrides.perfmon ?? false,
          septVeDisable: overrides.septVeDisable ?? true,
        },
        ccel: {
          cmdlineHash: overrides.cmdlineHash ?? 'cc'.repeat(32),
          verityRootHash: overrides.verityRootHash ?? 'dd'.repeat(32),
        },
      };
    },
  };
}

const dummyCollateral = {
  pckCrlIssuerChain: 'mock',
  rootCaCrl: toBase64Url(new Uint8Array([1])),
  pckCrl: toBase64Url(new Uint8Array([2])),
  tcbInfoIssuerChain: 'mock',
  tcbInfo: '{}',
  tcbInfoSignature: toBase64Url(new Uint8Array([3])),
  qeIdentityIssuerChain: 'mock',
  qeIdentity: '{}',
  qeIdentitySignature: toBase64Url(new Uint8Array([4])),
};

function scanForCanary(haystack: unknown, canary: string): boolean {
  const serialized = typeof haystack === 'string' ? haystack : JSON.stringify(haystack);
  return serialized.includes(canary);
}

describe('confidential vault & singleton K_user', () => {
  it('defines distinct private vault and singleton workspace-secrets schemas', () => {
    expect(BriandPrivateProtocol.definition.module).toBe(BRIAND_PRIVATE_PROTOCOL_URI);
    expect(BriandPrivateProtocol.definition.published).toBe(false);
    for (const [, def] of Object.entries(BriandPrivateProtocol.definition.types)) {
      expect(def.encryptionRequired).toBe(true);
      expect(def.schema.startsWith('https://briand.app/schemas/private/')).toBe(true);
    }

    expect(WorkspaceSecretsProtocol.definition.module).toBe(WORKSPACE_SECRETS_PROTOCOL_URI);
    expect(WorkspaceSecretsProtocol.definition.published).toBe(false);
    expect(WorkspaceSecretsProtocol.definition.types.userKey.encryptionRequired).toBe(true);
    expect(WorkspaceSecretsProtocol.definition.structure.userKey.$recordLimit.max).toBe(1);
  });

  it('converges concurrent first-setup K_user writes deterministically (oldest dateCreated, then id)', async () => {
    const k1 = await generateWorkspaceUserKey('2026-12-26T01:00:00Z');
    const k2 = await generateWorkspaceUserKey('2026-12-26T01:00:00Z');
    const k3 = await generateWorkspaceUserKey('2026-12-26T00:59:59Z');
    expect(validateWorkspaceUserKeyRecord(k1)).toBe(true);
    expect(k1.keyId).toBe(await deriveUserKeyId(fromBase64Url(k1.kUser)));

    const winner = selectCanonicalUserKeyRecord([
      { id: 'rec-b', dateCreated: '2026-12-26T01:00:00Z', data: k1 },
      { id: 'rec-a', dateCreated: '2026-12-26T01:00:00Z', data: k2 },
      { id: 'rec-z', dateCreated: '2026-12-26T00:59:59Z', data: k3 },
    ]);
    expect(winner?.id).toBe('rec-z');

    const tieWinner = selectCanonicalUserKeyRecord([
      { id: 'rec-b', dateCreated: '2026-12-26T01:00:00Z', data: k1 },
      { id: 'rec-a', dateCreated: '2026-12-26T01:00:00Z', data: k2 },
    ]);
    expect(tieWinner?.id).toBe('rec-a');
  });

  it('warns only for shared user collections accessible to standard briand.app', () => {
    const tasks = 'https://enbox.id/modules/tasks/v1';
    const notes = 'https://enbox.id/modules/notebook/v1';
    expect(standardAppHasSharedAccessWarning(tasks, [tasks])).toBe(true);
    expect(standardAppHasSharedAccessWarning(notes, [tasks])).toBe(false);
    expect(standardAppHasSharedAccessWarning(BRIAND_PRIVATE_PROTOCOL_URI, [BRIAND_PRIVATE_PROTOCOL_URI])).toBe(false);
    expect(standardAppHasSharedAccessWarning(WORKSPACE_SECRETS_PROTOCOL_URI, [WORKSPACE_SECRETS_PROTOCOL_URI])).toBe(
      false,
    );
  });
});

describe('confidential egress allowlist & canary guard', () => {
  beforeEach(() => {
    setConfidentialModeForTesting(true);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
  });
  afterEach(() => {
    setConfidentialModeForTesting(undefined);
    setConfidentialApiOriginForTesting(undefined);
  });

  it('blocks every forbidden plaintext API, legacy route, POST share-target, and *.on.briand.app', () => {
    const forbidden: Array<[string, string]> = [
      ['https://private-api.briand.app/api/background/jobs', 'POST'],
      ['https://private-api.briand.app/api/background/session', 'GET'],
      ['https://private-api.briand.app/api/inference/transcribe', 'POST'],
      ['https://private-api.briand.app/api/inference/speak', 'POST'],
      ['https://private-api.briand.app/api/connectors', 'GET'],
      ['https://private-api.briand.app/api/feedback', 'POST'],
      ['https://private-api.briand.app/api/account/overview', 'GET'],
      ['https://private-api.briand.app/api/usage', 'GET'],
      ['https://private-api.briand.app/api/entitlements/redeem', 'POST'],
      ['https://api.briand.app/api/background/jobs', 'POST'],
      ['https://private.briand.app/share-target', 'POST'],
      ['https://preview.on.briand.app/sandbox', 'GET'],
      ['https://my-cool-app.on.briand.app/', 'GET'],
    ];
    for (const [url, method] of forbidden) {
      expect(isConfidentialRequestAllowed(url, method)).toBe(false);
      expect(() => assertConfidentialUrlAllowed(url, method)).toThrow(ConfidentialEgressBlockedError);
    }
  });

  it('allows only non-content relay, auth, queue, and session routes', () => {
    const allowed: Array<[string, string]> = [
      ['https://private-api.briand.app/healthz', 'GET'],
      ['https://private-api.briand.app/api/status', 'GET'],
      ['https://private-api.briand.app/api/auth/challenge', 'POST'],
      ['https://private-api.briand.app/api/auth/session', 'POST'],
      ['https://private-api.briand.app/api/auth/logout', 'POST'],
      ['https://private-api.briand.app/v1/sessions', 'POST'],
      ['https://private-api.briand.app/v1/sessions/sess-123/status', 'GET'],
      ['https://private-api.briand.app/v1/sessions/sess-123/browser', 'GET'],
      ['https://private-api.briand.app/v1/queue/jobs', 'POST'],
      ['https://private-api.briand.app/v1/queue/stream', 'GET'],
      ['https://private-api.briand.app/v1/account/key-locker-policy', 'PUT'],
    ];
    for (const [url, method] of allowed) {
      expect(isConfidentialRequestAllowed(url, method)).toBe(true);
    }
  });
});

describe('offline attestation verification & clock sanity', () => {
  beforeEach(() => {
    setImageBuildTimeForTesting(BUILD_SEC);
  });
  afterEach(() => {
    setTdxVerifierBackendForTesting(undefined);
    setPinnedManifestKeysForTesting(undefined);
    setImageBuildTimeForTesting(undefined);
    verificationStore.reset();
  });

  it('enforces image build date floor and ±5–10 min clock buffer with user-friendly message', () => {
    expect(
      checkClockSanity({
        guestTimeSeconds: NOW_SEC,
        browserTimeSeconds: NOW_SEC + 120,
        imageBuildTimeSeconds: BUILD_SEC,
      }).ok,
    ).toBe(true);

    const beforeBuild = checkClockSanity({
      guestTimeSeconds: BUILD_SEC - 10,
      browserTimeSeconds: NOW_SEC,
      imageBuildTimeSeconds: BUILD_SEC,
    });
    expect(beforeBuild.ok).toBe(false);
    if (!beforeBuild.ok) {
      expect(beforeBuild.code).toBe('CLOCK_BEFORE_BUILD');
      expect(beforeBuild.userMessage.toLowerCase()).toContain('device time');
    }

    const skewed = checkClockSanity({
      guestTimeSeconds: NOW_SEC - 900,
      browserTimeSeconds: NOW_SEC,
      imageBuildTimeSeconds: BUILD_SEC,
      maxSkewSeconds: 600,
    });
    expect(skewed.ok).toBe(false);
    if (!skewed.ok) {
      expect(skewed.code).toBe('CLOCK_SKEW_EXCEEDED');
      expect(skewed.userMessage.toLowerCase()).toContain('device time');
    }
  });

  it('fails closed when WASM verifier backend is unavailable', async () => {
    const { manifest, pinnedKey } = await makeSignedManifest();
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const evidence: AttestationEvidenceBundle = {
      schemaVersion: 1,
      quote: toBase64Url(new Uint8Array(64).fill(7)),
      ccel: toBase64Url(new Uint8Array([1, 2, 3])),
      collateral: dummyCollateral,
      guestTimeSeconds: NOW_SEC,
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-missing-wasm',
      role: 'worker',
      manifest,
    };
    const res = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-missing-wasm',
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VERIFIER_UNAVAILABLE');
    expect(verificationStore.getSnapshot().phase).toBe('failed');
  });

  it('rejects DEBUG=1, tampered manifest, wrong RT_MR[3], altered CCEL cmdline, and swapped challenge', async () => {
    const { manifest, pinnedKey } = await makeSignedManifest();
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const sessionId = 'sess-valid-1';
    const reportData = await computeReportDataCommitment({
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      sessionId,
      role: 'worker',
    });
    const evidence: AttestationEvidenceBundle = {
      schemaVersion: 1,
      quote: toBase64Url(new Uint8Array(64).fill(9)),
      ccel: toBase64Url(new Uint8Array([10, 20, 30])),
      collateral: dummyCollateral,
      guestTimeSeconds: NOW_SEC,
      gcpPzid: { projectId: 'enbox-517120', zone: 'us-central1-a', instanceId: '1234567890' },
      pkW: workerKeys.publicKeyBase64Url,
      sessionId,
      role: 'worker',
      manifest,
    };

    // Valid baseline passes and updates badge store to 'active'.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend(reportData));
    const okRes = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(okRes.ok).toBe(true);
    expect(verificationStore.getSnapshot().phase).toBe('active');

    // DEBUG=1 fails.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend(reportData, { debug: true }));
    const debugRes = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(debugRes.ok).toBe(false);
    if (!debugRes.ok) expect(debugRes.code).toBe('TD_ATTRIBUTES_INVALID');

    // Wrong RT_MR[3] fails.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend(reportData, { rtMr3: 'ff'.repeat(48) }));
    const rtmrRes = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(rtmrRes.ok).toBe(false);
    if (!rtmrRes.ok) expect(rtmrRes.code).toBe('RTMR_MISMATCH');

    // Altered CCEL cmdline hash fails.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend(reportData, { cmdlineHash: 'ee'.repeat(32) }));
    const ccelRes = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(ccelRes.ok).toBe(false);
    if (!ccelRes.ok) expect(ccelRes.code).toBe('CCEL_CMDLINE_MISMATCH');

    // Swapped challenge fails report_data check.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend(reportData));
    const wrongChallenge = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const challengeRes = await verifyWorkerAttestation({
      evidence,
      challengeB: wrongChallenge,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(challengeRes.ok).toBe(false);
    if (!challengeRes.ok) expect(challengeRes.code).toBe('REPORT_DATA_MISMATCH');

    // Unpinned manifest key fails.
    const other = await makeSignedManifest();
    const unpinnedRes = await verifyWorkerAttestation({
      evidence: { ...evidence, manifest: other.manifest },
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(unpinnedRes.ok).toBe(false);
    if (!unpinnedRes.ok) expect(unpinnedRes.code).toBe('MANIFEST_SIGNATURE_INVALID');
  });
});

describe('bidirectional confidential channel, HPKE seal, and queue AEAD', () => {
  it('enforces monotonic seq, direction tags, role binding, and zeroize', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-ch-1',
      quoteHash: 'ab'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const browserCh = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const workerCh = await createConfidentialChannel({
      binding,
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    expect(await workerCh.verifyConfirmTag(await browserCh.confirmTag())).toBe(true);

    const frame0 = await browserCh.sealFrame('rpc.request', { secret: 'canary-ch-1' });
    const opened0 = await workerCh.openFrame<{ secret: string }>(frame0);
    expect(opened0.payload.secret).toBe('canary-ch-1');

    // Replayed frame fails.
    await expect(workerCh.openFrame(frame0)).rejects.toThrow();

    // Reflected direction fails.
    await expect(browserCh.openFrame(frame0)).rejects.toThrow();

    // Tampered ciphertext fails.
    const frame1 = await browserCh.sealFrame('rpc.request', { secret: 'canary-ch-2' });
    const tamperedBytes = fromBase64Url(frame1.ciphertext);
    tamperedBytes[0] ^= 0xff;
    await expect(workerCh.openFrame({ ...frame1, ciphertext: toBase64Url(tamperedBytes) })).rejects.toThrow();

    // Zeroized channel refuses further use.
    browserCh.zeroize();
    await expect(browserCh.sealFrame('rpc.request', { secret: 'x' })).rejects.toThrow();
  });

  it('seals credentials to verified PK_W and binds queue envelopes with strict AAD + keyId mismatch error', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const wrongWorkerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-hpke-1',
      quoteHash: 'cd'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const userKey = await generateWorkspaceUserKey();
    const sealed = await sealWorkerCredentials(binding, workerKeys.publicKeyBase64Url, {
      delegatedDwnSession: { token: 'SECRET_DELEGATE' },
      userKey,
    });
    const unsealed = await unsealWorkerCredentials<{ delegatedDwnSession: { token: string } }>(
      sealed,
      workerKeys.privateKey,
      binding,
    );
    expect(unsealed.delegatedDwnSession.token).toBe('SECRET_DELEGATE');
    await expect(unsealWorkerCredentials(sealed, wrongWorkerKeys.privateKey, binding)).rejects.toThrow();

    const rawK = fromBase64Url(userKey.kUser);
    const otherKey = await generateWorkspaceUserKey();
    const rawOther = fromBase64Url(otherKey.kUser);

    const env = await encryptQueueEnvelope(
      rawK,
      {
        workspace: 'did:dht:owner1',
        jobId: 'job-1',
        keyId: userKey.keyId,
        field: 'submission',
        direction: 'browser_to_worker',
        version: QUEUE_ENVELOPE_VERSION,
      },
      { text: 'CANARY_QUEUE_SECRET' },
    );
    expect(scanForCanary(env, 'CANARY_QUEUE_SECRET')).toBe(false);

    const dec = await decryptQueueEnvelope<{ text: string }>(rawK, env, {
      workspace: 'did:dht:owner1',
      jobId: 'job-1',
      field: 'submission',
      direction: 'browser_to_worker',
    });
    expect(dec.text).toBe('CANARY_QUEUE_SECRET');

    // Swapped field fails.
    await expect(
      decryptQueueEnvelope(
        rawK,
        { ...env, field: 'result' },
        {
          workspace: 'did:dht:owner1',
          jobId: 'job-1',
          field: 'result',
          direction: 'browser_to_worker',
        },
      ),
    ).rejects.toThrow();

    // Wrong keyId throws QueueKeyMismatchError so client refreshes singleton.
    await expect(
      decryptQueueEnvelope(rawOther, env, {
        workspace: 'did:dht:owner1',
        jobId: 'job-1',
        field: 'submission',
        direction: 'browser_to_worker',
      }),
    ).rejects.toBeInstanceOf(QueueKeyMismatchError);
  });
});

describe('ConfidentialTransport end-to-end encrypted RPC + canary inspection', () => {
  afterEach(() => {
    setConfidentialModeForTesting(undefined);
    setConfidentialApiOriginForTesting(undefined);
    setTdxVerifierBackendForTesting(undefined);
    setPinnedManifestKeysForTesting(undefined);
    setImageBuildTimeForTesting(undefined);
    verificationStore.reset();
  });

  it('completes attested handshake and sends zero plaintext canary markers on the wire', async () => {
    const CANARY_PROMPT = 'CANARY-PROMPT-9f28d7a1';
    const CANARY_DELEGATE = 'CANARY-DELEGATE-4e8a1b2c';
    const CANARY_KUSER_HINT = 'CANARY-REPLY-6c5d9a0e';

    setConfidentialModeForTesting(true);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(BUILD_SEC);
    const { manifest, pinnedKey } = await makeSignedManifest();
    setPinnedManifestKeysForTesting([pinnedKey]);

    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const observedRelayTraffic: string[] = [];
    const seenHttpUrls: string[] = [];
    const seenWsProtocols: Array<string | string[] | undefined> = [];
    const seenWsFrames: Array<Record<string, unknown>> = [];
    const jwtPayload = toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({ sub: 'sub_test1234', workspace: 'ws_opaque_123456', deviceId: 'dev_test1234' }),
      ),
    );
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig_test_12345678`;

    // Positive canary detector proof.
    expect(scanForCanary({ leaked: CANARY_PROMPT }, CANARY_PROMPT)).toBe(true);

    class FakeRelayWs implements WebSocketLike {
      readyState = 1;
      private listeners = new Map<string, Set<(ev: any) => void>>();
      private workerChannel?: Awaited<ReturnType<typeof createConfidentialChannel>>;
      private binding?: ConfidentialChannelBinding;

      addEventListener(type: string, listener: (ev: any) => void) {
        let set = this.listeners.get(type);
        if (!set) this.listeners.set(type, (set = new Set()));
        set.add(listener);
      }
      removeEventListener(type: string, listener: (ev: any) => void) {
        this.listeners.get(type)?.delete(listener);
      }
      private emit(type: string, payload: unknown) {
        for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(payload) });
      }
      close() {
        this.readyState = 3;
        this.emit('close', {});
      }
      send(raw: string) {
        observedRelayTraffic.push(raw);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        seenWsFrames.push(parsed);
        void this.handle(parsed);
      }
      private async handle(msg: any) {
        if (msg.type === 'browser_hello') {
          const reportData = await computeReportDataCommitment({
            challengeB: msg.challengeB,
            pkB: msg.pkB,
            pkW: workerKeys.publicKeyBase64Url,
            sessionId: msg.sessionId,
            role: 'worker',
          });
          setTdxVerifierBackendForTesting(makeMockVerifierBackend(reportData));
          this.binding = {
            version: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: msg.sessionId,
            quoteHash: await crypto.subtle
              .digest('SHA-256', new Uint8Array(64).fill(3))
              .then(b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('')),
            challengeB: msg.challengeB,
            pkB: msg.pkB,
            pkW: workerKeys.publicKeyBase64Url,
            role: 'browser',
            peerRole: 'worker',
          };
          this.workerChannel = await createConfidentialChannel({
            binding: this.binding,
            localPrivateKey: workerKeys.privateKey,
            isInitiator: false,
          });
          this.emit('message', ''); // ignored non-json
          const evidence: AttestationEvidenceBundle = {
            schemaVersion: 1,
            quote: toBase64Url(new Uint8Array(64).fill(3)),
            ccel: toBase64Url(new Uint8Array([1, 2, 3])),
            collateral: dummyCollateral,
            guestTimeSeconds: Math.floor(Date.now() / 1000),
            gcpPzid: { projectId: 'enbox-517120', zone: 'us-central1-a', instanceId: '999' },
            pkW: workerKeys.publicKeyBase64Url,
            sessionId: msg.sessionId,
            role: 'worker',
            manifest: (await makeSignedManifest({ expiresAtSeconds: Math.floor(Date.now() / 1000) + 3600 })).manifest,
          };
          // Re-sign manifest with the pinned key so signature matches.
          evidence.manifest = manifest;
          for (const fn of this.listeners.get('message') ?? []) {
            fn({ data: JSON.stringify({ type: 'worker_attestation', evidence }) });
          }
        } else if (msg.type === 'ciphertext_frame' && this.workerChannel && this.binding) {
          const opened = await this.workerChannel.openFrame<any>(msg.frame as ConfidentialChannelFrame);
          if (opened.type === 'confirm') {
            const reply = await this.workerChannel.sealFrame('confirm', {
              confirmTag: await this.workerChannel.confirmTag(),
            });
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: reply }) });
            }
          } else if (opened.type === 'session.seal') {
            const unsealed = await unsealWorkerCredentials<any>(
              opened.payload.envelope,
              workerKeys.privateKey,
              this.binding,
            );
            expect(unsealed.delegatedDwnSession.secretDelegate).toBe(CANARY_DELEGATE);
            expect(unsealed.userKey.kUser).toBe(userKey.kUser);
            const ready = await this.workerChannel.sealFrame('session.ready', {
              requestId: opened.payload.requestId,
              ready: true,
              modules: [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI],
            });
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: ready }) });
            }
          } else if (opened.type === 'rpc.request') {
            expect(opened.payload.body.input.text).toBe(CANARY_PROMPT);
            const resp = await this.workerChannel.sealFrame('rpc.response', {
              requestId: opened.payload.requestId,
              status: 200,
              body: { reply: CANARY_KUSER_HINT },
            });
            const wire = JSON.stringify({ type: 'ciphertext_frame', frame: resp });
            observedRelayTraffic.push(wire);
            for (const fn of this.listeners.get('message') ?? []) fn({ data: wire });
          }
        }
      }
    }

    const transport = new ConfidentialTransport({
      getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
      fetch: async (input, init) => {
        const url = String(input);
        seenHttpUrls.push(url);
        if (init?.body) observedRelayTraffic.push(String(init.body));
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Enbox-Owner')).toBeNull();
        return new Response(
          JSON.stringify({ sessionId: 'sess-e2e-1', browserWsUrl: '/v1/sessions/sess-e2e-1/browser' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
      createWebSocket: (_url, protocols) => {
        seenWsProtocols.push(protocols);
        return new FakeRelayWs();
      },
    });

    const init = await transport.ensureSession('did:dht:owner-test', async () => ({
      delegatedDwnSession: { secretDelegate: CANARY_DELEGATE },
      userKey,
      grantGeneration: 1,
    }));
    expect(init.ready).toBe(true);
    expect(verificationStore.getSnapshot().phase).toBe('active');

    // Verify WebSocket auth uses Sec-WebSocket-Protocol (no token in query string).
    expect(seenWsProtocols).toEqual([['briand-v1', `briand-auth.${fakeJwt}`]]);

    // Verify strict BrowserToRelayMessage frame keys matching private-api/src/contracts.ts.
    const helloFrame = seenWsFrames.find(f => f.type === 'browser_hello')!;
    expect(Object.keys(helloFrame).sort()).toEqual([
      'challengeB',
      'clientTimeMs',
      'deviceId',
      'pkB',
      'sessionId',
      'type',
      'v',
    ]);
    expect(helloFrame.v).toBe(1);
    expect(helloFrame.deviceId).toBe('dev_test1234');
    expect('version' in helloFrame).toBe(false);
    expect('role' in helloFrame).toBe(false);

    const ctFrame = seenWsFrames.find(f => f.type === 'ciphertext_frame')!;
    expect(Object.keys(ctFrame).sort()).toEqual(['deviceId', 'frame', 'sessionId', 'type', 'v']);
    expect(ctFrame.v).toBe(1);
    expect(ctFrame.deviceId).toBe('dev_test1234');

    const rpcResp = await transport.encryptedFetch('/background/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'assistant.turn', input: { text: CANARY_PROMPT } }),
    });
    expect(rpcResp.status).toBe(200);
    expect(await rpcResp.json()).toEqual({ reply: CANARY_KUSER_HINT });

    // Confirm zero plaintext API endpoints and zero canary leaks on the wire!
    expect(seenHttpUrls).toEqual(['https://private-api.briand.app/v1/sessions']);
    for (const chunk of observedRelayTraffic) {
      expect(scanForCanary(chunk, CANARY_PROMPT)).toBe(false);
      expect(scanForCanary(chunk, CANARY_DELEGATE)).toBe(false);
      expect(scanForCanary(chunk, CANARY_KUSER_HINT)).toBe(false);
      expect(scanForCanary(chunk, userKey.kUser)).toBe(false);
    }

    transport.close();
  });

  it('aligns AccountQueueDO job_event SSE shape and opaque workspace IDs', async () => {
    const userKey = await generateWorkspaceUserKey();
    const rawKey = fromBase64Url(userKey.kUser);
    const opaqueJwtWs = 'ws_opaque_claim_99';
    const jwtPayload = toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({ sub: 'sub_12345678', workspace: opaqueJwtWs, deviceId: 'dev_12345678' }),
      ),
    );
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig_1234567890abcdef`;

    expect(await resolveOpaqueWorkspaceId('did:dht:owner-test', { Authorization: `Bearer ${fakeJwt}` })).toBe(
      opaqueJwtWs,
    );
    const hashed = await resolveOpaqueWorkspaceId('did:dht:owner-test');
    expect(hashed).toBe(`ws_${(await sha256Hex('briand-private-workspace-v1:did:dht:owner-test')).slice(0, 32)}`);
    expect(hashed).not.toContain('did:');

    const envelope = await encryptQueueEnvelope(
      rawKey,
      {
        workspace: opaqueJwtWs,
        jobId: 'job-sse-1',
        keyId: userKey.keyId,
        field: 'event',
        direction: 'worker_to_browser',
        version: QUEUE_ENVELOPE_VERSION,
      },
      { topic: 'jobs', jobs: [{ id: 'job-sse-1', status: 'succeeded' }] },
    );

    const sseBody =
      `event: ready\ndata: {"ok":true}\n\n` +
      `event: job_event\ndata: ${JSON.stringify({ jobId: 'job-sse-1', status: 'completed', hasCheckpoint: false, envelope, updatedAtMs: Date.now() })}\n\n` +
      `event: job_deleted\ndata: {"jobId":"job-sse-old"}\n\n`;

    const transport = new ConfidentialTransport({
      getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
      fetch: async () => new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    });

    const controller = new AbortController();
    const res = await transport.openEncryptedChangeStream('did:dht:owner-test', controller.signal, async () => ({
      record: userKey,
      rawBytes: rawKey,
    }));
    const text = await res.text();
    expect(text).toContain('event: ready');
    expect(text).toContain('"topic":"jobs"');
    expect(text).toContain('job-sse-1');
    controller.abort();
  });
});

describe('private static build headers & manifest', () => {
  it('verifies dist-private/_headers and manifest.webmanifest when built', () => {
    const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '../dist-private');
    if (!existsSync(resolve(outDir, '_headers'))) return;
    const headers = readFileSync(resolve(outDir, '_headers'), 'utf8');
    expect(headers).toContain('X-DNS-Prefetch-Control: off');
    expect(headers).toContain('Referrer-Policy: no-referrer');
    expect(headers).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(headers).toContain("frame-src 'self' blob:");
    expect(headers).not.toContain('*.on.briand.app');
    expect(headers).not.toContain('preview.on.briand.app');

    const manifest = JSON.parse(readFileSync(resolve(outDir, 'manifest.webmanifest'), 'utf8'));
    expect(manifest.share_target).toBeUndefined();
    expect(manifest.name).toBe('Private Briand');
  });

  it('builds private AppLiveFrame srcDoc with connect-src none, x-dns-prefetch-control off, and escaped tags', () => {
    expect(PRIVATE_IFRAME_CSP).toContain("connect-src 'none'");
    expect(PRIVATE_IFRAME_CSP).toContain("frame-src 'none'");
    expect(PRIVATE_IFRAME_CSP).toContain("form-action 'none'");
    const html = buildPrivatePreviewSrcDoc(
      {
        key: 'app1:v1',
        appJs: 'console.log("</script>");',
        stylesCss: 'body {} </style><script>alert(1)</script>',
        modules: [],
        fixtures: { note: '</script>' },
      },
      'dark',
    );
    expect(html).toContain('http-equiv="x-dns-prefetch-control" content="off"');
    expect(html).toContain('name="referrer" content="no-referrer"');
    expect(html).toContain("connect-src 'none'");
    expect(html).not.toContain('.on.briand.app');
    expect(html).not.toContain('</script><script>alert(1)</script>');
    expect(html).toContain('<\\/script>');
    expect(html).toContain('<\\/style>');
  });
});
