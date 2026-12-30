import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalizePrivateStaticBuild } from '../scripts/build-private.mjs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import AppLiveFrame from '../src/apps/AppLiveFrame';
import { ChangeStream } from '../src/change-stream';
import * as apiModule from '../src/api';
import { gatewayApi, setConfidentialEnsureReady } from '../src/approval-service';
import { browserBackground, describeBackgroundStage } from '../src/background-client';
import { settleStoppedBackgroundJobs } from '../src/use-background-jobs';
import { clearOwnerWorkspaceStores, refreshSharedApps } from '../src/workspace-stores';
import { browserData } from '../src/enbox';
import { errorText } from '../src/error-text';
import * as inferenceAuth from '../src/inference-auth';
import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import { REKOR_COOLING_OFF_SECONDS } from '@briand/shared/rekor-proof';
import { createSyntheticRekorAuthority } from '@briand/shared/test-helpers/enclave-crypto-fixture';
import { ConfidentialBadge } from '../src/confidential/ConfidentialBadge';
import { buildConfidentialSetupBundle, presetKindForConnector } from '../src/connectors/connector-helpers';
import { BackgroundAccessTopbarBanner, KeyLockerSettingsSection } from '../src/confidential/KeyLockerSettingsSection';
import { OnboardingFlow } from '../src/shell/OnboardingFlow';
import {
  enrollKeyLocker,
  getCachedKeyLockerStatus,
  needsKeyLockerMcpWake,
  normalizeActionStatus,
  purgeKeyLockerBundle,
  readKeyLockerWasEnrolled,
  refreshKeyLockerStatus,
  resetKeyLockerStatusCacheForTesting,
  sendSealedKeyLockerAction,
  setKeyLockerOptOutSealed,
  writeKeyLockerWasEnrolled,
} from '../src/confidential/key-locker-client';
import {
  captureExternalOAuthConsentLaunch,
  clearPendingConfidentialOAuthConsent,
  isSafeOAuthRedirectUrl,
  parseConfidentialOAuthConsentParams,
} from '../src/confidential/oauth-consent-state';
import { RoutinesPanel } from '../src/inbox/RoutinesPanel';
import { MemoryDreamingSection } from '../src/settings/MemoryDreamingSection';
import {
  mintDedicatedKeyLockerSessionForClient,
  verifyRemoteKeyLockerDelegateGrants,
} from '../src/enbox/remote-grants';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { buildKeyLockerPermissionScopes } from '@briand/shared/key-locker-scope';
import * as walletApprovalDialog from '../src/wallet/WalletApprovalDialog';
import { DidJwk } from '@enbox/dids';
import { verifyEnvelopeSenderAuth } from '../src/confidential/contracts';
import { PausedCheckpointsBanner, describePausedCheckpoints } from '../src/confidential/PausedCheckpointsBanner';
import { executeCleanForget } from '../src/purge-service';
import {
  dismissStaleReviewNotice,
  getReviewRequestState,
  getStaleReviewNotice,
  resetReviewStoreState,
  submitReviewDecisions,
} from '../src/inbox/review-store';
import {
  ConfidentialEgressBlockedError,
  assertConfidentialUrlAllowed,
  getConfidentialMcpOrigin,
  getConfidentialMcpUrl,
  getExpectedReleaseChannel,
  isConfidentialRequestAllowed,
  setConfidentialApiOriginForTesting,
  setConfidentialMcpOriginForTesting,
  setExpectedReleaseChannelForTesting,
  setExpectedTrustRootsSha256ForTesting,
  setImageBuildTimeForTesting,
  setKeyLockerEnabledForTesting,
  setPinnedManifestKeysForTesting,
  setPinnedRekorLoggingKeysForTesting,
  setPinnedRekorLogsForTesting,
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
  cosignReleaseManifest,
  createConfidentialChannel,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encryptQueueEnvelope,
  generateWorkspaceUserKey,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  selectCanonicalUserKeyRecord,
  serializeReleaseManifestPayload,
  unsealWorkerCredentials,
  validateWorkspaceUserKeyRecord,
  type AttestationEvidenceBundle,
  type ConfidentialChannelBinding,
  type ConfidentialChannelFrame,
  type PinnedManifestPublicKey,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
  type ReleaseManifestMeasurements,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
  type TdxVerifierBackend,
  type TdxVerifyRequest,
} from '../src/confidential/contracts';
import {
  ConfidentialTransport,
  clearSavedConfidentialSession,
  confidentialTransport,
  readSavedConfidentialSession,
  readStoredKeyLockerOptOut,
  resolveOpaqueWorkspaceId,
  isVmFaultAttestationCode,
  writeStoredKeyLockerOptOut,
  type WebSocketLike,
} from '../src/confidential/transport';
import {
  clearCachedWorkspaceUserKey,
  ensureWorkspaceUserKey,
  getActiveInternalWorkspaceBundle,
  getCachedWorkspaceUserKey,
  setCachedWorkspaceUserKeyForTesting,
} from '../src/confidential/vault';
import {
  setTdxVerifierBackendForTesting,
  setTdxVerifierLoaderForTesting,
  verificationStore,
  verifyKeyLockerAttestation,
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
  expectedCmdline: `console=ttyS0 root=/dev/dm-0 ro roothash=${'dd'.repeat(32)} briand.role=worker`,
  expectedDmVerityRootHash: 'dd'.repeat(32),
  allowedGcpProjects: [TEST_PROJECT_NUMBER],
  allowedGcpZones: [TEST_ZONE],
};

let cachedTestRekorPromise:
  | Promise<{
      pinnedLog: PinnedRekorLogKey;
      pinnedLoggingKey: PinnedRekorLoggingKey;
      makeProof: (payload: ReleaseManifestPayload, integratedTime?: number) => Promise<RekorTransparencyProof>;
    }>
  | undefined;

function getTestRekorAuthority() {
  cachedTestRekorPromise ??= createSyntheticRekorAuthority({
    origin: 'rekor.sigstore.dev - 4550998590437189948',
    logIndex: 4_616_970_053,
    loggingKeyId: 'web-test-rekor-p256',
  }).then(({ pinnedLog, pinnedLoggingKey, buildRekorProof }) => ({
    pinnedLog,
    pinnedLoggingKey,
    makeProof: (
      payload: ReleaseManifestPayload,
      integratedTime = Math.min(NOW_SEC, Math.floor(Date.now() / 1000)) - 30,
    ) => buildRekorProof(payload, integratedTime),
  }));
  return cachedTestRekorPromise;
}

async function makeSignedManifest(
  overrides: Partial<Omit<ReleaseManifestPayload, 'measurements'>> & {
    measurements?: Partial<ReleaseManifestMeasurements>;
  } = {},
  keyId = 'rel-key-1',
): Promise<{
  manifest: SignedReleaseManifest;
  pinnedKey: PinnedManifestPublicKey;
  pinnedKeys: PinnedManifestPublicKey[];
  privateKey: CryptoKey;
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') {
    throw new Error('Unexpected Ed25519 JWK shape.');
  }
  const pair2 = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk2 = await crypto.subtle.exportKey('jwk', pair2.publicKey);
  if (jwk2.kty !== 'OKP' || jwk2.crv !== 'Ed25519' || typeof jwk2.x !== 'string') {
    throw new Error('Unexpected Ed25519 JWK shape.');
  }
  const keyId2 = `${keyId}-cosign-2`;
  const { measurements: measurementOverrides, ...rest } = overrides;
  const payload: ReleaseManifestPayload = {
    schemaVersion: 1,
    releaseId: 'rel-2026-12-26',
    channel: 'private-experimental',
    role: 'worker',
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
    secureBootMode: 'custom-uefi',
    buildFingerprint: 'sha256:test-fingerprint',
    ...rest,
  };
  const rekor = await getTestRekorAuthority();
  setPinnedRekorLogsForTesting([rekor.pinnedLog]);
  setPinnedRekorLoggingKeysForTesting([rekor.pinnedLoggingKey]);
  const proof = await rekor.makeProof(payload);
  const manifest = await cosignReleaseManifest(
    payload,
    [
      { keyId, privateKey: pair.privateKey },
      { keyId: keyId2, privateKey: pair2.privateKey },
    ],
    { transparencyProof: proof },
  );
  const pinnedKey: PinnedManifestPublicKey = { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x } };
  const pinnedKey2: PinnedManifestPublicKey = {
    keyId: keyId2,
    publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk2.x },
  };
  return {
    manifest,
    pinnedKey,
    pinnedKeys: [pinnedKey, pinnedKey2],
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

  it('never calls records.create on transient DWN query failure or unreadable existing K_user record', async () => {
    const owner = 'did:dht:owner-vault-outage';
    clearCachedWorkspaceUserKey(owner);
    let createCalls = 0;

    const makeMockApi = (
      queryImpl: (opts: {
        from?: string;
      }) => Promise<{ records: Array<{ id: string; dateCreated: string; value(): Promise<unknown> }> }>,
    ) =>
      ({
        using: () => ({
          records: {
            query: (_type: string, opts: { from?: string }) => queryImpl(opts),
            create: async () => {
              createCalls += 1;
              return {};
            },
          },
        }),
      }) as any;

    // 1) Transient remote failure must throw without creating a competing K_user.
    await expect(
      ensureWorkspaceUserKey(
        makeMockApi(async opts => {
          if (opts.from) throw new Error('DWN timeout');
          return { records: [] };
        }),
        owner,
      ),
    ).rejects.toThrow();
    expect(createCalls).toBe(0);

    // 2) Unreadable existing record must refuse to overwrite/create a new K_user.
    await expect(
      ensureWorkspaceUserKey(
        makeMockApi(async () => ({
          records: [
            {
              id: 'rec-corrupt',
              dateCreated: '2026-12-26T00:00:00Z',
              value: async () => {
                throw new Error('decrypt failed');
              },
            },
          ],
        })),
        owner,
      ),
    ).rejects.toThrow();
    expect(createCalls).toBe(0);
    clearCachedWorkspaceUserKey(owner);
  });
});

