import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLOCK_SKEW_MAX_SECONDS,
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type TdxVerifierBackend,
  checkClockSanity,
  computeGcpMrOwner,
  cosignReleaseManifest,
  serializeReleaseManifestPayload,
  signReleaseManifest,
  verifyAttestationEvidence,
  verifySignedReleaseManifest,
} from './confidential-attestation.js';
import { encodeBase64Url, generateChallengeB, generateX25519RawKeyPair } from './confidential-channel.js';
import {
  REKOR_COOLING_OFF_SECONDS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
  computeC2spKeyHint,
  encodeSpkiDerToRekorPemBase64,
  serializeRekorSetPayload,
} from './rekor-proof.js';

const BUILD_TS = 1_766_700_000; // Dec 2026 epoch baseline
const NOW_TS = BUILD_TS + 3600;
const MR_TD = '11'.repeat(48);
const RT_MR0 = 'a1'.repeat(48);
const RT_MR1 = 'a2'.repeat(48);
const RT_MR2 = 'a3'.repeat(48);
const GCP_PROJECT_NUMBER = '1018323314383';
const GCP_ZONE = 'us-central1-a';
const GCP_INSTANCE_ID = '2388010074548373083';
// SHA-384('{"instanceId":2388010074548373083,"numericalProjectId":1018323314383,"zone":"us-central1-a"}')
const MR_OWNER = '3f5528813bd30549d4f74d8995459b3068657e744016972b6348b94fe13f9651cd6e2c362245a52df51be92bb4c292bd';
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

function p1363ToDer(raw: Uint8Array): Uint8Array {
  const encInt = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i += 1;
    let sl = b.subarray(i);
    if ((sl[0]! & 0x80) !== 0) sl = Buffer.concat([Buffer.from([0x00]), sl]);
    return Buffer.concat([Buffer.from([0x02, sl.length]), sl]);
  };
  const body = Buffer.concat([encInt(raw.subarray(0, 32)), encInt(raw.subarray(32, 64))]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

async function makeTestRekorAuthority() {
  const rekorPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const rekorSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rekorPair.publicKey));
  const rekorLogId = Buffer.from(await crypto.subtle.digest('SHA-256', rekorSpki as BufferSource)).toString('hex');
  const origin = 'rekor.sigstore.dev - 1193050959916656506';
  const pinnedLog: PinnedRekorLogKey = {
    logId: rekorLogId,
    origin,
    publicKeySpkiDerBase64: Buffer.from(rekorSpki).toString('base64'),
    algorithm: 'ES256',
  };
  const loggingPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const loggingSpki = new Uint8Array(await crypto.subtle.exportKey('spki', loggingPair.publicKey));
  const pinnedLoggingKey: PinnedRekorLoggingKey = {
    keyId: 'rekor-p256-1',
    publicKeySpkiDerBase64: Buffer.from(loggingSpki).toString('base64'),
    algorithm: 'ES256',
  };
  async function makeProof(
    payload: ReleaseManifestPayload,
    integratedTime = NOW_TS - 30,
  ): Promise<RekorTransparencyProof> {
    const manifestBytes = serializeReleaseManifestPayload(payload);
    const manifestHash = Buffer.from(await crypto.subtle.digest('SHA-256', manifestBytes as BufferSource)).toString(
      'hex',
    );
    const entrySigDer = p1363ToDer(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          loggingPair.privateKey,
          manifestBytes as BufferSource,
        ),
      ),
    );
    const entryBytes = Buffer.from(
      JSON.stringify({
        apiVersion: '0.0.1',
        kind: 'hashedrekord',
        spec: {
          data: { hash: { algorithm: 'sha256', value: manifestHash } },
          signature: {
            content: Buffer.from(entrySigDer).toString('base64'),
            publicKey: { content: encodeSpkiDerToRekorPemBase64(loggingSpki) },
          },
        },
      }),
      'utf8',
    );
    const entryBodyBase64 = entryBytes.toString('base64');
    const leafHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from([0x00]), entryBytes])),
    );
    const rootHex = Buffer.from(leafHash).toString('hex');
    const noteBody = `${origin}\n1\n${Buffer.from(leafHash).toString('base64')}`;
    const noteSig = p1363ToDer(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          rekorPair.privateKey,
          Buffer.from(`${noteBody}\n`, 'utf8'),
        ),
      ),
    );
    const keyHint = await computeC2spKeyHint(rekorSpki);
    const checkpoint = `${noteBody}\n\n\u2014 rekor.sigstore.dev ${Buffer.concat([Buffer.from(keyHint), Buffer.from(noteSig)]).toString('base64')}\n`;
    const globalLogIndex = 4_616_970_053;
    const setPayload = serializeRekorSetPayload({
      entryBodyBase64,
      integratedTime,
      logId: rekorLogId,
      logIndex: globalLogIndex,
    });
    const setSig = p1363ToDer(
      new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rekorPair.privateKey, setPayload as BufferSource),
      ),
    );
    return {
      entryBodyBase64,
      logId: rekorLogId,
      logIndex: globalLogIndex,
      inclusionLogIndex: 0,
      treeSize: 1,
      rootHash: rootHex,
      hashes: [],
      checkpoint,
      integratedTime,
      signedEntryTimestamp: Buffer.from(setSig).toString('base64'),
    };
  }
  return { pinnedLog, pinnedLoggingKey, makeProof };
}

