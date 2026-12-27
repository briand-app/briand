import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  unsealWorkerCredentials,
} from '../../shared/src/confidential-channel.js';
import { generatePeerKeyPair } from './peer-handoff.js';
import { assertPrivateBindHost, createKeyLockerHttpServer, listenKeyLockerServer } from './server.js';
import { KeyLockerService } from './service.js';
import type {
  AttestationEvidence,
  AttestationVerifier,
  ConfidentialWakeCredentials,
  KeyLockerPeerState,
  SealedWorkerWakeBundle,
  StaticCredentialBundle,
} from './types.js';

const NOW_MS = 1_766_800_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const BUILD_SEC = NOW_SEC - 3_600;

function makeBundle(ownerDid: string, overrides: Partial<StaticCredentialBundle> = {}): StaticCredentialBundle {
  return {
    ownerDid,
    keyId: 'kid-0001',
    kUser: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    delegatedDwnSession: { delegatePortableDid: { uri: `did:jwk:${ownerDid.slice(-4)}` }, scope: ['briand-private'] },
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
      return { ok: true, quoteHash };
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

    // Reject oversized bundle (>16 KB).
    await assert.rejects(
      () => kl.putBundle(makeBundle('did:dht:alice', { delegatedDwnSession: { blob: 'x'.repeat(17_000) } })),
      { code: 'BUNDLE_TOO_LARGE' },
    );
    // Reject mutable SQLite snapshot fields.
    await assert.rejects(
      () => kl.putBundle({ ...makeBundle('did:dht:alice'), sqlite: 'raw-db' } as unknown as StaticCredentialBundle),
      { code: 'INVALID_BUNDLE_PAYLOAD' },
    );

    const bundle = makeBundle('did:dht:alice');
    const stored = await kl.putBundle(bundle);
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
    await kl.putBundle(makeBundle('did:dht:frank'));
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
    await kl.putBundle(makeBundle('did:dht:bob'));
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
    const putAgain = await kl.putBundle(makeBundle('did:dht:bob'));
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
    await kl.putBundle(aliceBundle);
    await kl.putBundle(carolBundle);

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

    await assert.rejects(() => kl.putBundle(aliceBundle), { code: 'PURGED_GRANT_GENERATION' });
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
    await kl.putBundle(makeBundle('did:dht:dana', { expiresAt: NOW_MS + 15_000 }));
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
    await kl.putBundle(makeBundle('did:dht:eve', { expiresAt: clock + 5_000 }));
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
    await kl.putBundle(makeBundle('did:dht:gabe', { expiresAt: clock + 5_000 }));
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
    await zoneA.putBundle(bundle);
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
    } finally {
      srv.close();
    }
  });
});