describe('confidential egress allowlist & canary guard', () => {
  beforeEach(() => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
  });
  afterEach(() => {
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
    verificationStore.reset();
  });
  afterEach(() => {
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
      detail:
        'Booting and verifying your isolated Intel TDX workspace (~45–60 seconds). If your screen locks, it will reconnect automatically when you wake it.',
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

  it('short-circuits ensureReady when confidential channel is open and resets to idle on subscribeClose', async () => {
    const owner = 'did:dht:owner-open-short-circuit';
    let closeCb: ((closedOwner?: string) => void) | undefined;
    const localTransport = new ConfidentialTransport();
    const unsub = localTransport.subscribeClose(closedOwner => {
      closeCb?.(closedOwner);
    });
    unsub();

    const snapSpy = spyOn(browserData, 'getSnapshot').mockReturnValue({
      phase: 'connected',
      did: owner,
      delegateDid: 'did:jwk:delegate-open',
    } as any);
    const localAccessSpy = spyOn(browserData, 'localAccess').mockResolvedValue({
      connectedDid: owner,
      delegateDid: 'did:jwk:delegate-open',
    } as any);
    const accessSpy = spyOn(browserData, 'access').mockResolvedValue({
      connectedDid: owner,
      delegateDid: 'did:jwk:delegate-open',
    } as any);
    const authSpy = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue({
      authenticated: true,
      principal: 'did:jwk:delegate-open',
      ownerDid: owner,
      canManageWorkspace: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      inferenceReady: true,
    } as any);
    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(true);
    const sessionSpy = spyOn(confidentialTransport, 'ensureSession').mockResolvedValue({
      ready: true,
      modules: [BRIAND_PRIVATE_PROTOCOL_URI],
    });
    const subSpy = spyOn(confidentialTransport, 'subscribeClose');
    const nowSpy = spyOn(Date, 'now');

    try {
      // Capture browserBackground's close listener by triggering connect on an open confidential channel.
      let t = 1_000_000;
      nowSpy.mockImplementation(() => t);
      await browserBackground.ensureReady();
      expect(browserBackground.getSnapshot().phase).toBe('ready');
      expect(sessionSpy).toHaveBeenCalledTimes(0);

      // Advance well past 60s: ensureReady must still short-circuit immediately.
      t += 120_000;
      await browserBackground.ensureReady();
      expect(browserBackground.getSnapshot().phase).toBe('ready');
      expect(authSpy).toHaveBeenCalledTimes(0);
      expect(localAccessSpy).toHaveBeenCalledTimes(0);
      expect(sessionSpy).toHaveBeenCalledTimes(0);

      // Simulate unexpected close event through confidentialTransport's listeners.
      const listeners = (confidentialTransport as any).closeListeners as Set<(o?: string) => void>;
      for (const listener of listeners) listener(owner);
      expect(browserBackground.getSnapshot().phase).toBe('idle');
    } finally {
      closeCb = undefined;
      subSpy.mockRestore();
      nowSpy.mockRestore();
      sessionSpy.mockRestore();
      openSpy.mockRestore();
      authSpy.mockRestore();
      accessSpy.mockRestore();
      localAccessSpy.mockRestore();
      snapSpy.mockRestore();
    }
  });

  it('refreshes grants in place via refreshSessionGrants without forceNew and rejects missing approved modules', async () => {
    const owner = 'did:dht:owner-refresh-inplace';
    const extraModule = 'https://enbox.id/modules/tasks/v1';
    const fakeEnbox = { connectedDid: owner, delegateDid: 'did:jwk:delegate-refresh' } as any;

    const snapSpy = spyOn(browserData, 'getSnapshot').mockReturnValue({
      phase: 'connected',
      did: owner,
      delegateDid: 'did:jwk:delegate-refresh',
    } as any);
    const localAccessSpy = spyOn(browserData, 'localAccess').mockResolvedValue(fakeEnbox);
    const accessSpy = spyOn(browserData, 'access').mockResolvedValue(fakeEnbox);
    const authSpy = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue({
      authenticated: true,
      principal: 'did:jwk:delegate-refresh',
      ownerDid: owner,
      canManageWorkspace: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      inferenceReady: true,
    } as any);
    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(true);
    const modsSpy = spyOn(confidentialTransport, 'getAuthorizedModules').mockReturnValue([BRIAND_PRIVATE_PROTOCOL_URI]);
    const ensureSpy = spyOn(confidentialTransport, 'ensureSession');
    const refreshSpy = spyOn(confidentialTransport, 'refreshSessionGrants').mockResolvedValue({
      ready: true,
      modules: [BRIAND_PRIVATE_PROTOCOL_URI, extraModule],
    });
    const isAuthSpy = spyOn(browserData, 'isAuthorized').mockResolvedValue(true);

    try {
      await browserBackground.authorize([BRIAND_PRIVATE_PROTOCOL_URI, extraModule], true);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(ensureSpy).toHaveBeenCalledTimes(0);
      expect(browserBackground.getSnapshot().modules).toEqual([BRIAND_PRIVATE_PROTOCOL_URI, extraModule]);

      // Must throw instead of fabricating requested modules when backend omits one.
      refreshSpy.mockResolvedValueOnce({ ready: true, modules: [BRIAND_PRIVATE_PROTOCOL_URI] });
      await expect(browserBackground.authorize([extraModule], true)).rejects.toThrow(
        'Some requested permissions weren’t approved in your wallet.',
      );
    } finally {
      isAuthSpy.mockRestore();
      refreshSpy.mockRestore();
      ensureSpy.mockRestore();
      modsSpy.mockRestore();
      openSpy.mockRestore();
      authSpy.mockRestore();
      accessSpy.mockRestore();
      localAccessSpy.mockRestore();
      snapSpy.mockRestore();
    }
  });

  it('hides Key Locker toggle by default and shows Brave Search and unattended-wakes disclosures', () => {
    setKeyLockerEnabledForTesting(undefined);
    const hiddenHtml = renderToStaticMarkup(createElement(KeyLockerSettingsSection, { ownerDid: 'did:dht:owner-ui' }));
    expect(hiddenHtml).not.toContain('data-testid="key-locker-opt-out-toggle"');
    expect(hiddenHtml).toContain('Live web search');
    expect(hiddenHtml).toContain('Unattended wakes disabled');
    expect(hiddenHtml).toContain('Inference router boundary');

    setKeyLockerEnabledForTesting(true);
    const enabledHtml = renderToStaticMarkup(createElement(KeyLockerSettingsSection, { ownerDid: 'did:dht:owner-ui' }));
    expect(enabledHtml).toContain('data-testid="key-locker-opt-out-toggle"');
    setKeyLockerEnabledForTesting(undefined);
  });

  it('renders PausedCheckpointsBanner copy for all 4 statuses, multi-item summaries, and clears on empty/dismiss', async () => {
    confidentialTransport.clearPausedCheckpoints();
    expect(renderToStaticMarkup(createElement(PausedCheckpointsBanner, { onRetry: () => {} }))).toBe('');

    // Verify all 4 single-item status messages and retry button visibility.
    expect(describePausedCheckpoints([{ status: 'paused_permission' }])).toEqual({
      message: 'A previous private save paused because wallet permission is needed.',
      retryLabel: 'Authorize & retry',
    });
    expect(describePausedCheckpoints([{ status: 'paused_unreachable' }])).toEqual({
      message: 'A previous private save paused while your Enbox storage was unreachable.',
      retryLabel: 'Retry',
    });
    expect(describePausedCheckpoints([{ status: 'paused_conflict' }])).toEqual({
      message: 'A previous private save paused because that record changed on another device.',
    });
    expect(describePausedCheckpoints([{ status: 'paused_key_mismatch' }])).toEqual({
      message: "A previous private save couldn't be opened with your current workspace key.",
    });

    // Multi-item summaries (same status and mixed statuses).
    expect(describePausedCheckpoints([{ status: 'paused_permission' }, { status: 'paused_permission' }])).toEqual({
      message: '2 previous private saves paused because wallet permission is needed.',
      retryLabel: 'Authorize & retry',
    });
    expect(describePausedCheckpoints([{ status: 'paused_conflict' }, { status: 'paused_unreachable' }])).toEqual({
      message: '2 previous private saves paused and need attention.',
      retryLabel: 'Retry',
    });
    expect(describePausedCheckpoints([{ state: 'paused_permission' }])).toEqual({
      message: 'A previous private save paused because wallet permission is needed.',
      retryLabel: 'Authorize & retry',
    });
    expect(describePausedCheckpoints([{ outcome: 'paused_key_mismatch' }])).toEqual({
      message: "A previous private save couldn't be opened with your current workspace key.",
    });

    // Drive real confidentialTransport paused state + clearPausedCheckpoints subscriber.
    const updates: Array<Array<Record<string, unknown>>> = [];
    const unsub = confidentialTransport.subscribePausedCheckpoints(items => updates.push(items));
    const notify = (items: Array<Record<string, unknown>>) => {
      (confidentialTransport as any).pausedCheckpoints = items;
      for (const listener of (confidentialTransport as any).pausedCheckpointListeners) listener([...items]);
    };

    try {
      notify([{ jobId: 'j1', status: 'paused_permission' }]);
      const permHtml = renderToStaticMarkup(createElement(PausedCheckpointsBanner, { onRetry: () => {} }));
      expect(permHtml).toContain('role="alert"');
      expect(permHtml).toContain('wallet permission is needed');
      expect(permHtml).toContain('Authorize &amp; retry');
      expect(permHtml).toContain('Dismiss');

      notify([{ jobId: 'j2', status: 'paused_conflict' }]);
      const conflictHtml = renderToStaticMarkup(createElement(PausedCheckpointsBanner, { onRetry: () => {} }));
      expect(conflictHtml).toContain('record changed on another device');
      expect(conflictHtml).not.toContain('Authorize &amp; retry');
      expect(conflictHtml).not.toContain('> Retry<');
      expect(conflictHtml).toContain('Dismiss');

      // Dismiss clears state and notifies listeners.
      confidentialTransport.clearPausedCheckpoints();
      expect(confidentialTransport.getPausedCheckpoints()).toEqual([]);
      expect(updates.at(-1)).toEqual([]);
      expect(renderToStaticMarkup(createElement(PausedCheckpointsBanner, { onRetry: () => {} }))).toBe('');

      // Empty checkpoint_reconciled frame clears previously non-empty pausedCheckpoints automatically.
      const browserKeys = await generateX25519RawKeyPair();
      const workerKeys = await generateX25519RawKeyPair();
      const binding: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: 'sess-ckpt-clear',
        quoteHash: 'ab'.repeat(32),
        challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        pkB: browserKeys.publicKeyBase64Url,
        pkW: workerKeys.publicKeyBase64Url,
        role: 'browser',
        peerRole: 'worker',
      };
      const bch = await createConfidentialChannel({
        binding,
        localPrivateKey: browserKeys.privateKey,
        isInitiator: true,
      });
      const wch = await createConfidentialChannel({
        binding: { ...binding, role: 'worker', peerRole: 'browser' },
        localPrivateKey: workerKeys.privateKey,
        isInitiator: false,
      });
      const listeners = new Map<string, Set<(ev: any) => void>>();
      const ws: WebSocketLike = {
        readyState: 1,
        addEventListener(type, fn) {
          let set = listeners.get(type);
          if (!set) listeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        close() {
          (this as any).readyState = 3;
        },
        send() {},
      };
      (confidentialTransport as any).owner = 'did:dht:owner-ckpt-clear';
      (confidentialTransport as any).sessionId = 'sess-ckpt-clear';
      (confidentialTransport as any).ws = ws;
      (confidentialTransport as any).channel = bch;
      (confidentialTransport as any).attachChannelListener(ws, bch, 'did:dht:owner-ckpt-clear');
      notify([{ jobId: 'j3', status: 'paused_unreachable' }]);
      const clearFrame = await wch.sealFrame('checkpoint_reconciled', { outcomes: [] });
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: clearFrame }) });
      }
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(confidentialTransport.getPausedCheckpoints()).toEqual([]);
      expect(updates.at(-1)).toEqual([]);
      confidentialTransport.close(true);
      wch.zeroize();
    } finally {
      unsub();
      confidentialTransport.clearPausedCheckpoints();
    }
  });

  it('shows stale-review reset message and refreshes list on confidential 404 REVIEW_NOT_FOUND', async () => {
    const owner = 'did:dht:owner-stale-review';
    const review = {
      reviewId: 'rev-stale-1',
      jobId: 'job-stale-1',
      status: 'pending',
      createdAt: '2026-12-27T00:00:00Z',
      updatedAt: '2026-12-27T00:00:00Z',
      candidate: {
        module: 'https://enbox.id/modules/tasks/v1',
        path: 'task',
        operation: 'create',
        data: { title: 'Test' },
      },
    } as any;

    const snapSpy = spyOn(browserData, 'getSnapshot').mockReturnValue({ phase: 'connected', did: owner } as any);
    const localAccessSpy = spyOn(browserData, 'localAccess').mockResolvedValue({
      connectedDid: owner,
      delegateDid: 'did:jwk:delegate-stale',
    } as any);
    const authSpy = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue({
      authenticated: true,
      principal: 'did:jwk:delegate-stale',
      ownerDid: owner,
      canManageWorkspace: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      inferenceReady: true,
    } as any);
    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(true);
    const fetchSpy = spyOn(confidentialTransport, 'encryptedFetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Review not found', code: 'REVIEW_NOT_FOUND' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    let decidedCalls = 0;
    resetReviewStoreState();
    try {
      await submitReviewDecisions({
        deciding: [review],
        approving: [],
        approve: false,
        drafts: {},
        groups: [],
        automaticByModule: {},
        canAutomateModule: () => false,
        heading: 'Save this task',
        onDecided: () => {
          decidedCalls += 1;
        },
      });
      expect(getReviewRequestState([review]).error).toBe(
        'Your private session reset while idle, so this pending save expired — ask Briand to save it again.',
      );
      expect(getStaleReviewNotice()).toBe(
        'Your private session reset while idle, so this pending save expired — ask Briand to save it again.',
      );
      dismissStaleReviewNotice();
      expect(getStaleReviewNotice()).toBeUndefined();
      expect(decidedCalls).toBe(1);
    } finally {
      resetReviewStoreState();
      fetchSpy.mockRestore();
      openSpy.mockRestore();
      authSpy.mockRestore();
      localAccessSpy.mockRestore();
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
    setPinnedRekorLogsForTesting(undefined);
    setPinnedRekorLoggingKeysForTesting(undefined);
    setImageBuildTimeForTesting(undefined);
    setExpectedReleaseChannelForTesting(undefined);
    verificationStore.reset();
  });

  it('defaults expected release channel to private-experimental and rejects mismatched staging manifests', async () => {
    expect(getExpectedReleaseChannel()).toBe('private-experimental');
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKey } = await makeSignedManifest({
      channel: 'private-staging',
      measurements: { allowedMrOwners: [mrOwner] },
    });
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    expectedReportDataForMock = await computeReportDataCommitment({
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-staging-reject',
      role: 'worker',
    });
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
    const res = await verifyWorkerAttestation({
      evidence: {
        schemaVersion: 1,
        quote: toBase64Url(new Uint8Array(64).fill(9)),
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
        sessionId: 'sess-staging-reject',
        role: 'worker',
        manifest,
      },
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-staging-reject',
      pinnedManifestKeys: [pinnedKey],
      browserTimeSeconds: NOW_SEC,
    });
    expect(res.ok).toBe(false);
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
    const { manifest, pinnedKeys } = await makeSignedManifest({ measurements: { allowedMrOwners: [mrOwner] } });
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
      pinnedManifestKeys: pinnedKeys,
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
      pinnedManifestKeys: pinnedKeys,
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
      pinnedManifestKeys: pinnedKeys,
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
      pinnedManifestKeys: pinnedKeys,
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
      pinnedManifestKeys: pinnedKeys,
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
      pinnedManifestKeys: pinnedKeys,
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
      pinnedManifestKeys: pinnedKeys,
      browserTimeSeconds: NOW_SEC,
    });
    expect(unpinnedRes.ok).toBe(false);
    if (!unpinnedRes.ok) expect(unpinnedRes.code).toBe('MANIFEST_KEY_UNTRUSTED');

    // Runtime trust-root pin via config override (matching succeeds, mismatch/malformed rejects).
    try {
      setExpectedTrustRootsSha256ForTesting(manifest.payload.trustRootsSha256.toUpperCase());
      const pinnedOk = await verifyWorkerAttestation({
        evidence,
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId,
        pinnedManifestKeys: pinnedKeys,
        browserTimeSeconds: NOW_SEC,
      });
      expect(pinnedOk.ok).toBe(true);

      setExpectedTrustRootsSha256ForTesting('ff'.repeat(32));
      const pinMismatch = await verifyWorkerAttestation({
        evidence,
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId,
        pinnedManifestKeys: pinnedKeys,
        browserTimeSeconds: NOW_SEC,
      });
      expect(pinMismatch.ok).toBe(false);
      if (!pinMismatch.ok) expect(pinMismatch.code).toBe('TRUST_ROOTS_MISMATCH');

      setExpectedTrustRootsSha256ForTesting('not-a-sha256');
      const pinMalformed = await verifyWorkerAttestation({
        evidence,
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId,
        pinnedManifestKeys: pinnedKeys,
        browserTimeSeconds: NOW_SEC,
      });
      expect(pinMalformed.ok).toBe(false);
      if (!pinMalformed.ok) expect(pinMalformed.code).toBe('TRUST_ROOTS_MISMATCH');
    } finally {
      setExpectedTrustRootsSha256ForTesting(undefined);
    }

    // Production manifest with secureBootMode='off' fails closed with INSECURE_BOOT_MODE.
    const sbOffManifest = await makeSignedManifest({
      secureBootMode: 'off',
      measurements: { allowedMrOwners: [mrOwner] },
    });
    const sbOffRes = await verifyWorkerAttestation({
      evidence: { ...evidence, manifest: sbOffManifest.manifest },
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId,
      pinnedManifestKeys: sbOffManifest.pinnedKeys,
      browserTimeSeconds: NOW_SEC,
    });
    expect(sbOffRes.ok).toBe(false);
    if (!sbOffRes.ok) expect(sbOffRes.code).toBe('INSECURE_BOOT_MODE');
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
    setConfidentialApiOriginForTesting(undefined);
    setTdxVerifierBackendForTesting(undefined);
    setPinnedManifestKeysForTesting(undefined);
    setPinnedRekorLogsForTesting(undefined);
    setPinnedRekorLoggingKeysForTesting(undefined);
    setImageBuildTimeForTesting(undefined);
    verificationStore.reset();
  });

  it('completes attested handshake and sends zero plaintext canary markers on the wire', async () => {
    const CANARY_PROMPT = 'CANARY-PROMPT-9f28d7a1';
    const CANARY_DELEGATE = 'CANARY-DELEGATE-4e8a1b2c';
    const CANARY_KUSER_HINT = 'CANARY-REPLY-6c5d9a0e';

    const nowSec = Math.floor(Date.now() / 1000);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
    setPinnedManifestKeysForTesting(pinnedKeys);

    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const observedRelayTraffic: string[] = [];
    const seenHttpUrls: string[] = [];
    const seenWsProtocols: Array<string | string[] | undefined> = [];
    const seenWsFrames: Array<Record<string, unknown>> = [];
    const pausedNotices: Array<Array<Record<string, unknown>>> = [];
    const fakeCheckpointEnvelope = {
      version: QUEUE_ENVELOPE_VERSION,
      workspace: 'ws_opaque_123456',
      jobId: 'job-ckpt-1',
      keyId: userKey.keyId,
      field: 'checkpoint_ct',
      direction: 'worker_to_queue',
      nonce: toBase64Url(new Uint8Array(12).fill(5)),
      ciphertext: toBase64Url(new Uint8Array(24).fill(6)),
    };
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
            expect(unsealed.pendingCheckpoints).toEqual([fakeCheckpointEnvelope]);
            expect(opened.payload.pendingCheckpoints).toEqual([fakeCheckpointEnvelope]);
            const ready = await this.workerChannel.sealFrame('session.ready', {
              requestId: opened.payload.requestId,
              ready: true,
              modules: [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI],
            });
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: ready }) });
            }
            const ckptFrame = await this.workerChannel.sealFrame('checkpoint_reconciled', {
              outcomes: [{ jobId: 'job-ckpt-1', state: 'paused_unreachable' }],
            });
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: ckptFrame }) });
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
        if (url.includes('/v1/queue/jobs?hasCheckpoint=1')) {
          return new Response(
            JSON.stringify({ jobs: [{ jobId: 'job-ckpt-1', checkpoint_ct: fakeCheckpointEnvelope }] }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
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

    transport.subscribePausedCheckpoints(items => pausedNotices.push(items));
    const init = await transport.ensureSession('did:dht:owner-test', async () => ({
      delegatedDwnSession: { secretDelegate: CANARY_DELEGATE, scopeProtocols: expectedAllowedProtocols },
      userKey: userKey.record,
      grantGeneration: 1,
    }));
    expect(init.ready).toBe(true);
    expect(verificationStore.getSnapshot().phase).toBe('active');
    const tabId = transport.getTabId();
    expect(tabId).toMatch(/^[a-f0-9]{12}$/);
    const expectedConnectionId = `dev_test1234_${tabId}`;

    // Verify WebSocket auth uses Sec-WebSocket-Protocol with per-tab briand-tab.<tabId>.
    expect(seenWsProtocols).toEqual([['briand-v1', `briand-auth.${fakeJwt}`, `briand-tab.${tabId}`]]);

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
    expect(helloFrame.deviceId).toBe(expectedConnectionId);
    expect('version' in helloFrame).toBe(false);
    expect('role' in helloFrame).toBe(false);

    const ctFrame = seenWsFrames.find(f => f.type === 'ciphertext_frame')!;
    expect(Object.keys(ctFrame).sort()).toEqual(['deviceId', 'frame', 'sessionId', 'type', 'v']);
    expect(ctFrame.v).toBe(1);
    expect(ctFrame.deviceId).toBe(expectedConnectionId);

    // Wait briefly for queued checkpoint_reconciled frame to be surfaced.
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(pausedNotices).toEqual([[{ jobId: 'job-ckpt-1', state: 'paused_unreachable' }]]);
    expect(transport.getPausedCheckpoints()).toEqual([{ jobId: 'job-ckpt-1', state: 'paused_unreachable' }]);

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
      'https://private-api.briand.app/v1/queue/jobs?hasCheckpoint=1',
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

  it('serializes concurrent encryptedFetch frame.seq monotonically and fails fast on relay error/terminated', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-seq-1',
      quoteHash: 'ef'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const channel = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const workerChannel = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });

    // Add varying delays to sealFrame to prove sendChain still emits strictly monotonic seq.
    const origSeal = channel.sealFrame.bind(channel);
    let sealCall = 0;
    channel.sealFrame = async <T = unknown>(type: string, payload: T) => {
      const idx = sealCall++;
      await new Promise(resolve => setTimeout(resolve, idx === 0 ? 20 : 1));
      return origSeal(type, payload);
    };

    for (const fatalMessage of [
      { type: 'error', code: 'SEQ_REPLAY_OR_GAP', message: 'out of order' },
      { type: 'session_terminated', reason: 'worker_exited' },
    ]) {
      const sentSeqs: number[] = [];
      const listeners = new Map<string, Set<(ev: any) => void>>();
      const emit = (type: string, payload: unknown) => {
        for (const fn of listeners.get(type) ?? []) {
          fn(type === 'message' ? { data: JSON.stringify(payload) } : payload);
        }
      };
      const ws: WebSocketLike = {
        readyState: 1,
        addEventListener(type, fn) {
          let set = listeners.get(type);
          if (!set) listeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        close() {
          (this as any).readyState = 3;
        },
        send(raw) {
          const parsed = JSON.parse(raw) as { type: string; frame: ConfidentialChannelFrame };
          if (parsed.type === 'ciphertext_frame') {
            sentSeqs.push(parsed.frame.seq);
          }
        },
      };

      const ch =
        fatalMessage.type === 'error'
          ? channel
          : await createConfidentialChannel({
              binding,
              localPrivateKey: browserKeys.privateKey,
              isInitiator: true,
            });
      const wch =
        fatalMessage.type === 'error'
          ? workerChannel
          : await createConfidentialChannel({
              binding: { ...binding, role: 'worker', peerRole: 'browser' },
              localPrivateKey: workerKeys.privateKey,
              isInitiator: false,
            });

      const t = new ConfidentialTransport({ pingIntervalMs: 0 });
      let closeFired = 0;
      t.subscribeClose(() => {
        closeFired += 1;
      });
      (t as any).owner = 'did:dht:owner-seq';
      (t as any).sessionId = 'sess-seq-1';
      (t as any).ws = ws;
      (t as any).channel = ch;
      (t as any).attachChannelListener(ws, ch, 'did:dht:owner-seq');

      const pending = [
        t.encryptedFetch('/background/jobs'),
        t.encryptedFetch('/background/jobs'),
        t.encryptedFetch('/background/jobs'),
        t.encryptedFetch('/background/jobs'),
      ];
      // Let sendChain flush all 4 encrypted frames before injecting the fatal relay message.
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(sentSeqs).toEqual([0, 1, 2, 3]);

      verificationStore.publish({ phase: 'active', sessionId: 'sess-seq-1' });
      emit('message', fatalMessage);
      const results = await Promise.allSettled(pending);
      for (const r of results) expect(r.status).toBe('rejected');
      expect(closeFired).toBe(1);
      expect(t.isSessionOpen('did:dht:owner-seq')).toBe(false);
      if (fatalMessage.type === 'session_terminated') {
        expect(verificationStore.getSnapshot().phase).toBe('idle');
      }
      wch.zeroize();
    }
  });

  it('falls back directly to forceNew on 409 ALREADY_BOUND without sending device_join', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
    setPinnedManifestKeysForTesting(pinnedKeys);

    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const jwtPayload = toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({ sub: 'sub_join1234', workspace: 'ws_join_12345678', deviceId: 'dev_join1234' }),
      ),
    );
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig_join12345678`;

    const postBodies: Array<Record<string, unknown>> = [];
    let seenDeviceJoin = 0;
    let sessionSeq = 0;

    const transport = new ConfidentialTransport({
      getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
      pingIntervalMs: 0,
      fetch: async (input, init) => {
        if (String(input).includes('/v1/queue/jobs')) {
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        postBodies.push(parsedBody);
        sessionSeq += 1;
        const sid = `sess-already-bound-${sessionSeq}`;
        return new Response(JSON.stringify({ sessionId: sid, browserWsUrl: `/v1/sessions/${sid}/browser` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      createWebSocket: () => {
        const currentSessionNum = sessionSeq;
        const listeners = new Map<string, Set<(ev: any) => void>>();
        let workerChannel: Awaited<ReturnType<typeof createConfidentialChannel>> | undefined;
        let binding: ConfidentialChannelBinding | undefined;
        const emit = (type: string, payload: unknown) => {
          for (const fn of listeners.get(type) ?? []) {
            fn(type === 'message' ? { data: JSON.stringify(payload) } : payload);
          }
        };
        const ws: WebSocketLike = {
          readyState: 1,
          addEventListener(type, fn) {
            let set = listeners.get(type);
            if (!set) listeners.set(type, (set = new Set()));
            set.add(fn);
          },
          removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
          },
          close() {
            (this as any).readyState = 3;
            emit('close', {});
          },
          send(raw) {
            const msg = JSON.parse(raw) as any;
            void (async () => {
              if (msg.type === 'browser_hello') {
                expectedReportDataForMock = await computeReportDataCommitment({
                  challengeB: msg.challengeB,
                  pkB: msg.pkB,
                  pkW: workerKeys.publicKeyBase64Url,
                  sessionId: msg.sessionId,
                  role: 'worker',
                });
                setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
                binding = {
                  version: CONFIDENTIAL_CHANNEL_VERSION,
                  sessionId: msg.sessionId,
                  quoteHash: await crypto.subtle
                    .digest('SHA-256', new Uint8Array(64).fill(9))
                    .then(b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('')),
                  challengeB: msg.challengeB,
                  pkB: msg.pkB,
                  pkW: workerKeys.publicKeyBase64Url,
                  role: 'browser',
                  peerRole: 'worker',
                };
                workerChannel = await createConfidentialChannel({
                  binding: { ...binding, role: 'worker', peerRole: 'browser' },
                  localPrivateKey: workerKeys.privateKey,
                  isInitiator: false,
                });
                emit('message', {
                  type: 'worker_attestation',
                  evidence: {
                    schemaVersion: 1,
                    quote: toBase64Url(new Uint8Array(64).fill(9)),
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
                  },
                });
              } else if (msg.type === 'ciphertext_frame' && workerChannel && binding) {
                const opened = await workerChannel.openFrame<any>(msg.frame as ConfidentialChannelFrame);
                if (opened.type === 'confirm') {
                  const reply = await workerChannel.sealFrame('confirm', {
                    confirmTag: await workerChannel.confirmTag(),
                  });
                  emit('message', { type: 'ciphertext_frame', frame: reply });
                } else if (opened.type === 'session.seal') {
                  if (currentSessionNum === 1) {
                    const errReply = await workerChannel.sealFrame('rpc.response', {
                      requestId: opened.payload.requestId,
                      status: 409,
                      body: { error: 'Already bound', code: 'ALREADY_BOUND' },
                    });
                    emit('message', { type: 'ciphertext_frame', frame: errReply });
                  } else {
                    const ready = await workerChannel.sealFrame('session.ready', {
                      requestId: opened.payload.requestId,
                      ready: true,
                      modules: [BRIAND_PRIVATE_PROTOCOL_URI],
                    });
                    emit('message', { type: 'ciphertext_frame', frame: ready });
                  }
                } else if (opened.type === 'device_join') {
                  seenDeviceJoin += 1;
                }
              }
            })();
          },
        };
        return ws;
      },
    });

    const freshInit = await transport.ensureSession('did:dht:owner-join', async () => ({
      delegatedDwnSession: { scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI] },
      userKey: userKey.record,
      grantGeneration: 1,
      delegateDid: 'did:jwk:delegate-join',
    }));
    expect(freshInit.ready).toBe(true);
    expect(seenDeviceJoin).toBe(0);
    expect(postBodies).toEqual([{}, { forceNew: true }]);
    transport.close();
  });

  it('chunks encryptedFetch requests > 256 KiB, rejects > 8 MiB pre-send, and reassembles rpc.response.chunk', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-chunk-1',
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

    const receivedReqChunks: Array<{ chunkIndex: number; totalChunks: number; data: string }> = [];
    const listeners = new Map<string, Set<(ev: any) => void>>();
    const emit = (payload: unknown) => {
      for (const fn of listeners.get('message') ?? []) fn({ data: JSON.stringify(payload) });
    };
    let workerRecvChain = Promise.resolve();
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {
        (this as any).readyState = 3;
      },
      send(raw) {
        const msg = JSON.parse(raw) as { type: string; frame: ConfidentialChannelFrame };
        if (msg.type !== 'ciphertext_frame') return;
        workerRecvChain = workerRecvChain.then(async () => {
          const opened = await workerCh.openFrame<any>(msg.frame);
          if (opened.type === 'rpc.request.chunk') {
            receivedReqChunks.push({
              chunkIndex: opened.payload.chunkIndex,
              totalChunks: opened.payload.totalChunks,
              data: opened.payload.data,
            });
            if (receivedReqChunks.length === opened.payload.totalChunks) {
              const req = JSON.parse(
                receivedReqChunks
                  .sort((a, b) => a.chunkIndex - b.chunkIndex)
                  .map(c => c.data)
                  .join(''),
              ) as { requestId: string; body: { text: string } };
              const bigReply = JSON.stringify({
                requestId: req.requestId,
                status: 200,
                body: { echoedLen: req.body.text.length, blob: 'R'.repeat(600 * 1024) },
              });
              const partSize = 256 * 1024;
              const totalChunks = Math.ceil(bigReply.length / partSize);
              for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
                const frame = await workerCh.sealFrame('rpc.response.chunk', {
                  requestId: req.requestId,
                  chunkIndex,
                  totalChunks,
                  data: bigReply.slice(chunkIndex * partSize, (chunkIndex + 1) * partSize),
                });
                emit({ type: 'ciphertext_frame', frame });
              }
            }
          }
        });
      },
    };

    const t = new ConfidentialTransport({ pingIntervalMs: 0 });
    (t as any).owner = 'did:dht:owner-chunk';
    (t as any).sessionId = 'sess-chunk-1';
    (t as any).connectionId = 'dev_chunk_0123456789ab';
    (t as any).ws = ws;
    (t as any).channel = browserCh;
    (t as any).attachChannelListener(ws, browserCh, 'did:dht:owner-chunk');

    // Reject > 8 MiB before sending any WS frame.
    await expect(
      t.encryptedFetch('/background/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'X'.repeat(8 * 1024 * 1024 + 64) }),
      }),
    ).rejects.toThrow('8 MiB');
    expect(receivedReqChunks.length).toBe(0);

    // 300 KiB request splits into 2 chunks and reassembles 600 KiB chunked response.
    const resp = await t.encryptedFetch('/background/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'A'.repeat(300 * 1024) }),
    });
    expect(receivedReqChunks.length).toBe(2);
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { echoedLen: number; blob: string };
    expect(body.echoedLen).toBe(300 * 1024);
    expect(body.blob.length).toBe(600 * 1024);
    t.close();
    workerCh.zeroize();
  });

  it('auto-wakes closed confidential channel in gatewayApi and retries GET once on disconnect', async () => {
    const owner = 'did:dht:owner-autowake';
    const fakeEnbox = { connectedDid: owner, delegateDid: 'did:jwk:delegate-autowake' } as any;
    let open = false;
    let wakeCalls = 0;
    let fetchCalls = 0;

    setConfidentialEnsureReady(async () => {
      wakeCalls += 1;
      open = true;
    });
    const authSpy = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue({
      authenticated: true,
      principal: 'did:jwk:delegate-autowake',
      ownerDid: owner,
      canManageWorkspace: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      inferenceReady: true,
    } as any);
    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockImplementation(() => open);
    const fetchSpy = spyOn(confidentialTransport, 'encryptedFetch').mockImplementation(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        open = false;
        throw new Error('Private workspace channel closed.');
      }
      return new Response(JSON.stringify({ jobs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      const result = await gatewayApi<{ jobs: unknown[] }>(
        '/background/jobs',
        {},
        {
          expectedOwner: owner,
          requireConnectedPhase: false,
          browserData: {
            getSnapshot: () => ({ phase: 'connected', did: owner }),
            localAccess: async () => fakeEnbox,
          },
        },
      );
      expect(result).toEqual({ jobs: [] });
      expect(wakeCalls).toBe(2); // initial wake + single GET retry after disconnect race
      expect(fetchCalls).toBe(2);
    } finally {
      fetchSpy.mockRestore();
      openSpy.mockRestore();
      authSpy.mockRestore();
      setConfidentialEnsureReady(() => browserBackground.ensureReady());
    }
  });

  it('sends browser_hello strictly once even when session_state reports workerConnected before worker_attestation', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
    setPinnedManifestKeysForTesting(pinnedKeys);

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
          this.emit({ type: 'session_state', state: 'worker_connected', workerConnected: true });
          this.emit({ type: 'session_state', state: 'worker_connected', workerConnected: true });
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
    expect(helloCount).toBe(1);
    transport.close();
  });

  it('sends keepalive ping frames, acquires/releases Screen Wake Lock, fails fast on terminal states, and resumes across sleep', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
    setPinnedManifestKeysForTesting(pinnedKeys);

    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const jwtPayload = toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({ sub: 'sub_sleep123', workspace: 'ws_sleep_1234567', deviceId: 'dev_sleep123' }),
      ),
    );
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.sig_sleep_123456`;

    // Minimal global shims for localStorage, document visibility, window pageshow, and navigator.wakeLock.
    const storageMap = new Map<string, string>();
    const prevLocalStorage = (globalThis as any).localStorage;
    const prevDocument = (globalThis as any).document;
    const prevWindow = (globalThis as any).window;
    const prevWakeLock = (navigator as any).wakeLock;

    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    let visibilityState: 'visible' | 'hidden' = 'visible';
    let wakeRequests = 0;
    let wakeReleases = 0;

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => void storageMap.set(k, v),
        removeItem: (k: string) => void storageMap.delete(k),
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: (type: string, fn: () => void) => {
          let set = docListeners.get(type);
          if (!set) docListeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
          docListeners.get(type)?.delete(fn);
        },
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        origin: 'https://private.briand.app',
        location: { origin: 'https://private.briand.app', hostname: 'private.briand.app' },
        addEventListener: (type: string, fn: () => void) => {
          let set = winListeners.get(type);
          if (!set) winListeners.set(type, (set = new Set()));
          set.add(fn);
        },
        removeEventListener: (type: string, fn: () => void) => {
          winListeners.get(type)?.delete(fn);
        },
      },
    });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async (kind: string) => {
          expect(kind).toBe('screen');
          wakeRequests += 1;
          return {
            release: async () => {
              wakeReleases += 1;
            },
          };
        },
      },
    });

    try {
      const owner = 'did:dht:owner-sleep-resume';

      // 1) Fail-fast on session_terminated and draining without worker.
      for (const terminalMsg of [
        { type: 'session_terminated', reason: 'idle_timeout' },
        { type: 'session_state', state: 'draining', workerConnected: false },
      ]) {
        let postCount = 0;
        const failTransport = new ConfidentialTransport({
          getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
          pingIntervalMs: 0,
          fetch: async () => {
            postCount += 1;
            return new Response(
              JSON.stringify({ sessionId: `sess-term-${postCount}`, browserWsUrl: '/v1/sessions/sess-term/browser' }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          },
          createWebSocket: () =>
            ({
              readyState: 1,
              listeners: new Map<string, Set<(ev: any) => void>>(),
              addEventListener(type: string, fn: (ev: any) => void) {
                let set = this.listeners.get(type);
                if (!set) this.listeners.set(type, (set = new Set()));
                set.add(fn);
              },
              removeEventListener(type: string, fn: (ev: any) => void) {
                this.listeners.get(type)?.delete(fn);
              },
              close() {
                this.readyState = 3;
              },
              send() {
                queueMicrotask(() => {
                  for (const fn of this.listeners.get('message') ?? []) {
                    fn({ data: JSON.stringify(terminalMsg) });
                  }
                });
              },
            }) as unknown as WebSocketLike,
        });

        await expect(
          failTransport.ensureSession(owner, async () => ({
            delegatedDwnSession: { secretDelegate: 'x' },
            userKey: userKey.record,
            grantGeneration: 1,
          })),
        ).rejects.toThrow();
        expect(postCount).toBe(1);
        expect(readSavedConfidentialSession(owner)).toBeUndefined();
      }
      expect(wakeRequests).toBe(2);
      expect(wakeReleases).toBe(2);

      // 2) Sleep/hide WS drop -> visibilitychange -> /status -> reconnect to SAME sessionId + ping keepalive.
      let postSessions = 0;
      let statusChecks = 0;
      let wsAttempt = 0;
      const pingsSeen: Array<Record<string, unknown>> = [];
      let closeEvents = 0;

      const resumeTransport = new ConfidentialTransport({
        getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
        pingIntervalMs: 15,
        resumeRetryDelayMs: 5,
        fetch: async input => {
          const url = String(input);
          if (url.endsWith('/v1/sessions')) {
            postSessions += 1;
            return new Response(
              JSON.stringify({
                sessionId: 'sess-sleep-same-1',
                browserWsUrl: '/v1/sessions/sess-sleep-same-1/browser',
                leaseExpiresAtMs: Date.now() + 300_000,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (url.endsWith('/v1/sessions/sess-sleep-same-1/status')) {
            statusChecks += 1;
            return new Response(JSON.stringify({ state: 'allocating', workerConnected: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response('{}', { status: 200 });
        },
        createWebSocket: () => {
          wsAttempt += 1;
          const currentAttempt = wsAttempt;
          let workerChannel: Awaited<ReturnType<typeof createConfidentialChannel>> | undefined;
          let binding: ConfidentialChannelBinding | undefined;
          const listeners = new Map<string, Set<(ev: any) => void>>();
          const emit = (type: string, payload: unknown) => {
            for (const fn of listeners.get(type) ?? []) {
              fn(type === 'message' ? { data: JSON.stringify(payload) } : payload);
            }
          };
          const ws: WebSocketLike = {
            readyState: 1,
            addEventListener(type, fn) {
              let set = listeners.get(type);
              if (!set) listeners.set(type, (set = new Set()));
              set.add(fn);
            },
            removeEventListener(type, fn) {
              listeners.get(type)?.delete(fn);
            },
            close() {
              if (this.readyState === 3) return;
              (this as any).readyState = 3;
              emit('close', {});
            },
            send(raw) {
              const msg = JSON.parse(raw) as any;
              if (msg.type === 'ping') {
                pingsSeen.push(msg);
                return;
              }
              if (msg.type === 'browser_hello' && currentAttempt === 1) {
                // Simulate phone screen locking and dropping the socket before worker_attestation arrives.
                visibilityState = 'hidden';
                queueMicrotask(() => {
                  ws.close();
                  setTimeout(() => {
                    visibilityState = 'visible';
                    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
                  }, 25);
                });
                return;
              }
              void (async () => {
                if (msg.type === 'browser_hello') {
                  expectedReportDataForMock = await computeReportDataCommitment({
                    challengeB: msg.challengeB,
                    pkB: msg.pkB,
                    pkW: workerKeys.publicKeyBase64Url,
                    sessionId: msg.sessionId,
                    role: 'worker',
                  });
                  setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
                  binding = {
                    version: CONFIDENTIAL_CHANNEL_VERSION,
                    sessionId: msg.sessionId,
                    quoteHash: await crypto.subtle
                      .digest('SHA-256', new Uint8Array(64).fill(6))
                      .then(b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('')),
                    challengeB: msg.challengeB,
                    pkB: msg.pkB,
                    pkW: workerKeys.publicKeyBase64Url,
                    role: 'browser',
                    peerRole: 'worker',
                  };
                  workerChannel = await createConfidentialChannel({
                    binding: { ...binding, role: 'worker', peerRole: 'browser' },
                    localPrivateKey: workerKeys.privateKey,
                    isInitiator: false,
                  });
                  emit('message', {
                    type: 'worker_attestation',
                    evidence: {
                      schemaVersion: 1,
                      quote: toBase64Url(new Uint8Array(64).fill(6)),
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
                    },
                  });
                } else if (msg.type === 'ciphertext_frame' && workerChannel && binding) {
                  const opened = await workerChannel.openFrame<any>(msg.frame as ConfidentialChannelFrame);
                  if (opened.type === 'confirm') {
                    const reply = await workerChannel.sealFrame('confirm', {
                      confirmTag: await workerChannel.confirmTag(),
                    });
                    emit('message', { type: 'ciphertext_frame', frame: reply });
                  } else if (opened.type === 'session.seal') {
                    const ready = await workerChannel.sealFrame('session.ready', {
                      requestId: opened.payload.requestId,
                      ready: true,
                      modules: [BRIAND_PRIVATE_PROTOCOL_URI],
                    });
                    emit('message', { type: 'ciphertext_frame', frame: ready });
                  } else if (opened.type === 'rpc.request') {
                    const resp = await workerChannel.sealFrame('rpc.response', {
                      requestId: opened.payload.requestId,
                      status: 200,
                      body: { stopped: true },
                    });
                    emit('message', { type: 'ciphertext_frame', frame: resp });
                  }
                }
              })();
            },
          };
          return ws;
        },
      });
      resumeTransport.subscribeClose(() => {
        closeEvents += 1;
      });

      const init = await resumeTransport.ensureSession(owner, async () => ({
        delegatedDwnSession: { secretDelegate: 'resume-delegate' },
        userKey: userKey.record,
        grantGeneration: 1,
      }));
      expect(init.ready).toBe(true);
      expect(postSessions).toBe(1);
      expect(statusChecks).toBe(1);
      expect(wsAttempt).toBe(2);
      expect(readSavedConfidentialSession(owner)?.sessionId).toBe('sess-sleep-same-1');
      expect(wakeRequests).toBe(4); // initial + re-acquire on visible + 2 earlier fail-fast calls
      expect(wakeReleases).toBe(3); // wait: release on resumeTransport finally (2 fail-fast + 1 resumeTransport)

      // Allow keepalive ping interval to fire, then close and verify pings stop cleanly.
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(pingsSeen.length).toBeGreaterThanOrEqual(1);
      expect(pingsSeen[0]).toMatchObject({ type: 'ping', v: 1 });
      expect(typeof pingsSeen[0]?.ts).toBe('number');
      await resumeTransport.stopWorker(owner);
      expect(readSavedConfidentialSession(owner)).toBeUndefined();
      expect(closeEvents).toBe(0);
      const pingsAfterStop = pingsSeen.length;
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(pingsSeen.length).toBe(pingsAfterStop);
      clearSavedConfidentialSession(owner);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevLocalStorage });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: prevWakeLock });
    }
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
  it('verifies dist/_headers and manifest.webmanifest when built', () => {
    const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
    if (!existsSync(resolve(outDir, '_headers'))) return;
    const headers = readFileSync(resolve(outDir, '_headers'), 'utf8');
    expect(headers).toContain('X-DNS-Prefetch-Control: off');
    expect(headers).toContain('Referrer-Policy: no-referrer');
    expect(headers).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(headers).toContain("frame-src 'none'");
    expect(headers).not.toContain('*.on.briand.app');
    expect(headers).not.toContain('preview.on.briand.app');

    const manifest = JSON.parse(readFileSync(resolve(outDir, 'manifest.webmanifest'), 'utf8'));
    expect(manifest.share_target).toBeUndefined();
    expect(manifest.name).toBe('Private Briand');
  });

  it('strips X-Enbox-Owner case-insensitively on /v1/* relay requests', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    let seenHeaders: Headers | undefined;
    const t = new ConfidentialTransport({
      getAuthHeaders: () => ({ Authorization: 'Bearer tok', 'x-enbox-owner': 'did:dht:leaked-owner' }),
      fetch: async (_input, init) => {
        seenHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await t.relayFetch('/v1/sessions', { method: 'POST', headers: { 'X-Enbox-Owner': 'did:dht:also-leaked' } });
    expect(seenHeaders?.get('x-enbox-owner')).toBeNull();
    expect(seenHeaders?.get('X-Enbox-Owner')).toBeNull();
    expect(seenHeaders?.get('authorization')).toBe('Bearer tok');
    t.close(true);
  });

  it('reconciles raw checkpoint_ct envelopes via reconcile_checkpoints frame', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-reconcile-1',
      quoteHash: 'cd'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const env = {
      version: QUEUE_ENVELOPE_VERSION,
      workspace: 'ws_reconcile_1234',
      jobId: 'job-r1',
      keyId: 'key-r1',
      field: 'checkpoint_ct',
      direction: 'worker_to_queue',
      nonce: toBase64Url(new Uint8Array(12).fill(1)),
      ciphertext: toBase64Url(new Uint8Array(16).fill(2)),
    };
    const sentFrames: Array<Record<string, unknown>> = [];
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener() {},
      removeEventListener() {},
      close() {
        (this as any).readyState = 3;
      },
      send(raw) {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      },
    };
    const t = new ConfidentialTransport({
      pingIntervalMs: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            jobs: [
              { jobId: 'job-r1', checkpoint_ct: env },
              { jobId: 'job-invalid', checkpoint_ct: { bad: true } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    (t as any).owner = 'did:dht:owner-reconcile';
    (t as any).sessionId = 'sess-reconcile-1';
    (t as any).ws = ws;
    (t as any).channel = bch;
    await t.reconcilePendingCheckpoints('did:dht:owner-reconcile');
    expect(sentFrames).toHaveLength(1);
    const opened = await wch.openFrame<{ envelopes: unknown[] }>(sentFrames[0]!.frame as ConfidentialChannelFrame);
    expect(opened.type).toBe('reconcile_checkpoints');
    expect(opened.payload.envelopes).toEqual([env]);
    t.close(true);
    wch.zeroize();
  });

  it('restores previous key locker opt-out state when PUT fails', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const owner = 'did:dht:owner-kl-restore';
    const seenUrls: string[] = [];
    const t = new ConfidentialTransport({
      pingIntervalMs: 0,
      fetch: async input => {
        seenUrls.push(String(input));
        return new Response(JSON.stringify({ error: 'boom' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const fetchSpy = spyOn(t, 'encryptedFetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
    );
    try {
      writeStoredKeyLockerOptOut(owner, false);
      await expect(t.setKeyLockerOptOut(owner, true)).rejects.toThrow();
      expect(readStoredKeyLockerOptOut(owner)).toBe(false);

      writeStoredKeyLockerOptOut(owner, true);
      await expect(t.setKeyLockerOptOut(owner, false)).rejects.toThrow();
      expect(readStoredKeyLockerOptOut(owner)).toBe(true);
      expect(seenUrls).toEqual([
        'https://private-api.briand.app/v1/account/key-locker-policy',
        'https://private-api.briand.app/v1/account/key-locker-policy',
      ]);
    } finally {
      writeStoredKeyLockerOptOut(owner, false);
      fetchSpy.mockRestore();
      t.close(true);
    }
  });

  it('throws immediately on pre-aborted encryptedFetch signal and returns null body for 204/205/304', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-empty-body',
      quoteHash: 'ef'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const listeners = new Map<string, Set<(ev: any) => void>>();
    let nextStatus = 204;
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {
        (this as any).readyState = 3;
      },
      send(raw) {
        const msg = JSON.parse(raw) as any;
        if (msg.type === 'ciphertext_frame') {
          void (async () => {
            const opened = await wch.openFrame<any>(msg.frame);
            const reply = await wch.sealFrame('rpc.response', {
              requestId: opened.payload.requestId,
              status: nextStatus,
              body: { ignored: true },
            });
            for (const fn of listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: reply }) });
            }
          })();
        }
      },
    };
    const t = new ConfidentialTransport({ pingIntervalMs: 0 });
    (t as any).owner = 'did:dht:owner-empty';
    (t as any).sessionId = 'sess-empty-body';
    (t as any).ws = ws;
    (t as any).channel = bch;
    (t as any).attachChannelListener(ws, bch, 'did:dht:owner-empty');

    const abortController = new AbortController();
    abortController.abort(new Error('already aborted'));
    await expect(t.encryptedFetch('/background/jobs', { signal: abortController.signal })).rejects.toThrow(
      'already aborted',
    );

    for (const status of [204, 205, 304]) {
      nextStatus = status;
      const resp = await t.encryptedFetch('/background/jobs');
      expect(resp.status).toBe(status);
      expect(resp.body).toBeNull();
    }
    t.close(true);
    wch.zeroize();
  });

  it('sends an encrypted rpc.cancel frame when an in-flight encryptedFetch is aborted', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-rpc-cancel',
      quoteHash: 'ab'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const listeners = new Map<string, Set<(ev: any) => void>>();
    const seenFrames: Array<{ type: string; payload: { requestId?: string } }> = [];
    let openChain = Promise.resolve();
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {
        (this as any).readyState = 3;
      },
      send(raw) {
        const msg = JSON.parse(raw) as any;
        if (msg.type === 'ciphertext_frame') {
          openChain = openChain.then(async () => {
            const opened = await wch.openFrame<{ requestId?: string }>(msg.frame);
            seenFrames.push({ type: opened.type, payload: opened.payload });
          });
        }
      },
    };
    const t = new ConfidentialTransport({ pingIntervalMs: 0 });
    (t as any).owner = 'did:dht:owner-cancel';
    (t as any).sessionId = 'sess-rpc-cancel';
    (t as any).ws = ws;
    (t as any).channel = bch;
    (t as any).attachChannelListener(ws, bch, 'did:dht:owner-cancel');

    const abortController = new AbortController();
    const pending = t.encryptedFetch('/inference/speak', {
      method: 'POST',
      body: JSON.stringify({ text: 'hello' }),
      signal: abortController.signal,
    });
    await new Promise(r => setTimeout(r, 10));
    abortController.abort(new Error('stopped playback'));
    await expect(pending).rejects.toThrow('stopped playback');
    await openChain;
    await new Promise(r => setTimeout(r, 10));
    await openChain;

    expect(seenFrames.map(f => f.type)).toEqual(['rpc.request', 'rpc.cancel']);
    expect(seenFrames[1]!.payload.requestId).toBe(seenFrames[0]!.payload.requestId);
    t.close(true);
    wch.zeroize();
  });

  it('sends rpc.cancel and removes the abort listener when encryptedFetch times out', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-rpc-timeout',
      quoteHash: 'cd'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const seenFrames: Array<{ type: string; payload: { requestId?: string } }> = [];
    let openChain = Promise.resolve();
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener() {},
      removeEventListener() {},
      close() {
        (this as any).readyState = 3;
      },
      send(raw) {
        const msg = JSON.parse(raw) as any;
        if (msg.type === 'ciphertext_frame') {
          openChain = openChain.then(async () => {
            const opened = await wch.openFrame<{ requestId?: string }>(msg.frame);
            seenFrames.push({ type: opened.type, payload: opened.payload });
          });
        }
      },
    };
    const t = new ConfidentialTransport({ pingIntervalMs: 0 });
    (t as any).owner = 'did:dht:owner-timeout';
    (t as any).sessionId = 'sess-rpc-timeout';
    (t as any).ws = ws;
    (t as any).channel = bch;

    const abortController = new AbortController();
    const pending = t.encryptedFetch(
      '/inference/speak',
      {
        method: 'POST',
        body: JSON.stringify({ text: 'hello' }),
        signal: abortController.signal,
      },
      25,
    );
    await expect(pending).rejects.toThrow('Private workspace did not answer in time');
    // Later abort must not trigger a duplicate rpc.cancel because the listener was removed.
    abortController.abort(new Error('late abort'));
    await openChain;
    await new Promise(r => setTimeout(r, 10));
    await openChain;

    expect(seenFrames.map(f => f.type)).toEqual(['rpc.request', 'rpc.cancel']);
    expect(seenFrames[1]!.payload.requestId).toBe(seenFrames[0]!.payload.requestId);
    t.close(true);
    wch.zeroize();
  });

  it('isolates throwing event and paused-checkpoint listeners without closing the channel', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-isolate-1',
      quoteHash: '12'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const listeners = new Map<string, Set<(ev: any) => void>>();
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {
        (this as any).readyState = 3;
      },
      send() {},
    };
    const t = new ConfidentialTransport({ pingIntervalMs: 0 });
    (t as any).owner = 'did:dht:owner-isolate';
    (t as any).sessionId = 'sess-isolate-1';
    (t as any).ws = ws;
    (t as any).channel = bch;
    (t as any).attachChannelListener(ws, bch, 'did:dht:owner-isolate');

    let healthyEventSeen = false;
    let healthyPausedSeen = false;
    t.subscribeEvents(() => {
      throw new Error('boom event');
    });
    t.subscribeEvents(ev => {
      if (ev.topic === 'ping.topic') healthyEventSeen = true;
    });
    t.subscribePausedCheckpoints(() => {
      throw new Error('boom paused');
    });
    t.subscribePausedCheckpoints(items => {
      if (items.length === 1) healthyPausedSeen = true;
    });

    const evFrame = await wch.sealFrame('event', { topic: 'ping.topic', detail: {} });
    const ckptFrame = await wch.sealFrame('checkpoint_reconciled', {
      outcomes: [{ jobId: 'j1', state: 'paused_permission' }],
    });
    for (const fn of listeners.get('message') ?? []) {
      fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: evFrame }) });
      fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: ckptFrame }) });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(healthyEventSeen).toBe(true);
    expect(healthyPausedSeen).toBe(true);
    expect(t.isSessionOpen('did:dht:owner-isolate')).toBe(true);
    t.close(true);
    wch.zeroize();
  });

  it('resolves private workspace bundles', () => {
    expect(getActiveInternalWorkspaceBundle(BRIAND_PRIVATE_PROTOCOL_URI)).toBeDefined();
    expect(getActiveInternalWorkspaceBundle(WORKSPACE_SECRETS_PROTOCOL_URI)).toBeDefined();
  });

  it('renders static desktop/mobile screenshot gallery without mounting any iframe in AppLiveFrame', () => {
    const draftHtml = renderToStaticMarkup(
      createElement(AppLiveFrame, {
        appId: 'app-draft-1',
        versionId: 'v1',
        appName: 'Budget Tracker',
      }),
    );
    expect(draftHtml).not.toContain('<iframe');
    expect(draftHtml).toContain('data-testid="private-screenshot-gallery"');
    expect(draftHtml).toContain('Loading desktop &amp; mobile screenshots');
    expect(draftHtml).not.toContain('private-screenshots-empty');
    expect(draftHtml).toContain('Sample data screenshots');
    expect(draftHtml).toContain('aria-label="Desktop width"');
    expect(draftHtml).toContain('aria-label="Mobile width"');
    expect(draftHtml).not.toContain('My data');
    expect(draftHtml).not.toContain('app-live-overlay');
  });

  it('guards superseded verificationStore publishes and aborts in-flight handshake sockets on close', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    verificationStore.reset();

    const nowSec = Math.floor(Date.now() / 1000);
    setImageBuildTimeForTesting(Math.min(BUILD_SEC, nowSec - 60));
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: Math.min(BUILD_SEC, nowSec - 60),
      expiresAtSeconds: nowSec + 86_400,
      measurements: { allowedMrOwners: [mrOwner] },
    });
    const workerKeys = await generateX25519RawKeyPair();
    const browserKeys = await generateX25519RawKeyPair();
    const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    expectedReportDataForMock = await computeReportDataCommitment({
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-superseded',
      role: 'worker',
    });
    setTdxVerifierBackendForTesting(makeMockVerifierBackend({ mrOwner }));
    try {
      const res = await verifyWorkerAttestation({
        evidence: {
          schemaVersion: 1,
          quote: toBase64Url(new Uint8Array(64).fill(7)),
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
          sessionId: 'sess-superseded',
          role: 'worker',
          manifest,
        },
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId: 'sess-superseded',
        pinnedManifestKeys: pinnedKeys,
        browserTimeSeconds: nowSec,
        shouldPublish: () => false,
      });
      expect(res.ok).toBe(true);
      expect(verificationStore.getSnapshot().phase).toBe('idle');

      // Verify close() aborts in-flight waitForWebSocketOpen and closes attemptWs immediately.
      let wsClosed = false;
      const t = new ConfidentialTransport({
        pingIntervalMs: 0,
        fetch: async () =>
          new Response(
            JSON.stringify({ sessionId: 'sess-abort-1', browserWsUrl: '/v1/sessions/sess-abort-1/browser' }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          ),
        createWebSocket: () => ({
          readyState: 0,
          addEventListener() {},
          removeEventListener() {},
          close() {
            wsClosed = true;
            this.readyState = 3;
          },
          send() {},
        }),
      });
      const userKey = await generateWorkspaceUserKey();
      const attempt = t.ensureSession('did:dht:owner-abort', async () => ({
        delegatedDwnSession: { scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI] },
        userKey: userKey.record,
        grantGeneration: 1,
      }));
      await new Promise(resolve => setTimeout(resolve, 15));
      t.close(true);
      await expect(attempt).rejects.toThrow();
      expect(wsClosed).toBe(true);
      expect(verificationStore.getSnapshot().phase).toBe('idle');
    } finally {
      setTdxVerifierBackendForTesting(undefined);
      setImageBuildTimeForTesting(undefined);
      verificationStore.reset();
    }
  });

  it('survives null-payload channel frames without poisoning recvQueue', async () => {
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-recvqueue-1',
      quoteHash: '34'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const listeners = new Map<string, Set<(ev: any) => void>>();
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {
        (this as any).readyState = 3;
      },
      send() {},
    };
    const t = new ConfidentialTransport({ pingIntervalMs: 0 });
    (t as any).owner = 'did:dht:owner-recv';
    (t as any).sessionId = 'sess-recvqueue-1';
    (t as any).ws = ws;
    (t as any).channel = bch;
    (t as any).attachChannelListener(ws, bch, 'did:dht:owner-recv');

    let sawHealthy = false;
    t.subscribeEvents(ev => {
      if (ev.topic === 'after.null') sawHealthy = true;
    });

    const nullFrame = await wch.sealFrame('checkpoint_reconciled', null as any);
    const okFrame = await wch.sealFrame('event', { topic: 'after.null', detail: {} });
    for (const fn of listeners.get('message') ?? []) {
      fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: nullFrame }) });
      fn({ data: JSON.stringify({ type: 'ciphertext_frame', frame: okFrame }) });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sawHealthy).toBe(true);
    t.close(true);
    wch.zeroize();
  });

  it('does not install a local 25s keepalive timer in openEncryptedChangeStream', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const seenIntervals: number[] = [];
    const origSetInterval = globalThis.setInterval;
    const intervalSpy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: any, ms?: any, ...args: any[]) => {
      if (typeof ms === 'number') seenIntervals.push(ms);
      return origSetInterval(fn, ms, ...args);
    }) as typeof setInterval);
    const abort = new AbortController();
    const t = new ConfidentialTransport({
      pingIntervalMs: 0,
      fetch: async () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    });
    const userKey = await generateWorkspaceUserKey();
    try {
      const resp = await t.openEncryptedChangeStream('did:dht:owner-sse-no-timer', abort.signal, async () => ({
        record: userKey.record,
        rawBytes: userKey.keyBytes,
      }));
      expect(resp.status).toBe(200);
      expect(seenIntervals).not.toContain(25_000);
      await resp.body?.cancel();
    } finally {
      abort.abort();
      intervalSpy.mockRestore();
      t.close(true);
    }
  });

  it('invalidates in-flight vault lookups with cacheEpoch on clear and forceRemoteRefresh', async () => {
    const owner = 'did:dht:owner-epoch';
    const key1 = await generateWorkspaceUserKey();
    const key2 = await generateWorkspaceUserKey();
    let releaseInit!: () => void;
    const initGate = new Promise<void>(resolve => {
      releaseInit = resolve;
    });
    let callCount = 0;

    const makeApi = (records: Array<{ id: string; dateCreated: string; record: unknown }>) =>
      ({
        using: () => ({
          records: {
            query: async (_type: string, opts: { from?: string }) => {
              if (opts.from) {
                callCount += 1;
                if (callCount === 1) await initGate;
              }
              return {
                records: records.map(item => ({
                  id: item.id,
                  dateCreated: item.dateCreated,
                  value: async () => item.record,
                })),
              };
            },
          },
        }),
      }) as any;

    clearCachedWorkspaceUserKey(owner);
    const initPromise = ensureWorkspaceUserKey(
      makeApi([{ id: 'r1', dateCreated: '2026-12-01T00:00:00Z', record: key1.record }]),
      owner,
    );
    await new Promise(resolve => setTimeout(resolve, 5));
    const refreshPromise = ensureWorkspaceUserKey(
      makeApi([{ id: 'r2', dateCreated: '2026-12-02T00:00:00Z', record: key2.record }]),
      owner,
      { forceRemoteRefresh: true },
    );
    const refreshed = await refreshPromise;
    expect(refreshed.record.keyId).toBe(key2.keyId);
    releaseInit();
    const staleInit = await initPromise;
    expect(staleInit.rawBytes.every(b => b === 0)).toBe(true);
    expect(getCachedWorkspaceUserKey(owner)?.record.keyId).toBe(key2.keyId);

    // Clearing while in flight zeroizes returned bytes and leaves cache empty.
    let releaseCleared!: () => void;
    const clearGate = new Promise<void>(resolve => {
      releaseCleared = resolve;
    });
    const clearApi = {
      using: () => ({
        records: {
          query: async (_type: string, opts: { from?: string }) => {
            if (opts.from) await clearGate;
            return {
              records: [
                {
                  id: 'r3',
                  dateCreated: '2026-12-03T00:00:00Z',
                  value: async () => key1.record,
                },
              ],
            };
          },
        },
      }),
    } as any;
    clearCachedWorkspaceUserKey(owner);
    const pendingClear = ensureWorkspaceUserKey(clearApi, owner);
    await new Promise(resolve => setTimeout(resolve, 5));
    clearCachedWorkspaceUserKey(owner);
    releaseCleared();
    const clearedRes = await pendingClear;
    expect(clearedRes.rawBytes.every(b => b === 0)).toBe(true);
    expect(getCachedWorkspaceUserKey(owner)).toBeUndefined();
  });

  it('distinguishes authoritative empty checkpoint reconciliation from errors and coalesces concurrent calls', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const browserKeys = await generateX25519RawKeyPair();
    const workerKeys = await generateX25519RawKeyPair();
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: 'sess-reconcile-coalesce',
      quoteHash: '56'.repeat(32),
      challengeB: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      pkB: browserKeys.publicKeyBase64Url,
      pkW: workerKeys.publicKeyBase64Url,
      role: 'browser',
      peerRole: 'worker',
    };
    const bch = await createConfidentialChannel({
      binding,
      localPrivateKey: browserKeys.privateKey,
      isInitiator: true,
    });
    const wch = await createConfidentialChannel({
      binding: { ...binding, role: 'worker', peerRole: 'browser' },
      localPrivateKey: workerKeys.privateKey,
      isInitiator: false,
    });
    const ws: WebSocketLike = {
      readyState: 1,
      addEventListener() {},
      removeEventListener() {},
      close() {
        (this as any).readyState = 3;
      },
      send() {},
    };
    let fetchCount = 0;
    let nextStatus = 500;
    let releaseFetch: (() => void) | undefined;
    const t = new ConfidentialTransport({
      pingIntervalMs: 0,
      fetch: async () => {
        fetchCount += 1;
        if (releaseFetch) {
          await new Promise<void>(resolve => {
            const done = releaseFetch!;
            releaseFetch = undefined;
            setTimeout(() => {
              done();
              resolve();
            }, 10);
          });
        }
        if (nextStatus !== 200) {
          return new Response(JSON.stringify({ error: 'err' }), { status: nextStatus });
        }
        return new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    (t as any).owner = 'did:dht:owner-coal';
    (t as any).sessionId = 'sess-reconcile-coalesce';
    (t as any).ws = ws;
    (t as any).channel = bch;
    (t as any).pausedCheckpoints = [{ jobId: 'j-paused', state: 'paused_unreachable' }];

    // Non-OK response must NOT clear paused checkpoints.
    await t.reconcilePendingCheckpoints('did:dht:owner-coal');
    expect(t.getPausedCheckpoints()).toEqual([{ jobId: 'j-paused', state: 'paused_unreachable' }]);

    // Concurrent calls coalesce and authoritative 200 { jobs: [] } clears paused checkpoints.
    nextStatus = 200;
    releaseFetch = () => {};
    await Promise.all([
      t.reconcilePendingCheckpoints('did:dht:owner-coal'),
      t.reconcilePendingCheckpoints('did:dht:owner-coal'),
    ]);
    expect(fetchCount).toBe(2);
    expect(t.getPausedCheckpoints()).toEqual([]);
    t.close(true);
    wch.zeroize();
  });

  it('propagates confidential queue polling errors in ChangeStream fallback', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const relaySpy = spyOn(confidentialTransport, 'relayJson').mockRejectedValue(new Error('relay 503'));
    try {
      const cs = new ChangeStream({ debounceMs: 5 });
      await expect((cs as any).fetchEventsFn('/events')).rejects.toThrow('relay 503');
    } finally {
      relaySpy.mockRestore();
    }
  });

  it('classifies only genuine VM-fault attestation codes for session deletion', () => {
    for (const nonFault of [
      'VERIFIER_UNAVAILABLE',
      'IMAGE_TOO_OLD',
      'REPORT_DATA_MISMATCH',
      'CLOCK_SKEW_EXCEEDED',
      'BROWSER_CLOCK_BEFORE_IMAGE_BUILD',
      'CLOCK_BEFORE_IMAGE_BUILD',
      'CLOCK_INVALID',
      'CCEL_POLICY_INVALID',
      undefined,
    ]) {
      expect(isVmFaultAttestationCode(nonFault)).toBe(false);
    }
    for (const fault of [
      'BUILD_FINGERPRINT_MISMATCH',
      'INSECURE_BOOT_MODE',
      'TRUST_ROOTS_MISMATCH',
      'MANIFEST_SIGNATURE_INVALID',
      'MR_TD_MISMATCH',
      'RT_MR_MISMATCH',
      'CCEL_CMDLINE_MISMATCH',
      'QUOTE_VERIFICATION_FAILED',
      'GCP_PZID_REJECTED',
    ]) {
      expect(isVmFaultAttestationCode(fault)).toBe(true);
    }
  });

  it('uses forceNew=true only on IMAGE_TOO_OLD retry and shows Restart on new version label', async () => {
    const owner = 'did:dht:owner-img-old';
    const snapSpy = spyOn(browserData, 'getSnapshot').mockReturnValue({
      phase: 'connected',
      did: owner,
      delegateDid: 'did:jwk:delegate-img-old',
    } as any);
    const localAccessSpy = spyOn(browserData, 'localAccess').mockResolvedValue({
      connectedDid: owner,
      delegateDid: 'did:jwk:delegate-img-old',
    } as any);
    const accessSpy = spyOn(browserData, 'access').mockResolvedValue({
      connectedDid: owner,
      delegateDid: 'did:jwk:delegate-img-old',
    } as any);
    const authSpy = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue({
      authenticated: true,
      principal: 'did:jwk:delegate-img-old',
      ownerDid: owner,
      canManageWorkspace: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      inferenceReady: true,
    } as any);
    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(false);
    const seenForceNew: Array<boolean | undefined> = [];
    const ensureSpy = spyOn(confidentialTransport, 'ensureSession').mockImplementation(async (_o, _g, opts) => {
      seenForceNew.push(opts?.forceNew);
      return { ready: true, modules: [BRIAND_PRIVATE_PROTOCOL_URI] };
    });

    try {
      await browserBackground.ensureReady();
      await browserBackground.retry(false);
      await browserBackground.retry(true);
      expect(seenForceNew).toEqual([false, false, true]);

      verificationStore.publish({
        phase: 'failed',
        errorCode: 'IMAGE_TOO_OLD',
        error: 'Your private workspace is running an older version.',
      });
      const html = renderToStaticMarkup(createElement(ConfidentialBadge, { onRetry: () => {} }));
      expect(html).toContain('Verification failed');
      expect(verificationStore.getSnapshot().errorCode).toBe('IMAGE_TOO_OLD');
    } finally {
      verificationStore.reset();
      ensureSpy.mockRestore();
      openSpy.mockRestore();
      authSpy.mockRestore();
      accessSpy.mockRestore();
      localAccessSpy.mockRestore();
      snapSpy.mockRestore();
    }
  });

  it('waits past stale late REPORT_DATA_MISMATCH attestation and fails without deleting session on RELAY_VERIFICATION_UNAVAILABLE', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const nowSec = Math.floor(Date.now() / 1000);
    setImageBuildTimeForTesting(nowSec - 600);
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: nowSec - 300,
      expiresAtSeconds: nowSec + 3600,
    });
    setPinnedManifestKeysForTesting(pinnedKeys);
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${toBase64Url(new TextEncoder().encode(JSON.stringify({ sub: 'ac_stale_01', workspace: 'ws_stale_01', deviceId: 'dv_stale_01' })))}.sig`;

    const phases: string[] = [];
    const unsub = verificationStore.subscribe(() => phases.push(verificationStore.getSnapshot().phase));
    let backendCalls = 0;
    const staleThenOkBackend: TdxVerifierBackend = {
      verify(request: TdxVerifyRequest) {
        backendCalls += 1;
        if (backendCalls === 1) {
          return { ok: false, code: 'REPORT_DATA_MISMATCH', reason: 'stale_attempt' };
        }
        return {
          ok: true,
          tcbStatus: 'UpToDate',
          advisoryIds: [],
          mrTd: request.expectedMrTd,
          mrOwner,
          rtMrs: {
            rtMr0: request.expectedRtMrs?.rtMr0 ?? '',
            rtMr1: request.expectedRtMrs?.rtMr1 ?? '',
            rtMr2: request.expectedRtMrs?.rtMr2 ?? '',
            rtMr3: request.expectedRtMrs?.rtMr3 ?? '',
          },
          quoteVersion: 4,
          ccelVerified: true,
        };
      },
    };
    setTdxVerifierBackendForTesting(staleThenOkBackend);

    const makeEvidence = (sessionId: string): AttestationEvidenceBundle => ({
      schemaVersion: 1,
      quote: toBase64Url(new Uint8Array(64).fill(3)),
      ccel: toBase64Url(new Uint8Array([1, 2, 3, 4])),
      collateral: dummyCollateral,
      guestTimeSeconds: nowSec,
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
    });

    class StaleThenFreshSocket {
      readyState = 1;
      listeners = new Map<string, Array<(e: any) => void>>();
      workerChannel?: any;
      addEventListener(type: string, fn: (e: any) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (e: any) => void) {
        this.listeners.set(
          type,
          (this.listeners.get(type) ?? []).filter(f => f !== fn),
        );
      }
      close() {
        this.readyState = 3;
      }
      emit(obj: unknown) {
        for (const fn of this.listeners.get('message') ?? []) fn({ data: JSON.stringify(obj) });
      }
      async send(raw: string) {
        const msg = JSON.parse(raw);
        if (msg.type === 'browser_hello') {
          const evidence = makeEvidence(msg.sessionId);
          // First emit stale attestation (fails REPORT_DATA_MISMATCH), then fresh attestation.
          this.emit({ type: 'worker_attestation', evidence });
          setTimeout(() => this.emit({ type: 'worker_attestation', evidence }), 15);
          const quoteHash = await crypto.subtle
            .digest('SHA-256', new Uint8Array(64).fill(3))
            .then(b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''));
          this.workerChannel = await createConfidentialChannel({
            binding: {
              version: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId: msg.sessionId,
              quoteHash,
              challengeB: msg.challengeB,
              pkB: msg.pkB,
              pkW: workerKeys.publicKeyBase64Url,
              role: 'worker',
              peerRole: 'browser',
            },
            localPrivateKey: workerKeys.privateKey,
            isInitiator: false,
          });
        } else if (msg.type === 'ciphertext_frame' && this.workerChannel) {
          const opened = await this.workerChannel.openFrame<any>(msg.frame);
          if (opened.type === 'confirm') {
            const reply = await this.workerChannel.sealFrame('confirm', {
              confirmTag: await this.workerChannel.confirmTag(),
            });
            this.emit({ type: 'ciphertext_frame', frame: reply });
          } else if (opened.type === 'session.seal') {
            const ready = await this.workerChannel.sealFrame('session.ready', {
              requestId: opened.payload.requestId,
              ready: true,
              modules: [BRIAND_PRIVATE_PROTOCOL_URI],
            });
            this.emit({ type: 'ciphertext_frame', frame: ready });
          }
        }
      }
    }

    const t1 = new ConfidentialTransport({
      pingIntervalMs: 0,
      getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
      fetch: async input => {
        const url = String(input);
        if (url.includes('/v1/queue/jobs')) return Response.json({ jobs: [] });
        return Response.json(
          {
            sessionId: 'sess-stale-retry-1',
            browserWsUrl: '/v1/sessions/sess-stale-retry-1/browser',
            leaseExpiresAtMs: Date.now() + 60_000,
          },
          { status: 201 },
        );
      },
      createWebSocket: () => new StaleThenFreshSocket() as unknown as WebSocketLike,
    });

    const getCreds = async () => ({
      delegatedDwnSession: { scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI] },
      userKey: userKey.record,
      grantGeneration: 1,
    });

    let deleteCalls = 0;
    try {
      const res = await t1.ensureSession('did:dht:owner-stale-retry', getCreds, { forceNew: true });
      expect(res.ready).toBe(true);
      expect(phases.includes('failed')).toBe(false);
      expect(backendCalls).toBe(2);
      t1.close(true);

      // Now simulate RELAY_VERIFICATION_UNAVAILABLE arriving immediately alongside attestation -> rejects without DELETE.
      backendCalls = 2;
      class RelayErrSocket extends StaleThenFreshSocket {
        override async send(raw: string) {
          const msg = JSON.parse(raw);
          if (msg.type === 'browser_hello') {
            this.emit({ type: 'worker_attestation', evidence: makeEvidence(msg.sessionId) });
            this.emit({ type: 'error', v: 1, code: 'RELAY_VERIFICATION_UNAVAILABLE' });
          }
        }
      }
      const t2 = new ConfidentialTransport({
        pingIntervalMs: 0,
        getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
        fetch: async (input, init) => {
          const url = String(input);
          if (init?.method === 'DELETE') {
            deleteCalls += 1;
            return new Response(null, { status: 204 });
          }
          if (url.includes('/v1/queue/jobs')) return Response.json({ jobs: [] });
          return Response.json(
            {
              sessionId: 'sess-relay-unavail-1',
              browserWsUrl: '/v1/sessions/sess-relay-unavail-1/browser',
              leaseExpiresAtMs: Date.now() + 60_000,
            },
            { status: 201 },
          );
        },
        createWebSocket: () => new RelayErrSocket() as unknown as WebSocketLike,
      });
      await expect(t2.ensureSession('did:dht:owner-relay-unavail', getCreds, { forceNew: true })).rejects.toMatchObject(
        {
          code: 'RELAY_VERIFICATION_UNAVAILABLE',
        },
      );
      expect(deleteCalls).toBe(0);
    } finally {
      unsub();
      verificationStore.reset();
      setTdxVerifierBackendForTesting(undefined);
    }
  });

  it('queues fresh worker_attestation arriving while stale verification is still running', async () => {
    setConfidentialApiOriginForTesting('https://private-api.briand.app');
    const nowSec = Math.floor(Date.now() / 1000);
    setImageBuildTimeForTesting(nowSec - 600);
    const { manifest, pinnedKeys } = await makeSignedManifest({
      imageBuildTimeSeconds: nowSec - 300,
      expiresAtSeconds: nowSec + 3600,
    });
    setPinnedManifestKeysForTesting(pinnedKeys);
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const workerKeys = await generateX25519RawKeyPair();
    const userKey = await generateWorkspaceUserKey();
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${toBase64Url(new TextEncoder().encode(JSON.stringify({ sub: 'ac_q_01', workspace: 'ws_q_01', deviceId: 'dv_q_01' })))}.sig`;

    let calls = 0;
    setTdxVerifierBackendForTesting({
      verify(request: TdxVerifyRequest) {
        calls += 1;
        if (calls === 1) {
          return { ok: false, code: 'REPORT_DATA_MISMATCH', reason: 'stale_in_flight' };
        }
        return {
          ok: true,
          tcbStatus: 'UpToDate',
          advisoryIds: [],
          mrTd: request.expectedMrTd,
          mrOwner,
          rtMrs: {
            rtMr0: request.expectedRtMrs?.rtMr0 ?? '',
            rtMr1: request.expectedRtMrs?.rtMr1 ?? '',
            rtMr2: request.expectedRtMrs?.rtMr2 ?? '',
            rtMr3: request.expectedRtMrs?.rtMr3 ?? '',
          },
          quoteVersion: 4,
          ccelVerified: true,
        };
      },
    });
    const makeEvidence = (sessionId: string): AttestationEvidenceBundle => ({
      schemaVersion: 1,
      quote: toBase64Url(new Uint8Array(64).fill(5)),
      ccel: toBase64Url(new Uint8Array([1, 2, 3, 4])),
      collateral: dummyCollateral,
      guestTimeSeconds: nowSec,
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
    });

    class SimultaneousAttestationSocket {
      readyState = 1;
      listeners = new Map<string, Array<(e: any) => void>>();
      workerChannel?: any;
      addEventListener(type: string, fn: (e: any) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (e: any) => void) {
        this.listeners.set(
          type,
          (this.listeners.get(type) ?? []).filter(f => f !== fn),
        );
      }
      close() {
        this.readyState = 3;
      }
      emit(obj: unknown) {
        for (const fn of this.listeners.get('message') ?? []) fn({ data: JSON.stringify(obj) });
      }
      async send(raw: string) {
        const msg = JSON.parse(raw);
        if (msg.type === 'browser_hello') {
          const ev = makeEvidence(msg.sessionId);
          // Emit stale AND fresh synchronously back-to-back before the first async verify settles.
          this.emit({ type: 'worker_attestation', evidence: ev });
          this.emit({ type: 'worker_attestation', evidence: ev });
          const quoteHash = await crypto.subtle
            .digest('SHA-256', new Uint8Array(64).fill(5))
            .then(b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''));
          this.workerChannel = await createConfidentialChannel({
            binding: {
              version: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId: msg.sessionId,
              quoteHash,
              challengeB: msg.challengeB,
              pkB: msg.pkB,
              pkW: workerKeys.publicKeyBase64Url,
              role: 'worker',
              peerRole: 'browser',
            },
            localPrivateKey: workerKeys.privateKey,
            isInitiator: false,
          });
        } else if (msg.type === 'ciphertext_frame' && this.workerChannel) {
          const opened = await this.workerChannel.openFrame<any>(msg.frame);
          if (opened.type === 'confirm') {
            this.emit({
              type: 'ciphertext_frame',
              frame: await this.workerChannel.sealFrame('confirm', {
                confirmTag: await this.workerChannel.confirmTag(),
              }),
            });
          } else if (opened.type === 'session.seal') {
            this.emit({
              type: 'ciphertext_frame',
              frame: await this.workerChannel.sealFrame('session.ready', {
                requestId: opened.payload.requestId,
                ready: true,
                modules: [BRIAND_PRIVATE_PROTOCOL_URI],
              }),
            });
          }
        }
      }
    }

    const deletedJobs: string[] = [];
    const transport = new ConfidentialTransport({
      pingIntervalMs: 0,
      getAuthHeaders: () => ({ Authorization: `Bearer ${fakeJwt}` }),
      fetch: async (input, init) => {
        const url = String(input);
        if (init?.method === 'DELETE' && url.includes('/v1/queue/jobs/')) {
          deletedJobs.push(url.split('/v1/queue/jobs/')[1]!);
          return Response.json({ ok: true });
        }
        if (url.includes('/v1/queue/jobs')) return new Response('unavailable', { status: 503 });
        return Response.json(
          {
            sessionId: 'sess-queue-att-1',
            browserWsUrl: '/v1/sessions/sess-queue-att-1/browser',
            leaseExpiresAtMs: Date.now() + 60_000,
          },
          { status: 201 },
        );
      },
      createWebSocket: () => new SimultaneousAttestationSocket() as unknown as WebSocketLike,
    });
    try {
      const res = await transport.ensureSession(
        'did:dht:owner-queue-att',
        async () => ({
          delegatedDwnSession: { scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI] },
          userKey: userKey.record,
          grantGeneration: 1,
        }),
        { forceNew: true },
      );
      expect(res.ready).toBe(true);
      expect(calls).toBe(2);
      // Failed initial checkpoint query must be surfaced, not treated as an empty list.
      expect(transport.getPausedCheckpoints()[0]?.state).toBe('checkpoint_fetch_unavailable');
      expect(describePausedCheckpoints(transport.getPausedCheckpoints()).retryLabel).toBe('Retry');
      expect(describePausedCheckpoints([{ state: 'safe_to_retry', jobId: 'job-safe-1' }]).message).toContain(
        'interrupted before reaching your Enbox storage',
      );
      await transport.acknowledgeInterruptedCheckpoints('did:dht:owner-queue-att', [
        { state: 'safe_to_retry', jobId: 'job-safe-1' },
      ]);
      expect(deletedJobs).toEqual(['job-safe-1']);
      expect(transport.getPausedCheckpoints()).toEqual([]);
      transport.close(true);
    } finally {
      verificationStore.reset();
      setTdxVerifierBackendForTesting(undefined);
    }
  });

  it('executeCleanForget deletes returned and earlier-session matching encrypted queue jobs while preserving unrelated ones', async () => {
    const owner = 'did:dht:owner-forget-q';
    const userKey = await generateWorkspaceUserKey();
    setCachedWorkspaceUserKeyForTesting(owner, userKey.record);
    const workspace = await resolveOpaqueWorkspaceId(owner);
    const matchingEnv = await encryptQueueEnvelope(
      userKey.keyBytes,
      {
        workspace,
        jobId: 'job_prev_match_1',
        keyId: userKey.keyId,
        field: 'result',
        direction: 'worker_to_browser',
      },
      { jobId: 'job_prev_match_1', result: { conversationId: 'conv-forget-99', reply: 'secret' } },
    );
    const unrelatedEnv = await encryptQueueEnvelope(
      userKey.keyBytes,
      {
        workspace,
        jobId: 'job_unrelated_1',
        keyId: userKey.keyId,
        field: 'result',
        direction: 'worker_to_browser',
      },
      { jobId: 'job_unrelated_1', result: { conversationId: 'conv-keep-42', reply: 'keep' } },
    );
    const deleted: string[] = [];
    const origGetSnap = spyOn(browserData, 'getSnapshot').mockReturnValue({ did: owner } as any);
    const origTombstone = spyOn(browserData, 'recordPurgeTombstone').mockResolvedValue(undefined as any);
    const origDeleteConv = spyOn(browserData, 'deleteConversation').mockResolvedValue(undefined as any);
    const origRelayJson = spyOn(confidentialTransport, 'relayJson').mockResolvedValue({
      jobs: [
        { jobId: 'job_prev_match_1', result: matchingEnv },
        { jobId: 'job_unrelated_1', result: unrelatedEnv },
      ],
    });
    const origRelayFetch = spyOn(confidentialTransport, 'relayFetch').mockImplementation(async (path, init) => {
      if (init?.method === 'DELETE') deleted.push(path);
      return Response.json({ ok: true });
    });
    const origLocalAccess = spyOn(browserData, 'localAccess').mockResolvedValue({} as any);
    const origEnsureInf = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue(undefined as any);
    const origEncFetch = spyOn(confidentialTransport, 'encryptedFetch').mockResolvedValue(
      Response.json({ ok: true, forgottenJobIds: ['job_worker_live_1'] }),
    );
    const origIsOpen = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(true);
    try {
      await executeCleanForget(
        {
          target: { type: 'conversation', id: 'conv-forget-99', label: 'Secret chat' },
          allMemoryIds: ['mem-forget-1'],
          derivedMemoryIds: [],
          messageIds: ['msg-forget-1'],
        } as any,
        owner,
      );
      expect(deleted.sort()).toEqual(['/v1/queue/jobs/job_prev_match_1', '/v1/queue/jobs/job_worker_live_1']);
    } finally {
      origGetSnap.mockRestore();
      origTombstone.mockRestore();
      origDeleteConv.mockRestore();
      origRelayJson.mockRestore();
      origRelayFetch.mockRestore();
      origLocalAccess.mockRestore();
      origEnsureInf.mockRestore();
      origEncFetch.mockRestore();
      origIsOpen.mockRestore();
      clearCachedWorkspaceUserKey(owner);
    }
  });

  it('fails closed in finalizePrivateStaticBuild when VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 is missing/malformed or public static files drift', async () => {
    const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public');
    const dir = mkdtempSync(join(tmpdir(), 'briand-priv-build-'));
    const origPin = process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256;
    const origAllow = process.env.ALLOW_UNPINNED_TRUST_ROOTS;
    const origNodeEnv = process.env.NODE_ENV;
    const seedValidPublicFiles = () => {
      writeFileSync(join(dir, '_headers'), readFileSync(resolve(publicDir, '_headers'), 'utf8'));
      writeFileSync(
        join(dir, 'manifest.webmanifest'),
        readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'),
      );
      mkdirSync(join(dir, '.well-known'), { recursive: true });
      writeFileSync(
        join(dir, '.well-known', 'enbox-app'),
        readFileSync(resolve(publicDir, '.well-known', 'enbox-app'), 'utf8'),
      );
    };
    try {
      process.env.NODE_ENV = 'production';
      seedValidPublicFiles();
      delete process.env.ALLOW_UNPINNED_TRUST_ROOTS;
      delete process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256;
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256');

      process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 = 'not-a-sha256';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256');

      process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 =
        '1e133afd1a2ece1474f7676566035752a10d597868731ba13c7f4c9bb6406dc6';

      // Fails closed on drifted manifest.webmanifest (e.g. share_target re-introduced) instead of silently overwriting.
      writeFileSync(
        join(dir, 'manifest.webmanifest'),
        JSON.stringify({
          name: 'Private Briand',
          short_name: 'Private Briand',
          share_target: { action: '/share-target' },
        }),
      );
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('share_target');

      // Fails closed on drifted _headers (e.g. loosened frame-src).
      seedValidPublicFiles();
      writeFileSync(
        join(dir, '_headers'),
        readFileSync(resolve(publicDir, '_headers'), 'utf8').replace("frame-src 'none'", "frame-src 'self' blob:"),
      );
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow("frame-src 'none'");

      // Fails closed on drifted .well-known/enbox-app redirect URI.
      seedValidPublicFiles();
      writeFileSync(join(dir, '.well-known', 'enbox-app'), JSON.stringify({ redirectUris: ['https://briand.app/'] }));
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('enbox-app');

      // Succeeds when valid files copied from apps/web/public/ are intact.
      seedValidPublicFiles();
      await finalizePrivateStaticBuild(dir);
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.webmanifest'), 'utf8'));
      expect('share_target' in manifest).toBe(false);
    } finally {
      if (origPin === undefined) delete process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256;
      else process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 = origPin;
      if (origAllow === undefined) delete process.env.ALLOW_UNPINNED_TRUST_ROOTS;
      else process.env.ALLOW_UNPINNED_TRUST_ROOTS = origAllow;
      if (origNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = origNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects VITE_DEV_MOCK_ATTESTATION, non-production NODE_ENV, dev bundle markers, non-prod channels, and old image build dates in finalizePrivateStaticBuild', async () => {
    const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public');
    const dir = mkdtempSync(join(tmpdir(), 'briand-priv-guards-'));
    const savedEnv = {
      VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256: process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256,
      ALLOW_UNPINNED_TRUST_ROOTS: process.env.ALLOW_UNPINNED_TRUST_ROOTS,
      VITE_DEV_MOCK_ATTESTATION: process.env.VITE_DEV_MOCK_ATTESTATION,
      NODE_ENV: process.env.NODE_ENV,
      VITE_CONFIDENTIAL_RELEASE_CHANNEL: process.env.VITE_CONFIDENTIAL_RELEASE_CHANNEL,
      VITE_CONFIDENTIAL_IMAGE_BUILD_DATE: process.env.VITE_CONFIDENTIAL_IMAGE_BUILD_DATE,
    };
    const restoreEnv = () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    try {
      const validPin = '1e133afd1a2ece1474f7676566035752a10d597868731ba13c7f4c9bb6406dc6';
      const resetBaseEnv = () => {
        delete process.env.ALLOW_UNPINNED_TRUST_ROOTS;
        delete process.env.VITE_DEV_MOCK_ATTESTATION;
        delete process.env.VITE_CONFIDENTIAL_RELEASE_CHANNEL;
        delete process.env.VITE_CONFIDENTIAL_IMAGE_BUILD_DATE;
        process.env.NODE_ENV = 'production';
        process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 = validPin;
      };
      writeFileSync(join(dir, '_headers'), readFileSync(resolve(publicDir, '_headers'), 'utf8'));
      writeFileSync(
        join(dir, 'manifest.webmanifest'),
        readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'),
      );
      mkdirSync(join(dir, '.well-known'), { recursive: true });
      writeFileSync(
        join(dir, '.well-known', 'enbox-app'),
        readFileSync(resolve(publicDir, '.well-known', 'enbox-app'), 'utf8'),
      );
      mkdirSync(join(dir, 'assets'), { recursive: true });
      writeFileSync(join(dir, 'assets', 'main-abc123.js'), 'console.log("clean production bundle");\n');

      // 1. Rejects VITE_DEV_MOCK_ATTESTATION=1 unconditionally (even with ALLOW_UNPINNED_TRUST_ROOTS=1)
      resetBaseEnv();
      process.env.ALLOW_UNPINNED_TRUST_ROOTS = '1';
      process.env.VITE_DEV_MOCK_ATTESTATION = '1';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_DEV_MOCK_ATTESTATION');

      // 2. Rejects NODE_ENV=development unconditionally
      resetBaseEnv();
      process.env.ALLOW_UNPINNED_TRUST_ROOTS = '1';
      process.env.NODE_ENV = 'development';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('NODE_ENV');

      // 3. Rejects non-production release channels (e.g., private-dev, private-staging)
      resetBaseEnv();
      process.env.VITE_CONFIDENTIAL_RELEASE_CHANNEL = 'private-dev';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_CONFIDENTIAL_RELEASE_CHANNEL');

      process.env.VITE_CONFIDENTIAL_RELEASE_CHANNEL = 'private-staging';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_CONFIDENTIAL_RELEASE_CHANNEL');

      // 4. Rejects VITE_CONFIDENTIAL_IMAGE_BUILD_DATE before floor (2026-12-01T00:00:00Z) or invalid
      resetBaseEnv();
      process.env.VITE_CONFIDENTIAL_IMAGE_BUILD_DATE = '1';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_CONFIDENTIAL_IMAGE_BUILD_DATE');

      process.env.VITE_CONFIDENTIAL_IMAGE_BUILD_DATE = 'not-a-date';
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('VITE_CONFIDENTIAL_IMAGE_BUILD_DATE');

      // 5. Rejects emitted JS assets containing forbidden dev mock markers
      resetBaseEnv();
      writeFileSync(join(dir, 'assets', 'leak-1.js'), 'const x = { devMockAttestation: true };\n');
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('devMockAttestation');
      rmSync(join(dir, 'assets', 'leak-1.js'));

      writeFileSync(join(dir, 'assets', 'leak-2.js'), 'fetch("/api/dev/attestation-config");\n');
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('/api/dev/attestation-config');
      rmSync(join(dir, 'assets', 'leak-2.js'));

      writeFileSync(join(dir, 'assets', 'leak-3.js'), 'throw new Error("Synthetic dev quote mismatch");\n');
      await expect(finalizePrivateStaticBuild(dir)).rejects.toThrow('Synthetic dev quote');
      rmSync(join(dir, 'assets', 'leak-3.js'));

      // 6. Succeeds with clean assets, private-experimental channel, and valid build date >= 2026-12-01T00:00:00Z
      resetBaseEnv();
      process.env.VITE_CONFIDENTIAL_RELEASE_CHANNEL = 'private-experimental';
      process.env.VITE_CONFIDENTIAL_IMAGE_BUILD_DATE = '2026-12-26T00:00:00Z';
      await finalizePrivateStaticBuild(dir);
      expect(existsSync(join(dir, '.well-known', 'briand-build-manifest.json'))).toBe(true);
    } finally {
      restoreEnv();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds confidential MCP setup bundle rewriting all commands and deep-links to private-mcp.briand.app', () => {
    const bundle = buildConfidentialSetupBundle({
      mcpUrl: 'https://api.briand.app/mcp',
      claudeCodeCommand: 'claude mcp add --transport http briand https://api.briand.app/mcp',
      codexCommand: 'codex mcp add briand --url https://api.briand.app/mcp',
      openCodeCommand: 'opencode mcp add briand --url https://api.briand.app/mcp',
      cursorDeepLink: 'cursor://anysphere.cursor-deeplink/mcp/install?name=Briand&config=stale',
      vscodeDeepLink: 'vscode:mcp/install?stale',
    });
    expect(bundle.mcpUrl).toBe('https://private-mcp.briand.app/mcp');
    expect(bundle.claudeCodeCommand).toBe('claude mcp add --transport http briand https://private-mcp.briand.app/mcp');
    expect(bundle.codexCommand).toBe('codex mcp add briand --url https://private-mcp.briand.app/mcp');
    expect(bundle.openCodeCommand).toBe('opencode mcp add briand --url https://private-mcp.briand.app/mcp');
    const cursorConfig = JSON.parse(
      Buffer.from(new URL(bundle.cursorDeepLink!).searchParams.get('config')!, 'base64').toString('utf8'),
    );
    expect(cursorConfig).toEqual({ url: 'https://private-mcp.briand.app/mcp' });
    const vscodeConfig = JSON.parse(decodeURIComponent(bundle.vscodeDeepLink!.split('?')[1]!));
    expect(vscodeConfig).toEqual({ name: 'briand', type: 'http', url: 'https://private-mcp.briand.app/mcp' });
  });

  it('maps RPC size and quota errors cleanly instead of DWN storage messages', () => {
    expect(errorText(new apiModule.ApiError('too big', 413, [], 'RESPONSE_TOO_LARGE'))).toMatch(/private channel/i);
    expect(errorText(new apiModule.ApiError('too big', 413, [], 'RPC_TOO_LARGE'))).toMatch(/private channel/i);
    expect(errorText(new apiModule.ApiError('quota', 402, [], 'QUOTA_EXCEEDED'))).toMatch(/Briand AI limit/i);
    expect(errorText(new apiModule.ApiError('dwn', 413, [], 'DWN_PAYLOAD_TOO_LARGE'))).toMatch(/Enbox Node/i);
  });

  it('tracks explicit workspace stop in browserBackground and blocks background GET auto-connect while POST still wakes it', async () => {
    const owner = 'did:dht:explicitstop1';
    let wakeCalls = 0;
    const origGetSnap = spyOn(browserData, 'getSnapshot').mockReturnValue({ did: owner, phase: 'connected' } as any);
    const origStop = spyOn(confidentialTransport, 'stopWorker').mockResolvedValue(undefined);
    const origOpen = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(false);
    const origEnsureInf = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue(undefined as any);
    const origEncFetch = spyOn(confidentialTransport, 'encryptedFetch').mockResolvedValue(Response.json({ jobs: [] }));
    const origLocal = spyOn(browserData, 'localAccess').mockResolvedValue({} as any);
    const origAccess = spyOn(browserData, 'access').mockRejectedValue(new Error('stop-before-connect'));
    const origEnsureReady = spyOn(browserBackground, 'ensureReady').mockImplementation(async () => {
      wakeCalls += 1;
      // Clear explicit stop just like real connect() does when invoked.
      (browserBackground as any).explicitlyStoppedOwner = undefined;
    });
    try {
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(false);
      await browserBackground.disable();
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);

      await expect(gatewayApi('/background/jobs')).rejects.toMatchObject({
        status: 503,
        code: 'WORKSPACE_STOPPED',
      });
      expect(wakeCalls).toBe(0);
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);

      await gatewayApi('/background/jobs', { method: 'POST', body: '{}' });
      expect(wakeCalls).toBe(1);
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(false);

      // In-flight GET read rejected mid-disable() must NOT auto-reconnect and re-wake the workspace.
      let rejectInFlight!: (err: Error) => void;
      let markInFlightStarted!: () => void;
      const inFlightStarted = new Promise<void>(resolve => {
        markInFlightStarted = resolve;
      });
      origOpen.mockReturnValue(true);
      origEncFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((_, reject) => {
            rejectInFlight = reject;
            markInFlightStarted();
          }),
      );
      origStop.mockImplementationOnce(async () => {
        expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);
        rejectInFlight(new Error('Private workspace channel closed.'));
      });
      const inFlightRead = gatewayApi('/background/jobs');
      await inFlightStarted;
      await browserBackground.disable();
      await expect(inFlightRead).rejects.toThrow(/channel closed/i);
      expect(wakeCalls).toBe(1);
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);
    } finally {
      (browserBackground as any).explicitlyStoppedOwner = undefined;
      origGetSnap.mockRestore();
      origStop.mockRestore();
      origOpen.mockRestore();
      origEnsureInf.mockRestore();
      origEncFetch.mockRestore();
      origLocal.mockRestore();
      origAccess.mockRestore();
      origEnsureReady.mockRestore();
    }
  });

  it('prevents disable() from clobbering a concurrent connect() and keeps explicitlyStoppedOwner until ready', async () => {
    const owner = 'did:dht:explicitstop-race';
    let resolveStop!: () => void;
    const stopDeferred = new Promise<void>(resolve => {
      resolveStop = resolve;
    });
    const origGetSnap = spyOn(browserData, 'getSnapshot').mockReturnValue({ did: owner, phase: 'connected' } as any);
    const origStop = spyOn(confidentialTransport, 'stopWorker').mockImplementationOnce(() => stopDeferred);
    const origOpen = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(false);
    const origAccess = spyOn(browserData, 'access').mockResolvedValue({ delegateDid: 'did:key:del' } as any);
    const origLocal = spyOn(browserData, 'localAccess').mockResolvedValue({} as any);
    const origEnsureInf = spyOn(inferenceAuth, 'ensureInferenceSession').mockResolvedValue(undefined as any);
    let rejectFirstConnect!: (err: Error) => void;
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>(resolve => {
      markConnectStarted = resolve;
    });
    const origEnsureSession = spyOn(confidentialTransport, 'ensureSession').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirstConnect = reject;
          markConnectStarted();
        }),
    );
    try {
      // 1. Start disable() (paused on stopWorker), then start a failing connect() while stopped.
      const disablePromise = browserBackground.disable();
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);

      const failingConnect = browserBackground.ensureReady();
      await connectStarted;
      // While a connect is pending, pages must NOT report the workspace as stopped.
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(false);

      rejectFirstConnect(new Error('connect failed'));
      await expect(failingConnect).rejects.toThrow(/connect failed/i);
      // Failed connect() must NOT clear explicitlyStoppedOwner before reaching ready.
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);

      // 2. Now start a succeeding connect() while the earlier disable() is still awaiting stopWorker.
      origEnsureSession.mockResolvedValueOnce({ ready: true, modules: ['mod-a'] } as any);
      await browserBackground.ensureReady();
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(false);
      expect(browserBackground.getSnapshot()).toMatchObject({ owner, phase: 'ready', modules: ['mod-a'] });

      // 3. The older disable() resolves after connect() succeeded — must NOT clobber ready state or re-set stopped.
      resolveStop();
      await disablePromise;
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(false);
      expect(browserBackground.getSnapshot()).toMatchObject({ owner, phase: 'ready', modules: ['mod-a'] });
    } finally {
      (browserBackground as any).explicitlyStoppedOwner = undefined;
      origGetSnap.mockRestore();
      origStop.mockRestore();
      origOpen.mockRestore();
      origAccess.mockRestore();
      origLocal.mockRestore();
      origEnsureInf.mockRestore();
      origEnsureSession.mockRestore();
    }
  });

  it('settles unloaded workspace stores and background jobs to WORKSPACE_STOPPED when explicitly stopped', async () => {
    const owner = 'did:dht:explicitstop-stores';
    const origGetSnap = spyOn(browserData, 'getSnapshot').mockReturnValue({ did: owner, phase: 'connected' } as any);
    const origStop = spyOn(confidentialTransport, 'stopWorker').mockResolvedValue(undefined);
    const origOpen = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(false);
    try {
      clearOwnerWorkspaceStores(owner);
      await browserBackground.disable();
      expect(browserBackground.isExplicitlyStopped(owner)).toBe(true);

      const appsState = await refreshSharedApps(owner);
      expect(appsState).toMatchObject({
        ownerDid: owner,
        loaded: true,
        errorCode: 'WORKSPACE_STOPPED',
      });
      expect(appsState?.error).toContain('Workspace is stopped');

      const settledJob = settleStoppedBackgroundJobs({ jobs: [], loaded: false }, owner, 'job-42');
      expect(settledJob).toMatchObject({
        owner,
        jobId: 'job-42',
        loaded: true,
        jobs: [],
      });
      expect(settledJob.error).toContain('Workspace is stopped');

      const existingLoaded = { owner, jobId: undefined, jobs: [{ id: 'j1' } as any], loaded: true };
      expect(settleStoppedBackgroundJobs(existingLoaded, owner)).toBe(existingLoaded);

      // MemoryDreamingSection renders stopped-workspace notice and disables unverified default inputs while stopped.
      const stoppedDreamHtml = renderToStaticMarkup(
        createElement(MemoryDreamingSection, {
          connected: true,
          ownerDid: owner,
          needsRenewal: false,
          tenantInactive: false,
        }),
      );
      expect(stoppedDreamHtml).toContain('data-testid="dream-workspace-stopped"');
      expect(stoppedDreamHtml).toContain('Workspace is stopped');
    } finally {
      clearOwnerWorkspaceStores(owner);
      (browserBackground as any).explicitlyStoppedOwner = undefined;
      origGetSnap.mockRestore();
      origStop.mockRestore();
      origOpen.mockRestore();
    }
  });

  it('verifies Key Locker attestation offline with key-locker role & 48h Rekor delay without mutating worker verificationStore, and HPKE-seals browser actions directly to pkKL', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const klKeys = await generateX25519RawKeyPair();
    const browserKeys = await generateX25519RawKeyPair();
    const klCmdline = TEST_MEASUREMENTS.expectedCmdline.replace('briand.role=worker', 'briand.role=key-locker');
    const rekor = await getTestRekorAuthority();
    setPinnedRekorLogsForTesting([rekor.pinnedLog]);
    setPinnedRekorLoggingKeysForTesting([rekor.pinnedLoggingKey]);
    const klSign = await makeSignedManifest({
      role: 'key-locker',
      imageBuildTimeSeconds: nowSec - 200_000,
      expiresAtSeconds: nowSec + 86_400 * 30,
      measurements: { expectedCmdline: klCmdline },
    });
    const pinnedKeys = klSign.pinnedKeys;
    const klManifest = {
      ...klSign.manifest,
      transparencyProof: await rekor.makeProof(klSign.manifest.payload, nowSec - (REKOR_COOLING_OFF_SECONDS + 300)),
    };
    const youngKlManifest = {
      ...klSign.manifest,
      transparencyProof: await rekor.makeProof(
        klSign.manifest.payload,
        nowSec - Math.max(1, REKOR_COOLING_OFF_SECONDS - 60),
      ),
    };
    const workerSign = await makeSignedManifest({
      role: 'worker',
      imageBuildTimeSeconds: nowSec - 200_000,
      expiresAtSeconds: nowSec + 86_400 * 30,
    });
    const workerManifest = {
      ...workerSign.manifest,
      transparencyProof: await rekor.makeProof(workerSign.manifest.payload, nowSec - (REKOR_COOLING_OFF_SECONDS + 300)),
    };
    const mrOwner = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    setTdxVerifierBackendForTesting({
      verify(request: TdxVerifyRequest) {
        return {
          ok: true,
          tcbStatus: 'UpToDate',
          advisoryIds: [],
          mrTd: request.expectedMrTd,
          mrOwner,
          rtMrs: {
            rtMr0: request.expectedRtMrs?.rtMr0 ?? '',
            rtMr1: request.expectedRtMrs?.rtMr1 ?? '',
            rtMr2: request.expectedRtMrs?.rtMr2 ?? '',
            rtMr3: request.expectedRtMrs?.rtMr3 ?? '',
          },
          quoteVersion: 4,
          ccelVerified: true,
        };
      },
    });
    verificationStore.publish({ phase: 'active', sessionId: 'worker-sess-keep' });

    try {
      const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const makeKlEvidence = (manifest: typeof klManifest, role: 'key-locker' | 'worker' = 'key-locker') =>
        ({
          schemaVersion: 1,
          quote: toBase64Url(new Uint8Array(64).fill(9)),
          ccel: toBase64Url(new Uint8Array([1, 2, 3, 4])),
          collateral: dummyCollateral,
          guestTimeSeconds: nowSec,
          gcpPzid: {
            projectId: 'enbox-517120',
            projectNumber: TEST_PROJECT_NUMBER,
            zone: TEST_ZONE,
            instanceId: TEST_INSTANCE_ID,
          },
          pkW: klKeys.publicKeyBase64Url,
          sessionId: 'kl-vm-01',
          role,
          manifest,
        }) satisfies AttestationEvidenceBundle;

      const verifyKl = (
        manifest: typeof klManifest,
        overrides: Partial<Parameters<typeof verifyKeyLockerAttestation>[0]> = {},
      ) =>
        verifyKeyLockerAttestation({
          evidence: makeKlEvidence(manifest),
          challengeB,
          pkB: browserKeys.publicKeyBase64Url,
          sessionId: 'kl-vm-01',
          pinnedManifestKeys: pinnedKeys,
          expectedTrustRootsSha256: manifest.payload.trustRootsSha256,
          browserTimeSeconds: nowSec,
          ...overrides,
        });

      const statusResp = (enrolled: boolean, extra: Record<string, unknown> = {}) =>
        Response.json({ available: true, enrolled, zeroStorageOptOut: false, ...extra });

      const makeKlFetchMock = (handlers: {
        onStatus?: () => Promise<Response> | Response;
        onAttestation?: (body: Record<string, any>) => void;
        onAction: (body: Record<string, any>) => Promise<Response> | Response;
      }) => {
        return async (path: string, init?: RequestInit): Promise<Response> => {
          if (path === '/confidential/key-locker/status' && handlers.onStatus) {
            return handlers.onStatus();
          }
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (path === '/confidential/key-locker/attestation') {
            handlers.onAttestation?.(body);
            return Response.json({
              sessionId: 'kl-vm-01',
              challengeB: body.challengeB,
              pkKL: klKeys.publicKeyBase64Url,
              evidence: makeKlEvidence(klManifest),
            });
          }
          if (path === '/confidential/key-locker/action') {
            return handlers.onAction(body);
          }
          return Response.json({}, { status: 404 });
        };
      };

      // normalizeActionStatus never lets an untrusted `{ available: false }` in `res.status` override `available: true`
      expect(
        normalizeActionStatus(
          { available: false, enrolled: true, zeroStorageOptOut: false, nextGrantGeneration: 3 } as never,
          { enrolled: false, zeroStorageOptOut: true },
        ),
      ).toEqual({
        available: true,
        enrolled: true,
        zeroStorageOptOut: false,
        nextGrantGeneration: 3,
      });

      // 1. Valid key-locker manifest >48h old succeeds without touching worker verificationStore
      const okRes = await verifyKl(klManifest);
      expect(okRes.ok).toBe(true);
      expect(verificationStore.getSnapshot().sessionId).toBe('worker-sess-keep');

      // 2. Key Locker manifest <48h old fails COOLING_OFF_PERIOD_NOT_ELAPSED
      const youngRes = await verifyKl(youngKlManifest);
      expect(youngRes.ok).toBe(false);
      if (!youngRes.ok) expect(youngRes.code).toBe('COOLING_OFF_PERIOD_NOT_ELAPSED');

      // 3. Worker manifest presented as Key Locker fails ROLE_MISMATCH
      const wrongRoleRes = await verifyKl(workerManifest, { pinnedManifestKeys: workerSign.pinnedKeys });
      expect(wrongRoleRes.ok).toBe(false);
      if (!wrongRoleRes.ok) expect(wrongRoleRes.code).toBe('ROLE_MISMATCH');

      // 4. sendSealedKeyLockerAction HPKE-seals action directly to pkKL with skB senderAuth (opaque & unforgeable to VPC MITM)
      let capturedSealed: any;
      let capturedSenderAuth = '';
      let capturedChallenge = '';
      let capturedPkB = '';
      const result = await sendSealedKeyLockerAction(
        { action: 'set_opt_out', ownerDid: 'did:dht:alice-kl-ui', optOut: true },
        {
          verifyAttestation: async params =>
            verifyKeyLockerAttestation({
              ...params,
              pinnedManifestKeys: pinnedKeys,
              expectedTrustRootsSha256: klManifest.payload.trustRootsSha256,
              browserTimeSeconds: nowSec,
            }),
          encryptedFetch: makeKlFetchMock({
            onAttestation: body => {
              capturedChallenge = body.challengeB;
              capturedPkB = body.pkB;
            },
            onAction: body => {
              capturedSealed = body.sealedAction;
              capturedSenderAuth = body.senderAuth;
              return Response.json({ ok: true, optOut: true, status: { enrolled: false, zeroStorageOptOut: true } });
            },
          }),
        },
      );
      expect(result.status?.zeroStorageOptOut).toBe(true);
      expect(capturedSealed).toBeDefined();
      expect(capturedSealed.role).toBe('browser');
      expect(capturedSealed.peerRole).toBe('key-locker');
      expect(capturedSealed.pkB).toBe(capturedPkB);
      expect(capturedSealed.pkW).toBe(klKeys.publicKeyBase64Url);
      expect(capturedSealed.challengeB).toBe(capturedChallenge);
      expect(
        await verifyEnvelopeSenderAuth(
          klKeys.privateKey,
          capturedPkB,
          {
            version: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: 'kl-vm-01',
            quoteHash: okRes.ok ? okRes.quoteHash : '',
            challengeB: capturedChallenge,
            pkB: capturedPkB,
            pkW: klKeys.publicKeyBase64Url,
            role: 'browser',
            peerRole: 'key-locker',
          },
          capturedSealed,
          capturedSenderAuth,
        ),
      ).toBe(true);

      // 5. setKeyLockerOptOutSealed fails closed when confidential session is closed (never leaves stale bundle in Key Locker)
      const isOpenSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(false);
      try {
        await expect(setKeyLockerOptOutSealed('did:dht:alice-kl-ui', true)).rejects.toThrow(/connecting/i);
      } finally {
        isOpenSpy.mockRestore();
      }

      // 6. verifyRemoteKeyLockerDelegateGrants fails closed when remote DWN holds inherited over-broad grants
      const klDid = await DidJwk.create();
      const klPortable = await klDid.export();
      const encodeGrant = (scope: Record<string, unknown>) =>
        Buffer.from(
          JSON.stringify({ dateExpires: new Date(Date.now() + 86_400_000).toISOString(), scope }),
          'utf8',
        ).toString('base64url');
      const narrowGrantEntry = (recordId: string) => ({
        recordId,
        encodedData: encodeGrant({
          interface: 'Records',
          method: 'Write',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          modulePath: 'catalog',
        }),
      });
      const overbroadGrantEntry = (recordId: string) => ({
        recordId,
        encodedData: encodeGrant({
          interface: 'Records',
          method: 'Read',
          module: WORKSPACE_SECRETS_PROTOCOL_URI,
        }),
      });
      const verifyGrants = (
        sendDwnRequest: Parameters<typeof verifyRemoteKeyLockerDelegateGrants>[0]['sendDwnRequest'],
        dwnEndpoints: readonly string[] = ['https://dwn.example'],
      ) =>
        verifyRemoteKeyLockerDelegateGrants({
          ownerDid: 'did:dht:alice-kl-ui',
          delegatePortableDid: klPortable,
          dwnEndpoints,
          sendDwnRequest,
        });

      await verifyGrants(async () => ({ status: { code: 200 }, entries: [narrowGrantEntry('g-narrow')] }));
      await expect(
        verifyGrants(async () => ({ status: { code: 200 }, entries: [overbroadGrantEntry('g-inherited-secret')] })),
      ).rejects.toThrow(/broader permissions/i);
      // Empty 200 OK (zero active grants returned) must fail closed rather than silently passing.
      await expect(verifyGrants(async () => ({ status: { code: 200 }, entries: [] }))).rejects.toThrow(
        /Could not verify/i,
      );
      // Empty dwnEndpoints, missing encodedData, and paginated page-2 over-broad grants all fail closed.
      await expect(verifyGrants(async () => ({ status: { code: 200 }, entries: [] }), [])).rejects.toThrow(
        /remote storage endpoints/i,
      );
      await expect(
        verifyGrants(async () => ({ status: { code: 200 }, entries: [{ recordId: 'g-no-data' }] })),
      ).rejects.toThrow(/without inline payload/i);
      let pageReq = 0;
      await expect(
        verifyGrants(async () => {
          pageReq += 1;
          if (pageReq === 1) {
            return {
              status: { code: 200 },
              cursor: { messageCid: 'cid-page-1', value: 'v1' },
              entries: [narrowGrantEntry('g-narrow-p1')],
            };
          }
          return { status: { code: 200 }, entries: [overbroadGrantEntry('g-overbroad-p2')] };
        }),
      ).rejects.toThrow(/broader permissions/i);
      expect(pageReq).toBe(2);
      // Per-endpoint completion: Endpoint A returns 1 narrow grant on page 1 then fails page 2 AND Endpoint B
      // returns an empty 200 listing -> MUST reject with 503 (neither endpoint completed with active grants).
      let endpointAPages = 0;
      let endpointBCalls = 0;
      let partialEndpointErr: unknown;
      try {
        await verifyGrants(
          async ({ dwnUrl }) => {
            if (dwnUrl === 'https://dwn-a.example') {
              endpointAPages += 1;
              if (endpointAPages === 1) {
                return {
                  status: { code: 200 },
                  cursor: { messageCid: 'cid-a-p1', value: 'v1' },
                  entries: [narrowGrantEntry('g-a-narrow-p1')],
                };
              }
              return { status: { code: 503 } };
            }
            endpointBCalls += 1;
            return { status: { code: 200 }, entries: [] };
          },
          ['https://dwn-a.example', 'https://dwn-b.example'],
        );
      } catch (err) {
        partialEndpointErr = err;
      }
      expect(partialEndpointErr).toBeInstanceOf(Error);
      expect((partialEndpointErr as { status?: number }).status).toBe(503);
      expect((partialEndpointErr as Error).message).toMatch(/Could not verify/i);
      expect(endpointAPages).toBe(2);
      expect(endpointBCalls).toBe(1);

      // Even after Endpoint A succeeds completely with active narrow grants, Endpoint B MUST still be checked
      // so an over-broad grant on Endpoint B still throws 403.
      let secondEndpointErr: unknown;
      try {
        await verifyGrants(
          async ({ dwnUrl }) =>
            dwnUrl === 'https://dwn-a.example'
              ? { status: { code: 200 }, entries: [narrowGrantEntry('g-a-narrow')] }
              : { status: { code: 200 }, entries: [overbroadGrantEntry('g-b-overbroad')] },
          ['https://dwn-a.example', 'https://dwn-b.example'],
        );
      } catch (err) {
        secondEndpointErr = err;
      }
      expect(secondEndpointErr).toBeInstanceOf(Error);
      expect((secondEndpointErr as { status?: number }).status).toBe(403);
      expect((secondEndpointErr as Error).message).toMatch(/broader permissions/i);

      // 7. KeyLockerSettingsSection renders enrollment controls when keyLockerReady=true
      const html = renderToStaticMarkup(
        createElement(KeyLockerSettingsSection, { ownerDid: 'did:dht:alice-kl-ui', keyLockerReady: true }),
      );
      expect(html).toContain('key-locker-enroll-button');
      expect(html).toContain('Enable background access');

      // 8. Onboarding, global topbar, Routines, and Settings show 1-click setup / reconnect prompts
      //    and respect opt-out without spurious reset notices.
      const resetOwner = 'did:dht:alice-kl-reset';
      resetKeyLockerStatusCacheForTesting();
      writeKeyLockerWasEnrolled(resetOwner, false);
      let openOwner: string | undefined = resetOwner;
      const statusOpenSpy = spyOn(confidentialTransport, 'isSessionOpen').mockImplementation(
        owner => openOwner !== undefined && (!owner || owner === openOwner),
      );
      const fetchSpy = spyOn(confidentialTransport, 'encryptedFetch').mockResolvedValue(
        statusResp(false, { nextGrantGeneration: 1 }),
      );
      try {
        await refreshKeyLockerStatus(resetOwner);
        // First-time user (not yet enrolled, not opted out) gets onboarding step + topbar + inline Routines setup CTA.
        const onboardingHtml = renderToStaticMarkup(
          createElement(OnboardingFlow, {
            initializing: false,
            connected: true,
            ownerDid: resetOwner,
            walletConnecting: false,
            workspacePhase: 'ready',
            loadingData: false,
            justConnected: true,
            keyLockerReady: true,
            onConnect: () => {},
            onRetryWorkspace: () => {},
            onDismissReady: () => {},
          }),
        );
        expect(onboardingHtml).toContain('onboarding-background-setup');
        expect(onboardingHtml).toContain('onboarding-enable-background-button');

        const topbarSetupHtml = renderToStaticMarkup(
          createElement(BackgroundAccessTopbarBanner, { ownerDid: resetOwner, keyLockerReady: true }),
        );
        expect(topbarSetupHtml).toContain('topbar-key-locker-setup');
        expect(topbarSetupHtml).toContain('topbar-enable-background-button');

        const topbarSuppressedHtml = renderToStaticMarkup(
          createElement(BackgroundAccessTopbarBanner, {
            ownerDid: resetOwner,
            keyLockerReady: true,
            suppressed: true,
          }),
        );
        expect(topbarSuppressedHtml).toBe('');

        const routinesSetupHtml = renderToStaticMarkup(
          createElement(RoutinesPanel, { ownerDid: resetOwner, connected: true, keyLockerReady: true }),
        );
        expect(routinesSetupHtml).toContain('routines-key-locker-setup');
        expect(routinesSetupHtml).not.toContain('routines-key-locker-reset');

        // Previously enrolled owner sees reset warning + 1-click Reconnect across Settings, Topbar, and Routines.
        writeKeyLockerWasEnrolled(resetOwner, true);
        const settingsResetHtml = renderToStaticMarkup(
          createElement(KeyLockerSettingsSection, { ownerDid: resetOwner, keyLockerReady: true }),
        );
        expect(settingsResetHtml).toContain('key-locker-reset-warning');
        expect(settingsResetHtml).toContain('Background access was turned off');

        const topbarResetHtml = renderToStaticMarkup(
          createElement(BackgroundAccessTopbarBanner, { ownerDid: resetOwner, keyLockerReady: true }),
        );
        expect(topbarResetHtml).toContain('topbar-key-locker-reset');
        expect(topbarResetHtml).toContain('Reconnect');

        const routinesResetHtml = renderToStaticMarkup(
          createElement(RoutinesPanel, { ownerDid: resetOwner, connected: true, keyLockerReady: true }),
        );
        expect(routinesResetHtml).toContain('routines-key-locker-reset');
        expect(routinesResetHtml).toContain('Reconnect');

        // Cross-device opt-out (Key Locker reports zeroStorageOptOut=true while localStorage optOut is still false)
        // shows the paused opt-out banner rather than a false "Key Locker restarted" warning, and hides topbar prompt.
        writeKeyLockerWasEnrolled(resetOwner, true);
        fetchSpy.mockResolvedValueOnce(statusResp(false, { zeroStorageOptOut: true, nextGrantGeneration: 2 }));
        await refreshKeyLockerStatus(resetOwner);
        const routinesCrossDeviceOptOutHtml = renderToStaticMarkup(
          createElement(RoutinesPanel, { ownerDid: resetOwner, connected: true, keyLockerReady: true }),
        );
        expect(routinesCrossDeviceOptOutHtml).toContain('routines-key-locker-paused');
        expect(routinesCrossDeviceOptOutHtml).not.toContain('routines-key-locker-reset');
        expect(
          renderToStaticMarkup(
            createElement(BackgroundAccessTopbarBanner, { ownerDid: resetOwner, keyLockerReady: true }),
          ),
        ).toBe('');

        // Explicit purge / opt-out clears wasEnrolled -> no spurious reset notice.
        writeKeyLockerWasEnrolled(resetOwner, false);
        const routinesAfterPurgeHtml = renderToStaticMarkup(
          createElement(RoutinesPanel, { ownerDid: resetOwner, connected: true, keyLockerReady: true }),
        );
        expect(routinesAfterPurgeHtml).not.toContain('routines-key-locker-reset');

        // 9. Session-scoped cache & in-flight dedupe isolate across session switches and never repopulate after close.
        const sessionOwner = 'did:dht:alice-kl-session-cache';
        openOwner = sessionOwner;
        resetKeyLockerStatusCacheForTesting();
        let activeSess: string | undefined = 'sess-kl-1';
        const sessSpy = spyOn(confidentialTransport, 'getActiveSessionId').mockImplementation(() => activeSess);
        let statusFetches = 0;
        let enrolledFlag = true;
        fetchSpy.mockImplementation(async () => {
          statusFetches += 1;
          return statusResp(enrolledFlag, { nextGrantGeneration: 1 });
        });
        try {
          await refreshKeyLockerStatus(sessionOwner);
          expect(statusFetches).toBe(1);
          // Throttled focus recheck within minIntervalMs reuses cached status.
          await refreshKeyLockerStatus(sessionOwner, { minIntervalMs: 30_000 });
          expect(statusFetches).toBe(1);
          // Switching to a fresh session invalidates the stale positive cache and surfaces the reset warning.
          activeSess = 'sess-kl-2';
          enrolledFlag = false;
          await refreshKeyLockerStatus(sessionOwner, { minIntervalMs: 30_000 });
          expect(statusFetches).toBe(2);
          const afterReconnectHtml = renderToStaticMarkup(
            createElement(RoutinesPanel, { ownerDid: sessionOwner, connected: true, keyLockerReady: true }),
          );
          expect(afterReconnectHtml).toContain('routines-key-locker-reset');

          // Concurrent in-flight request across session A -> B switch: B starts its own request, A's late response is dropped.
          resetKeyLockerStatusCacheForTesting();
          activeSess = 'sess-race-A';
          let resolveA!: (res: Response) => void;
          let resolveB!: (res: Response) => void;
          let raceCalls = 0;
          fetchSpy.mockImplementation(
            () =>
              new Promise<Response>(resolve => {
                raceCalls += 1;
                if (raceCalls === 1) resolveA = resolve;
                else resolveB = resolve;
              }),
          );
          const reqA = refreshKeyLockerStatus(sessionOwner);
          // Same session deduplicates onto reqA.
          const reqA2 = refreshKeyLockerStatus(sessionOwner);
          expect(raceCalls).toBe(1);
          // Switch to session B while A is still pending -> B gets its own request!
          activeSess = 'sess-race-B';
          const reqB = refreshKeyLockerStatus(sessionOwner);
          expect(raceCalls).toBe(2);
          resolveA(statusResp(true));
          resolveB(statusResp(false));
          expect(await reqA).toBeNull();
          expect(await reqA2).toBeNull();
          expect((await reqB)?.enrolled).toBe(false);
          expect(getCachedKeyLockerStatus(sessionOwner)?.enrolled).toBe(false);

          // Delayed completion after transport closes (`getActiveSessionId() === undefined`) must NOT repopulate cache.
          resetKeyLockerStatusCacheForTesting();
          activeSess = 'sess-closing';
          let resolveClosed!: (res: Response) => void;
          fetchSpy.mockImplementation(
            () =>
              new Promise<Response>(resolve => {
                resolveClosed = resolve;
              }),
          );
          const reqClosing = refreshKeyLockerStatus(sessionOwner);
          activeSess = undefined;
          resolveClosed(statusResp(true));
          expect(await reqClosing).toBeNull();
          expect(getCachedKeyLockerStatus(sessionOwner)).toBeNull();

          // 10. Delayed pre-purge refreshKeyLockerStatus completing AFTER purgeKeyLockerBundle must NOT
          //     overwrite cache back to enrolled=true or restore wasEnrolled.
          setPinnedManifestKeysForTesting(pinnedKeys);
          setExpectedTrustRootsSha256ForTesting(klManifest.payload.trustRootsSha256);
          try {
            const purgeOwner = 'did:dht:alice-kl-purge-race';
            openOwner = purgeOwner;
            resetKeyLockerStatusCacheForTesting();
            activeSess = 'sess-purge-race';
            writeKeyLockerWasEnrolled(purgeOwner, true);
            let resolvePrePurgeStatus!: (res: Response) => void;
            fetchSpy.mockImplementation(
              makeKlFetchMock({
                onStatus: () =>
                  new Promise<Response>(resolve => {
                    resolvePrePurgeStatus = resolve;
                  }),
                onAction: () =>
                  Response.json({
                    ok: true,
                    status: { enrolled: false, zeroStorageOptOut: false, nextGrantGeneration: 2 },
                  }),
              }),
            );
            const prePurgeRefresh = refreshKeyLockerStatus(purgeOwner);
            await purgeKeyLockerBundle(purgeOwner);
            expect(getCachedKeyLockerStatus(purgeOwner)?.enrolled).toBe(false);
            expect(readKeyLockerWasEnrolled(purgeOwner)).toBe(false);

            // Stale pre-purge /status arrives late with enrolled=true -> dropped!
            resolvePrePurgeStatus(statusResp(true, { nextGrantGeneration: 1 }));
            expect(await prePurgeRefresh).toBeNull();
            expect(getCachedKeyLockerStatus(purgeOwner)?.enrolled).toBe(false);
            expect(readKeyLockerWasEnrolled(purgeOwner)).toBe(false);

            // 11. Ambiguous 503 error on action detaches an older in-flight refreshKeyLockerStatus and
            //     reconciles with a fresh post-action fetch.
            const ambigOwner = 'did:dht:alice-kl-ambig-503';
            openOwner = ambigOwner;
            resetKeyLockerStatusCacheForTesting();
            activeSess = 'sess-ambig-503';
            let statusFetchCount = 0;
            let resolveOlderStatus!: (res: Response) => void;
            let resolveFreshStatus!: (res: Response) => void;
            let markFreshStatusStarted!: () => void;
            const freshStatusStarted = new Promise<void>(resolve => {
              markFreshStatusStarted = resolve;
            });
            fetchSpy.mockImplementation(
              makeKlFetchMock({
                onStatus: () => {
                  statusFetchCount += 1;
                  const callNum = statusFetchCount;
                  return new Promise<Response>(resolve => {
                    if (callNum === 1) {
                      resolveOlderStatus = resolve;
                    } else {
                      resolveFreshStatus = resolve;
                      markFreshStatusStarted();
                    }
                  });
                },
                onAction: () =>
                  Response.json(
                    { error: 'Replication fence failed', code: 'REPLICATION_FENCE_FAILED' },
                    { status: 503 },
                  ),
              }),
            );
            const olderRefresh = refreshKeyLockerStatus(ambigOwner);
            expect(statusFetchCount).toBe(1);
            await expect(purgeKeyLockerBundle(ambigOwner)).rejects.toThrow(/Replication fence failed/i);
            await freshStatusStarted;
            expect(statusFetchCount).toBe(2);
            expect(getCachedKeyLockerStatus(ambigOwner)).toBeNull();

            // Older pre-action refresh resolves first with stale enrolled=true -> dropped without clearing fresh inFlight.
            resolveOlderStatus(statusResp(true, { nextGrantGeneration: 1 }));
            expect(await olderRefresh).toBeNull();
            expect(getCachedKeyLockerStatus(ambigOwner)).toBeNull();

            // Fresh post-action refresh reconciles the cache to enrolled=false.
            resolveFreshStatus(statusResp(false, { nextGrantGeneration: 2 }));
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(getCachedKeyLockerStatus(ambigOwner)?.enrolled).toBe(false);
          } finally {
            setPinnedManifestKeysForTesting(undefined);
            setExpectedTrustRootsSha256ForTesting(undefined);
          }
          // Cross-owner guard: switching openOwner to Bob prevents refreshKeyLockerStatus(Alice) from caching Bob's status.
          openOwner = 'did:dht:bob-other';
          activeSess = 'sess-bob-1';
          const callsBeforeCrossOwner = statusFetches;
          expect(await refreshKeyLockerStatus(sessionOwner)).toBeNull();
          expect(statusFetches).toBe(callsBeforeCrossOwner);
          expect(getCachedKeyLockerStatus(sessionOwner)).toBeNull();
        } finally {
          sessSpy.mockRestore();
        }
      } finally {
        statusOpenSpy.mockRestore();
        fetchSpy.mockRestore();
        resetKeyLockerStatusCacheForTesting();
      }
    } finally {
      verificationStore.reset();
      setTdxVerifierBackendForTesting(undefined);
      setPinnedRekorLogsForTesting(undefined);
      setPinnedRekorLoggingKeysForTesting(undefined);
    }
  });

  afterAll(() => {
    setConfidentialMcpOriginForTesting(undefined);
    setExpectedTrustRootsSha256ForTesting(undefined);
  });
});

