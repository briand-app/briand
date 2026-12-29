import { randomBytes } from 'node:crypto';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  sealWorkerCredentials,
} from '../../shared/src/confidential-channel.js';
import { sealPeerHandoffState, unsealPeerHandoffState, type EncryptedPeerHandoffPacket } from './peer-handoff.js';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  assertStaticCredentialBundle,
  type ActiveLease,
  type AttestationEvidence,
  type AttestationVerifier,
  type ChallengePurpose,
  type ConfidentialWakeCredentials,
  type EncryptedBackupSnapshot,
  type KeyLockerPeerState,
  type KeyLockerRole,
  type RevocationChecker,
  type SealedWorkerWakeBundle,
  type StaticCredentialBundle,
  type WakeReason,
  type WrappedBundleRecord,
} from './types.js';
import { WrappingKeyRing } from './wrapping.js';

export interface KeyLockerServiceOptions {
  zone: string;
  role: KeyLockerRole;
  verifier: AttestationVerifier;
  revocationChecker: RevocationChecker;
  leaseDurationMs?: number;
  /** Additional post-expiry fencing margin before a replacement VM may unwrap. */
  fencingGraceMs?: number;
  maxClockSkewSeconds?: number;
  challengeTtlMs?: number;
  nowMs?: () => number;
  /** Optional peer replication callback (active -> backup over attested RAM-to-RAM channel). */
  onReplicate?: (state: KeyLockerPeerState) => Promise<void> | void;
}

const DEFAULT_LEASE_DURATION_MS = 60_000;
const DEFAULT_FENCING_GRACE_MS = 2_000;
const DEFAULT_CHALLENGE_TTL_MS = 60_000;
const MAX_PENDING_CHALLENGES = 4_096;

/**
 * 2-VM Active/Backup Google Cloud Intel TDX Key Locker Service.
 *
 * Security invariants:
 * - Stores ONLY static ~16 KB `{ delegatedDwnSession, K_user }` bundles (never SQLite snapshots/records).
 * - Wrapping keys exist purely in RAM (never written to disk, GCS, or R2).
 * - Rotating wrapping keys destroys retired keys -> cryptographic shredding of purged credentials across old backups.
 * - Live attestation + wake-policy + revocation checks on every wake unwrap.
 * - Lease-expiry anti-split-brain fencing refuses a replacement VM while an active lease is unexpired.
 * - Settings zero-storage opt-out deletes stored bundle and blocks future unattended storage/wakes.
 * - Active + Backup RAM-to-RAM attested peer handoff survives host maintenance `TERMINATE` and upgrades.
 */
export class KeyLockerService {
  readonly zone: string;
  private role: KeyLockerRole;
  private readonly keyRing: WrappingKeyRing;
  private readonly records = new Map<string, WrappedBundleRecord>();
  private readonly zeroStorageOptOuts = new Set<string>();
  private readonly purgedOwners = new Map<string, number>(); // ownerDid -> purgedAtGrantGen
  private readonly leases = new Map<string, ActiveLease>();
  private readonly challenges = new Map<string, { purpose: ChallengePurpose; expiresAtMs: number }>();
  private readonly nowMs: () => number;
  private readonly leaseDurationMs: number;
  private readonly fencingGraceMs: number;
  private readonly challengeTtlMs: number;

  constructor(private readonly options: KeyLockerServiceOptions) {
    this.zone = options.zone;
    this.role = options.role;
    this.keyRing = new WrappingKeyRing();
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.leaseDurationMs = Math.max(500, options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS);
    this.fencingGraceMs = Math.max(0, options.fencingGraceMs ?? DEFAULT_FENCING_GRACE_MS);
    this.challengeTtlMs = Math.max(1_000, options.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS);
  }

  /** Issues a single-use 32-byte freshness challenge bound to wake or peer-handoff attestation. */
  issueChallenge(purpose: ChallengePurpose): { challengeB: string; expiresAtMs: number } {
    this.assertActive();
    const now = this.nowMs();
    for (const [key, entry] of this.challenges) {
      if (now >= entry.expiresAtMs) this.challenges.delete(key);
    }
    if (this.challenges.size >= MAX_PENDING_CHALLENGES) {
      throw new KeyLockerError('Challenge capacity reached.', 'CHALLENGE_CAPACITY_REACHED', 429);
    }
    const challengeB = randomBytes(32).toString('base64url');
    const expiresAtMs = now + this.challengeTtlMs;
    this.challenges.set(challengeB, { purpose, expiresAtMs });
    return { challengeB, expiresAtMs };
  }

