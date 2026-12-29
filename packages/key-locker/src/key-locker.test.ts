import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type TdxVerifierBackend,
  computeGcpMrOwner,
  cosignReleaseManifest,
  serializeReleaseManifestPayload,
} from '../../shared/src/confidential-attestation.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  encodeBase64Url,
  unsealWorkerCredentials,
} from '../../shared/src/confidential-channel.js';
import {
  REKOR_COOLING_OFF_SECONDS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
  computeC2spKeyHint,
  encodeSpkiDerToRekorPemBase64,
  serializeRekorSetPayload,
} from '../../shared/src/rekor-proof.js';
import { buildKeyLockerPermissionScopes } from '../../shared/src/key-locker-scope.js';
import { generatePeerKeyPair } from './peer-handoff.js';
import { assertPrivateBindHost, createKeyLockerHttpServer, listenKeyLockerServer } from './server.js';
import { KeyLockerService } from './service.js';
import {
  KEY_LOCKER_COOLING_OFF_SECONDS,
  type AttestationEvidence,
  type AttestationVerifier,
  type ConfidentialWakeCredentials,
  type KeyLockerPeerState,
  type SealedWorkerWakeBundle,
  type StaticCredentialBundle,
} from './types.js';
import { createKeyLockerAttestationVerifier } from './verifier.js';

const NOW_MS = 1_766_800_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const BUILD_SEC = NOW_SEC - 3_600;
const INTERACTIVE_OPT = { interactiveDelegateDid: 'did:jwk:interactive-browser' } as const;

function makeNarrowGrants() {
  return buildKeyLockerPermissionScopes(['https://briand.app/modules/briand-private/v1']).map((scope, idx) => ({
    recordId: `grant-${idx}`,
    encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
  }));
}

function makeBundle(ownerDid: string, overrides: Partial<StaticCredentialBundle> = {}): StaticCredentialBundle {
  return {
    ownerDid,
    keyId: 'kid-0001',
    kUser: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    delegatedDwnSession: {
      delegatePortableDid: { uri: `did:jwk:${ownerDid.slice(-4)}` },
      delegateGrants: makeNarrowGrants(),
      scopeProtocols: ['https://briand.app/modules/briand-private/v1'],
    },
    allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
    grantGeneration: 1,
    issuedAt: NOW_MS - 1_000,
    expiresAt: NOW_MS + 3_600_000,
    permittedWakeReasons: ['routine', 'memory.dream', 'mcp'],
    ...overrides,
  };
}

function makeVerifier(expectedMrOwner = 'aa'.repeat(48)): AttestationVerifier {
  return {
    async verify({ evidence, expectedRole, expectedChallengeB, referenceTimeSeconds, maxClockSkewSeconds = 450 }) {
      if (evidence.role !== expectedRole) return { ok: false, code: 'WRONG_ROLE', reason: 'Role mismatch.' };
      if (expectedChallengeB !== undefined && evidence.challengeB !== expectedChallengeB) {
        return { ok: false, code: 'CHALLENGE_INVALID', reason: 'Challenge mismatch.' };
      }
      if (evidence.mrOwner !== expectedMrOwner) {
        return { ok: false, code: 'WRONG_MR_OWNER', reason: 'MR_OWNER mismatch.' };
      }
      if (evidence.guestTimeSeconds < evidence.imageBuildTimeSeconds) {
        return { ok: false, code: 'CLOCK_BEFORE_BUILD', reason: 'Clock before build date.' };
      }
      if (Math.abs(evidence.guestTimeSeconds - referenceTimeSeconds) > maxClockSkewSeconds) {
        return { ok: false, code: 'CLOCK_OUT_OF_SYNC', reason: 'Clock skew exceeded.' };
      }
      if (evidence.quote === 'tampered') return { ok: false, code: 'INVALID_QUOTE', reason: 'Quote tampered.' };
      const quoteHash = createHash('sha256').update(evidence.quote).digest('hex');
      return {
        ok: true,
        quoteHash,
        verifiedKeyIds: ['release-key-1', 'release-key-2'],
        rekorIntegratedTimeSeconds: referenceTimeSeconds - KEY_LOCKER_COOLING_OFF_SECONDS - 60,
        verifiedRole: expectedRole,
        verifiedPkB: encodeBase64Url(Buffer.alloc(32, 0x22)),
      };
    },
  };
}

function makeEvidence(
  pkW: string,
  sessionId: string,
  role: 'worker' | 'key-locker',
  overrides: Partial<AttestationEvidence> = {},
): AttestationEvidence {
  return {
    quote: Buffer.from(`valid-tdx-quote-${sessionId}-${role}`).toString('base64url'),
    mrOwner: 'aa'.repeat(48),
    mrTd: 'bb'.repeat(48),
    pkW,
    sessionId,
    role,
    guestTimeSeconds: NOW_SEC,
    imageBuildTimeSeconds: BUILD_SEC,
    ...overrides,
  };
}