describe('confidential MCP web UI helpers, OAuth consent parsing, and Key Locker MCP enrollment', () => {
  afterEach(() => {
    setConfidentialMcpOriginForTesting(undefined);
    resetKeyLockerStatusCacheForTesting();
  });

  it('derives getConfidentialMcpOrigin() and rewrites all setup bundle commands/deep-links consistently', () => {
    expect(getConfidentialMcpOrigin()).toBe('https://private-mcp.briand.app');
    expect(getConfidentialMcpUrl()).toBe('https://private-mcp.briand.app/mcp');

    setConfidentialMcpOriginForTesting('https://custom-mcp.briand.app/');
    expect(getConfidentialMcpOrigin()).toBe('https://custom-mcp.briand.app');
    expect(getConfidentialMcpUrl()).toBe('https://custom-mcp.briand.app/mcp');

    const bundle = buildConfidentialSetupBundle(
      {
        mcpUrl: 'https://api.briand.app/mcp',
        claudeCodeCommand: 'claude mcp add --transport http briand https://api.briand.app/mcp',
      },
      'https://private-mcp.briand.app/mcp',
    );
    expect(bundle.mcpUrl).toBe('https://private-mcp.briand.app/mcp');
    expect(bundle.claudeCodeCommand).toBe('claude mcp add --transport http briand https://private-mcp.briand.app/mcp');
    expect(bundle.codexCommand).toBe('codex mcp add briand --url https://private-mcp.briand.app/mcp');
    expect(bundle.openCodeCommand).toBe('opencode mcp add briand --url https://private-mcp.briand.app/mcp');
    expect(bundle.cursorDeepLink).not.toContain('api.briand.app');
    expect(bundle.vscodeDeepLink).toContain(encodeURIComponent('https://private-mcp.briand.app/mcp'));
    expect(bundle.vscodeDeepLink).not.toContain('api.briand.app');
  });

  it('parses /?oauth_tx=...#consent=..., strips fragment immediately, persists across sign-in, and validates callback redirects', () => {
    const storeMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v);
      },
      removeItem: (k: string) => {
        storeMap.delete(k);
      },
    } as unknown as Storage;
    const replacedUrls: string[] = [];

    const parsed = parseConfidentialOAuthConsentParams(
      { pathname: '/', search: '?oauth_tx=tx_abc123&view=chat', hash: '#consent=ct1_secret_token_99' },
      { replaceHistory: url => replacedUrls.push(url), storage: fakeStorage },
    );
    expect(parsed).toEqual({ txId: 'tx_abc123', consentToken: 'ct1_secret_token_99' });
    expect(replacedUrls).toEqual(['/?view=chat']);

    // Survives reload / sign-in redirect via sessionStorage without exposing URL fragment again.
    const recovered = parseConfidentialOAuthConsentParams(
      { pathname: '/', search: '', hash: '' },
      { replaceHistory: url => replacedUrls.push(url), storage: fakeStorage },
    );
    expect(recovered).toEqual({ txId: 'tx_abc123', consentToken: 'ct1_secret_token_99' });

    clearPendingConfidentialOAuthConsent(fakeStorage);
    expect(
      parseConfidentialOAuthConsentParams({ pathname: '/', search: '', hash: '' }, { storage: fakeStorage }),
    ).toBeNull();

    // Installed PWA focus-existing / launchQueue OAuth consent capture:
    // scrubs #consent via replaceState, updates consent state, and never hijacks non-OAuth URLs.
    const pwaReplaced: string[] = [];
    const pwaCaptured: Array<{ txId: string; consentToken: string }> = [];
    expect(
      captureExternalOAuthConsentLaunch(
        new URL('https://private.briand.app/?oauth_tx=tx_pwa_01&view=connections#consent=ct1_pwa_secret'),
        {
          replaceHistory: url => pwaReplaced.push(url),
          onCaptured: pending => pwaCaptured.push(pending),
          storage: fakeStorage,
        },
      ),
    ).toBe(true);
    expect(pwaCaptured).toEqual([{ txId: 'tx_pwa_01', consentToken: 'ct1_pwa_secret' }]);
    expect(pwaReplaced).toEqual(['/?view=connections']);

    // Non-OAuth external URL MUST NOT be hijacked by existing sessionStorage consent.
    expect(
      captureExternalOAuthConsentLaunch(new URL('https://private.briand.app/?view=activity'), {
        replaceHistory: url => pwaReplaced.push(url),
        onCaptured: pending => pwaCaptured.push(pending),
        storage: fakeStorage,
      }),
    ).toBe(false);
    expect(pwaCaptured).toHaveLength(1);
    expect(pwaReplaced).toHaveLength(1);
    clearPendingConfidentialOAuthConsent(fakeStorage);

    // PWA focus-existing MUST NOT overwrite active route URLs (/connections, /chat/<id>) when
    // window.location itself has no oauth_tx/consent parameters, while still scrubbing when present.
    const focusReplaced: string[] = [];
    const focusCaptured: Array<{ txId: string; consentToken: string }> = [];
    expect(
      captureExternalOAuthConsentLaunch(
        new URL('https://private.briand.app/?oauth_tx=tx_focus_1#consent=ct1_focus_1'),
        {
          currentLocation: { pathname: '/connections', search: '', hash: '' },
          replaceHistory: url => focusReplaced.push(url),
          onCaptured: pending => focusCaptured.push(pending),
          storage: fakeStorage,
        },
      ),
    ).toBe(true);
    expect(focusCaptured).toEqual([{ txId: 'tx_focus_1', consentToken: 'ct1_focus_1' }]);
    expect(focusReplaced).toEqual([]);

    expect(
      captureExternalOAuthConsentLaunch(
        new URL('https://private.briand.app/?oauth_tx=tx_focus_2#consent=ct1_focus_2'),
        {
          currentLocation: { pathname: '/chat/conv-42', search: '?draft=1', hash: '' },
          replaceHistory: url => focusReplaced.push(url),
          onCaptured: pending => focusCaptured.push(pending),
          storage: fakeStorage,
        },
      ),
    ).toBe(true);
    expect(focusCaptured).toHaveLength(2);
    expect(focusReplaced).toEqual([]);

    expect(
      captureExternalOAuthConsentLaunch(
        new URL('https://private.briand.app/?oauth_tx=tx_focus_3#consent=ct1_focus_3'),
        {
          currentLocation: {
            pathname: '/chat/conv-42',
            search: '?oauth_tx=tx_focus_3&tab=1',
            hash: '#consent=ct1_focus_3',
          },
          replaceHistory: url => focusReplaced.push(url),
          onCaptured: pending => focusCaptured.push(pending),
          storage: fakeStorage,
        },
      ),
    ).toBe(true);
    expect(focusReplaced).toEqual(['/chat/conv-42?tab=1']);
    clearPendingConfidentialOAuthConsent(fakeStorage);

    // Safe OAuth redirect URL checks (including exact loopback port enforcement!)
    expect(isSafeOAuthRedirectUrl('https://claude.ai/cb?code=mc1_1&state=ok', 'https://claude.ai/cb')).toBe(true);
    expect(isSafeOAuthRedirectUrl('http://127.0.0.1:4321/cb?code=mc1_1', 'http://127.0.0.1:4321/cb')).toBe(true);
    expect(isSafeOAuthRedirectUrl('http://127.0.0.1:51234/cb?code=mc1_1', 'http://127.0.0.1:4321/cb')).toBe(false);
    expect(isSafeOAuthRedirectUrl('http://localhost:9999/cb?code=mc1_1', 'http://localhost:4321/cb')).toBe(false);
    expect(isSafeOAuthRedirectUrl('cursor://callback?code=mc1_1', 'cursor://callback')).toBe(true);
    expect(isSafeOAuthRedirectUrl('https://evil.example/cb?code=mc1_1', 'https://claude.ai/cb')).toBe(false);
    expect(isSafeOAuthRedirectUrl('javascript:alert(1)', 'https://claude.ai/cb')).toBe(false);
    expect(isSafeOAuthRedirectUrl('https://claude.ai/cb?code=mc1_1#frag', 'https://claude.ai/cb')).toBe(false);

    // Shared needsKeyLockerMcpWake gating (no false positives when disabled or still loading)
    expect(needsKeyLockerMcpWake({ keyLockerEnabled: false, optOut: false, status: null })).toBe(false);
    expect(needsKeyLockerMcpWake({ keyLockerEnabled: true, optOut: false, status: null })).toBe(false);
    expect(
      needsKeyLockerMcpWake({
        keyLockerEnabled: true,
        optOut: false,
        status: { available: false, enrolled: false, zeroStorageOptOut: false },
      }),
    ).toBe(false);
    expect(needsKeyLockerMcpWake({ keyLockerEnabled: true, optOut: true, status: null })).toBe(true);
    expect(
      needsKeyLockerMcpWake({
        keyLockerEnabled: true,
        optOut: false,
        status: { available: true, enrolled: false, zeroStorageOptOut: false },
      }),
    ).toBe(true);
    expect(
      needsKeyLockerMcpWake({
        keyLockerEnabled: true,
        optOut: false,
        status: {
          available: true,
          enrolled: true,
          zeroStorageOptOut: false,
          permittedWakeReasons: ['routine', 'push'],
        },
      }),
    ).toBe(true);
    expect(
      needsKeyLockerMcpWake({
        keyLockerEnabled: true,
        optOut: false,
        status: {
          available: true,
          enrolled: true,
          zeroStorageOptOut: false,
          permittedWakeReasons: ['routine', 'memory.dream', 'push', 'mcp'],
        },
      }),
    ).toBe(false);
  });

  it('includes mcp in enrollKeyLocker default permittedWakeReasons and includes read-only PROFILE_PROTOCOL_URI in mintDedicatedKeyLockerSessionForClient', async () => {
    const ownerDid = 'did:dht:alice-kl-mcp-enroll';
    const interactiveDelegateDid = 'did:jwk:interactive-alice';
    const dedicatedDid = await DidJwk.create();
    const dedicatedPortable = await dedicatedDid.export();

    const capturedPermissionModules: string[] = [];
    const approvalSpy = spyOn(walletApprovalDialog, 'requestWalletApproval').mockImplementation(async req => {
      for (const item of req.permissionRequests) {
        const modUri = String((item.moduleDefinition as { module?: string }).module ?? '');
        capturedPermissionModules.push(modUri);
      }
      const grants = buildKeyLockerPermissionScopes(capturedPermissionModules).map((scope, i) => ({
        recordId: `kl-grant-${i}`,
        encodedData: Buffer.from(
          JSON.stringify({
            dateExpires: new Date(Date.now() + 30 * 86_400_000).toISOString(),
            scope,
          }),
          'utf8',
        ).toString('base64url'),
      }));
      return {
        connectedDid: ownerDid,
        delegatePortableDid: dedicatedPortable,
        delegateGrants: grants,
        sessionRevocations: [],
      } as any;
    });

    const fakeEnbox = {
      connectedDid: ownerDid,
      delegateDid: interactiveDelegateDid,
      agent: {
        dwn: { getRemoteDwnEndpointUrls: async () => ['https://dwn.example'] },
        rpc: {
          sendDwnRequest: async () => ({
            status: { code: 200 },
            entries: buildKeyLockerPermissionScopes([BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI]).map(
              (scope, i) => ({
                recordId: `remote-grant-${i}`,
                encodedData: Buffer.from(
                  JSON.stringify({
                    dateExpires: new Date(Date.now() + 30 * 86_400_000).toISOString(),
                    scope,
                  }),
                  'utf8',
                ).toString('base64url'),
              }),
            ),
          }),
        },
      },
    } as any;

    const fakeClient = {
      enbox: fakeEnbox,
      snapshot: { did: ownerDid, phase: 'connected' },
      access: async () => fakeEnbox,
      approvedBundles: async () => [],
    } as any;

    const prevLocation = (globalThis as { location?: Location }).location;
    (globalThis as { location?: Location }).location = new URL('https://private.briand.app/') as unknown as Location;
    try {
      const minted = await mintDedicatedKeyLockerSessionForClient(fakeClient, ownerDid);
      expect(capturedPermissionModules).toContain(BRIAND_PRIVATE_PROTOCOL_URI);
      expect(capturedPermissionModules).toContain(PROFILE_PROTOCOL_URI);
      expect(minted.allowedProtocols).toContain(PROFILE_PROTOCOL_URI);
    } finally {
      if (prevLocation === undefined) delete (globalThis as { location?: Location }).location;
      else (globalThis as { location?: Location }).location = prevLocation;
      approvalSpy.mockRestore();
    }

    // Verify enrollKeyLocker defaults permittedWakeReasons to include 'mcp'!
    const klKp = await generateX25519RawKeyPair();
    const { manifest, pinnedKeys } = await makeSignedManifest({ role: 'key-locker' });
    setPinnedManifestKeysForTesting(pinnedKeys);
    setExpectedTrustRootsSha256ForTesting(manifest.payload.trustRootsSha256);
    const prevKey = await generateWorkspaceUserKey();
    setCachedWorkspaceUserKeyForTesting(ownerDid, prevKey.record);
    const klSessionId = 'kl-sess-mcp-reason';
    let lastChallengeB = '';
    let lastPkB = '';
    let unsealedPayload: Record<string, unknown> | undefined;

    const rekor = await getTestRekorAuthority();
    const mrOwnerExpected = await computeGcpMrOwner({
      projectNumber: TEST_PROJECT_NUMBER,
      zone: TEST_ZONE,
      instanceId: TEST_INSTANCE_ID,
    });
    const agedPair1 = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const agedPair2 = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const jwk1 = (await crypto.subtle.exportKey('jwk', agedPair1.publicKey)) as {
      kty: 'OKP';
      crv: 'Ed25519';
      x: string;
    };
    const jwk2 = (await crypto.subtle.exportKey('jwk', agedPair2.publicKey)) as {
      kty: 'OKP';
      crv: 'Ed25519';
      x: string;
    };
    const liveNowSec = Math.floor(Date.now() / 1000);
    const agedPayload: ReleaseManifestPayload = {
      ...manifest.payload,
      expiresAtSeconds: liveNowSec + 86_400,
      measurements: {
        ...manifest.payload.measurements,
        expectedCmdline: `console=ttyS0 root=/dev/dm-0 ro roothash=${'dd'.repeat(32)} briand.role=key-locker`,
        allowedMrOwners: [mrOwnerExpected],
      },
    };
    const agedProof = await rekor.makeProof(agedPayload, liveNowSec - 49 * 3600);
    const signedAgedKlManifest = await cosignReleaseManifest(
      agedPayload,
      [
        { keyId: 'kl-c1', privateKey: agedPair1.privateKey },
        { keyId: 'kl-c2', privateKey: agedPair2.privateKey },
      ],
      { transparencyProof: agedProof },
    );
    setPinnedManifestKeysForTesting([
      { keyId: 'kl-c1', publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk1.x } },
      { keyId: 'kl-c2', publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk2.x } },
    ]);
    setTdxVerifierBackendForTesting({
      verify() {
        return {
          ok: true,
          tcbStatus: 'UpToDate',
          advisoryIds: [],
          mrTd: agedPayload.measurements.mrTd,
          mrOwner: mrOwnerExpected,
          rtMrs: {
            rtMr0: agedPayload.measurements.rtMr0!,
            rtMr1: agedPayload.measurements.rtMr1!,
            rtMr2: agedPayload.measurements.rtMr2!,
            rtMr3: agedPayload.measurements.rtMr3!,
          },
          quoteVersion: 4,
          ccelVerified: true,
        };
      },
    });

    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(true);
    const sessIdSpy = spyOn(confidentialTransport, 'getActiveSessionId').mockReturnValue('sess-enroll-mcp');
    const accessSpy = spyOn(browserData, 'access').mockResolvedValue(fakeEnbox);
    const mintSpy = spyOn(browserData, 'mintDedicatedKeyLockerSession').mockResolvedValue({
      ownerDid,
      interactiveDelegateDid,
      delegatedDwnSession: {
        delegatePortableDid: dedicatedPortable,
        delegateGrants: [],
        scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI],
      },
      allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI],
      expiresAt: Date.now() + 86_400_000,
    });
    const fetchSpy = spyOn(confidentialTransport, 'encryptedFetch').mockImplementation(async (path, init) => {
      if (path === '/confidential/key-locker/status') {
        return Response.json({ available: true, enrolled: false, zeroStorageOptOut: false, nextGrantGeneration: 1 });
      }
      if (path === '/confidential/key-locker/attestation') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { challengeB: string; pkB: string };
        lastChallengeB = body.challengeB;
        lastPkB = body.pkB;
        const evidence: AttestationEvidenceBundle = {
          schemaVersion: 1,
          quote: toBase64Url(new Uint8Array(64).fill(7)),
          ccel: toBase64Url(new Uint8Array([1, 2, 3])),
          collateral: dummyCollateral,
          guestTimeSeconds: Math.floor(Date.now() / 1000),
          gcpPzid: { projectNumber: TEST_PROJECT_NUMBER, zone: TEST_ZONE, instanceId: TEST_INSTANCE_ID },
          pkW: klKp.publicKeyBase64Url,
          sessionId: klSessionId,
          role: 'key-locker',
          manifest: signedAgedKlManifest,
          source: 'configfs-tsm',
        };
        return Response.json({
          sessionId: klSessionId,
          challengeB: body.challengeB,
          pkKL: klKp.publicKeyBase64Url,
          evidence,
        });
      }
      if (path === '/confidential/key-locker/action') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { sealedAction: any };
        const quoteHash = await sha256Hex(new Uint8Array(64).fill(7));
        const binding: ConfidentialChannelBinding = {
          version: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: klSessionId,
          quoteHash,
          challengeB: lastChallengeB,
          pkB: lastPkB,
          pkW: klKp.publicKeyBase64Url,
          role: 'browser',
          peerRole: 'key-locker',
        };
        unsealedPayload = await unsealWorkerCredentials<Record<string, unknown>>(
          body.sealedAction,
          klKp.privateKey,
          binding,
        );
        return Response.json({
          stored: true,
          status: {
            enrolled: true,
            zeroStorageOptOut: false,
            grantGeneration: 1,
            permittedWakeReasons: ['routine', 'memory.dream', 'push', 'mcp'],
          },
        });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    });

    try {
      await enrollKeyLocker(ownerDid);
      expect(unsealedPayload?.action).toBe('put_bundle');
      const bundle = unsealedPayload?.bundle as { permittedWakeReasons?: string[] };
      expect(bundle.permittedWakeReasons).toEqual(['routine', 'memory.dream', 'push', 'mcp']);
    } finally {
      fetchSpy.mockRestore();
      mintSpy.mockRestore();
      accessSpy.mockRestore();
      sessIdSpy.mockRestore();
      openSpy.mockRestore();
      clearCachedWorkspaceUserKey(ownerDid);
      setTdxVerifierBackendForTesting(undefined);
      setPinnedManifestKeysForTesting(undefined);
      setExpectedTrustRootsSha256ForTesting(undefined);
      setPinnedRekorLogsForTesting(undefined);
      setPinnedRekorLoggingKeysForTesting(undefined);
    }
  });

  it('gates ConnectorPanel setup links and wake claims on mcpReady while keeping existing connector revocation available', async () => {
    // Bun's test runner intermittently drops default exports on Vite `.svg` asset imports in ToolIcon.tsx.
    mock.module('../src/connectors/ToolIcon', () => ({ ToolIcon: () => null }));
    const [{ ConnectorPanel }, { ConnectorCard }] = await Promise.all([
      import('../src/connectors/ConnectorPanel'),
      import('../src/connectors/ConnectorCard'),
    ]);
    const ownerDid = 'did:dht:alice-mcp-ready-ui';
    resetKeyLockerStatusCacheForTesting();
    const openSpy = spyOn(confidentialTransport, 'isSessionOpen').mockReturnValue(true);
    const fetchSpy = spyOn(confidentialTransport, 'encryptedFetch').mockResolvedValue(
      Response.json({ available: true, enrolled: false, zeroStorageOptOut: false, nextGrantGeneration: 1 }),
    );
    try {
      await refreshKeyLockerStatus(ownerDid);
      const baseProps = {
        ownerDid,
        connected: true,
        memories: [],
        keyLockerReady: true,
        onConnect: () => {},
        onConfirmMemory: () => {},
        onDismissMemory: () => {},
      };

      const loadingStatusHtml = renderToStaticMarkup(
        createElement(ConnectorPanel, { ...baseProps, mcpReady: undefined }),
      );
      expect(loadingStatusHtml).not.toContain('mcp-unavailable-notice');
      expect(loadingStatusHtml).not.toContain('quick-connect-claude');
      expect(loadingStatusHtml).not.toContain('public-oauth-setup-bar');
      expect(loadingStatusHtml).not.toContain('confidential-mcp-wake-notice');

      const unavailableHtml = renderToStaticMarkup(createElement(ConnectorPanel, { ...baseProps, mcpReady: false }));
      expect(unavailableHtml).toContain('mcp-unavailable-notice');
      expect(unavailableHtml).not.toContain('quick-connect-claude');
      expect(unavailableHtml).not.toContain('public-oauth-setup-bar');
      expect(unavailableHtml).not.toContain('confidential-mcp-wake-notice');

      const readyHtml = renderToStaticMarkup(createElement(ConnectorPanel, { ...baseProps, mcpReady: true }));
      expect(readyHtml).not.toContain('mcp-unavailable-notice');
      expect(readyHtml).toContain('quick-connect-claude');
      expect(readyHtml).toContain('public-oauth-setup-bar');
      expect(readyHtml).toContain('confidential-mcp-wake-notice');

      const cardProps = {
        conn: {
          entryId: 'conn-1',
          ownerDid,
          clientId: 'dcr1_claude',
          displayName: 'Claude',
          spiffeId: 'spiffe://briand.app/connector/claude',
          grantGeneration: 1,
          allowedMemoryScopes: ['fact' as const],
          allowedProtocols: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        isRevoking: false,
        revokingModuleKey: null,
        isGranting: false,
        isGrantBusy: false,
        isCopied: false,
        onStartGrant: () => {},
        onCancelGrant: () => {},
        onGrantModule: () => {},
        onRevokeModule: () => {},
        onRevoke: () => {},
      };
      const cardNoSetupHtml = renderToStaticMarkup(createElement(ConnectorCard, cardProps));
      expect(cardNoSetupHtml).not.toContain('Setup link');
      expect(cardNoSetupHtml).toContain('Revoke access');
      const cardWithSetupHtml = renderToStaticMarkup(
        createElement(ConnectorCard, { ...cardProps, onOpenSetup: () => {} }),
      );
      expect(cardWithSetupHtml).toContain('Setup link');
      expect(cardWithSetupHtml).toContain('Revoke access');

      // CIMD connector matching by verifiedOrigin shows as "Connected" on Quick-Connect preset cards and resolves webSettingsUrl.
      const [{ ConnectorQuickConnect }, { ConnectorSetupCard }] = await Promise.all([
        import('../src/connectors/ConnectorQuickConnect'),
        import('../src/connectors/ConnectorSetupCard'),
      ]);
      const cimdClaude = {
        entryId: 'conn-cimd-claude',
        ownerDid,
        clientId: 'https://claude.ai/oauth/client.json',
        displayName: 'Claude',
        verifiedOrigin: 'https://claude.ai',
        spiffeId: 'spiffe://briand.app/connector/cimd-claude',
        grantGeneration: 1,
        allowedMemoryScopes: ['fact' as const],
        allowedProtocols: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const spoofClaude = {
        ...cimdClaude,
        entryId: 'conn-spoof-claude',
        clientId: 'dcr1_spoof_claude',
        verifiedOrigin: undefined,
      };
      expect(presetKindForConnector(cimdClaude)).toBe('claude');
      expect(presetKindForConnector(spoofClaude)).toBeUndefined();
      expect(
        presetKindForConnector({ clientId: 'https://vscode.dev/client.json', verifiedOrigin: 'https://vscode.dev' }),
      ).toBe('cursor');

      const publicSetup = buildConfidentialSetupBundle(undefined, 'https://private-mcp.briand.app/mcp');
      const quickHtml = renderToStaticMarkup(
        createElement(ConnectorQuickConnect, {
          publicSetup,
          activeConnectors: [cimdClaude],
          copiedKey: null,
          onCopy: () => {},
          onOpenConnectionSetup: () => {},
        }),
      );
      const claudeCardIdx = quickHtml.indexOf('quick-connect-claude');
      const chatGptCardIdx = quickHtml.indexOf('quick-connect-chatgpt');
      expect(claudeCardIdx).toBeGreaterThan(-1);
      expect(chatGptCardIdx).toBeGreaterThan(claudeCardIdx);
      expect(quickHtml.slice(claudeCardIdx, chatGptCardIdx)).toContain('Connected');
      expect(quickHtml.slice(chatGptCardIdx)).toContain('Connect ChatGPT');

      const setupCardHtml = renderToStaticMarkup(
        createElement(ConnectorSetupCard, {
          connector: cimdClaude,
          connection: publicSetup,
          setupCopied: false,
          copiedKey: null,
          onCopy: () => {},
          onDismiss: () => {},
        }),
      );
      expect(setupCardHtml).toContain('https://claude.ai/settings/connectors');
      expect(setupCardHtml).toContain('Open Claude');
    } finally {
      fetchSpy.mockRestore();
      openSpy.mockRestore();
      resetKeyLockerStatusCacheForTesting();
    }
  });
});