function makePayload(overrides?: Partial<ReleaseManifestPayload>): ReleaseManifestPayload {
  return {
    schemaVersion: 1,
    releaseId: '2026.12.26-rc1',
    channel: 'private-experimental',
    role: 'worker',
    imageBuildTimeSeconds: BUILD_TS,
    expiresAtSeconds: BUILD_TS + 30 * 86_400,
    measurements: {
      mrTd: MR_TD,
      rtMr0: RT_MR0,
      rtMr1: RT_MR1,
      rtMr2: RT_MR2,
      expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH} briand.role=worker`,
      expectedDmVerityRootHash: ROOT_HASH,
      allowedMrOwners: [MR_OWNER],
      allowedGcpProjects: [GCP_PROJECT_NUMBER],
      allowedGcpZones: [GCP_ZONE],
    },
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
      rejectMigratable: true,
    },
    trustRootsSha256: '44'.repeat(32),
    secureBootMode: 'custom-uefi',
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
  const s1 = await makeManifestSigner('release-key-1');
  const s2 = await makeManifestSigner('release-key-2');
  const rekor = await makeTestRekorAuthority();
  const pinnedKeys = [s1.pinned, s2.pinned];
  const signers = [
    { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
    { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
  ];
  const rekorOpts = {
    pinnedRekorLogs: [rekor.pinnedLog],
    pinnedRekorLoggingKeys: [rekor.pinnedLoggingKey],
  };
  const cosignProd = async (p: ReleaseManifestPayload) =>
    cosignReleaseManifest(p, signers, { transparencyProof: await rekor.makeProof(p) });

  const payload = makePayload();
  const signed = await cosignProd(payload);

  // Valid 2-of-2 + fresh Rekor proof passes Option 1 interactive verification immediately.
  const ok = await verifySignedReleaseManifest(signed, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    expectedTrustRootsSha256: payload.trustRootsSha256,
    ...rekorOpts,
  });
  assert.equal(ok.ok, true);

  // Production default unconditionally rejects 1-signature manifests and missing Rekor proofs!
  const singleProd = await signReleaseManifest(payload, s1.privateKey, s1.pinned.keyId);
  const singleFail = await verifySignedReleaseManifest(singleProd, pinnedKeys, { nowSeconds: NOW_TS, ...rekorOpts });
  assert.equal(singleFail.ok, false);
  if (!singleFail.ok) assert.equal(singleFail.code, 'MANIFEST_QUORUM_NOT_MET');

  const noRekorProd = await cosignReleaseManifest(payload, signers);
  const noRekorFail = await verifySignedReleaseManifest(noRekorProd, pinnedKeys, { nowSeconds: NOW_TS, ...rekorOpts });
  assert.equal(noRekorFail.ok, false);
  if (!noRekorFail.ok) assert.equal(noRekorFail.code, 'TRANSPARENCY_PROOF_MISSING');

  // Fresh Rekor proof passes Option 1 interactive (requireRekorCoolingOff: false) but fails Key Locker (true).
  const klYoung = await verifySignedReleaseManifest(signed, pinnedKeys, {
    nowSeconds: NOW_TS,
    ...rekorOpts,
    requireRekorCoolingOff: true,
  });
  assert.equal(klYoung.ok, false);
  if (!klYoung.ok) assert.equal(klYoung.code, 'COOLING_OFF_PERIOD_NOT_ELAPSED');

  // Pinned trustRootsSha256 mismatch rejected
  const badRoots = await verifySignedReleaseManifest(signed, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    expectedTrustRootsSha256: 'ff'.repeat(32),
    ...rekorOpts,
  });
  assert.equal(badRoots.ok, false);
  if (!badRoots.ok) assert.equal(badRoots.code, 'TRUST_ROOTS_MISMATCH');

  // Production manifest without custom-uefi Secure Boot rejected (including omitted secureBootMode)
  const sbOffSigned = await cosignProd(makePayload({ secureBootMode: 'off' }));
  const sbOff = await verifySignedReleaseManifest(sbOffSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    ...rekorOpts,
  });
  assert.equal(sbOff.ok, false);
  if (!sbOff.ok) assert.equal(sbOff.code, 'INSECURE_BOOT_MODE');

  const sbOmittedSigned = await cosignProd(makePayload({ secureBootMode: undefined }));
  const sbOmitted = await verifySignedReleaseManifest(sbOmittedSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    ...rekorOpts,
  });
  assert.equal(sbOmitted.ok, false);
  if (!sbOmitted.ok) assert.equal(sbOmitted.code, 'INSECURE_BOOT_MODE');

  // Malformed secureBootMode fails payload shape validation on both prod and non-prod channels
  for (const channel of ['private-experimental', 'private-staging', 'private-dev'] as const) {
    const badModeSigned = await cosignReleaseManifest(
      makePayload({ channel, secureBootMode: 'legacy-bios' as unknown as 'custom-uefi' }),
      signers,
    );
    const badModeRes = await verifySignedReleaseManifest(badModeSigned, pinnedKeys, {
      nowSeconds: NOW_TS,
      expectedChannel: channel,
      ...rekorOpts,
    });
    assert.equal(badModeRes.ok, false, `malformed secureBootMode must fail for ${channel}`);
    if (!badModeRes.ok) assert.equal(badModeRes.code, 'INVALID_MANIFEST');
  }

  // Non-production channels allow single signer and valid secureBootMode='off'
  const devOffSigned = await signReleaseManifest(
    makePayload({ channel: 'private-dev', secureBootMode: 'off' }),
    s1.privateKey,
    s1.pinned.keyId,
  );
  const devOffRes = await verifySignedReleaseManifest(devOffSigned, [s1.pinned], {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-dev',
  });
  assert.equal(devOffRes.ok, true);

  // Forged/invalid signature must fail on signature before policy codes (INSECURE_BOOT_MODE / TRUST_ROOTS_MISMATCH)
  const forgedBadPolicy = await verifySignedReleaseManifest(
    {
      ...sbOffSigned,
      signature: encodeBase64Url(new Uint8Array(64)),
      signatures: [
        { keyId: s1.pinned.keyId, signature: encodeBase64Url(new Uint8Array(64)) },
        sbOffSigned.signatures![1]!,
      ],
    },
    pinnedKeys,
    {
      nowSeconds: NOW_TS,
      expectedChannel: 'private-experimental',
      expectedTrustRootsSha256: 'ff'.repeat(32),
      ...rekorOpts,
    },
  );
  assert.equal(forgedBadPolicy.ok, false);
  if (!forgedBadPolicy.ok) assert.equal(forgedBadPolicy.code, 'MANIFEST_SIGNATURE_INVALID');

  // Untrusted keyId
  const wrongKey = await verifySignedReleaseManifest(signed, [{ ...s1.pinned, keyId: 'other-key' }], {
    nowSeconds: NOW_TS,
    ...rekorOpts,
  });
  assert.equal(wrongKey.ok, false);
  if (!wrongKey.ok) assert.equal(wrongKey.code, 'MANIFEST_KEY_UNTRUSTED');

  // Tampered payload
  const tampered = await verifySignedReleaseManifest(
    { ...signed, payload: { ...payload, releaseId: 'tampered' } },
    pinnedKeys,
    { nowSeconds: NOW_TS, ...rekorOpts },
  );
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, 'MANIFEST_SIGNATURE_INVALID');

  // Expired manifest
  const expired = await verifySignedReleaseManifest(signed, pinnedKeys, {
    nowSeconds: payload.expiresAtSeconds + 1,
    ...rekorOpts,
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, 'MANIFEST_EXPIRED');

  // Weak policy (DEBUG allowed) rejected even with valid signature
  const weakSigned = await cosignProd(
    makePayload({
      tdAttributesPolicy: {
        requireDebugOff: false as unknown as true,
        requirePerfmonOff: true,
        requireSeptVeDisable: true,
      },
    }),
  );
  const weakRes = await verifySignedReleaseManifest(weakSigned, pinnedKeys, { nowSeconds: NOW_TS, ...rekorOpts });
  assert.equal(weakRes.ok, false);
  if (!weakRes.ok) assert.equal(weakRes.code, 'MANIFEST_POLICY_WEAK');

  // Strict production policy: missing rtMr0/rtMr1/rtMr2 rejected
  for (const field of ['rtMr0', 'rtMr1', 'rtMr2'] as const) {
    const base = makePayload();
    const measurements = { ...base.measurements };
    delete measurements[field];
    const missingRtMr = await cosignProd({ ...base, measurements });
    const res = await verifySignedReleaseManifest(missingRtMr, pinnedKeys, {
      nowSeconds: NOW_TS,
      expectedChannel: 'private-experimental',
      ...rekorOpts,
    });
    assert.equal(res.ok, false, `missing ${field} must fail`);
    if (!res.ok) assert.equal(res.code, 'MANIFEST_POLICY_WEAK');
  }

  // Strict production policy: systemd.verity=0 rejected
  const verityOffSigned = await cosignProd(
    makePayload({
      measurements: {
        ...makePayload().measurements,
        expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH} briand.role=worker systemd.verity=0`,
      },
    }),
  );
  const verityOffRes = await verifySignedReleaseManifest(verityOffSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    ...rekorOpts,
  });
  assert.equal(verityOffRes.ok, false);
  if (!verityOffRes.ok) assert.equal(verityOffRes.code, 'MANIFEST_POLICY_WEAK');

  // Strict production policy: missing roothash=<expectedDmVerityRootHash> rejected
  const noRootSigned = await cosignProd(
    makePayload({
      measurements: {
        ...makePayload().measurements,
        expectedCmdline: 'console=ttyS0 root=/dev/sda1 briand.role=worker',
      },
    }),
  );
  const noRootRes = await verifySignedReleaseManifest(noRootSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    ...rekorOpts,
  });
  assert.equal(noRootRes.ok, false);
  if (!noRootRes.ok) assert.equal(noRootRes.code, 'MANIFEST_POLICY_WEAK');

  // Strict production policy: missing role rejected
  const noRoleSigned = await cosignProd(makePayload({ role: undefined }));
  const noRoleRes = await verifySignedReleaseManifest(noRoleSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    ...rekorOpts,
  });
  assert.equal(noRoleRes.ok, false);
  if (!noRoleRes.ok) assert.equal(noRoleRes.code, 'MANIFEST_POLICY_WEAK');

  // Staging manifest rejected when private-experimental is expected
  const stagingSigned = await signReleaseManifest(
    makePayload({
      channel: 'private-staging',
      measurements: {
        mrTd: MR_TD,
        expectedCmdline: 'console=ttyS0',
        expectedDmVerityRootHash: ROOT_HASH,
      },
    }),
    s1.privateKey,
    s1.pinned.keyId,
  );
  const stagingAsProd = await verifySignedReleaseManifest(stagingSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-experimental',
    ...rekorOpts,
  });
  assert.equal(stagingAsProd.ok, false);
  if (!stagingAsProd.ok) assert.equal(stagingAsProd.code, 'MANIFEST_QUORUM_NOT_MET');
  // Staging manifest passes only when private-staging is explicitly expected
  const stagingOk = await verifySignedReleaseManifest(stagingSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    expectedChannel: 'private-staging',
  });
  assert.equal(stagingOk.ok, true);

  // Strict production policy: non-numeric allowedGcpProjects and rejectMigratable: false rejected
  const nonNumericProj = await cosignProd(
    makePayload({ measurements: { ...makePayload().measurements, allowedGcpProjects: ['enbox-517120'] } }),
  );
  const nonNumericRes = await verifySignedReleaseManifest(nonNumericProj, pinnedKeys, {
    nowSeconds: NOW_TS,
    ...rekorOpts,
  });
  assert.equal(nonNumericRes.ok, false);
  if (!nonNumericRes.ok) assert.equal(nonNumericRes.code, 'MANIFEST_POLICY_WEAK');

  const migratableOk = await cosignProd(
    makePayload({
      tdAttributesPolicy: {
        requireDebugOff: true,
        requirePerfmonOff: true,
        requireSeptVeDisable: true,
        rejectMigratable: false,
      },
    }),
  );
  const migRes = await verifySignedReleaseManifest(migratableOk, pinnedKeys, { nowSeconds: NOW_TS, ...rekorOpts });
  assert.equal(migRes.ok, false);
  if (!migRes.ok) assert.equal(migRes.code, 'MANIFEST_POLICY_WEAK');

  // Empty allowedMrOwners: [] rejected with INVALID_POLICY (never skips MR_OWNER)
  const emptyOwners = await cosignProd(
    makePayload({ measurements: { ...makePayload().measurements, allowedMrOwners: [] } }),
  );
  const emptyOwnersRes = await verifySignedReleaseManifest(emptyOwners, pinnedKeys, {
    nowSeconds: NOW_TS,
    ...rekorOpts,
  });
  assert.equal(emptyOwnersRes.ok, false);
  if (!emptyOwnersRes.ok) assert.equal(emptyOwnersRes.code, 'INVALID_POLICY');

  // Omitted expectedChannel defaults to 'private-experimental' (staging manifest rejected by default)
  const stagingDefault = await verifySignedReleaseManifest(stagingSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    ...rekorOpts,
  });
  assert.equal(stagingDefault.ok, false);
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
  const s1 = await makeManifestSigner('release-key-1');
  const s2 = await makeManifestSigner('release-key-2');
  const rekor = await makeTestRekorAuthority();
  const pinnedKeys = [s1.pinned, s2.pinned];
  const basePayload = makePayload();
  const signedManifest = await cosignReleaseManifest(
    basePayload,
    [
      { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
      { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
    ],
    { transparencyProof: await rekor.makeProof(basePayload) },
  );
  const rekorParams = {
    pinnedRekorLogs: [rekor.pinnedLog],
    pinnedRekorLoggingKeys: [rekor.pinnedLoggingKey],
  };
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
    gcpPzid: {
      projectId: 'enbox-517120',
      projectNumber: GCP_PROJECT_NUMBER,
      zone: GCP_ZONE,
      instanceId: GCP_INSTANCE_ID,
    },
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
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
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
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
      browserTimeSeconds: NOW_TS,
    },
    backend,
  );
  assert.equal(noCcel.ok, false);
  if (!noCcel.ok) assert.equal(noCcel.code, 'CCEL_MISSING');

  // Wrong GCP zone fails closed
  const badZone = await verifyAttestationEvidence(
    {
      ...bundle,
      gcpPzid: {
        projectId: 'enbox-517120',
        projectNumber: GCP_PROJECT_NUMBER,
        zone: 'europe-west1-b',
        instanceId: GCP_INSTANCE_ID,
      },
    },
    {
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-att-1',
      expectedRole: 'worker',
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
      browserTimeSeconds: NOW_TS,
    },
    backend,
  );
  assert.equal(badZone.ok, false);
  if (!badZone.ok) assert.equal(badZone.code, 'GCP_PZID_REJECTED');

  // Missing or incomplete gcpPzid NEVER skips MR_OWNER provenance check
  for (const incomplete of [
    undefined,
    { projectId: 'enbox-517120', zone: GCP_ZONE, instanceId: GCP_INSTANCE_ID }, // missing projectNumber
    { projectId: 'enbox-517120', projectNumber: GCP_PROJECT_NUMBER, zone: GCP_ZONE, instanceId: '' }, // missing instanceId
  ]) {
    const res = await verifyAttestationEvidence(
      { ...bundle, gcpPzid: incomplete },
      {
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId: 'sess-att-1',
        expectedRole: 'worker',
        pinnedManifestKeys: pinnedKeys,
        ...rekorParams,
        browserTimeSeconds: NOW_TS,
      },
      backend,
    );
    assert.equal(res.ok, false, 'incomplete gcpPzid must fail closed');
    if (!res.ok) assert.equal(res.code, 'GCP_PZID_REJECTED');
  }

  // Backend failure (e.g. DEBUG=1 or EXPIRED_CRL) surfaces code without raw diagnostic leak in userMessage
  const debugFail = makeStubBackend({ ok: false, code: 'TD_DEBUG_ENABLED', reason: 'secret internal detail' });
  const failRes = await verifyAttestationEvidence(
    bundle,
    {
      challengeB,
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-att-1',
      expectedRole: 'worker',
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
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

test('computeGcpMrOwner matches live GCP C3 TDX hardware MR_OWNER without 64-bit integer rounding', async () => {
  // Real redacted values from infra/gcp/fixtures/{sb-off,sb-on-default}/metadata.redacted.json
  const sbOff = await computeGcpMrOwner({
    projectNumber: '1018323314383',
    zone: 'us-central1-a',
    instanceId: '2388010074548373083',
  });
  assert.equal(
    sbOff,
    '3f5528813bd30549d4f74d8995459b3068657e744016972b6348b94fe13f9651cd6e2c362245a52df51be92bb4c292bd',
  );

  const sbOn = await computeGcpMrOwner({
    projectNumber: '1018323314383',
    zone: 'us-central1-a',
    instanceId: '6792817328032745459',
  });
  assert.equal(
    sbOn,
    'fb9862c4b89da036fa78898899bd2269c79ce46cfbd9e6e3e63c06516e516af4121e90f4042d199f5fbfb5755626de8f',
  );

  // Confirm verifyAttestationEvidence enforces claimed GCP PZID against quoted MR_OWNER
  const s1 = await makeManifestSigner('release-key-1');
  const s2 = await makeManifestSigner('release-key-2');
  const rekor = await makeTestRekorAuthority();
  const pinnedKeys = [s1.pinned, s2.pinned];
  const signers = [
    { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
    { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
  ];
  const rekorParams = {
    pinnedRekorLogs: [rekor.pinnedLog],
    pinnedRekorLoggingKeys: [rekor.pinnedLoggingKey],
  };
  const pzidPayload = makePayload({ measurements: { ...makePayload().measurements, allowedMrOwners: [sbOff] } });
  const signedManifest = await cosignReleaseManifest(pzidPayload, signers, {
    transparencyProof: await rekor.makeProof(pzidPayload),
  });
  const browserKeys = await generateX25519RawKeyPair();
  const workerKeys = await generateX25519RawKeyPair();
  const mismatch = await verifyAttestationEvidence(
    {
      schemaVersion: 1,
      quote: encodeBase64Url(new Uint8Array([4, 0, 2, 0])),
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
      guestTimeSeconds: NOW_TS,
      gcpPzid: {
        projectId: 'enbox-517120',
        projectNumber: '1018323314383',
        zone: 'us-central1-a',
        instanceId: '6792817328032745459', // sbOn, not sbOff
      },
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-pzid-1',
      role: 'worker',
      manifest: signedManifest,
    },
    {
      challengeB: generateChallengeB(),
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-pzid-1',
      expectedRole: 'worker',
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
      browserTimeSeconds: NOW_TS,
    },
    makeStubBackend().backend,
  );
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, 'GCP_PZID_REJECTED');

  await assert.rejects(
    () => computeGcpMrOwner({ projectNumber: '123', zone: 'projects/1/zones/us-central1-a', instanceId: '1' }),
    /short zone/,
  );

  // Far-future browser clock (past manifest expiry while guest clock is current) reports CLOCK_SKEW_EXCEEDED, not MANIFEST_EXPIRED.
  const futurePayload = makePayload();
  const futureClockSigned = await cosignReleaseManifest(futurePayload, signers, {
    transparencyProof: await rekor.makeProof(futurePayload),
  });
  const futureClockRes = await verifyAttestationEvidence(
    {
      schemaVersion: 1,
      quote: encodeBase64Url(new Uint8Array([4, 0, 2, 0])),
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
      guestTimeSeconds: NOW_TS,
      gcpPzid: {
        projectId: 'enbox-517120',
        projectNumber: '1018323314383',
        zone: 'us-central1-a',
        instanceId: '6792817328032745459',
      },
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-future-clock-1',
      role: 'worker',
      manifest: futureClockSigned,
    },
    {
      challengeB: generateChallengeB(),
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-future-clock-1',
      expectedRole: 'worker',
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
      browserTimeSeconds: futureClockSigned.payload.expiresAtSeconds + 86_400,
    },
    makeStubBackend().backend,
  );
  assert.equal(futureClockRes.ok, false);
  if (!futureClockRes.ok) assert.equal(futureClockRes.code, 'CLOCK_SKEW_EXCEEDED');

  // When both browser and guest clocks are genuinely past manifest expiry, MANIFEST_EXPIRED is still returned.
  const expiredBothTime = futureClockSigned.payload.expiresAtSeconds + 100;
  const expiredBothRes = await verifyAttestationEvidence(
    {
      schemaVersion: 1,
      quote: encodeBase64Url(new Uint8Array([4, 0, 2, 0])),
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
      guestTimeSeconds: expiredBothTime,
      gcpPzid: {
        projectId: 'enbox-517120',
        projectNumber: '1018323314383',
        zone: 'us-central1-a',
        instanceId: '6792817328032745459',
      },
      pkW: workerKeys.publicKeyBase64Url,
      sessionId: 'sess-expired-both-1',
      role: 'worker',
      manifest: futureClockSigned,
    },
    {
      challengeB: generateChallengeB(),
      pkB: browserKeys.publicKeyBase64Url,
      sessionId: 'sess-expired-both-1',
      expectedRole: 'worker',
      pinnedManifestKeys: pinnedKeys,
      ...rekorParams,
      browserTimeSeconds: expiredBothTime,
    },
    makeStubBackend().backend,
  );
  assert.equal(expiredBothRes.ok, false);
  if (!expiredBothRes.ok) assert.equal(expiredBothRes.code, 'MANIFEST_EXPIRED');
});

test('cosigned release manifest enforces M-of-N distinct keys, role cmdline binding, and Rekor 48h cooling-off', async () => {
  const s1 = await makeManifestSigner('signer-1');
  const s2 = await makeManifestSigner('signer-2');
  const s3 = await makeManifestSigner('signer-3');
  const pinnedKeys = [s1.pinned, s2.pinned, s3.pinned];

  // Create a test Rekor v1 ES256 log key + dedicated ECDSA P-256 Rekor logging key
  const rekorPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const rekorSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rekorPair.publicKey));
  const rekorLogId = Buffer.from(await crypto.subtle.digest('SHA-256', rekorSpki as BufferSource)).toString('hex');
  const origin = 'rekor.sigstore.dev - 1193050959916656506';
  const pinnedRekor: PinnedRekorLogKey = {
    logId: rekorLogId,
    origin,
    publicKeySpkiDerBase64: Buffer.from(rekorSpki).toString('base64'),
    algorithm: 'ES256',
  };

  function p1363ToDer(raw: Uint8Array): Uint8Array {
    const encInt = (b: Uint8Array) => {
      let i = 0;
      while (i < b.length - 1 && b[i] === 0) i += 1;
      let sl = b.subarray(i);
      if ((sl[0]! & 0x80) !== 0) sl = Buffer.concat([Buffer.from([0x00]), sl]);
      return Buffer.concat([Buffer.from([0x02, sl.length]), sl]);
    };
    const body = Buffer.concat([encInt(raw.subarray(0, 32)), encInt(raw.subarray(32, 64))]);
    return Buffer.concat([Buffer.from([0x30, body.length]), body]);
  }

  const loggingPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const loggingSpki = new Uint8Array(await crypto.subtle.exportKey('spki', loggingPair.publicKey));
  const pinnedLoggingKey: PinnedRekorLoggingKey = {
    keyId: 'rekor-p256-1',
    publicKeySpkiDerBase64: Buffer.from(loggingSpki).toString('base64'),
    algorithm: 'ES256',
  };

  async function makeRekorProof(
    payload: ReleaseManifestPayload,
    integratedTime: number,
  ): Promise<RekorTransparencyProof> {
    const manifestBytes = serializeReleaseManifestPayload(payload);
    const manifestHash = Buffer.from(await crypto.subtle.digest('SHA-256', manifestBytes as BufferSource)).toString(
      'hex',
    );
    const entrySigP1363 = new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        loggingPair.privateKey,
        manifestBytes as BufferSource,
      ),
    );
    const entrySigDer = p1363ToDer(entrySigP1363);
    const entryBytes = Buffer.from(
      JSON.stringify({
        apiVersion: '0.0.1',
        kind: 'hashedrekord',
        spec: {
          data: { hash: { algorithm: 'sha256', value: manifestHash } },
          signature: {
            content: Buffer.from(entrySigDer).toString('base64'),
            publicKey: { content: encodeSpkiDerToRekorPemBase64(loggingSpki) },
          },
        },
      }),
      'utf8',
    );
    const entryBodyBase64 = entryBytes.toString('base64');
    const leafHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from([0x00]), entryBytes])),
    );
    const rootHex = Buffer.from(leafHash).toString('hex');
    const noteBody = `${origin}\n1\n${Buffer.from(leafHash).toString('base64')}`;
    const noteSig = p1363ToDer(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          rekorPair.privateKey,
          Buffer.from(`${noteBody}\n`, 'utf8'),
        ),
      ),
    );
    const c2spKeyName = origin.split(/\s+/)[0]!;
    const keyHint = await computeC2spKeyHint(rekorSpki);
    const checkpoint = `${noteBody}\n\n\u2014 ${c2spKeyName} ${Buffer.concat([Buffer.from(keyHint), Buffer.from(noteSig)]).toString('base64')}\n`;
    const globalLogIndex = 4_616_970_053;
    const setPayload = serializeRekorSetPayload({
      entryBodyBase64,
      integratedTime,
      logId: rekorLogId,
      logIndex: globalLogIndex,
    });
    const setSig = p1363ToDer(
      new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rekorPair.privateKey, setPayload as BufferSource),
      ),
    );
    return {
      entryBodyBase64,
      logId: rekorLogId,
      logIndex: globalLogIndex,
      inclusionLogIndex: 0,
      treeSize: 1,
      rootHash: rootHex,
      hashes: [],
      checkpoint,
      integratedTime,
      signedEntryTimestamp: Buffer.from(setSig).toString('base64'),
    };
  }

  const workerPayload = makePayload({
    role: 'worker',
    measurements: {
      ...makePayload().measurements,
      expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH} briand.role=worker`,
    },
  });
  const integratedTime = NOW_TS - REKOR_COOLING_OFF_SECONDS - 10;
  const proof = await makeRekorProof(workerPayload, integratedTime);
  const cosigned = await cosignReleaseManifest(
    workerPayload,
    [
      { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
      { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
    ],
    { transparencyProof: proof },
  );

  // Valid 2-of-3 + 48h Rekor P-256 proof + worker role passes
  const ok = await verifySignedReleaseManifest(cosigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    minSignatures: 2,
    expectedRole: 'worker',
    pinnedRekorLogs: [pinnedRekor],
    pinnedRekorLoggingKeys: [pinnedLoggingKey],
    requireRekorCoolingOff: true,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.verifiedKeyIds, ['signer-1', 'signer-2']);
    assert.equal(ok.rekorIntegratedTimeSeconds, integratedTime);
  }

  // 1-of-3 rejected with MANIFEST_QUORUM_NOT_MET
  const singleSigned = await cosignReleaseManifest(
    workerPayload,
    [{ keyId: s1.pinned.keyId, privateKey: s1.privateKey }],
    { transparencyProof: proof },
  );
  const singleRes = await verifySignedReleaseManifest(singleSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    minSignatures: 2,
    expectedRole: 'worker',
    pinnedRekorLogs: [pinnedRekor],
    pinnedRekorLoggingKeys: [pinnedLoggingKey],
    requireRekorCoolingOff: true,
  });
  assert.equal(singleRes.ok, false);
  if (!singleRes.ok) assert.equal(singleRes.code, 'MANIFEST_QUORUM_NOT_MET');

  // Same underlying Ed25519 public key registered under two aliases still counts as 1 signer
  const aliasPinned: PinnedManifestPublicKey = { keyId: 'signer-1-alias', publicKeyJwk: s1.pinned.publicKeyJwk };
  const duplicateKeySigned = await cosignReleaseManifest(
    workerPayload,
    [
      { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
      { keyId: aliasPinned.keyId, privateKey: s1.privateKey },
    ],
    { transparencyProof: proof },
  );
  const dupRes = await verifySignedReleaseManifest(duplicateKeySigned, [s1.pinned, aliasPinned], {
    nowSeconds: NOW_TS,
    minSignatures: 2,
  });
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.code, 'MANIFEST_QUORUM_NOT_MET');

  // Role mismatch rejected
  const wrongRole = await verifySignedReleaseManifest(cosigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    minSignatures: 2,
    expectedRole: 'key-locker',
  });
  assert.equal(wrongRole.ok, false);
  if (!wrongRole.ok) assert.equal(wrongRole.code, 'ROLE_MISMATCH');

  // Duplicate/conflicting briand.role tokens in cmdline rejected
  const dupRolePayload = makePayload({
    role: 'worker',
    measurements: {
      ...makePayload().measurements,
      expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH} briand.role=worker briand.role=key-locker`,
    },
  });
  const dupRoleSigned = await cosignReleaseManifest(dupRolePayload, [
    { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
    { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
  ]);
  const dupRoleRes = await verifySignedReleaseManifest(dupRoleSigned, pinnedKeys, {
    nowSeconds: NOW_TS,
    minSignatures: 2,
    expectedRole: 'worker',
  });
  assert.equal(dupRoleRes.ok, false);
  if (!dupRoleRes.ok) assert.equal(dupRoleRes.code, 'ROLE_MISMATCH');

  // Rekor cooling-off boundary enforced (47h59m rejected)
  const youngRes = await verifySignedReleaseManifest(cosigned, pinnedKeys, {
    nowSeconds: integratedTime + REKOR_COOLING_OFF_SECONDS - 60,
    minSignatures: 2,
    expectedRole: 'worker',
    pinnedRekorLogs: [pinnedRekor],
    pinnedRekorLoggingKeys: [pinnedLoggingKey],
    requireRekorCoolingOff: true,
  });
  assert.equal(youngRes.ok, false);
  if (!youngRes.ok) assert.equal(youngRes.code, 'COOLING_OFF_PERIOD_NOT_ELAPSED');
});