  private consumeChallenge(challengeB: string | undefined, expectedPurpose: ChallengePurpose): void {
    if (!challengeB || typeof challengeB !== 'string') {
      throw new KeyLockerError('Fresh Key Locker challenge is required.', 'CHALLENGE_INVALID', 403);
    }
    const entry = this.challenges.get(challengeB);
    this.challenges.delete(challengeB);
    if (!entry || entry.purpose !== expectedPurpose || this.nowMs() >= entry.expiresAtMs) {
      throw new KeyLockerError('Challenge is missing, expired, replayed, or wrong purpose.', 'CHALLENGE_INVALID', 403);
    }
  }

  getRole(): KeyLockerRole {
    return this.role;
  }

  getActiveKeyVersion(): number {
    return this.keyRing.getActiveVersion();
  }

  promoteToActive(): void {
    this.role = 'active';
  }

  hasBundle(ownerDid: string): boolean {
    return this.records.has(ownerDid);
  }

  isZeroStorageOptedOut(ownerDid: string): boolean {
    return this.zeroStorageOptOuts.has(ownerDid);
  }

  getActiveLease(ownerDid: string): ActiveLease | undefined {
    const lease = this.leases.get(ownerDid);
    if (!lease) return undefined;
    if (this.nowMs() >= lease.expiresAtMs + this.fencingGraceMs) {
      this.leases.delete(ownerDid);
      return undefined;
    }
    return { ...lease };
  }

  private assertActive(): void {
    if (this.role !== 'active') {
      throw new KeyLockerError('Backup Key Locker replica rejects mutating/unwrap requests.', 'NOT_ACTIVE_LEADER', 503);
    }
  }

  private async replicate(): Promise<void> {
    if (this.options.onReplicate) {
      await this.options.onReplicate(this.exportPeerState());
    }
  }

  /** Updates the static bundle on wallet connect, grant refresh, or key rotation (never on idle teardown). */
  async putBundle(
    bundle: StaticCredentialBundle,
    options: { interactiveDelegateDid: string },
  ): Promise<{ stored: boolean; reason?: string; keyVersion?: number }> {
    this.assertActive();
    const interactiveDelegateDid =
      typeof options?.interactiveDelegateDid === 'string' ? options.interactiveDelegateDid.trim() : '';
    if (!interactiveDelegateDid.startsWith('did:')) {
      throw new KeyLockerError(
        'interactiveDelegateDid must be provided as a valid DID to enforce dedicated Key Locker delegate separation.',
        'INVALID_REQUEST',
        400,
      );
    }
    const encoded = assertStaticCredentialBundle(bundle, interactiveDelegateDid);
    try {
      if (this.zeroStorageOptOuts.has(bundle.ownerDid)) {
        this.records.delete(bundle.ownerDid);
        await this.replicate();
        return { stored: false, reason: 'zero_storage_opt_out' };
      }
      const purgedGen = this.purgedOwners.get(bundle.ownerDid);
      if (purgedGen !== undefined && bundle.grantGeneration <= purgedGen) {
        throw new KeyLockerError(
          'Cannot re-store a grant generation that was already purged.',
          'PURGED_GRANT_GENERATION',
          403,
        );
      }
      const now = this.nowMs();
      if (bundle.expiresAt <= now) {
        throw new KeyLockerError('Cannot store an already-expired credential bundle.', 'BUNDLE_EXPIRED', 400);
      }
      const wrapped = this.keyRing.wrap(bundle, now, encoded);
      this.records.set(bundle.ownerDid, wrapped);
      await this.replicate();
      return { stored: true, keyVersion: wrapped.keyVersion };
    } finally {
      encoded.fill(0);
    }
  }

