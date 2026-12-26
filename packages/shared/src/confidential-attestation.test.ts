import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOCK_SKEW_MAX_SECONDS,
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type TdxVerifierBackend,
  checkClockSanity,
  signReleaseManifest,
  verifyAttestationEvidence,
  verifySignedReleaseManifest,
} from './confidential-attestation.js';
import { encodeBase64Url, generateChallengeB, generateX25519RawKeyPair } from './confidential-channel.js';

const BUILD_TS = 1_766_700_000; // Dec 2026 epoch baseline
const NOW_TS = BUILD_TS + 3600;
const MR_TD = '11'.repeat(48);
const MR_OWNER = '22'.repeat(48);
const ROOT_HASH = '33'.repeat(32);

async function makeManifestSigner(keyId = 'release-key-1') {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
  const pinned: PinnedManifestPublicKey = {
    keyId,
    publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x },
  };
  return { privateKey: pair.privateKey, pinned };
}

function makePayload(overrides?: Partial<ReleaseManifestPayload>): ReleaseManifestPayload {
  return {
    schemaVersion: 1,
    releaseId: '2026.12.26-rc1',
    channel: 'private-experimental',
    imageBuildTimeSeconds: BUILD_TS,
    expiresAtSeconds: BUILD_TS + 30 * 86_400,
    measurements: {
      mrTd: MR_TD,
      expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH}`,
      expectedDmVerityRootHash: ROOT_HASH,
      allowedMrOwners: [MR_OWNER],
      allowedGcpProjects: ['enbox-517120'],
      allowedGcpZones: ['us-central1-a'],
    },
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
      rejectMigratable: true,
    },
    trustRootsSha256: '44'.repeat(32),
    buildFingerprint: 'sha256:deadbeef',
    ...overrides,
  };
}

function makeStubBackend(resultOverride?: Partial<{ ok: boolean; code: string; reason: string }>) {
  let seenNowSeconds: number | undefined;
  const backend: TdxVerifierBackend = {
    verify(req) {
      seenNowSeconds = req.nowSeconds;
      if (resultOverride?.ok === false) {
        return {
          ok: false,
          code: resultOverride.code ?? 'QUOTE_VERIFICATION_FAILED',
          reason: resultOverride.reason ?? 'backend rejected',
        };
      }
      return {
        ok: true,
        tcbStatus: 'UpToDate',
        advisoryIds: [],
        mrTd: MR_TD,
        mrOwner: MR_OWNER,
        rtMrs: { rtMr0: '00'.repeat(48), rtMr1: '00'.repeat(48), rtMr2: '00'.repeat(48), rtMr3: '00'.repeat(48) },
        quoteVersion: 4,
        ccelVerified: true,
      };
    },
  };
  return { backend, getSeenNowSeconds: () => seenNowSeconds };
}

test('signed release manifest enforces pinned key, signature, expiry, channel, and TDAttributes policy', async () => {
  const { privateKey, pinned } = await makeManifestSigner();
  const payload = makePayload();
  const signed = await signReleaseManifest(payload, privateKey, pinned.keyId);

  const ok = await verifySignedReleaseManifest(signed, [pinned], {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
  });
  assert.equal(ok.ok, true);

  // Untrusted keyId
  const wrongKey = await verifySignedReleaseManifest(signed, [{ ...pinned, keyId: 'other-key' }], {
    nowSeconds: NOW_TS,
  });
  assert.equal(wrongKey.ok, false);
  if (!wrongKey.ok) assert.equal(wrongKey.code, 'MANIFEST_KEY_UNTRUSTED');

  // Tampered payload
  const tampered = await verifySignedReleaseManifest(
    { ...signed, payload: { ...payload, releaseId: 'tampered' } },
    [pinned],
    { nowSeconds: NOW_TS },
  );
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, 'MANIFEST_SIGNATURE_INVALID');

  // Expired manifest
  const expired = await verifySignedReleaseManifest(signed, [pinned], {
    nowSeconds: payload.expiresAtSeconds + 1,
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, 'MANIFEST_EXPIRED');

  // Weak policy (DEBUG allowed) rejected even with valid signature
  const weakSigned = await signReleaseManifest(
    makePayload({
      tdAttributesPolicy: {
        requireDebugOff: false as unknown as true,
        requirePerfmonOff: true,
        requireSeptVeDisable: true,
      },
    }),
    privateKey,
    pinned.keyId,
  );
  const weakRes = await verifySignedReleaseManifest(weakSigned, [pinned], { nowSeconds: NOW_TS });
  assert.equal(weakRes.ok, false);
  if (!weakRes.ok) assert.equal(weakRes.code, 'MANIFEST_POLICY_WEAK');
});

test('clock sanity check enforces image build floor and ±5–10 min browser buffer', () => {
  assert.equal(
    checkClockSanity({ guestTimeSeconds: NOW_TS, browserTimeSeconds: NOW_TS + 120, imageBuildTimeSeconds: BUILD_TS })
      .ok,
    true,
  );

  // Backward guest clock before build date
  const guestPast = checkClockSanity({
    guestTimeSeconds: BUILD_TS - 10,
    browserTimeSeconds: NOW_TS,
    imageBuildTimeSeconds: BUILD_TS,
  });
  assert.equal(guestPast.ok, false);
  if (!guestPast.ok) {
    assert.equal(guestPast.code, 'CLOCK_BEFORE_IMAGE_BUILD');
    assert.match(guestPast.userMessage, /check your device time/i);
  }

  // Backward browser clock before build date
  const browserPast = checkClockSanity({
    guestTimeSeconds: NOW_TS,
    browserTimeSeconds: BUILD_TS - 10,
    imageBuildTimeSeconds: BUILD_TS,
  });
  assert.equal(browserPast.ok, false);
  if (!browserPast.ok) {
    assert.equal(browserPast.code, 'BROWSER_CLOCK_BEFORE_IMAGE_BUILD');
    assert.match(browserPast.userMessage, /check your device time/i);
  }

  // Skew outside ±7.5 min default
  const skewed = checkClockSanity({
    guestTimeSeconds: NOW_TS - 500,
    browserTimeSeconds: NOW_TS,
    imageBuildTimeSeconds: BUILD_TS,
  });
  assert.equal(skewed.ok, false);
  if (!skewed.ok) {
    assert.equal(skewed.code, 'CLOCK_SKEW_EXCEEDED');
    assert.match(skewed.userMessage, /check your device time/i);
  }

  // Caller cannot disable buffer by passing > 600s
  const badTolerance = checkClockSanity({
    guestTimeSeconds: NOW_TS,
    browserTimeSeconds: NOW_TS,
    imageBuildTimeSeconds: BUILD_TS,
    maxSkewSeconds: CLOCK_SKEW_MAX_SECONDS + 1,
  });
  assert.equal(badTolerance.ok, false);
  if (!badTolerance.ok) assert.equal(badTolerance.code, 'CLOCK_INVALID');
});

test('verifyAttestationEvidence anchors collateral check to browserTimeSeconds and fails closed', async () => {
  const { privateKey, pinned } = await makeManifestSigner();
  const signedManifest = await signReleaseManifest(makePayload(), privateKey, pinned.keyId);
  const browserKeys = await generateX25519RawKeyPair();
  const workerKeys = await generateX25519RawKeyPair();
  const challengeB = generateChallengeB();

  const bundle: AttestationEvidenceBundle = {
    schemaVersion: 1,
    quote: encodeBase64Url(new Uint8Array([4, 0, 2, 0, 0x81, 0, 0, 0])),
    ccel: encodeBase64Url(new Uint8Array([1, 2, 3, 4])),
    collateral: {
      pckCrlIssuerChain: 'PEM',
      rootCaCrl: 'AAAA',
      pckCrl: 'AAAA',
      tcbInfoIssuerChain: 'PEM',
      tcbInfo: '{}',
      tcbInfoSignature: 'AAAA',
      qeIdentityIssuerChain: 'PEM',
      qeIdentity: '{}',
      qeIdentitySignature: 'AAAA',
    },
    guestTimeSeconds: NOW_TS - 60, // slightly behind browser clock
    gcpPzid: { projectId: 'enbox-517120', zone: 'us-central1-a', instanceId: '123456' },
    pkW: workerKeys.publicKeyBase64Url,
    sessionId: 'sess-att-1',
    role: 'worker',
    manifest: signedManifest,
  };

  const { backend, getSeenNowSeconds } = makeStubBackend();
  const ok = await verifyAttestationEvidence(
    bundle,
    {
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-att-1',
      expectedRole: 'worker',
      pinnedManifestKeys: [pinned],
      browserTimeSeconds: NOW_TS,
    },
    backend,
  );
  assert.equal(ok.ok, true);
  assert.equal(getSeenNowSeconds(), NOW_TS, 'collateral expiry must use browserTimeSeconds, not backdated guest clock');

  // Missing CCEL fails closed
  const noCcel = await verifyAttestationEvidence(
    { ...bundle, ccel: undefined },
    {
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-att-1',
      expectedRole: 'worker',
      pinnedManifestKeys: [pinned],
      browserTimeSeconds: NOW_TS,
    },
    backend,
  );
  assert.equal(noCcel.ok, false);
  if (!noCcel.ok) assert.equal(noCcel.code, 'CCEL_MISSING');

  // Wrong GCP zone fails closed
  const badZone = await verifyAttestationEvidence(
    { ...bundle, gcpPzid: { projectId: 'enbox-517120', zone: 'europe-west1-b', instanceId: '123456' } },
    {
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-att-1',
      expectedRole: 'worker',
      pinnedManifestKeys: [pinned],
      browserTimeSeconds: NOW_TS,
    },
    backend,
  );
  assert.equal(badZone.ok, false);
  if (!badZone.ok) assert.equal(badZone.code, 'GCP_PZID_REJECTED');

  // Backend failure (e.g. DEBUG=1 or EXPIRED_CRL) surfaces code without raw diagnostic leak in userMessage
  const debugFail = makeStubBackend({ ok: false, code: 'TD_DEBUG_ENABLED', reason: 'secret internal detail' });
  const failRes = await verifyAttestationEvidence(
    bundle,
    {
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-att-1',
      expectedRole: 'worker',
      pinnedManifestKeys: [pinned],
      browserTimeSeconds: NOW_TS,
    },
    debugFail.backend,
  );
  assert.equal(failRes.ok, false);
  if (!failRes.ok) {
    assert.equal(failRes.code, 'TD_DEBUG_ENABLED');
    assert.ok(!failRes.userMessage.includes('secret internal detail'));
  }
});
