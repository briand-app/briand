import assert from 'node:assert/strict';
import { createDecipheriv, createHash, hkdfSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { generatePeerKeyPair } from './peer-handoff.js';
import { KeyLockerService } from './service.js';
import type { AttestationEvidence, AttestationVerifier, KeyLockerPeerState, StaticCredentialBundle } from './types.js';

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
    async verify({ evidence, expectedRole, referenceTimeSeconds, maxClockSkewSeconds = 450 }) {
      if (evidence.role !== expectedRole) return { ok: false, code: 'WRONG_ROLE', reason: 'Role mismatch.' };
      if (evidence.mrOwner !== expectedMrOwner)
        return { ok: false, code: 'WRONG_MR_OWNER', reason: 'MR_OWNER mismatch.' };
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

async function unsealWorkerBundle(
  sealed: { sessionId: string; quoteHash: string; ephemeralPk: string; nonce: string; ciphertext: string },
  workerPriv: CryptoKey,
  workerPkW: string,
): Promise<StaticCredentialBundle> {
  const ephPub = await crypto.subtle.importKey(
    'raw',
    Buffer.from(sealed.ephemeralPk, 'base64url'),
    { name: 'X25519' },
    true,
    [],
  );
  const shared = Buffer.from(await crypto.subtle.deriveBits({ name: 'X25519', public: ephPub }, workerPriv, 256));
  const salt = Buffer.from(`${sealed.sessionId}|${sealed.quoteHash}`, 'utf8');
  const key = Buffer.from(hkdfSync('sha256', shared, salt, 'briand-worker-cred-key-v1', 32));
  const combined = Buffer.from(sealed.ciphertext, 'base64url');
  const ct = combined.subarray(0, combined.byteLength - 16);
  const tag = combined.subarray(combined.byteLength - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64url'));
  decipher.setAAD(
    Buffer.from(`briand-kl-wake-v1|${sealed.sessionId}|${sealed.quoteHash}|${sealed.ephemeralPk}|${workerPkW}`),
  );
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8')) as StaticCredentialBundle;
}

describe('KeyLockerService (2-VM active/backup TDX Key Locker)', () => {
  it('wraps ~16 KB static bundles, rejects mutable/oversized payloads, and unwraps strictly to attested PK_W', async () => {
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
    const wake = await kl.wakeUnwrap({
      ownerDid: 'did:dht:alice',
      wakeReason: 'routine',
      workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker'),
    });
    const opened = await unsealWorkerBundle(wake.sealedBundle, worker.privateKey, worker.publicKeyBase64Url);
    assert.equal(opened.kUser, bundle.kUser);
    assert.equal(opened.ownerDid, bundle.ownerDid);

    // Tampered quote, wrong MR_OWNER, disallowed wake reason, and clock skew all fail closed.
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', { quote: 'tampered' }),
        }),
      { code: 'INVALID_QUOTE' },
    );
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'push', // not in permittedWakeReasons
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker'),
        }),
      { code: 'WAKE_REASON_DENIED' },
    );
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', {
            guestTimeSeconds: NOW_SEC - 600,
          }),
        }),
      { code: 'CLOCK_OUT_OF_SYNC' },
    );
    clock += 10;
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
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:bob',
          wakeReason: 'mcp',
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 's-bob-1', 'worker'),
        }),
      { code: 'DELEGATION_REVOKED' },
    );

    revState = { revoked: false, reason: 'unreachable' };
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:bob',
          wakeReason: 'mcp',
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 's-bob-1', 'worker'),
        }),
      { code: 'DWN_UNAVAILABLE' },
    );

    revState = { revoked: false };
    const opt = await kl.setZeroStorageOptOut('did:dht:bob', true);
    assert.equal(opt.deletedBundle, true);
    assert.equal(kl.hasBundle('did:dht:bob'), false);
    const putAgain = await kl.putBundle(makeBundle('did:dht:bob'));
    assert.deepEqual(putAgain, { stored: false, reason: 'zero_storage_opt_out' });
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:bob',
          wakeReason: 'routine',
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 's-bob-2', 'worker'),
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

    // Take ciphertext-only backup BEFORE Purge.
    const oldBackup = kl.exportEncryptedBackupSnapshot();
    const oldAliceRecord = oldBackup.records.find(r => r.ownerDid === 'did:dht:alice')!;
    assert.ok(oldAliceRecord);
    assert.equal(kl.attemptDecryptBackupRecord(oldAliceRecord).kUser, aliceBundle.kUser);

    // Purge Alice + rotate wrapping key immediately -> old wrapping key v1 destroyed!
    const purged = await kl.purgeOwner('did:dht:alice', { shredNow: true });
    assert.equal(purged.purged, true);
    assert.equal(purged.newKeyVersion, 2);
    assert.deepEqual(purged.destroyedVersions, [1]);

    // Restoring old backup for Alice MUST be mathematically undecryptable!
    assert.throws(() => kl.attemptDecryptBackupRecord(oldAliceRecord), { code: 'WRAPPING_KEY_DESTROYED' });
    // Surviving owner Carol remains readable under the new key version 2.
    const carolLive = kl.exportEncryptedBackupSnapshot().records.find(r => r.ownerDid === 'did:dht:carol')!;
    assert.equal(carolLive.keyVersion, 2);
    assert.equal(kl.attemptDecryptBackupRecord(carolLive).kUser, carolBundle.kUser);

    // Cannot re-store purged grant generation.
    await assert.rejects(() => kl.putBundle(aliceBundle), { code: 'PURGED_GRANT_GENERATION' });
  });

  it('fences replacement VMs until active lease expires (anti-split-brain)', async () => {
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
      leaseDurationMs: 10_000,
      fencingGraceMs: 2_000,
      nowMs: () => clock,
    });
    await kl.putBundle(makeBundle('did:dht:dana'));
    const w1 = await generatePeerKeyPair();
    const w2 = await generatePeerKeyPair();

    const first = await kl.wakeUnwrap({
      ownerDid: 'did:dht:dana',
      wakeReason: 'routine',
      workerEvidence: makeEvidence(w1.publicKeyBase64Url, 'sess-old', 'worker'),
    });

    // Replacement VM cannot unwrap while old VM lease is live (even during fencing grace margin!).
    clock += 11_000;
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:dana',
          wakeReason: 'routine',
          workerEvidence: makeEvidence(w2.publicKeyBase64Url, 'sess-new', 'worker'),
        }),
      { code: 'LEASE_ACTIVE_FENCING' },
    );

    // Old partitioned VM cannot renew past expiry.
    const renew = await kl.renewLease({ ownerDid: 'did:dht:dana', sessionId: 'sess-old', leaseId: first.leaseId });
    assert.equal(renew.ok, false);

    // Once lease + fencing grace expires, replacement VM unwraps cleanly.
    clock += 1_500;
    const second = await kl.wakeUnwrap({
      ownerDid: 'did:dht:dana',
      wakeReason: 'routine',
      workerEvidence: makeEvidence(w2.publicKeyBase64Url, 'sess-new', 'worker'),
    });
    assert.notEqual(second.leaseId, first.leaseId);
  });

  it('performs RAM-to-RAM attested peer handoff across 2 zones with zero downtime failover', async () => {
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
    // Backup rejects direct wake requests while still standby.
    const w = await generatePeerKeyPair();
    await assert.rejects(
      () =>
        zoneB.wakeUnwrap({
          ownerDid: 'did:dht:erin',
          wakeReason: 'routine',
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 'sess-erin', 'worker'),
        }),
      { code: 'NOT_ACTIVE_LEADER' },
    );

    // Zone A dies (host maintenance TERMINATE). Zone B promotes immediately!
    zoneA.zeroize();
    zoneB.promoteToActive();

    // Fresh replacement boots in Zone A and receives live RAM-to-RAM handoff after attestation.
    const replacementKeys = await generatePeerKeyPair();
    // Unverified peer (wrong MR_OWNER) is rejected!
    await assert.rejects(
      () =>
        zoneB.preparePeerHandoff(
          makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-bad', 'key-locker', { mrOwner: 'ff'.repeat(48) }),
        ),
      { code: 'WRONG_MR_OWNER' },
    );
    const packet = await zoneB.preparePeerHandoff(
      makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-ok', 'key-locker'),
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
    const woke = await zoneAReplacement.wakeUnwrap({
      ownerDid: 'did:dht:erin',
      wakeReason: 'routine',
      workerEvidence: makeEvidence(w.publicKeyBase64Url, 'sess-erin-2', 'worker'),
    });
    const opened = await unsealWorkerBundle(woke.sealedBundle, w.privateKey, w.publicKeyBase64Url);
    assert.equal(opened.kUser, bundle.kUser);
  });
});