  /** Settings toggle: "Never store my permission in the Key Locker — pause overnight routines and offline MCP when closed". */
  async setZeroStorageOptOut(ownerDid: string, optOut: boolean): Promise<{ optOut: boolean; deletedBundle: boolean }> {
    this.assertActive();
    let deletedBundle = false;
    if (optOut) {
      this.zeroStorageOptOuts.add(ownerDid);
      deletedBundle = this.records.delete(ownerDid);
      this.leases.delete(ownerDid);
    } else {
      this.zeroStorageOptOuts.delete(ownerDid);
    }
    await this.replicate();
    return { optOut, deletedBundle };
  }

  /**
   * Unwraps the static ~16 KB bundle into RAM and HPKE-seals `ConfidentialSessionCredentials`
   * strictly to an attested worker VM `PK_W` via `@briand/shared/confidential-channel`.
   * Enforces single-use challenge, live quote verification, wake policy, expiry, revocation,
   * zero-storage opt-out, and anti-split-brain lease-expiry fencing.
   * Seals BEFORE committing the fencing lease so seal failures never leak a lock.
   */
  async wakeUnwrap(input: {
    ownerDid: string;
    wakeReason: WakeReason;
    challengeB: string;
    workerEvidence: AttestationEvidence;
  }): Promise<{
    leaseId: string;
    leaseExpiresAtMs: number;
    sealedBundle: SealedWorkerWakeBundle;
  }> {
    this.assertActive();
    this.consumeChallenge(input.challengeB, 'wake');
    if (input.workerEvidence.challengeB !== input.challengeB) {
      throw new KeyLockerError('Worker evidence challenge mismatch.', 'CHALLENGE_INVALID', 403);
    }
    const now = this.nowMs();
    const verification = await this.options.verifier.verify({
      evidence: input.workerEvidence,
      expectedRole: 'worker',
      expectedChallengeB: input.challengeB,
      referenceTimeSeconds: Math.floor(now / 1000),
      maxClockSkewSeconds: this.options.maxClockSkewSeconds,
    });
    if (!verification.ok || !verification.quoteHash) {
      throw new KeyLockerError(
        verification.reason ?? 'Worker TDX attestation failed.',
        verification.code ?? 'ATTESTATION_FAILED',
        403,
      );
    }
    assertReleaseGovernanceResult(verification, 'worker', Math.floor(now / 1000));
    if (this.zeroStorageOptOuts.has(input.ownerDid)) {
      throw new KeyLockerError('Owner opted out of Key Locker storage.', 'ZERO_STORAGE_OPT_OUT', 403);
    }
    const record = this.records.get(input.ownerDid);
    if (!record) {
      throw new KeyLockerError('No credential bundle stored for owner.', 'BUNDLE_NOT_FOUND', 404);
    }
    if (record.expiresAt <= now) {
      this.records.delete(input.ownerDid);
      throw new KeyLockerError('Stored credential bundle expired.', 'BUNDLE_EXPIRED', 403);
    }
    if (!record.permittedWakeReasons.includes(input.wakeReason)) {
      throw new KeyLockerError(`Wake reason "${input.wakeReason}" is not permitted.`, 'WAKE_REASON_DENIED', 403);
    }

    // Live DWN revocation check (fails closed if unreachable).
    const rev = await this.options.revocationChecker.check(input.ownerDid, record.grantGeneration);
    if (rev.revoked || rev.reason === 'unreachable') {
      throw new KeyLockerError(
        rev.reason === 'unreachable'
          ? 'Unable to verify delegation status against DWN.'
          : 'Delegated wallet permission was revoked.',
        rev.reason === 'unreachable' ? 'DWN_UNAVAILABLE' : 'DELEGATION_REVOKED',
        rev.reason === 'unreachable' ? 503 : 403,
      );
    }

    // Lease-expiry anti-split-brain fencing: refuse replacement VM while old VM's lease is unexpired.
    const activeLease = this.getActiveLease(input.ownerDid);
    if (activeLease && activeLease.sessionId !== input.workerEvidence.sessionId) {
      throw new KeyLockerError(
        'Another worker VM currently holds an unexpired lease; waiting for lease expiry fencing.',
        'LEASE_ACTIVE_FENCING',
        409,
      );
    }

    const bundle = this.keyRing.unwrap(record);
    if (!verification.verifiedPkB) {
      throw new KeyLockerError(
        'Attestation verifier did not return a verified Key Locker public key (verifiedPkB).',
        'ATTESTATION_FAILED',
        403,
      );
    }
    const leaseId = `lease-${randomBytes(12).toString('hex')}`;
    const leaseExpiresAtMs = now + this.leaseDurationMs;
    const pkB = verification.verifiedPkB;
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: input.workerEvidence.sessionId,
      quoteHash: verification.quoteHash,
      challengeB: input.challengeB,
      pkB,
      pkW: input.workerEvidence.pkW,
      role: 'key-locker',
      peerRole: 'worker',
    };
    const credentials: ConfidentialWakeCredentials = {
      ownerDid: bundle.ownerDid,
      grantGeneration: bundle.grantGeneration,
      allowedProtocols: bundle.allowedProtocols,
      delegatedDwnSession: bundle.delegatedDwnSession,
      kUser: bundle.kUser,
      keyId: bundle.keyId,
      peerTimeSeconds: Math.floor(now / 1000),
      wake: {
        reason: input.wakeReason,
        leaseId,
        leaseExpiresAtMs,
        keyLockerEpoch: record.keyVersion,
      },
    };
    // Seal BEFORE recording the fencing lease so any seal error never leaks a lock.
    const sealedBundle = await sealWorkerCredentials(binding, input.workerEvidence.pkW, credentials);
    this.leases.set(input.ownerDid, {
      ownerDid: input.ownerDid,
      sessionId: input.workerEvidence.sessionId,
      leaseId,
      wakeReason: input.wakeReason,
      issuedAtMs: now,
      expiresAtMs: leaseExpiresAtMs,
    });
    await this.replicate();
    return { leaseId, leaseExpiresAtMs, sealedBundle };
  }

  async renewLease(input: {
    ownerDid: string;
    sessionId: string;
    leaseId: string;
  }): Promise<{ ok: boolean; leaseExpiresAtMs?: number; reason?: string }> {
    this.assertActive();
    const now = this.nowMs();
    const lease = this.leases.get(input.ownerDid);
    if (!lease || lease.sessionId !== input.sessionId || lease.leaseId !== input.leaseId) {
      return { ok: false, reason: 'lease_not_found' };
    }
    if (now >= lease.expiresAtMs) {
      this.leases.delete(input.ownerDid);
      return { ok: false, reason: 'lease_expired' };
    }
    if (this.zeroStorageOptOuts.has(input.ownerDid)) {
      this.leases.delete(input.ownerDid);
      return { ok: false, reason: 'bundle_removed' };
    }
    const record = this.records.get(input.ownerDid);
    if (!record) {
      this.leases.delete(input.ownerDid);
      return { ok: false, reason: 'bundle_removed' };
    }
    if (record.expiresAt <= now) {
      this.records.delete(input.ownerDid);
      this.leases.delete(input.ownerDid);
      await this.replicate();
      return { ok: false, reason: 'bundle_expired' };
    }
    const rev = await this.options.revocationChecker.check(input.ownerDid, record.grantGeneration);
    if (rev.revoked || rev.reason === 'unreachable') {
      if (rev.revoked) {
        this.leases.delete(input.ownerDid);
        await this.replicate();
        return { ok: false, reason: 'delegation_revoked' };
      }
      return { ok: false, reason: 'dwn_unavailable' };
    }
    lease.expiresAtMs = now + this.leaseDurationMs;
    await this.replicate();
    return { ok: true, leaseExpiresAtMs: lease.expiresAtMs };
  }

  async releaseLease(input: { ownerDid: string; sessionId: string; leaseId: string }): Promise<{ ok: boolean }> {
    this.assertActive();
    const lease = this.leases.get(input.ownerDid);
    if (lease && lease.sessionId === input.sessionId && lease.leaseId === input.leaseId) {
      this.leases.delete(input.ownerDid);
      await this.replicate();
      return { ok: true };
    }
    return { ok: false };
  }

  /**
   * Deletes the owner's wrapped bundle, clears active leases, records revocation generation,
   * and optionally rotates the wrapping key immediately for true cryptographic shredding.
   */
  async purgeOwner(
    ownerDid: string,
    options: { shredNow?: boolean; grantGeneration?: number } = {},
  ): Promise<{ purged: boolean; newKeyVersion?: number; destroyedVersions?: number[] }> {
    this.assertActive();
    const existing = this.records.get(ownerDid);
    const minGen = Math.max(
      this.purgedOwners.get(ownerDid) ?? 0,
      existing?.grantGeneration ?? 0,
      options.grantGeneration ?? 0,
    );
    this.purgedOwners.set(ownerDid, minGen);
    const purged = this.records.delete(ownerDid);
    this.leases.delete(ownerDid);

    let rotated: { newVersion: number; destroyedVersions: number[] } | undefined;
    if (options.shredNow !== false) {
      const res = this.rotateWrappingKeyInternal();
      rotated = { newVersion: res.newVersion, destroyedVersions: res.destroyedVersions };
    }
    await this.replicate();
    return {
      purged,
      ...(rotated ? { newKeyVersion: rotated.newVersion, destroyedVersions: rotated.destroyedVersions } : {}),
    };
  }

  private rotateWrappingKeyInternal() {
    const res = this.keyRing.rotateAndShred(this.records.values(), this.nowMs());
    this.records.clear();
    for (const rec of res.rewrapped) {
      this.records.set(rec.ownerDid, rec);
    }
    return res;
  }

  async rotateWrappingKey(): Promise<{ newVersion: number; destroyedVersions: number[] }> {
    this.assertActive();
    const res = this.rotateWrappingKeyInternal();
    await this.replicate();
    return { newVersion: res.newVersion, destroyedVersions: res.destroyedVersions };
  }

  /** Ciphertext-only backup export (contains ZERO wrapping keys). */
  exportEncryptedBackupSnapshot(): EncryptedBackupSnapshot {
    return {
      snapshotVersion: 1,
      createdAtMs: this.nowMs(),
      activeKeyVersion: this.keyRing.getActiveVersion(),
      records: [...this.records.values()].map(rec => ({ ...rec })),
    };
  }

  /** Attempts to decrypt a ciphertext backup record using ONLY currently live wrapping keys. */
  attemptDecryptBackupRecord(record: WrappedBundleRecord): StaticCredentialBundle {
    return this.keyRing.unwrap(record);
  }

  exportPeerState(): KeyLockerPeerState {
    return {
      activeKeyVersion: this.keyRing.getActiveVersion(),
      wrappingKeys: this.keyRing.exportKeysForPeerHandoff(),
      records: [...this.records.values()].map(r => ({ ...r })),
      zeroStorageOptOuts: [...this.zeroStorageOptOuts],
      purgedOwners: Object.fromEntries(this.purgedOwners.entries()),
      leases: [...this.leases.values()].map(l => ({ ...l })),
    };
  }

  importPeerState(state: KeyLockerPeerState): void {
    this.keyRing.importKeysFromPeerHandoff(state.activeKeyVersion, state.wrappingKeys);
    this.records.clear();
    for (const r of state.records) this.records.set(r.ownerDid, { ...r });
    this.zeroStorageOptOuts.clear();
    for (const o of state.zeroStorageOptOuts) this.zeroStorageOptOuts.add(o);
    this.purgedOwners.clear();
    for (const [owner, gen] of Object.entries(state.purgedOwners)) this.purgedOwners.set(owner, gen);
    this.leases.clear();
    for (const l of state.leases) this.leases.set(l.ownerDid, { ...l });
  }

  /** RAM-to-RAM attested peer handoff to bring a fresh replacement VM online with zero downtime. */
  async preparePeerHandoff(
    replacementEvidence: AttestationEvidence,
    challengeB: string,
  ): Promise<EncryptedPeerHandoffPacket> {
    this.assertActive();
    this.consumeChallenge(challengeB, 'peer_handoff');
    return sealPeerHandoffState({
      state: this.exportPeerState(),
      recipientEvidence: replacementEvidence,
      expectedChallengeB: challengeB,
      verifier: this.options.verifier,
      referenceTimeSeconds: Math.floor(this.nowMs() / 1000),
      maxClockSkewSeconds: this.options.maxClockSkewSeconds,
    });
  }

  async acceptPeerHandoff(input: {
    packet: EncryptedPeerHandoffPacket;
    recipientPrivateKey: CryptoKey;
    recipientPublicKeyBase64Url: string;
  }): Promise<void> {
    const state = await unsealPeerHandoffState(input);
    this.importPeerState(state);
  }

  zeroize(): void {
    this.keyRing.zeroize();
    this.records.clear();
    this.leases.clear();
    this.challenges.clear();
  }
}