async function unsealWakeBundleForWorker(
  sealed: SealedWorkerWakeBundle,
  workerPriv: CryptoKey,
  workerPkW: string,
): Promise<ConfidentialWakeCredentials> {
  const initiatorBinding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: sealed.sessionId,
    quoteHash: sealed.quoteHash,
    challengeB: sealed.challengeB,
    pkB: sealed.pkB,
    pkW: workerPkW,
    role: 'key-locker',
    peerRole: 'worker',
  };
  return unsealWorkerCredentials<ConfidentialWakeCredentials>(sealed, workerPriv, initiatorBinding);
}

describe('KeyLockerService (2-VM active/backup TDX Key Locker)', () => {
  it('wraps ~16 KB static bundles, rejects mutable/oversized payloads, and seals ConfidentialSessionCredentials via shared HPKE', async () => {
    let clock = NOW_MS;
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => clock,
    });

    // Accepts full 63-collection catalog-sized static bundle (~500 KiB) within the 768 KiB cap.
    const fullCatalogGrants = Array.from({ length: 63 }, (_, idx) => ({
      recordId: `grant-catalog-${idx}`,
      authorization: {
        signature: {
          payload: 'A'.repeat(2400),
          signatures: [{ protected: 'B'.repeat(1200), signature: 'C'.repeat(2400) }],
        },
      },
      encodedData: Buffer.from(
        JSON.stringify({
          scope: { interface: 'Records', method: 'Read', module: `https://schemas.enbox.org/col-${idx}/v1` },
        }),
        'utf8',
      ).toString('base64url'),
    }));
    const fullCatalogProtocols = [
      'https://briand.app/modules/briand-private/v1',
      ...Array.from({ length: 63 }, (_, idx) => `https://schemas.enbox.org/col-${idx}/v1`),
    ];
    const sdkSized = await kl.putBundle(
      makeBundle('did:dht:sdk-sized', {
        allowedProtocols: fullCatalogProtocols,
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:kl-sdk-sized' },
          delegateGrants: fullCatalogGrants,
          scopeProtocols: fullCatalogProtocols,
        },
      }),
      INTERACTIVE_OPT,
    );
    assert.equal(sdkSized.stored, true);

    // Reject oversized bundle (>768 KiB).
    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:alice', {
            delegatedDwnSession: {
              delegatePortableDid: { uri: 'did:jwk:oversize' },
              delegateGrants: makeNarrowGrants(),
              blob: 'x'.repeat(800_000),
            },
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'BUNDLE_TOO_LARGE' },
    );
    // Reject mutable SQLite snapshot fields.
    await assert.rejects(
      () =>
        kl.putBundle(
          { ...makeBundle('did:dht:alice'), sqlite: 'raw-db' } as unknown as StaticCredentialBundle,
          INTERACTIVE_OPT,
        ),
      { code: 'INVALID_BUNDLE_PAYLOAD' },
    );

    const bundle = makeBundle('did:dht:alice');
    const stored = await kl.putBundle(bundle, INTERACTIVE_OPT);
    assert.equal(stored.stored, true);

    const worker = await generatePeerKeyPair();
    const chal = kl.issueChallenge('wake');
    const wake = await kl.wakeUnwrap({
      ownerDid: 'did:dht:alice',
      wakeReason: 'routine',
      challengeB: chal.challengeB,
      workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', { challengeB: chal.challengeB }),
    });
    const opened = await unsealWakeBundleForWorker(wake.sealedBundle, worker.privateKey, worker.publicKeyBase64Url);
    assert.equal(opened.kUser, bundle.kUser);
    assert.equal(opened.ownerDid, bundle.ownerDid);
    assert.equal(opened.keyId, bundle.keyId);
    assert.equal(opened.peerTimeSeconds, Math.floor(clock / 1000));
    assert.equal(opened.wake.reason, 'routine');
    assert.equal(opened.wake.leaseId, wake.leaseId);
    assert.equal(opened.wake.leaseExpiresAtMs, wake.leaseExpiresAtMs);
    assert.equal(opened.wake.keyLockerEpoch, 1);

    // Replayed challenge fails closed.
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          challengeB: chal.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', { challengeB: chal.challengeB }),
        }),
      { code: 'CHALLENGE_INVALID' },
    );

    // Wrong-purpose challenge fails closed.
    const handoffChal = kl.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          challengeB: handoffChal.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', {
            challengeB: handoffChal.challengeB,
          }),
        }),
      { code: 'CHALLENGE_INVALID' },
    );

    // Tampered quote, disallowed wake reason, and clock skew all fail closed.
    const c1 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          challengeB: c1.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', {
            quote: 'tampered',
            challengeB: c1.challengeB,
          }),
        }),
      { code: 'INVALID_QUOTE' },
    );
    const c2 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'push',
          challengeB: c2.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', { challengeB: c2.challengeB }),
        }),
      { code: 'WAKE_REASON_DENIED' },
    );
    const c3 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          challengeB: c3.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', {
            guestTimeSeconds: NOW_SEC - 600,
            challengeB: c3.challengeB,
          }),
        }),
      { code: 'CLOCK_OUT_OF_SYNC' },
    );
    clock += 10;
  });

  it('does not leak a fencing lease when sealing fails', async () => {
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    await kl.putBundle(makeBundle('did:dht:frank'), INTERACTIVE_OPT);
    const chal = kl.issueChallenge('wake');
    // All-zero X25519 key passes mock verifier but fails inside sealWorkerCredentials.
    await assert.rejects(() =>
      kl.wakeUnwrap({
        ownerDid: 'did:dht:frank',
        wakeReason: 'routine',
        challengeB: chal.challengeB,
        workerEvidence: makeEvidence(Buffer.alloc(32).toString('base64url'), 'sess-seal-fail', 'worker', {
          challengeB: chal.challengeB,
        }),
      }),
    );
    assert.equal(kl.getActiveLease('did:dht:frank'), undefined);
  });

  it('enforces revocation, DWN-unreachable fail-closed, and zero-storage opt-out toggle', async () => {
    let revState: { revoked: boolean; reason?: 'revoked' | 'unreachable' } = { revoked: false };
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return revState;
        },
      },
      nowMs: () => NOW_MS,
    });
    await kl.putBundle(makeBundle('did:dht:bob'), INTERACTIVE_OPT);
    const w = await generatePeerKeyPair();

    revState = { revoked: true, reason: 'revoked' };
    const c1 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:bob',
          wakeReason: 'mcp',
          challengeB: c1.challengeB,
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 's-bob-1', 'worker', { challengeB: c1.challengeB }),
        }),
      { code: 'DELEGATION_REVOKED' },
    );

    revState = { revoked: false, reason: 'unreachable' };
    const c2 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:bob',
          wakeReason: 'mcp',
          challengeB: c2.challengeB,
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 's-bob-1', 'worker', { challengeB: c2.challengeB }),
        }),
      { code: 'DWN_UNAVAILABLE' },
    );

    revState = { revoked: false };
    const opt = await kl.setZeroStorageOptOut('did:dht:bob', true);
    assert.equal(opt.deletedBundle, true);
    assert.equal(kl.hasBundle('did:dht:bob'), false);
    const putAgain = await kl.putBundle(makeBundle('did:dht:bob'), INTERACTIVE_OPT);
    assert.deepEqual(putAgain, { stored: false, reason: 'zero_storage_opt_out' });
    const c3 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:bob',
          wakeReason: 'routine',
          challengeB: c3.challengeB,
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 's-bob-2', 'worker', { challengeB: c3.challengeB }),
        }),
      { code: 'ZERO_STORAGE_OPT_OUT' },
    );
  });

  it('cryptographically shreds purged credentials across old backup snapshots via wrapping-key rotation', async () => {
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    const aliceBundle = makeBundle('did:dht:alice');
    const carolBundle = makeBundle('did:dht:carol');
    await kl.putBundle(aliceBundle, INTERACTIVE_OPT);
    await kl.putBundle(carolBundle, INTERACTIVE_OPT);

    const oldBackup = kl.exportEncryptedBackupSnapshot();
    const oldAliceRecord = oldBackup.records.find(r => r.ownerDid === 'did:dht:alice')!;
    assert.ok(oldAliceRecord);
    assert.equal(kl.attemptDecryptBackupRecord(oldAliceRecord).kUser, aliceBundle.kUser);

    const purged = await kl.purgeOwner('did:dht:alice', { shredNow: true });
    assert.equal(purged.purged, true);
    assert.equal(purged.newKeyVersion, 2);
    assert.deepEqual(purged.destroyedVersions, [1]);

    assert.throws(() => kl.attemptDecryptBackupRecord(oldAliceRecord), { code: 'WRAPPING_KEY_DESTROYED' });
    const carolLive = kl.exportEncryptedBackupSnapshot().records.find(r => r.ownerDid === 'did:dht:carol')!;
    assert.equal(carolLive.keyVersion, 2);
    assert.equal(kl.attemptDecryptBackupRecord(carolLive).kUser, carolBundle.kUser);

    await assert.rejects(() => kl.putBundle(aliceBundle, INTERACTIVE_OPT), { code: 'PURGED_GRANT_GENERATION' });
  });

  it('fences replacement VMs until active lease expires and checks bundle expiry & revocation on renewLease', async () => {
    let clock = NOW_MS;
    let revState: { revoked: boolean; reason?: 'revoked' | 'unreachable' } = { revoked: false };
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return revState;
        },
      },
      leaseDurationMs: 10_000,
      fencingGraceMs: 2_000,
      nowMs: () => clock,
    });
    await kl.putBundle(makeBundle('did:dht:dana', { expiresAt: NOW_MS + 15_000 }), INTERACTIVE_OPT);
    const w1 = await generatePeerKeyPair();
    const w2 = await generatePeerKeyPair();

    const c1 = kl.issueChallenge('wake');
    const first = await kl.wakeUnwrap({
      ownerDid: 'did:dht:dana',
      wakeReason: 'routine',
      challengeB: c1.challengeB,
      workerEvidence: makeEvidence(w1.publicKeyBase64Url, 'sess-old', 'worker', { challengeB: c1.challengeB }),
    });

    // Live revocation failure rejects renewal (unreachable fails closed without deleting lease).
    revState = { revoked: false, reason: 'unreachable' };
    const renewUnreach = await kl.renewLease({
      ownerDid: 'did:dht:dana',
      sessionId: 'sess-old',
      leaseId: first.leaseId,
    });
    assert.equal(renewUnreach.ok, false);
    assert.equal(renewUnreach.reason, 'dwn_unavailable');

    // Replacement VM cannot unwrap while old VM lease is live (even during fencing grace margin!).
    revState = { revoked: false };
    clock += 11_000;
    const c2 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:dana',
          wakeReason: 'routine',
          challengeB: c2.challengeB,
          workerEvidence: makeEvidence(w2.publicKeyBase64Url, 'sess-new', 'worker', { challengeB: c2.challengeB }),
        }),
      { code: 'LEASE_ACTIVE_FENCING' },
    );

    // Old partitioned VM cannot renew past lease expiry.
    const renew = await kl.renewLease({ ownerDid: 'did:dht:dana', sessionId: 'sess-old', leaseId: first.leaseId });
    assert.equal(renew.ok, false);
    assert.equal(renew.reason, 'lease_expired');

    // Store fresh bundle & confirm revoked renewal kills lease, then bundle expiry kills renewal.
    await kl.putBundle(makeBundle('did:dht:eve', { expiresAt: clock + 5_000 }), INTERACTIVE_OPT);
    const c3 = kl.issueChallenge('wake');
    const eveLease = await kl.wakeUnwrap({
      ownerDid: 'did:dht:eve',
      wakeReason: 'routine',
      challengeB: c3.challengeB,
      workerEvidence: makeEvidence(w2.publicKeyBase64Url, 'sess-eve', 'worker', { challengeB: c3.challengeB }),
    });
    revState = { revoked: true, reason: 'revoked' };
    const renewRev = await kl.renewLease({
      ownerDid: 'did:dht:eve',
      sessionId: 'sess-eve',
      leaseId: eveLease.leaseId,
    });
    assert.equal(renewRev.ok, false);
    assert.equal(renewRev.reason, 'delegation_revoked');

    revState = { revoked: false };
    await kl.putBundle(makeBundle('did:dht:gabe', { expiresAt: clock + 5_000 }), INTERACTIVE_OPT);
    const c4 = kl.issueChallenge('wake');
    const gabeLease = await kl.wakeUnwrap({
      ownerDid: 'did:dht:gabe',
      wakeReason: 'routine',
      challengeB: c4.challengeB,
      workerEvidence: makeEvidence(w2.publicKeyBase64Url, 'sess-gabe', 'worker', { challengeB: c4.challengeB }),
    });
    clock += 6_000;
    const renewExpBundle = await kl.renewLease({
      ownerDid: 'did:dht:gabe',
      sessionId: 'sess-gabe',
      leaseId: gabeLease.leaseId,
    });
    assert.equal(renewExpBundle.ok, false);
    assert.equal(renewExpBundle.reason, 'bundle_expired');
    assert.equal(kl.hasBundle('did:dht:gabe'), false);
  });

  it('performs RAM-to-RAM attested peer handoff across 2 zones with challenge binding and zero downtime failover', async () => {
    const zoneB = new KeyLockerService({
      zone: 'us-central1-b',
      role: 'backup',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    const zoneA = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
      onReplicate: (state: KeyLockerPeerState) => {
        zoneB.importPeerState(state);
      },
    });

    const bundle = makeBundle('did:dht:erin');
    await zoneA.putBundle(bundle, INTERACTIVE_OPT);
    const w = await generatePeerKeyPair();
    await assert.rejects(
      () =>
        zoneB.wakeUnwrap({
          ownerDid: 'did:dht:erin',
          wakeReason: 'routine',
          challengeB: 'chal-standby',
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 'sess-erin', 'worker', { challengeB: 'chal-standby' }),
        }),
      { code: 'NOT_ACTIVE_LEADER' },
    );

    zoneA.zeroize();
    zoneB.promoteToActive();

    const replacementKeys = await generatePeerKeyPair();
    const badChal = zoneB.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        zoneB.preparePeerHandoff(
          makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-bad', 'key-locker', {
            mrOwner: 'ff'.repeat(48),
            challengeB: badChal.challengeB,
          }),
          badChal.challengeB,
        ),
      { code: 'WRONG_MR_OWNER' },
    );
    const okChal = zoneB.issueChallenge('peer_handoff');
    const packet = await zoneB.preparePeerHandoff(
      makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-ok', 'key-locker', { challengeB: okChal.challengeB }),
      okChal.challengeB,
    );
    // Replay rejected!
    await assert.rejects(
      () =>
        zoneB.preparePeerHandoff(
          makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-ok', 'key-locker', {
            challengeB: okChal.challengeB,
          }),
          okChal.challengeB,
        ),
      { code: 'CHALLENGE_INVALID' },
    );

    const zoneAReplacement = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'backup',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    await zoneAReplacement.acceptPeerHandoff({
      packet,
      recipientPrivateKey: replacementKeys.privateKey,
      recipientPublicKeyBase64Url: replacementKeys.publicKeyBase64Url,
    });
    zoneAReplacement.promoteToActive();
    const wakeChal = zoneAReplacement.issueChallenge('wake');
    const woke = await zoneAReplacement.wakeUnwrap({
      ownerDid: 'did:dht:erin',
      wakeReason: 'routine',
      challengeB: wakeChal.challengeB,
      workerEvidence: makeEvidence(w.publicKeyBase64Url, 'sess-erin-2', 'worker', { challengeB: wakeChal.challengeB }),
    });
    const opened = await unsealWakeBundleForWorker(woke.sealedBundle, w.privateKey, w.publicKeyBase64Url);
    assert.equal(opened.kUser, bundle.kUser);
  });

  it('requires authenticated caller credentials and private bind host on HTTP server', async () => {
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    assert.throws(() => assertPrivateBindHost('0.0.0.0'), { code: 'INVALID_BIND_HOST' });
    assert.throws(() => assertPrivateBindHost('8.8.8.8'), { code: 'INVALID_BIND_HOST' });
    assert.equal(assertPrivateBindHost('10.42.0.5'), '10.42.0.5');
    assert.equal(assertPrivateBindHost('127.0.0.1'), '127.0.0.1');

    const token = 'kl_secret_token_0123456789abcdef';
    const srv = createKeyLockerHttpServer(kl, { authToken: token });
    const { host, port } = await listenKeyLockerServer(srv, { host: '127.0.0.1', port: 0 });
    try {
      const baseUrl = `http://${host}:${port}`;
      const unauth = await fetch(`${baseUrl}/kl/v1/rotate`, { method: 'POST' });
      assert.equal(unauth.status, 401);

      const wrong = await fetch(`${baseUrl}/kl/v1/rotate`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong_token_0123456789abcdef' },
      });
      assert.equal(wrong.status, 401);

      const okChal = await fetch(`${baseUrl}/kl/v1/challenge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose: 'wake' }),
      });
      assert.equal(okChal.status, 200);
      const chalJson = (await okChal.json()) as { challengeB: string };
      assert.ok(chalJson.challengeB.length >= 32);

      // /kl/v1/wake accepts >64 KiB payloads (up to 1 MiB) for real GCP CCEL + PCS collateral + Rekor proof.
      await kl.putBundle(makeBundle('did:dht:large-ccel'), INTERACTIVE_OPT);
      const largeWorker = await generatePeerKeyPair();
      const wakeRes = await fetch(`${baseUrl}/kl/v1/wake`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerDid: 'did:dht:large-ccel',
          wakeReason: 'routine',
          challengeB: chalJson.challengeB,
          workerEvidence: makeEvidence(largeWorker.publicKeyBase64Url, 'sess-big-ccel', 'worker', {
            challengeB: chalJson.challengeB,
            quote: 'A'.repeat(280_000),
          }),
        }),
      });
      assert.equal(wakeRes.status, 200);

      // Malformed JSON, missing interactiveDelegateDid, reused interactive delegate, and invalid bundle shapes
      // return clean 400/403s instead of 500s.
      const badJsonRes = await fetch(`${baseUrl}/kl/v1/bundle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400);
      assert.equal(((await badJsonRes.json()) as { code?: string }).code, 'INVALID_JSON');

      const missingInteractiveRes = await fetch(`${baseUrl}/kl/v1/bundle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: makeBundle('did:dht:http-ok') }),
      });
      assert.equal(missingInteractiveRes.status, 400);
      assert.equal(((await missingInteractiveRes.json()) as { code?: string }).code, 'INVALID_REQUEST');

      const badBundleRes = await fetch(`${baseUrl}/kl/v1/bundle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: { ownerDid: null }, interactiveDelegateDid: 'did:jwk:browser' }),
      });
      assert.equal(badBundleRes.status, 400);
      assert.equal(((await badBundleRes.json()) as { code?: string }).code, 'INVALID_BUNDLE_PAYLOAD');

      const httpBundle = makeBundle('did:dht:http-sep');
      const reusedDelegateUri = (httpBundle.delegatedDwnSession.delegatePortableDid as { uri: string }).uri;
      const sharedDelegateRes = await fetch(`${baseUrl}/kl/v1/bundle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: httpBundle, interactiveDelegateDid: reusedDelegateUri }),
      });
      assert.equal(sharedDelegateRes.status, 403);
      assert.equal(((await sharedDelegateRes.json()) as { code?: string }).code, 'SHARED_DELEGATE_FORBIDDEN');

      const dedicatedOkRes = await fetch(`${baseUrl}/kl/v1/bundle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: httpBundle, interactiveDelegateDid: 'did:jwk:browser-distinct' }),
      });
      assert.equal(dedicatedOkRes.status, 200);
      assert.equal(((await dedicatedOkRes.json()) as { stored?: boolean }).stored, true);
    } finally {
      srv.close();
    }
  });

  it('rejects over-broad DWN grant bundles at storage time with SCOPE_EXCEEDS_LEAST_PRIVILEGE', async () => {
    const kl = new KeyLockerService({
      zone: 'us-central1-a',
      role: 'active',
      verifier: makeVerifier(),
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    const encodeGrant = (scope: Record<string, unknown>) => ({
      recordId: 'g1',
      encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
    });

    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:overbroad-1', {
            allowedProtocols: ['https://briand.app/modules/workspace-secrets/v1'],
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' },
    );
    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:overbroad-2', {
            delegatedDwnSession: {
              delegatePortableDid: { uri: 'did:jwk:overbroad-2' },
              delegateGrants: [
                encodeGrant({ interface: 'Records', method: 'Write', module: 'https://schemas.enbox.org/tasks/v1' }),
              ],
            },
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' },
    );
    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:overbroad-3', {
            delegatedDwnSession: {
              delegatePortableDid: { uri: 'did:jwk:overbroad-3' },
              delegateGrants: [
                encodeGrant({
                  interface: 'Records',
                  method: 'Delete',
                  module: 'https://briand.app/modules/briand-private/v1',
                }),
              ],
            },
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' },
    );
  });

  it('enforces cryptographic 2-of-3 cosigning, 48h Rekor delay, and role binding on both wakeUnwrap and peer-handoff', async () => {
    const ROOT_HASH = '33'.repeat(32);
    const TRUST_ROOTS = '44'.repeat(32);
    const MR_TD = '11'.repeat(48);
    const RT_MR = '22'.repeat(48);
    const GCP_PROJECT = '1018323314383';
    const GCP_ZONE = 'us-central1-a';
    const GCP_INSTANCE = '2388010074548373083';
    const MR_OWNER = await computeGcpMrOwner({
      projectNumber: GCP_PROJECT,
      zone: GCP_ZONE,
      instanceId: GCP_INSTANCE,
    });

    async function makeSigner(keyId: string) {
      const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
      const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as {
        kty: 'OKP';
        crv: 'Ed25519';
        x: string;
      };
      return {
        privateKey: pair.privateKey,
        pinned: { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x } } satisfies PinnedManifestPublicKey,
      };
    }

    const s1 = await makeSigner('cosign-1');
    const s2 = await makeSigner('cosign-2');
    const s3 = await makeSigner('cosign-3');

    // Test P-256 (ES256) Rekor log key matching production rekor.sigstore.dev cryptography.
    const rekorPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const rekorSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rekorPair.publicKey));
    const rekorLogId = createHash('sha256').update(rekorSpki).digest('hex');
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

    async function signRekor(msg: Uint8Array): Promise<Uint8Array> {
      const p1363 = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rekorPair.privateKey, msg as BufferSource),
      );
      return p1363ToDer(p1363);
    }

    // Dedicated ECDSA P-256 Rekor logging key (accepted natively by Sigstore Rekor hashedrekord + SHA-256).
    const loggingPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const loggingSpki = new Uint8Array(await crypto.subtle.exportKey('spki', loggingPair.publicKey));
    const pinnedLoggingKey: PinnedRekorLoggingKey = {
      keyId: 'rekor-p256-logger-1',
      publicKeySpkiDerBase64: Buffer.from(loggingSpki).toString('base64'),
      algorithm: 'ES256',
    };

    async function makeProof(payload: ReleaseManifestPayload, integratedTime: number): Promise<RekorTransparencyProof> {
      const manifestBytes = serializeReleaseManifestPayload(payload);
      const manifestHash = createHash('sha256').update(manifestBytes).digest('hex');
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
      const leafHash = createHash('sha256')
        .update(Buffer.concat([Buffer.from([0x00]), entryBytes]))
        .digest();
      const noteBody = `${origin}\n1\n${leafHash.toString('base64')}`;
      const noteSig = await signRekor(Buffer.from(`${noteBody}\n`, 'utf8'));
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
      const setSig = await signRekor(setPayload);
      return {
        entryBodyBase64,
        logId: rekorLogId,
        logIndex: globalLogIndex,
        inclusionLogIndex: 0,
        treeSize: 1,
        rootHash: leafHash.toString('hex'),
        hashes: [],
        checkpoint,
        integratedTime,
        signedEntryTimestamp: Buffer.from(setSig).toString('base64'),
      };
    }

    function makePayloadForRole(role: 'worker' | 'key-locker'): ReleaseManifestPayload {
      return {
        schemaVersion: 1,
        releaseId: `2026.12.29-${role}`,
        channel: 'private-experimental',
        role,
        imageBuildTimeSeconds: NOW_SEC - REKOR_COOLING_OFF_SECONDS - 3600,
        expiresAtSeconds: NOW_SEC + 30 * 86_400,
        measurements: {
          mrTd: MR_TD,
          rtMr0: RT_MR,
          rtMr1: RT_MR,
          rtMr2: RT_MR,
          expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH} briand.role=${role}`,
          expectedDmVerityRootHash: ROOT_HASH,
          allowedMrOwners: [MR_OWNER],
          allowedGcpProjects: [GCP_PROJECT],
          allowedGcpZones: [GCP_ZONE],
        },
        tdAttributesPolicy: {
          requireDebugOff: true,
          requirePerfmonOff: true,
          requireSeptVeDisable: true,
          rejectMigratable: true,
        },
        trustRootsSha256: TRUST_ROOTS,
        secureBootMode: 'custom-uefi',
        buildFingerprint: `sha256:${role}-good`,
      };
    }

    const stubTdxBackend: TdxVerifierBackend = {
      verify() {
        return {
          ok: true,
          tcbStatus: 'UpToDate',
          advisoryIds: [],
          mrTd: MR_TD,
          mrOwner: MR_OWNER,
          rtMrs: { rtMr0: RT_MR, rtMr1: RT_MR, rtMr2: RT_MR, rtMr3: '00'.repeat(48) },
          quoteVersion: 4,
          ccelVerified: true,
        };
      },
    };

    const klKeys = await generatePeerKeyPair();
    const verifier = createKeyLockerAttestationVerifier({
      localPkB: klKeys.publicKeyBase64Url,
      pinnedManifestKeys: [s1.pinned, s2.pinned, s3.pinned],
      pinnedRekorLogs: [pinnedRekor],
      pinnedRekorLoggingKeys: [pinnedLoggingKey],
      expectedTrustRootsSha256: TRUST_ROOTS,
      verifierBackend: stubTdxBackend,
    });

    const kl = new KeyLockerService({
      zone: GCP_ZONE,
      role: 'active',
      verifier,
      revocationChecker: {
        async check() {
          return { revoked: false };
        },
      },
      nowMs: () => NOW_MS,
    });
    const aliceBundle = makeBundle('did:dht:alice-gov');
    await kl.putBundle(aliceBundle, INTERACTIVE_OPT);

    function wrapEvidence(
      pkW: string,
      sessionId: string,
      role: 'worker' | 'key-locker',
      challengeB: string,
      manifest: Awaited<ReturnType<typeof cosignReleaseManifest>>,
    ): AttestationEvidence {
      const quote = encodeBase64Url(Buffer.from(`tdx-quote-${sessionId}-${role}`));
      const bundle: AttestationEvidenceBundle = {
        schemaVersion: 1,
        quote,
        ccel: encodeBase64Url(Buffer.from('ccel-bytes')),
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
        guestTimeSeconds: NOW_SEC,
        gcpPzid: { projectNumber: GCP_PROJECT, zone: GCP_ZONE, instanceId: GCP_INSTANCE },
        pkW,
        sessionId,
        role,
        manifest,
      };
      return {
        quote,
        mrOwner: MR_OWNER,
        mrTd: MR_TD,
        pkW,
        sessionId,
        role,
        challengeB,
        guestTimeSeconds: NOW_SEC,
        imageBuildTimeSeconds: manifest.payload.imageBuildTimeSeconds,
        bundle,
      };
    }

    const maturedTime = NOW_SEC - REKOR_COOLING_OFF_SECONDS - 10;
    const youngTime = NOW_SEC - REKOR_COOLING_OFF_SECONDS + 60;
    const workerPayload = makePayloadForRole('worker');
    const klPayload = makePayloadForRole('key-locker');
    const workerMaturedProof = await makeProof(workerPayload, maturedTime);
    const workerYoungProof = await makeProof(workerPayload, youngTime);
    const klMaturedProof = await makeProof(klPayload, maturedTime);
    const klYoungProof = await makeProof(klPayload, youngTime);

    const workerCosigned = await cosignReleaseManifest(
      workerPayload,
      [
        { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
        { keyId: s3.pinned.keyId, privateKey: s3.privateKey },
      ],
      { transparencyProof: workerMaturedProof },
    );
    const workerOneSig = await cosignReleaseManifest(
      workerPayload,
      [{ keyId: s1.pinned.keyId, privateKey: s1.privateKey }],
      { transparencyProof: workerMaturedProof },
    );
    const workerTooYoung = await cosignReleaseManifest(
      workerPayload,
      [
        { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
        { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
      ],
      { transparencyProof: workerYoungProof },
    );
    const klCosigned = await cosignReleaseManifest(
      klPayload,
      [
        { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
        { keyId: s3.pinned.keyId, privateKey: s3.privateKey },
      ],
      { transparencyProof: klMaturedProof },
    );
    const klTooYoung = await cosignReleaseManifest(
      klPayload,
      [
        { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
        { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
      ],
      { transparencyProof: klYoungProof },
    );

    const workerKeys = await generatePeerKeyPair();
    const replKlKeys = await generatePeerKeyPair();

    // 1. 1-of-3 worker manifest fails MANIFEST_QUORUM_NOT_MET
    const c1 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice-gov',
          wakeReason: 'routine',
          challengeB: c1.challengeB,
          workerEvidence: wrapEvidence(workerKeys.publicKeyBase64Url, 'w-1sig', 'worker', c1.challengeB, workerOneSig),
        }),
      { code: 'MANIFEST_QUORUM_NOT_MET' },
    );

    // 2. 47h59m worker manifest fails COOLING_OFF_PERIOD_NOT_ELAPSED (zero bypass)
    const c2 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice-gov',
          wakeReason: 'routine',
          challengeB: c2.challengeB,
          workerEvidence: wrapEvidence(
            workerKeys.publicKeyBase64Url,
            'w-young',
            'worker',
            c2.challengeB,
            workerTooYoung,
          ),
        }),
      { code: 'COOLING_OFF_PERIOD_NOT_ELAPSED' },
    );

    // 3. Key-locker manifest presented for worker wake fails ROLE_MISMATCH
    const c3 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice-gov',
          wakeReason: 'routine',
          challengeB: c3.challengeB,
          workerEvidence: wrapEvidence(
            workerKeys.publicKeyBase64Url,
            'w-wrong-role',
            'worker',
            c3.challengeB,
            klCosigned,
          ),
        }),
      { code: 'ROLE_MISMATCH' },
    );

    // 4. Valid 2-of-3 + 48h Rekor proof succeeds for wakeUnwrap!
    const c4 = kl.issueChallenge('wake');
    const woke = await kl.wakeUnwrap({
      ownerDid: 'did:dht:alice-gov',
      wakeReason: 'routine',
      challengeB: c4.challengeB,
      workerEvidence: wrapEvidence(workerKeys.publicKeyBase64Url, 'w-good', 'worker', c4.challengeB, workerCosigned),
    });
    const opened = await unsealWakeBundleForWorker(
      woke.sealedBundle,
      workerKeys.privateKey,
      workerKeys.publicKeyBase64Url,
    );
    assert.equal(opened.kUser, aliceBundle.kUser);

    // 5. Peer-handoff ALSO enforces 48h cooling-off & role binding!
    const h1 = kl.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        kl.preparePeerHandoff(
          wrapEvidence(replKlKeys.publicKeyBase64Url, 'kl-young', 'key-locker', h1.challengeB, klTooYoung),
          h1.challengeB,
        ),
      { code: 'COOLING_OFF_PERIOD_NOT_ELAPSED' },
    );
    const h2 = kl.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        kl.preparePeerHandoff(
          wrapEvidence(replKlKeys.publicKeyBase64Url, 'kl-wrong-role', 'key-locker', h2.challengeB, workerCosigned),
          h2.challengeB,
        ),
      { code: 'ROLE_MISMATCH' },
    );
    const h3 = kl.issueChallenge('peer_handoff');
    const handoffPacket = await kl.preparePeerHandoff(
      wrapEvidence(replKlKeys.publicKeyBase64Url, 'kl-good', 'key-locker', h3.challengeB, klCosigned),
      h3.challengeB,
    );
    assert.equal(handoffPacket.version, 1);
  });
});
