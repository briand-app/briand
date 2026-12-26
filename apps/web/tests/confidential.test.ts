import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PRIVATE_IFRAME_CSP, buildPrivatePreviewSrcDoc } from '../src/apps/AppLiveFrame';
import * as apiModule from '../src/api';
import { browserBackground, describeBackgroundStage } from '../src/background-client';
import { browserData } from '../src/enbox';
import * as inferenceAuth from '../src/inference-auth';
import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import { ConfidentialBadge } from '../src/confidential/ConfidentialBadge';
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
  RELEASE_MANIFEST_DOMAIN,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  WorkspaceSecretsProtocol,
  checkClockSanity,
  computeGcpMrOwner,
  computeReportDataCommitment,
  constantTimeEqual,
  createConfidentialChannel,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encryptQueueEnvelope,
  generateWorkspaceUserKey,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  selectCanonicalUserKeyRecord,
  serializeReleaseManifestPayload,
  signReleaseManifest,
  standardAppHasSharedAccessWarning,
  unsealWorkerCredentials,
  validateWorkspaceUserKeyRecord,
  type AttestationEvidenceBundle,
  type ConfidentialChannelBinding,
  type ConfidentialChannelFrame,
  type PinnedManifestPublicKey,
  type ReleaseManifestMeasurements,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
  type TdxVerifierBackend,
  type TdxVerifyRequest,
} from '../src/confidential/contracts';
import {
  ConfidentialTransport,
  confidentialTransport,
  resolveOpaqueWorkspaceId,
  type WebSocketLike,
} from '../src/confidential/transport';
import {
  setTdxVerifierBackendForTesting,
  setTdxVerifierLoaderForTesting,
  verificationStore,
  verifyWorkerAttestation,
} from '../src/confidential/verifier';

const NOW_SEC = Math.floor(Date.parse('2026-12-26T04:00:00Z') / 1000);
const BUILD_SEC = Math.floor(Date.parse('2026-12-20T00:00:00Z') / 1000);

const TEST_PROJECT_NUMBER = '123456789012';
const TEST_INSTANCE_ID = '2388010074548373083';
const TEST_ZONE = 'us-central1-a';
const TEST_MEASUREMENTS: ReleaseManifestMeasurements = {
  mrTd: 'aa'.repeat(48),
  rtMr0: '11'.repeat(48),
  rtMr1: '22'.repeat(48),
  rtMr2: '33'.repeat(48),
  rtMr3: '44'.repeat(48),
  expectedCmdline: 'console=ttyS0 root=/dev/dm-0 ro dm-mod.create=verity',
  expectedDmVerityRootHash: 'dd'.repeat(32),
  allowedGcpProjects: ['enbox-517120'],
  allowedGcpZones: [TEST_ZONE],
};

async function makeSignedManifest(
  overrides: Partial<Omit<ReleaseManifestPayload, 'measurements'>> & {
    measurements?: Partial<ReleaseManifestMeasurements>;
  } = {},
  keyId = 'rel-key-1',
): Promise<{
  manifest: SignedReleaseManifest;
  pinnedKey: PinnedManifestPublicKey;
  privateKey: CryptoKey;
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') {
    throw new Error('Unexpected Ed25519 JWK shape.');
  }
  const { measurements: measurementOverrides, ...rest } = overrides;
  const payload: ReleaseManifestPayload = {
    schemaVersion: 1,
    releaseId: 'rel-2026-12-26',
    channel: 'private-experimental',
    imageBuildTimeSeconds: BUILD_SEC,
    expiresAtSeconds: NOW_SEC + 86_400,
    measurements: {
      ...TEST_MEASUREMENTS,
      ...measurementOverrides,
    },
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
      rejectMigratable: true,
    },
    trustRootsSha256: 'cc'.repeat(32),
    buildFingerprint: 'sha256:test-fingerprint',
    ...rest,
  };
  const manifest = await signReleaseManifest(payload, pair.privateKey, keyId);
  return {
    manifest,
    pinnedKey: { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x } },
    privateKey: pair.privateKey,
  };
}

function makeMockVerifierBackend(
  overrides: Partial<{
    mrTd: string;
    mrOwner: string;
    rtMr3: string;
    cmdline: string;
    verityRootHash: string;
    debug: boolean;
    fail: { code: string; reason: string };
  }> = {},
): TdxVerifierBackend {
  return {
    verify(request: TdxVerifyRequest) {
      if (overrides.fail) return { ok: false, ...overrides.fail };
      if (overrides.debug) {
        return { ok: false, code: 'TD_ATTRIBUTES_INVALID', reason: 'TD DEBUG bit is set.' };
      }
      if (!constantTimeEqual(request.expectedReportData, expectedReportDataForMock)) {
        return { ok: false, code: 'REPORT_DATA_MISMATCH', reason: 'Quote report_data does not match.' };
      }
      const mrTd = overrides.mrTd ?? TEST_MEASUREMENTS.mrTd;
      if (mrTd !== request.expectedMrTd) {
        return { ok: false, code: 'MRTD_MISMATCH', reason: 'MR_TD mismatch.' };
      }
      const rtMr3 = overrides.rtMr3 ?? TEST_MEASUREMENTS.rtMr3!;
      if (request.expectedRtMrs?.rtMr3 && rtMr3 !== request.expectedRtMrs.rtMr3) {
        return { ok: false, code: 'RTMR_MISMATCH', reason: 'RT_MR[3] mismatch.' };
      }
      if ((overrides.cmdline ?? TEST_MEASUREMENTS.expectedCmdline) !== request.expectedCmdline) {
        return { ok: false, code: 'CCEL_CMDLINE_MISMATCH', reason: 'CCEL cmdline mismatch.' };
      }
      if (
        (overrides.verityRootHash ?? TEST_MEASUREMENTS.expectedDmVerityRootHash) !== request.expectedDmVerityRootHash
      ) {
        return { ok: false, code: 'CCEL_VERITY_MISMATCH', reason: 'CCEL dm-verity root hash mismatch.' };
      }
      return {
        ok: true,
        tcbStatus: 'UpToDate',
        advisoryIds: [],
        mrTd,
        mrOwner: overrides.mrOwner ?? '00'.repeat(48),
        rtMrs: {
          rtMr0: TEST_MEASUREMENTS.rtMr0!,
          rtMr1: TEST_MEASUREMENTS.rtMr1!,
          rtMr2: TEST_MEASUREMENTS.rtMr2!,
          rtMr3,
        },
        quoteVersion: 4,
        ccelVerified: true,
      };
    },
  };
}

let expectedReportDataForMock = new Uint8Array(64);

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
    const validated = await validateWorkspaceUserKeyRecord(k1.record);
    expect(validated.keyId).toBe(k1.keyId);
    expect(k1.keyId).toBe(await deriveUserKeyId(k1.keyBytes));
    expect(k1.keyId).toBe(await deriveUserKeyId(fromBase64Url(k1.record.kUser)));

    const winner = selectCanonicalUserKeyRecord([
      { id: 'rec-b', dateCreated: '2026-12-26T01:00:00Z', data: k1.record },
      { id: 'rec-a', dateCreated: '2026-12-26T01:00:00Z', data: k2.record },
      { id: 'rec-z', dateCreated: '2026-12-26T00:59:59Z', data: k3.record },
    ]);
    expect(winner?.id).toBe('rec-z');

    const tieWinner = selectCanonicalUserKeyRecord([
      { id: 'rec-b', dateCreated: '2026-12-26T01:00:00Z', data: k1.record },
      { id: 'rec-a', dateCreated: '2026-12-26T01:00:00Z', data: k2.record },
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
      ['https://private-api.briand.app/api/account/other', 'GET'],
      ['https://private-api.briand.app/api/usage', 'GET'],
      ['https://private-api.briand.app/api/entitlements/other', 'POST'],
      ['https://private-api.briand.app/api/onboarding/storage-handoff/short', 'GET'],
      ['https://private-api.briand.app/api/fleet/workers', 'GET'],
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

  it('allows only non-content relay, auth, invite-code, queue, and session routes', () => {
    const allowed: Array<[string, string]> = [
      ['https://private-api.briand.app/healthz', 'GET'],
      ['https://private-api.briand.app/api/status', 'GET'],
      ['https://private-api.briand.app/api/auth/challenge', 'POST'],
      ['https://private-api.briand.app/api/auth/session', 'POST'],
      ['https://private-api.briand.app/api/auth/logout', 'POST'],
      ['https://private-api.briand.app/api/onboarding/storage-handoff', 'POST'],
      ['https://private-api.briand.app/api/onboarding/storage-handoff/abc123def456', 'GET'],
      ['https://private-api.briand.app/api/onboarding/storage-handoff/abc123def456', 'DELETE'],
      ['https://private-api.briand.app/api/onboarding/storage-handoff/abc123def456/claim', 'POST'],
      ['https://private-api.briand.app/api/entitlements/redeem', 'POST'],
      ['https://private-api.briand.app/api/account/overview', 'GET'],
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

describe('ConfidentialBadge idle vs verifying and auth-before-session ordering', () => {
  beforeEach(() => {
    setConfidentialModeForTesting(true);
    verificationStore.reset();
  });
  afterEach(() => {
    setConfidentialModeForTesting(undefined);
    verificationStore.reset();
  });

  it('renders static Private mode badge when idle and spinning Verifying badge only when verifying', () => {
    const idleHtml = renderToStaticMarkup(createElement(ConfidentialBadge));
    expect(idleHtml).toContain('data-phase="idle"');
    expect(idleHtml).toContain('Private mode');
    expect(idleHtml).not.toContain('Verifying');
    expect(idleHtml).not.toContain('spin');

    verificationStore.publish({ phase: 'verifying' });
    const verifyingHtml = renderToStaticMarkup(createElement(ConfidentialBadge));
    expect(verifyingHtml).toContain('data-phase="verifying"');
    expect(verifyingHtml).toContain('Verifying');
    expect(verifyingHtml).toContain('spin');

    expect(describeBackgroundStage('starting_workspace')).toEqual({
      title: 'Starting your private workspace…',
      detail: 'Booting and verifying your isolated Intel TDX workspace — cold startup takes about 45–60 seconds.',
      short: 'Starting private workspace…',
    });
  });

  it('authenticates via ensureInferenceSession before confidentialTransport.ensureSession and retries once on 401', async () => {
    const owner = 'did:dht:owner-auth-order';
    const fakeEnbox = { connectedDid: owner, delegateDid: 'did:jwk:delegate-order' } as any;
    const events: string[] = [];

    const snapSpy = spyOn(browserData, 'getSnapshot').mockReturnValue({
      phase: 'connected',
      did: owner,
      delegateDid: 'did:jwk:delegate-order',
    } as any);
    const accessSpy = spyOn(browserData, 'access').mockResolvedValue(fakeEnbox);
    const localAccessSpy = spyOn(browserData, 'localAccess').mockResolvedValue(fakeEnbox);
    const authSpy = spyOn(inferenceAuth, 'ensureInferenceSession').mockImplementation(async () => {
      events.push('ensureInferenceSession');
      return {
        authenticated: true,
        principal: 'did:jwk:delegate-order',
        ownerDid: owner,
        canManageWorkspace: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        inferenceReady: true,
      } as any;
    });
    const clearSpy = spyOn(apiModule, 'clearInferenceSessionToken').mockImplementation(() => {
      events.push('clearInferenceSessionToken');
    });
    const retrySpy = spyOn(inferenceAuth, 'retrySignInNow').mockImplementation(() => {
      events.push('retrySignInNow');
    });
    let sessionAttempts = 0;
    const sessionSpy = spyOn(confidentialTransport, 'ensureSession').mockImplementation(async () => {
      sessionAttempts += 1;
      events.push(`ensureSession:${sessionAttempts}`);
      if (sessionAttempts === 1) {
        const err = new Error('Unauthorized') as Error & { status?: number };
        err.status = 401;
        throw err;
      }
      return { ready: true, modules: [BRIAND_PRIVATE_PROTOCOL_URI] };
    });

    try {
      await browserBackground.ensureReady();
      expect(events).toEqual([
        'ensureInferenceSession',
        'ensureSession:1',
        'clearInferenceSessionToken',
        'retrySignInNow',
        'ensureInferenceSession',
        'ensureSession:2',
      ]);
    } finally {
      sessionSpy.mockRestore();
      retrySpy.mockRestore();
      clearSpy.mockRestore();
      authSpy.mockRestore();
      localAccessSpy.mockRestore();
      accessSpy.mockRestore();
      snapSpy.mockRestore();
    }
  });
});

describe('offline attestation verification & clock sanity', () => {
  beforeEach(() => {
    setImageBuildTimeForTesting(BUILD_SEC);
  });
  afterEach(() => {
    setTdxVerifierBackendForTesting(undefined);
    setTdxVerifierLoaderForTesting(undefined);
    setPinnedManifestKeysForTesting(undefined);
    setImageBuildTimeForTesting(undefined);
    verificationStore.reset();
  });

  it('serializes release manifests using @briand/shared domain-separated canonical JSON', async () => {
    const { manifest } = await makeSignedManifest();
    const serialized = new TextDecoder().decode(serializeReleaseManifestPayload(manifest.payload));
    expect(serialized.startsWith(`${RELEASE_MANIFEST_DOMAIN}\0{`)).toBe(true);
    const parsedJson = serialized.slice(RELEASE_MANIFEST_DOMAIN.length + 1);
    const keys = Object.keys(JSON.parse(parsedJson) as Record<string, unknown>);
    expect(keys).toEqual([...keys].sort());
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
      expect(beforeBuild.code).toBe('CLOCK_BEFORE_IMAGE_BUILD');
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
    setTdxVerifierLoaderForTesting(async () => {
      throw new Error('Offline TDX WASM verifier unavailable in test.');
    });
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

  it('fails closed in real @briand/tdx-verifier WASM backend on synthetic invalid quote', async () => {
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKey } = await makeSignedManifest({ measurements: { allowedMrOwners: [mrOwner] } });
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const evidence: AttestationEvidenceBundle = {
      schemaVersion: 1,
      quote: toBase64Url(new Uint8Array(64).fill(7)),
      ccel: toBase64Url(new Uint8Array([1, 2, 3])),
      collateral: dummyCollateral,
      guestTimeSeconds: NOW_SEC,
      gcpPzid: {
        projectId: 'enbox-517120',
        projectNumber: TEST_PROJECT_NUMBER,
        zone: TEST_ZONE,
        instanceId: TEST_INSTANCE_ID,
      },
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-real-wasm-invalid',
      role: 'worker',
      manifest,
    };
    const res = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-real-wasm-invalid',
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).not.toBe('VERIFIER_UNAVAILABLE');
    expect(verificationStore.getSnapshot().phase).toBe('failed');
  });

  it('rejects DEBUG=1, tampered manifest, wrong RT_MR[3], altered CCEL cmdline, and swapped challenge', async () => {
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKey } = await makeSignedManifest({ measurements: { allowedMrOwners: [mrOwner] } });
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const sessionId = 'sess-valid-1';
    expectedReportDataForMock = await computeReportDataCommitment({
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
      gcpPzid: {
        projectId: 'enbox-517120',
        projectNumber: TEST_PROJECT_NUMBER,
        zone: TEST_ZONE,
        instanceId: TEST_INSTANCE_ID,
      },
      pkW: workerKeys.publicKeyBase64Url,
      sessionId,
      role: 'worker',
      manifest,
    };

    // Valid baseline passes and updates badge store to 'active' with clockSkewSeconds.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
    const okRes = await verifyWorkerAttestation({
      evidence,
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.clockSkewSeconds).toBe(0);
    expect(verificationStore.getSnapshot().phase).toBe('active');
    expect(verificationStore.getSnapshot().clockSkewSeconds).toBe(0);

    // DEBUG=1 fails.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner, debug: true }));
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
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner, rtMr3: 'ff'.repeat(48) }));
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

    // Altered CCEL cmdline fails.
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner, cmdline: 'console=ttyS0 init=/bin/sh' }));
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
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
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

    // Tampered manifest with pinned keyId fails signature check.
    const other = await makeSignedManifest({ measurements: { allowedMrOwners: [mrOwner] } });
    const tamperedRes = await verifyWorkerAttestation({
      evidence: { ...evidence, manifest: other.manifest },
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) expect(tamperedRes.code).toBe('MANIFEST_SIGNATURE_INVALID');

    // Unpinned manifest keyId fails trust check.
    const unpinnedKeyManifest = await makeSignedManifest({ measurements: { allowedMrOwners: [mrOwner] } }, 'rel-key-2');
    const unpinnedRes = await verifyWorkerAttestation({
      evidence: { ...evidence, manifest: unpinnedKeyManifest.manifest },
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(unpinnedRes.ok).toBe(false);
    if (!unpinnedRes.ok) expect(unpinnedRes.code).toBe('MANIFEST_KEY_UNTRUSTED');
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
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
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
      userKey: userKey.record,
    });
    const unsealed = await unsealWorkerCredentials<{ delegatedDwnSession: { token: string } }>(
      sealed,
      workerKeys.privateKey,
      binding,
    );
    expect(unsealed.delegatedDwnSession.token).toBe('SECRET_DELEGATE');
    await expect(unsealWorkerCredentials(sealed, wrongWorkerKeys.privateKey, binding)).rejects.toThrow();

    const rawK = userKey.keyBytes;
    const otherKey = await generateWorkspaceUserKey();
    const rawOther = otherKey.keyBytes;

    const env = await encryptQueueEnvelope(
      rawK,
      {
        workspace: 'did:dht:owner1',
        jobId: 'job-1',
        keyId: userKey.keyId,
        field: 'submission',
        direction: 'browser_to_worker',
      },
      { text: 'CANARY_QUEUE_SECRET' },
    );
    expect(scanForCanary(env, 'CANARY_QUEUE_SECRET')).toBe(false);

    const dec = await decryptQueueEnvelope<{ text: string }>(rawK, env, {
      workspace: 'did:dht:owner1',
      jobId: 'job-1',
      keyId: userKey.keyId,
      field: 'submission',
      direction: 'browser_to_worker',
      version: QUEUE_ENVELOPE_VERSION,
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
          keyId: userKey.keyId,
          field: 'result',
          direction: 'browser_to_worker',
          version: QUEUE_ENVELOPE_VERSION,
        },
      ),
    ).rejects.toThrow();

    // Wrong keyId throws QueueKeyMismatchError so client refreshes singleton.
    await expect(
      decryptQueueEnvelope(rawOther, env, {
        workspace: 'did:dht:owner1',
        jobId: 'job-1',
        keyId: otherKey.keyId,
        field: 'submission',
        direction: 'browser_to_worker',
        version: QUEUE_ENVELOPE_VERSION,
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

    const nowSec = Math.floor(Date.now() / 1000);
    setConfidentialModeForTesting(true);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKey } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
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

    const seenRpcPaths: string[] = [];
    const expectedAllowedProtocols = [BRIAND_PRIVATE_PROTOCOL_URI, 'https://enbox.id/modules/tasks/v1'];
    let fakeWsInstance: FakeRelayWs | undefined;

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
          expectedReportDataForMock = await computeReportDataCommitment({
            challengeB: msg.challengeB,
            pkB: msg.pkB,
            pkW: workerKeys.publicKeyBase64Url,
            sessionId: msg.sessionId,
            role: 'worker',
          });
          setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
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
            binding: { ...this.binding, role: 'worker', peerRole: 'browser' },
            localPrivateKey: workerKeys.privateKey,
            isInitiator: false,
          });
          this.emit('message', ''); // ignored non-json
          const evidence: AttestationEvidenceBundle = {
            schemaVersion: 1,
            quote: toBase64Url(new Uint8Array(64).fill(3)),
            ccel: toBase64Url(new Uint8Array([1, 2, 3])),
            collateral: dummyCollateral,
            guestTimeSeconds: nowSec,
            gcpPzid: {
              projectId: 'enbox-517120',
              projectNumber: TEST_PROJECT_NUMBER,
              zone: TEST_ZONE,
              instanceId: TEST_INSTANCE_ID,
            },
            pkW: workerKeys.publicKeyBase64Url,
            sessionId: msg.sessionId,
            role: 'worker',
            manifest,
          };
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
            expect(unsealed.userKey.kUser).toBe(userKey.record.kUser);
            expect(unsealed.allowedProtocols).toEqual(expectedAllowedProtocols);
            const ready = await this.workerChannel.sealFrame('session.ready', {
              requestId: opened.payload.requestId,
              ready: true,
              modules: [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI],
            });
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: ready }) });
            }
          } else if (opened.type === 'rpc.request') {
            seenRpcPaths.push(String(opened.payload.path));
            if (opened.payload.body?.input?.text !== undefined) {
              expect(opened.payload.body.input.text).toBe(CANARY_PROMPT);
            }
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
      async pushEncryptedEvent(topic: string, detail: unknown) {
        if (!this.workerChannel) return;
        const frame = await this.workerChannel.sealFrame('event', { topic, detail });
        const wire = JSON.stringify({ type: 'ciphertext_frame', frame });
        for (const fn of this.listeners.get('message') ?? []) fn({ data: wire });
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
        if (url.endsWith('/v1/queue/stream')) {
          return new Response(
            new ReadableStream({
              start() {
                // Intentionally emits no upstream `ready` frame to prove immediate client `ready`.
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({ sessionId: 'sess-e2e-1', browserWsUrl: '/v1/sessions/sess-e2e-1/browser' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
      createWebSocket: (_url, protocols) => {
        seenWsProtocols.push(protocols);
        fakeWsInstance = new FakeRelayWs();
        return fakeWsInstance;
      },
    });

    const init = await transport.ensureSession('did:dht:owner-test', async () => ({
      delegatedDwnSession: { secretDelegate: CANARY_DELEGATE, scopeProtocols: expectedAllowedProtocols },
      userKey: userKey.record,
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

    await transport.encryptedFetch('connectors');
    await transport.encryptedFetch('/api/background/jobs');
    await transport.encryptedFetch('/v1/sessions');
    await transport.encryptedFetch('/confidential/key-locker');
    expect(seenRpcPaths).toEqual([
      '/api/background/jobs',
      '/api/connectors',
      '/api/background/jobs',
      '/v1/sessions',
      '/confidential/key-locker',
    ]);

    // Verify openEncryptedChangeStream emits `ready` immediately and forwards encrypted WS `event` frames.
    const streamController = new AbortController();
    const sseResp = await transport.openEncryptedChangeStream(
      'did:dht:owner-test',
      streamController.signal,
      async () => ({ record: userKey.record, rawBytes: userKey.keyBytes }),
    );
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = decoder.decode((await reader.read()).value);
    expect(firstChunk).toBe('event: ready\ndata: {"encrypted":true}\n\n');

    await fakeWsInstance!.pushEncryptedEvent('jobs', { jobs: [{ id: 'job-live-1', status: 'running' }] });
    const secondChunk = decoder.decode((await reader.read()).value);
    expect(secondChunk).toContain('event: change\n');
    expect(secondChunk).toContain('"topic":"jobs"');
    expect(secondChunk).toContain('"job-live-1"');
    streamController.abort();
    await reader.cancel().catch(() => {});

    // Confirm zero plaintext API endpoints and zero canary leaks on the wire!
    expect(seenHttpUrls).toEqual([
      'https://private-api.briand.app/v1/sessions',
      'https://private-api.briand.app/v1/queue/stream',
    ]);
    for (const chunk of observedRelayTraffic) {
      expect(scanForCanary(chunk, CANARY_PROMPT)).toBe(false);
      expect(scanForCanary(chunk, CANARY_DELEGATE)).toBe(false);
      expect(scanForCanary(chunk, CANARY_KUSER_HINT)).toBe(false);
      expect(scanForCanary(chunk, userKey.record.kUser)).toBe(false);
    }

    transport.close();
  });

  it('re-sends browser_hello once when session_state reports workerConnected before worker_attestation', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    setConfidentialModeForTesting(true);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKey } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
    setPinnedManifestKeysForTesting([pinnedKey]);

    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const jwtPayload = toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({ sub: 'sub_cold1234', workspace: 'ws_cold_12345678', deviceId: 'dev_cold1234' }),
      ),
    );
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig_cold_12345678`;
    let helloCount = 0;

    class ColdStartRelayWs implements WebSocketLike {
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
      private emit(payload: unknown) {
        for (const fn of this.listeners.get('message') ?? []) fn({ data: JSON.stringify(payload) });
      }
      close() {
        this.readyState = 3;
        for (const fn of this.listeners.get('close') ?? []) fn({});
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as any;
        void this.handle(msg);
      }
      private async handle(msg: any) {
        if (msg.type === 'browser_hello') {
          helloCount += 1;
          if (helloCount === 1) {
            // Simulate cold VM connecting after initial hello, then duplicate workerConnected signal.
            this.emit({ type: 'session_state', workerConnected: true });
            this.emit({ type: 'session_state', workerConnected: true });
            return;
          }
          expectedReportDataForMock = await computeReportDataCommitment({
            challengeB: msg.challengeB,
            pkB: msg.pkB,
            pkW: workerKeys.publicKeyBase64Url,
            sessionId: msg.sessionId,
            role: 'worker',
          });
          setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
          this.binding = {
            version: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: msg.sessionId,
            quoteHash: await crypto.subtle
              .digest('SHA-256', new Uint8Array(64).fill(5))
              .then(b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('')),
            challengeB: msg.challengeB,
            pkB: msg.pkB,
            pkW: workerKeys.publicKeyBase64Url,
            role: 'browser',
            peerRole: 'worker',
          };
          this.workerChannel = await createConfidentialChannel({
            binding: { ...this.binding, role: 'worker', peerRole: 'browser' },
            localPrivateKey: workerKeys.privateKey,
            isInitiator: false,
          });
          const evidence: AttestationEvidenceBundle = {
            schemaVersion: 1,
            quote: toBase64Url(new Uint8Array(64).fill(5)),
            ccel: toBase64Url(new Uint8Array([1, 2, 3])),
            collateral: dummyCollateral,
            guestTimeSeconds: nowSec,
            gcpPzid: {
              projectId: 'enbox-517120',
              projectNumber: TEST_PROJECT_NUMBER,
              zone: TEST_ZONE,
              instanceId: TEST_INSTANCE_ID,
            },
            pkW: workerKeys.publicKeyBase64Url,
            sessionId: msg.sessionId,
            role: 'worker',
            manifest,
          };
          this.emit({ type: 'worker_attestation', evidence });
        } else if (msg.type === 'ciphertext_frame' && this.workerChannel && this.binding) {
          const opened = await this.workerChannel.openFrame<any>(msg.frame as ConfidentialChannelFrame);
          if (opened.type === 'confirm') {
            const reply = await this.workerChannel.sealFrame('confirm', {
              confirmTag: await this.workerChannel.confirmTag(),
            });
            this.emit({ type: 'ciphertext_frame', frame: reply });
          } else if (opened.type === 'session.seal') {
            const ready = await this.workerChannel.sealFrame('session.ready', {
              requestId: opened.payload.requestId,
              ready: true,
              modules: [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI],
            });
            this.emit({ type: 'ciphertext_frame', frame: ready });
          }
        }
      }
    }

    const transport = new ConfidentialTransport({
      getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
      fetch: async () =>
        new Response(JSON.stringify({ sessionId: 'sess-cold-1', browserWsUrl: '/v1/sessions/sess-cold-1/browser' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      createWebSocket: () => new ColdStartRelayWs(),
    });

    const init = await transport.ensureSession('did:dht:owner-cold', async () => ({
      delegatedDwnSession: { secretDelegate: 'cold-delegate' },
      userKey: userKey.record,
      grantGeneration: 1,
    }));
    expect(init.ready).toBe(true);
    expect(helloCount).toBe(2);
    transport.close();
  });

  it('aligns AccountQueueDO job_event SSE shape and opaque workspace IDs', async () => {
    const userKey = await generateWorkspaceUserKey();
    const rawKey = userKey.keyBytes;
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
      record: userKey.record,
      rawBytes: rawKey,
    }));
    const text = await res.text();
    expect(text.match(/event: ready/g)?.length).toBe(1);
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
