import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  type SealedWorkerCredentialsEnvelope,
  sealWorkerCredentials,
  unsealWorkerCredentials,
} from '../../shared/src/confidential-channel.js';
import {
  sealPeerHandoffState,
  unsealPeerHandoffState,
  type EncryptedPeerHandoffPacket,
  type PeerHandoffSenderAuth,
} from './peer-handoff.js';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  assertStaticCredentialBundle,
  deriveConfidentialWorkspaceId,
  type ActiveLease,
  type AttestationEvidence,
  type AttestationVerifier,
  type BrowserKeyLockerAction,
  type ChallengePurpose,
  type ConfidentialWakeCredentials,
  type EncryptedBackupSnapshot,
  type KeyLockerOwnerStatus,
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
  /** Optional synchronous commit hook (e.g. linearize `minSafeRevision` on Referee) invoked before applying draft state to live RAM. */
  onCommit?: (nextRevision: number) => Promise<void> | void;
  /** Optional best-effort post-commit hook (e.g. notify backup to pull `stateRevision`) invoked OUTSIDE `withStateMutationLock` after live RAM is updated. */
  onAfterCommit?: (stateRevision: number) => Promise<void> | void;
}

interface MutableStateDraft {
  readonly records: Map<string, WrappedBundleRecord>;
  readonly zeroStorageOptOuts: Set<string>;
  readonly purgedOwners: Map<string, number>;
  readonly leases: Map<string, ActiveLease>;
  wrap(bundle: StaticCredentialBundle, nowMs: number, preValidatedPlaintext?: Uint8Array): WrappedBundleRecord;
  retireOwnerBundle(ownerDid: string, minGeneration?: number): boolean;
  rotateAndShred(nowMs: number): { newVersion: number; destroyedVersions: number[] };
  getRotatedKeyRing(): WrappingKeyRing | undefined;
  zeroize(): void;
}

function assertValidDid(value: unknown, message: string): asserts value is string {
  if (typeof value !== 'string' || !value.startsWith('did:')) {
    throw new KeyLockerError(message, 'INVALID_REQUEST', 400);
  }
}

function cloneWrappedRecord(rec: WrappedBundleRecord): WrappedBundleRecord {
  return {
    ...rec,
    permittedWakeReasons: [...rec.permittedWakeReasons],
    ...(rec.grantRecordIds ? { grantRecordIds: [...rec.grantRecordIds] } : {}),
    ...(rec.dwnEndpoints ? { dwnEndpoints: [...rec.dwnEndpoints] } : {}),
  };
}

const DEFAULT_LEASE_DURATION_MS = 60_000;
const DEFAULT_FENCING_GRACE_MS = 2_000;
const DEFAULT_CHALLENGE_TTL_MS = 60_000;
const MAX_PENDING_CHALLENGES = 4_096;
/** Per-term revision stride so revisions issued by a newer Referee leader term always sort strictly higher. */
const LEADER_TERM_REVISION_STRIDE = 2 ** 30;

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
  private clusterEpoch = 0;
  private stateRevision = 0;
  /** Monotonic generation incremented on demotion, peer import, or epoch reset so stale in-flight commits never mutate RAM. */
  private stateGeneration = 0;
  private draining = false;
  private globalWakeFenceUntilMs = 0;
  private activeFenceGuard?: () => boolean;
  private readonly keyRing: WrappingKeyRing;
  private records = new Map<string, WrappedBundleRecord>();
  private readonly workspaceToOwner = new Map<string, string>();
  private zeroStorageOptOuts = new Set<string>();
  private purgedOwners = new Map<string, number>(); // ownerDid -> purgedAtGrantGen
  private leases = new Map<string, ActiveLease>();
  private readonly challenges = new Map<string, { purpose: ChallengePurpose; expiresAtMs: number }>();
  private readonly peerChallenges = new Map<string, { purpose: ChallengePurpose; expiresAtMs: number }>();
  private stateMutationChain: Promise<void> = Promise.resolve();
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

  /** Serializes all state transitions into a single linearizable commit sequence (no concurrent key/record races). */
  private async withStateMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.stateMutationChain;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    this.stateMutationChain = prev.catch(() => {}).then(() => gate);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Waits for any currently queued state mutation to settle (used before planned shutdown drain). */
  async waitForPendingMutations(): Promise<void> {
    await this.stateMutationChain.catch(() => {});
  }

  /** Issues a single-use 32-byte freshness challenge bound to wake, worker-auth, or peer-handoff attestation. */
  issueChallenge(purpose: ChallengePurpose): { challengeB: string; expiresAtMs: number } {
    const isPeer = purpose === 'peer_handoff';
    if (isPeer) {
      this.assertActive();
    } else {
      this.assertControlPlaneWritable();
    }
    const store = isPeer ? this.peerChallenges : this.challenges;
    const cap = isPeer ? 128 : MAX_PENDING_CHALLENGES;
    const now = this.nowMs();
    for (const [key, entry] of store) {
      if (now >= entry.expiresAtMs) store.delete(key);
    }
    if (store.size >= cap) {
      throw new KeyLockerError(
        isPeer ? 'Peer challenge capacity reached.' : 'Challenge capacity reached.',
        'CHALLENGE_CAPACITY_REACHED',
        429,
      );
    }
    const challengeB = randomBytes(32).toString('base64url');
    const expiresAtMs = now + this.challengeTtlMs;
    store.set(challengeB, { purpose, expiresAtMs });
    return { challengeB, expiresAtMs };
  }

  /** Consumes a single-use challenge issued by `issueChallenge` (fails closed on missing/expired/wrong purpose). */
  consumeChallenge(challengeB: string | undefined, expectedPurpose: ChallengePurpose): void {
    if (!challengeB || typeof challengeB !== 'string') {
      throw new KeyLockerError('Fresh Key Locker challenge is required.', 'CHALLENGE_INVALID', 403);
    }
    const store = expectedPurpose === 'peer_handoff' ? this.peerChallenges : this.challenges;
    const entry = store.get(challengeB);
    store.delete(challengeB);
    if (!entry || entry.purpose !== expectedPurpose || this.nowMs() >= entry.expiresAtMs) {
      throw new KeyLockerError('Challenge is missing, expired, replayed, or wrong purpose.', 'CHALLENGE_INVALID', 403);
    }
  }

  private rememberOwnerWorkspace(ownerDid: string): void {
    if (typeof ownerDid === 'string' && ownerDid.startsWith('did:')) {
      this.workspaceToOwner.set(deriveConfidentialWorkspaceId(ownerDid), ownerDid);
    }
  }

  /** Resolves an owner DID from `{ ownerDid, workspaceId }`, rejecting mismatched pairs. */
  resolveOwnerDid(input: { ownerDid?: string; workspaceId?: string }): string | undefined {
    const ownerDid = typeof input.ownerDid === 'string' && input.ownerDid.trim() ? input.ownerDid.trim() : undefined;
    const workspaceId =
      typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : undefined;
    if (ownerDid && workspaceId) {
      if (deriveConfidentialWorkspaceId(ownerDid) !== workspaceId) {
        throw new KeyLockerError('ownerDid does not match workspaceId.', 'INVALID_REQUEST', 400);
      }
      return ownerDid;
    }
    if (ownerDid) return ownerDid;
    if (workspaceId) return this.workspaceToOwner.get(workspaceId);
    return undefined;
  }

  /** Non-secret enrollment metadata for Settings UI / status queries. */
  getOwnerStatus(input: { ownerDid?: string; workspaceId?: string }): KeyLockerOwnerStatus {
    const ownerDid = this.resolveOwnerDid(input);
    if (!ownerDid) {
      return { enrolled: false, zeroStorageOptOut: false, nextGrantGeneration: 1 };
    }
    const zeroStorageOptOut = this.zeroStorageOptOuts.has(ownerDid);
    const record = this.records.get(ownerDid);
    const purgedGen = this.purgedOwners.get(ownerDid) ?? 0;
    const now = this.nowMs();
    const activeLease = this.getActiveLease(ownerDid);
    const isLiveRecord = Boolean(record && record.expiresAt > now && !zeroStorageOptOut);
    const nextGrantGeneration = Math.max(record?.grantGeneration ?? 0, purgedGen) + 1;
    return {
      enrolled: isLiveRecord,
      zeroStorageOptOut,
      nextGrantGeneration,
      ...(isLiveRecord && record
        ? {
            keyVersion: record.keyVersion,
            grantGeneration: record.grantGeneration,
            expiresAt: record.expiresAt,
            permittedWakeReasons: [...record.permittedWakeReasons],
            updatedAt: record.updatedAt,
          }
        : {}),
      ...(activeLease
        ? {
            activeLease: {
              leaseId: activeLease.leaseId,
              wakeReason: activeLease.wakeReason,
              expiresAtMs: activeLease.expiresAtMs,
            },
          }
        : {}),
    };
  }

  /** Verifies an ephemeral per-lease bearer token in constant time. */
  verifyLeaseToken(input: {
    ownerDid?: string;
    workspaceId?: string;
    sessionId: string;
    leaseId: string;
    leaseToken: string;
  }): { ok: true; ownerDid: string } | { ok: false } {
    let ownerDid: string | undefined;
    try {
      ownerDid = this.resolveOwnerDid(input);
    } catch {
      return { ok: false };
    }
    if (!ownerDid || !input.leaseToken) return { ok: false };
    const lease = this.leases.get(ownerDid);
    if (!lease?.leaseToken || lease.sessionId !== input.sessionId || lease.leaseId !== input.leaseId) {
      return { ok: false };
    }
    const provided = Buffer.from(input.leaseToken, 'utf8');
    const expected = Buffer.from(lease.leaseToken, 'utf8');
    if (provided.byteLength !== expected.byteLength || provided.byteLength === 0) {
      return { ok: false };
    }
    if (!timingSafeEqual(provided, expected)) return { ok: false };
    return { ok: true, ownerDid };
  }

  getRole(): KeyLockerRole {
    return this.role;
  }

  getClusterEpoch(): number {
    return this.clusterEpoch;
  }

  setClusterEpoch(epoch: number): void {
    if (Number.isSafeInteger(epoch) && epoch >= 0) {
      this.clusterEpoch = epoch;
    }
  }

  /**
   * Advances `stateRevision` to a term-scoped floor (`term * 2^30`) on leadership acquisition so
   * mutations from a newer Referee leader term always sort strictly after any from a prior term.
   */
  startLeaderTerm(term: number): void {
    if (!Number.isSafeInteger(term) || term <= 0) return;
    const floor = term * LEADER_TERM_REVISION_STRIDE;
    if (!Number.isSafeInteger(floor)) {
      throw new KeyLockerError('Referee leadership term exceeded safe revision range.', 'INTERNAL_ERROR', 500);
    }
    this.stateRevision = Math.max(this.stateRevision, floor);
  }

  /**
   * Registers an inline monotonic lease-fencing guard checked on every `/healthz` and active
   * operation so an expired leader steps down immediately even if a JS timer was delayed.
   */
  setActiveFenceGuard(guard?: () => boolean): void {
    this.activeFenceGuard = guard;
  }

  /** Returns true iff this node is active AND its local exclusive lease fence has not expired. */
  isServingActive(): boolean {
    if (this.role !== 'active') return false;
    if (this.activeFenceGuard && !this.activeFenceGuard()) {
      if (this.role === 'active') this.demoteToBackup();
      return false;
    }
    return true;
  }

  /** True iff this node is active, within its lease fence, and not draining for planned shutdown. */
  isAcceptingControlRequests(): boolean {
    return this.isServingActive() && !this.draining;
  }

  isDraining(): boolean {
    return this.draining;
  }

  /** Rejects new/resuming control-plane writes while keeping peer handoff open during planned shutdown drain. */
  beginDrain(): void {
    this.draining = true;
  }

  getActiveKeyVersion(): number {
    return this.keyRing.getActiveVersion();
  }

  getStateRevision(): number {
    return this.stateRevision;
  }

  promoteToActive(): void {
    this.draining = false;
    this.role = 'active';
  }

  demoteToBackup(): void {
    this.draining = false;
    this.role = 'backup';
    this.stateGeneration += 1;
  }

  /**
   * Cryptographically wipes all stale RAM bundles, keys, and metadata to start a clean new cluster
   * epoch (used when a surviving backup is behind Referee `minSafeRevision` and must never promote
   * potentially resurrected purged state). When `fenceWakes` is true, holds a conservative global
   * wake fence covering one full lease duration + grace so no replacement worker can overlap with
   * a lease extended by the dead partitioned leader.
   */
  resetStateForNewEpoch(newClusterEpoch: number, options?: { fenceWakes?: boolean }): void {
    this.records.clear();
    this.workspaceToOwner.clear();
    this.zeroStorageOptOuts.clear();
    this.purgedOwners.clear();
    this.leases.clear();
    this.challenges.clear();
    this.peerChallenges.clear();
    // Rotates to a fresh RAM wrapping key and zeroes all previous wrapping key bytes.
    this.keyRing.rotateAndShred([], this.nowMs());
    this.clusterEpoch = Math.max(0, Math.floor(newClusterEpoch));
    this.stateRevision = 0;
    this.stateGeneration += 1;
    if (options?.fenceWakes) {
      this.globalWakeFenceUntilMs = Math.max(
        this.globalWakeFenceUntilMs,
        this.nowMs() + this.leaseDurationMs + this.fencingGraceMs,
      );
    }
  }

  hasBundle(ownerDid: string): boolean {
    return this.records.has(ownerDid);
  }

  getActiveLease(ownerDid: string): ActiveLease | undefined {
    const lease = this.leases.get(ownerDid);
    if (!lease) return undefined;
    if (this.nowMs() >= lease.expiresAtMs + this.fencingGraceMs) {
      return undefined;
    }
    return { ...lease };
  }

  private assertActive(): void {
    if (!this.isServingActive()) {
      throw new KeyLockerError('Backup Key Locker replica rejects mutating/unwrap requests.', 'NOT_ACTIVE_LEADER', 503);
    }
  }

  private assertControlPlaneWritable(): void {
    if (!this.isAcceptingControlRequests()) {
      throw new KeyLockerError(
        this.draining
          ? 'Key Locker is draining for planned shutdown.'
          : 'Backup Key Locker replica rejects mutating/unwrap requests.',
        'NOT_ACTIVE_LEADER',
        503,
      );
    }
  }

  private assertActiveAtGeneration(expectedGeneration: number): void {
    this.assertControlPlaneWritable();
    if (this.stateGeneration !== expectedGeneration) {
      throw new KeyLockerError(
        'Key Locker leadership or state generation changed while request was in flight.',
        'NOT_ACTIVE_LEADER',
        503,
      );
    }
  }

  private createMutableStateDraft(): MutableStateDraft {
    const now = this.nowMs();
    const records = new Map<string, WrappedBundleRecord>();
    for (const [owner, rec] of this.records) {
      records.set(owner, cloneWrappedRecord(rec));
    }
    const zeroStorageOptOuts = new Set(this.zeroStorageOptOuts);
    const purgedOwners = new Map(this.purgedOwners);
    const leases = new Map<string, ActiveLease>();
    for (const [owner, lease] of this.leases) {
      if (now < lease.expiresAtMs + this.fencingGraceMs) {
        leases.set(owner, { ...lease });
      }
    }
    let rotatedKeyRing: WrappingKeyRing | undefined;
    const baseKeyRing = this.keyRing;

    return {
      records,
      zeroStorageOptOuts,
      purgedOwners,
      leases,
      wrap: (bundle, wrapNowMs, preValidatedPlaintext) =>
        (rotatedKeyRing ?? baseKeyRing).wrap(bundle, wrapNowMs, preValidatedPlaintext),
      retireOwnerBundle: (ownerDid, minGeneration) => {
        const existing = records.get(ownerDid);
        const prevMin = purgedOwners.get(ownerDid) ?? 0;
        const nextMin = Math.max(prevMin, existing?.grantGeneration ?? 0, minGeneration ?? 0);
        if (nextMin > 0) {
          purgedOwners.set(ownerDid, nextMin);
        }
        return records.delete(ownerDid);
      },
      rotateAndShred: rotateNowMs => {
        const tmpRing = (rotatedKeyRing ?? baseKeyRing).clone();
        try {
          const res = tmpRing.rotateAndShred(records.values(), rotateNowMs);
          records.clear();
          for (const rec of res.rewrapped) {
            records.set(rec.ownerDid, rec);
          }
          rotatedKeyRing?.zeroize();
          rotatedKeyRing = tmpRing;
          return { newVersion: res.newVersion, destroyedVersions: res.destroyedVersions };
        } catch (err) {
          tmpRing.zeroize();
          throw err;
        }
      },
      getRotatedKeyRing: () => rotatedKeyRing,
      zeroize: () => {
        rotatedKeyRing?.zeroize();
        rotatedKeyRing = undefined;
      },
    };
  }

  private rebuildWorkspaceIndex(): void {
    this.workspaceToOwner.clear();
    for (const ownerDid of this.records.keys()) this.rememberOwnerWorkspace(ownerDid);
    for (const ownerDid of this.zeroStorageOptOuts) this.rememberOwnerWorkspace(ownerDid);
    for (const ownerDid of this.purgedOwners.keys()) this.rememberOwnerWorkspace(ownerDid);
    for (const ownerDid of this.leases.keys()) this.rememberOwnerWorkspace(ownerDid);
  }

  private async retireOwnerIf(
    ownerDid: string,
    expectedGeneration: number,
    predicate: (record: WrappedBundleRecord) => boolean,
  ): Promise<void> {
    await this.commitStateTransition(
      draft => {
        const live = draft.records.get(ownerDid);
        if (live && predicate(live)) {
          draft.retireOwnerBundle(ownerDid, live.grantGeneration);
          return { commit: true, result: undefined };
        }
        return { commit: false, result: undefined };
      },
      { expectedGeneration },
    );
  }

  private liveStateView() {
    return {
      records: this.records,
      zeroStorageOptOuts: this.zeroStorageOptOuts,
      leases: this.leases,
    };
  }

  private evaluateWakeEligibility(
    view: {
      records: ReadonlyMap<string, WrappedBundleRecord>;
      zeroStorageOptOuts: ReadonlySet<string>;
      leases: ReadonlyMap<string, ActiveLease>;
    },
    input: {
      ownerDid: string;
      wakeReason: WakeReason;
      sessionId: string;
      now: number;
      expectedGrantGen?: number;
    },
  ):
    | { ok: true; record: WrappedBundleRecord }
    | { ok: false; expiredRecord?: WrappedBundleRecord; error: KeyLockerError } {
    if (view.zeroStorageOptOuts.has(input.ownerDid)) {
      return {
        ok: false,
        error: new KeyLockerError('Owner opted out of Key Locker storage.', 'ZERO_STORAGE_OPT_OUT', 403),
      };
    }
    const record = view.records.get(input.ownerDid);
    if (!record) {
      return {
        ok: false,
        error: new KeyLockerError('No credential bundle stored for owner.', 'BUNDLE_NOT_FOUND', 404),
      };
    }
    if (record.expiresAt <= input.now) {
      return {
        ok: false,
        expiredRecord: record,
        error: new KeyLockerError('Stored credential bundle expired.', 'BUNDLE_EXPIRED', 403),
      };
    }
    if (input.expectedGrantGen !== undefined && record.grantGeneration !== input.expectedGrantGen) {
      return {
        ok: false,
        error: new KeyLockerError(
          'Stored credential bundle generation changed during revocation verification.',
          'STALE_GRANT_GENERATION',
          409,
        ),
      };
    }
    if (!record.permittedWakeReasons.includes(input.wakeReason)) {
      return {
        ok: false,
        error: new KeyLockerError(`Wake reason "${input.wakeReason}" is not permitted.`, 'WAKE_REASON_DENIED', 403),
      };
    }
    if (input.now < this.globalWakeFenceUntilMs) {
      return {
        ok: false,
        error: new KeyLockerError(
          'Key Locker recently recovered into a fresh epoch; waiting for prior worker leases to expire.',
          'LEASE_ACTIVE_FENCING',
          409,
        ),
      };
    }
    const activeLease = view.leases.get(input.ownerDid);
    if (
      activeLease &&
      input.now < activeLease.expiresAtMs + this.fencingGraceMs &&
      activeLease.sessionId !== input.sessionId
    ) {
      return {
        ok: false,
        error: new KeyLockerError(
          'Another worker VM currently holds an unexpired lease; waiting for lease expiry fencing.',
          'LEASE_ACTIVE_FENCING',
          409,
        ),
      };
    }
    return { ok: true, record };
  }

  private evaluateLeaseRenewEligibility(
    view: {
      records: ReadonlyMap<string, WrappedBundleRecord>;
      zeroStorageOptOuts: ReadonlySet<string>;
      leases: ReadonlyMap<string, ActiveLease>;
    },
    input: { ownerDid: string; sessionId: string; leaseId: string; now: number },
  ):
    | { ok: true; lease: ActiveLease; record: WrappedBundleRecord }
    | { ok: false; expiredRecord?: WrappedBundleRecord; reason: string } {
    const lease = view.leases.get(input.ownerDid);
    if (!lease || lease.sessionId !== input.sessionId || lease.leaseId !== input.leaseId) {
      return { ok: false, reason: 'lease_not_found' };
    }
    if (input.now >= lease.expiresAtMs) {
      return { ok: false, reason: 'lease_expired' };
    }
    if (view.zeroStorageOptOuts.has(input.ownerDid)) {
      return { ok: false, reason: 'bundle_removed' };
    }
    const record = view.records.get(input.ownerDid);
    if (!record) {
      return { ok: false, reason: 'bundle_removed' };
    }
    if (record.expiresAt <= input.now) {
      return { ok: false, expiredRecord: record, reason: 'bundle_expired' };
    }
    if (record.grantGeneration !== lease.grantGeneration) {
      // Keep the existing lease expiry fence active so a replacement wake waits for the old worker to drain.
      return { ok: false, reason: 'grant_superseded' };
    }
    return { ok: true, lease, record };
  }

  /**
   * Rollback-free, Referee-first state transition with post-commit backup sync:
   * 1. Runs under a single global serialization lock (`withStateMutationLock`) so concurrent key
   *    rotations, refreshes, and lease renewals can never interleave or corrupt RAM.
   * 2. Computes mutations on an isolated draft WITHOUT mutating live RAM or serializing keys to base64url.
   * 3. Calls `onCommit(nextRev)` (Referee commit), re-checks `stateGeneration === startGen && isServingActive()`,
   *    adopts any rotated key ring and swaps live RAM state directly, and releases the lock.
   * 4. OUTSIDE `withStateMutationLock`, runs best-effort `onAfterCommit(stateRevision)` so a slow or
   *    hung backup peer never blocks unrelated owners or fails an already-committed write.
   */
  private async commitStateTransition<T>(
    build: (draft: MutableStateDraft) => Promise<{ commit: boolean; result: T }> | { commit: boolean; result: T },
    options?: { expectedGeneration?: number; onApplied?: () => void },
  ): Promise<T> {
    const outcome = await this.withStateMutationLock(async () => {
      if (options?.expectedGeneration !== undefined) {
        this.assertActiveAtGeneration(options.expectedGeneration);
      } else {
        this.assertControlPlaneWritable();
      }
      const startGen = this.stateGeneration;
      const nextRev = this.stateRevision + 1;
      const draft = this.createMutableStateDraft();
      try {
        const built = await build(draft);
        if (!built.commit) {
          options?.onApplied?.();
          return { committed: false as const, result: built.result };
        }
        if (this.stateGeneration !== startGen || !this.isAcceptingControlRequests()) {
          throw new KeyLockerError(
            'Key Locker stepped down or started draining before commit.',
            'NOT_ACTIVE_LEADER',
            503,
          );
        }
        if (this.options.onCommit) {
          await this.options.onCommit(nextRev);
        }
        if (this.stateGeneration !== startGen || !this.isServingActive()) {
          throw new KeyLockerError(
            'Key Locker stepped down or state changed before commit completed.',
            'NOT_ACTIVE_LEADER',
            503,
          );
        }
        const rotatedKeyRing = draft.getRotatedKeyRing();
        if (rotatedKeyRing) {
          this.keyRing.adopt(rotatedKeyRing);
        }
        this.records = draft.records;
        this.zeroStorageOptOuts = draft.zeroStorageOptOuts;
        this.purgedOwners = draft.purgedOwners;
        this.leases = draft.leases;
        this.rebuildWorkspaceIndex();
        this.stateRevision = nextRev;
        options?.onApplied?.();
        return { committed: true as const, stateRevision: nextRev, result: built.result };
      } finally {
        draft.zeroize();
      }
    });
    if (outcome.committed && this.options.onAfterCommit) {
      try {
        await this.options.onAfterCommit(outcome.stateRevision);
      } catch {
        // Best-effort post-commit sync: never fail an already-committed write.
      }
    }
    return outcome.result;
  }

  private async commitWithOwnerStatus<T extends Record<string, unknown>>(
    ownerDid: string,
    build: (draft: MutableStateDraft) => Promise<{ commit: boolean; result: T }> | { commit: boolean; result: T },
  ): Promise<T & { status: KeyLockerOwnerStatus }> {
    let status!: KeyLockerOwnerStatus;
    const result = await this.commitStateTransition(build, {
      onApplied: () => {
        status = this.getOwnerStatus({ ownerDid });
      },
    });
    return { ...result, status };
  }

  /** Updates the static bundle on wallet connect, grant refresh, or key rotation (never on idle teardown). */
  async putBundle(
    bundle: StaticCredentialBundle,
    options: { interactiveDelegateDid: string },
  ): Promise<{ stored: boolean; reason?: string; keyVersion?: number }> {
    const { status: _status, ...result } = await this.putBundleWithStatus(bundle, options);
    return result;
  }

  private async putBundleWithStatus(
    bundle: StaticCredentialBundle,
    options: { interactiveDelegateDid: string },
  ): Promise<{ stored: boolean; reason?: string; keyVersion?: number; status: KeyLockerOwnerStatus }> {
    this.assertControlPlaneWritable();
    const interactiveDelegateDid =
      typeof options?.interactiveDelegateDid === 'string' ? options.interactiveDelegateDid.trim() : '';
    assertValidDid(
      interactiveDelegateDid,
      'interactiveDelegateDid must be provided as a valid DID to enforce dedicated Key Locker delegate separation.',
    );
    const encoded = assertStaticCredentialBundle(bundle, interactiveDelegateDid);
    try {
      return await this.commitWithOwnerStatus<{ stored: boolean; reason?: string; keyVersion?: number }>(
        bundle.ownerDid,
        draft => {
          if (draft.zeroStorageOptOuts.has(bundle.ownerDid)) {
            const hadRecord = draft.records.delete(bundle.ownerDid);
            return { commit: hadRecord, result: { stored: false, reason: 'zero_storage_opt_out' } };
          }
          const purgedGen = draft.purgedOwners.get(bundle.ownerDid);
          if (purgedGen !== undefined && bundle.grantGeneration <= purgedGen) {
            throw new KeyLockerError(
              'Cannot re-store a grant generation that was already purged.',
              'PURGED_GRANT_GENERATION',
              403,
            );
          }
          const existing = draft.records.get(bundle.ownerDid);
          if (existing && bundle.grantGeneration <= existing.grantGeneration) {
            throw new KeyLockerError(
              'Grant generation must strictly advance past the currently stored enrollment.',
              'STALE_GRANT_GENERATION',
              409,
            );
          }
          const now = this.nowMs();
          if (bundle.expiresAt <= now) {
            throw new KeyLockerError('Cannot store an already-expired credential bundle.', 'BUNDLE_EXPIRED', 400);
          }
          const wrapped = draft.wrap(bundle, now, encoded);
          draft.records.set(bundle.ownerDid, wrapped);
          return { commit: true, result: { stored: true, keyVersion: wrapped.keyVersion } };
        },
      );
    } finally {
      encoded.fill(0);
    }
  }

  /** Settings toggle: "Never store my permission in the Key Locker — pause overnight routines and offline MCP when closed". */
  async setZeroStorageOptOut(ownerDid: string, optOut: boolean): Promise<{ optOut: boolean; deletedBundle: boolean }> {
    const { status: _status, ...result } = await this.setZeroStorageOptOutWithStatus(ownerDid, optOut);
    return result;
  }

  private async setZeroStorageOptOutWithStatus(
    ownerDid: string,
    optOut: boolean,
  ): Promise<{ optOut: boolean; deletedBundle: boolean; status: KeyLockerOwnerStatus }> {
    this.assertControlPlaneWritable();
    assertValidDid(ownerDid, 'ownerDid must be a valid DID.');
    return this.commitWithOwnerStatus<{ optOut: boolean; deletedBundle: boolean }>(ownerDid, draft => {
      if (optOut) {
        const wasOptedOut = draft.zeroStorageOptOuts.has(ownerDid);
        draft.zeroStorageOptOuts.add(ownerDid);
        const deletedBundle = draft.retireOwnerBundle(ownerDid);
        return { commit: !wasOptedOut || deletedBundle, result: { optOut: true, deletedBundle } };
      }
      const wasOptedOut = draft.zeroStorageOptOuts.delete(ownerDid);
      return { commit: wasOptedOut, result: { optOut: false, deletedBundle: false } };
    });
  }

  /**
   * Unwraps the static ~16 KB bundle into RAM and HPKE-seals `ConfidentialSessionCredentials`
   * strictly to an attested worker VM `PK_W` via `@briand/shared/confidential-channel`.
   * Enforces single-use challenge, live quote verification, wake policy, expiry, revocation,
   * zero-storage opt-out, and anti-split-brain lease-expiry fencing.
   * Runs slow read-only DWN revocation verification outside the mutation lock, then re-validates
   * live state and commits atomically inside `commitStateTransition`.
   */
  async wakeUnwrap(input: {
    ownerDid?: string;
    workspaceId?: string;
    wakeReason: WakeReason;
    challengeB: string;
    workerEvidence: AttestationEvidence;
  }): Promise<{
    leaseId: string;
    leaseExpiresAtMs: number;
    sealedBundle: SealedWorkerWakeBundle;
    leaseToken: string;
  }> {
    this.assertControlPlaneWritable();
    const startGen = this.stateGeneration;
    if (!input?.workerEvidence || typeof input.workerEvidence !== 'object') {
      throw new KeyLockerError('workerEvidence is required.', 'INVALID_REQUEST', 400);
    }
    this.consumeChallenge(input.challengeB, 'wake');
    if (input.workerEvidence.challengeB !== input.challengeB) {
      throw new KeyLockerError('Worker evidence challenge mismatch.', 'CHALLENGE_INVALID', 403);
    }
    const verifyNow = this.nowMs();
    const verification = await this.options.verifier.verify({
      evidence: input.workerEvidence,
      expectedRole: 'worker',
      expectedChallengeB: input.challengeB,
      referenceTimeSeconds: Math.floor(verifyNow / 1000),
      maxClockSkewSeconds: this.options.maxClockSkewSeconds,
    });
    if (!verification.ok || !verification.quoteHash) {
      throw new KeyLockerError(
        verification.reason ?? 'Worker TDX attestation failed.',
        verification.code ?? 'ATTESTATION_FAILED',
        403,
      );
    }
    assertReleaseGovernanceResult(verification, 'worker', Math.floor(verifyNow / 1000));
    this.assertActiveAtGeneration(startGen);
    const ownerDid = this.resolveOwnerDid({ ownerDid: input.ownerDid, workspaceId: input.workspaceId });
    if (!ownerDid) {
      throw new KeyLockerError('No credential bundle stored for owner.', 'BUNDLE_NOT_FOUND', 404);
    }
    if (!verification.verifiedPkB) {
      throw new KeyLockerError(
        'Attestation verifier did not return a verified Key Locker public key (verifiedPkB).',
        'ATTESTATION_FAILED',
        403,
      );
    }
    const verifiedQuoteHash = verification.quoteHash;
    const verifiedPkB = verification.verifiedPkB;

    // Fast read-only pre-checks before slow external DWN revocation I/O.
    const preCheck = this.evaluateWakeEligibility(this.liveStateView(), {
      ownerDid,
      wakeReason: input.wakeReason,
      sessionId: input.workerEvidence.sessionId,
      now: this.nowMs(),
    });
    if (!preCheck.ok) {
      if (preCheck.expiredRecord) {
        await this.retireOwnerIf(ownerDid, startGen, rec => rec.expiresAt <= this.nowMs());
      }
      throw preCheck.error;
    }

    // Live DWN revocation check runs OUTSIDE `withStateMutationLock` so slow DWN I/O cannot block
    // concurrent key rotations or other owners; re-checks `assertActiveAtGeneration` + live state after.
    const checkedGrantGen = preCheck.record.grantGeneration;
    const rev = await this.options.revocationChecker.check(ownerDid, checkedGrantGen, {
      grantRecordIds: preCheck.record.grantRecordIds,
      dwnEndpoints: preCheck.record.dwnEndpoints,
    });
    this.assertActiveAtGeneration(startGen);

    if (rev.reason === 'unreachable' && !rev.revoked) {
      throw new KeyLockerError('Unable to verify delegation status against DWN.', 'DWN_UNAVAILABLE', 503);
    }
    if (rev.revoked) {
      await this.retireOwnerIf(ownerDid, startGen, rec => rec.grantGeneration === checkedGrantGen);
      throw new KeyLockerError('Delegated wallet permission was revoked.', 'DELEGATION_REVOKED', 403);
    }

    const outcome = await this.commitStateTransition<
      | {
          ok: true;
          leaseId: string;
          leaseExpiresAtMs: number;
          sealedBundle: SealedWorkerWakeBundle;
          leaseToken: string;
        }
      | { ok: false; error: KeyLockerError }
    >(
      async draft => {
        const recheck = this.evaluateWakeEligibility(draft, {
          ownerDid,
          wakeReason: input.wakeReason,
          sessionId: input.workerEvidence.sessionId,
          now: this.nowMs(),
          expectedGrantGen: checkedGrantGen,
        });
        if (!recheck.ok) {
          if (recheck.expiredRecord) {
            draft.retireOwnerBundle(ownerDid, recheck.expiredRecord.grantGeneration);
            return { commit: true, result: { ok: false, error: recheck.error } };
          }
          return { commit: false, result: { ok: false, error: recheck.error } };
        }
        const liveRecord = recheck.record;

        const bundle = this.keyRing.unwrap(liveRecord);
        const leaseId = `lease-${randomBytes(12).toString('hex')}`;
        const leaseToken = randomBytes(32).toString('base64url');
        const leaseNow = this.nowMs();
        const leaseExpiresAtMs = leaseNow + this.leaseDurationMs;
        const binding: ConfidentialChannelBinding = {
          version: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: input.workerEvidence.sessionId,
          quoteHash: verifiedQuoteHash,
          challengeB: input.challengeB,
          pkB: verifiedPkB,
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
          peerTimeSeconds: Math.floor(leaseNow / 1000),
          wake: {
            reason: input.wakeReason,
            leaseId,
            leaseExpiresAtMs,
            keyLockerEpoch: liveRecord.keyVersion,
          },
        };
        // Seal BEFORE committing the fencing lease so any seal error never commits a lock.
        const sealedBundle = await sealWorkerCredentials(binding, input.workerEvidence.pkW, credentials);
        draft.leases.set(ownerDid, {
          ownerDid,
          sessionId: input.workerEvidence.sessionId,
          leaseId,
          grantGeneration: liveRecord.grantGeneration,
          wakeReason: input.wakeReason,
          issuedAtMs: leaseNow,
          expiresAtMs: leaseExpiresAtMs,
          leaseToken,
        });
        return {
          commit: true,
          result: { ok: true, leaseId, leaseExpiresAtMs, sealedBundle, leaseToken },
        };
      },
      { expectedGeneration: startGen },
    );
    if (!outcome.ok) {
      throw outcome.error;
    }
    return {
      leaseId: outcome.leaseId,
      leaseExpiresAtMs: outcome.leaseExpiresAtMs,
      sealedBundle: outcome.sealedBundle,
      leaseToken: outcome.leaseToken,
    };
  }

  /**
   * Unseals a browser-originated action HPKE-encrypted directly to Key Locker's attested keypair
   * (opaque to the proxying worker VM) and executes it on the active Key Locker.
   * When `expectedOwnerDid` is supplied (from the worker's verified TDX session), enforces strict
   * tenant isolation so a compromised browser cannot purge or modify another user's Key Locker state.
   */
  async applyBrowserSealedAction(input: {
    sealedAction: SealedWorkerCredentialsEnvelope;
    expectedBinding: ConfidentialChannelBinding;
    keyLockerPrivateKey: CryptoKey;
    expectedOwnerDid?: string;
  }): Promise<Record<string, unknown>> {
    this.assertControlPlaneWritable();
    const startGen = this.stateGeneration;
    let action: BrowserKeyLockerAction;
    try {
      action = await unsealWorkerCredentials<BrowserKeyLockerAction>(
        input.sealedAction,
        input.keyLockerPrivateKey,
        input.expectedBinding,
      );
    } catch {
      throw new KeyLockerError(
        'Browser-sealed Key Locker action authentication failed.',
        'SEALED_ACTION_AUTH_FAILED',
        403,
      );
    }
    this.assertActiveAtGeneration(startGen);
    if (!action || typeof action !== 'object' || typeof action.action !== 'string') {
      throw new KeyLockerError('Malformed browser Key Locker action payload.', 'INVALID_REQUEST', 400);
    }
    const assertOwnerMatch = (targetOwnerDid: unknown): void => {
      if (input.expectedOwnerDid !== undefined && targetOwnerDid !== input.expectedOwnerDid) {
        throw new KeyLockerError(
          'Browser-sealed action ownerDid does not match authenticated worker session owner.',
          'OWNER_MISMATCH',
          403,
        );
      }
    };
    if (action.action === 'put_bundle') {
      assertOwnerMatch(action.bundle?.ownerDid);
      const result = await this.putBundleWithStatus(action.bundle, {
        interactiveDelegateDid: action.interactiveDelegateDid,
      });
      return { action: 'put_bundle', ...result };
    }
    if (action.action === 'set_opt_out') {
      assertOwnerMatch(action.ownerDid);
      const result = await this.setZeroStorageOptOutWithStatus(action.ownerDid, Boolean(action.optOut));
      return { action: 'set_opt_out', ...result };
    }
    if (action.action === 'purge') {
      assertOwnerMatch(action.ownerDid);
      const result = await this.purgeOwnerWithStatus(action.ownerDid, {
        shredNow: action.shredNow,
        grantGeneration: action.grantGeneration,
      });
      return { action: 'purge', ...result };
    }
    throw new KeyLockerError('Unsupported browser Key Locker action.', 'INVALID_REQUEST', 400);
  }

  async renewLease(input: {
    ownerDid?: string;
    workspaceId?: string;
    sessionId: string;
    leaseId: string;
  }): Promise<{ ok: boolean; leaseExpiresAtMs?: number; reason?: string }> {
    this.assertControlPlaneWritable();
    const startGen = this.stateGeneration;
    const ownerDid = this.resolveOwnerDid({ ownerDid: input.ownerDid, workspaceId: input.workspaceId });
    if (!ownerDid) return { ok: false, reason: 'lease_not_found' };

    const preCheck = this.evaluateLeaseRenewEligibility(this.liveStateView(), {
      ownerDid,
      sessionId: input.sessionId,
      leaseId: input.leaseId,
      now: this.nowMs(),
    });
    if (!preCheck.ok) {
      if (preCheck.expiredRecord) {
        await this.retireOwnerIf(ownerDid, startGen, rec => rec.expiresAt <= this.nowMs());
      }
      return { ok: false, reason: preCheck.reason };
    }

    // Slow external DWN revocation check runs OUTSIDE `withStateMutationLock`; re-check generation + live state after.
    const checkedGrantGen = preCheck.record.grantGeneration;
    const rev = await this.options.revocationChecker.check(ownerDid, checkedGrantGen, {
      grantRecordIds: preCheck.record.grantRecordIds,
      dwnEndpoints: preCheck.record.dwnEndpoints,
    });
    this.assertActiveAtGeneration(startGen);

    if (rev.reason === 'unreachable' && !rev.revoked) {
      return { ok: false, reason: 'dwn_unavailable' };
    }
    if (rev.revoked) {
      await this.retireOwnerIf(ownerDid, startGen, rec => rec.grantGeneration === checkedGrantGen);
      return { ok: false, reason: 'delegation_revoked' };
    }

    return this.commitStateTransition<{ ok: boolean; leaseExpiresAtMs?: number; reason?: string }>(
      draft => {
        const now = this.nowMs();
        const recheck = this.evaluateLeaseRenewEligibility(draft, {
          ownerDid,
          sessionId: input.sessionId,
          leaseId: input.leaseId,
          now,
        });
        if (!recheck.ok) {
          if (recheck.expiredRecord) {
            draft.retireOwnerBundle(ownerDid, recheck.expiredRecord.grantGeneration);
            return { commit: true, result: { ok: false, reason: recheck.reason } };
          }
          return { commit: false, result: { ok: false, reason: recheck.reason } };
        }
        const nextExpiresAtMs = now + this.leaseDurationMs;
        recheck.lease.expiresAtMs = nextExpiresAtMs;
        return { commit: true, result: { ok: true, leaseExpiresAtMs: nextExpiresAtMs } };
      },
      { expectedGeneration: startGen },
    );
  }

  async releaseLease(input: {
    ownerDid?: string;
    workspaceId?: string;
    sessionId: string;
    leaseId: string;
  }): Promise<{ ok: boolean }> {
    this.assertControlPlaneWritable();
    const ownerDid = this.resolveOwnerDid({ ownerDid: input.ownerDid, workspaceId: input.workspaceId });
    if (!ownerDid) return { ok: false };
    return this.commitStateTransition<{ ok: boolean }>(draft => {
      const lease = draft.leases.get(ownerDid);
      if (lease && lease.sessionId === input.sessionId && lease.leaseId === input.leaseId) {
        draft.leases.delete(ownerDid);
        return { commit: true, result: { ok: true } };
      }
      return { commit: false, result: { ok: false } };
    });
  }

  /**
   * Deletes the owner's wrapped bundle, advances revocation generation, preserves any unexpired
   * active lease fence until release/expiry, and optionally rotates the wrapping key immediately
   * for true cryptographic shredding.
   */
  async purgeOwner(
    ownerDid: string,
    options: { shredNow?: boolean; grantGeneration?: number } = {},
  ): Promise<{ purged: boolean; newKeyVersion?: number; destroyedVersions?: number[] }> {
    const { status: _status, ...result } = await this.purgeOwnerWithStatus(ownerDid, options);
    return result;
  }

  private async purgeOwnerWithStatus(
    ownerDid: string,
    options: { shredNow?: boolean; grantGeneration?: number } = {},
  ): Promise<{ purged: boolean; newKeyVersion?: number; destroyedVersions?: number[]; status: KeyLockerOwnerStatus }> {
    this.assertControlPlaneWritable();
    assertValidDid(ownerDid, 'ownerDid must be a valid DID.');
    if (
      options.grantGeneration !== undefined &&
      (!Number.isSafeInteger(options.grantGeneration) || options.grantGeneration < 0)
    ) {
      throw new KeyLockerError('grantGeneration must be a non-negative safe integer.', 'INVALID_REQUEST', 400);
    }
    return this.commitWithOwnerStatus(ownerDid, draft => {
      const prevPurgedGen = draft.purgedOwners.get(ownerDid) ?? 0;
      const purged = draft.retireOwnerBundle(ownerDid, options.grantGeneration);
      const nextPurgedGen = draft.purgedOwners.get(ownerDid) ?? 0;
      let rotated: { newVersion: number; destroyedVersions: number[] } | undefined;
      if (options.shredNow !== false) {
        rotated = draft.rotateAndShred(this.nowMs());
      }
      const changed = purged || nextPurgedGen !== prevPurgedGen || Boolean(rotated);
      return {
        commit: changed,
        result: {
          purged,
          ...(rotated ? { newKeyVersion: rotated.newVersion, destroyedVersions: rotated.destroyedVersions } : {}),
        },
      };
    });
  }

  async rotateWrappingKey(): Promise<{ newVersion: number; destroyedVersions: number[] }> {
    this.assertControlPlaneWritable();
    return this.commitStateTransition(draft => {
      const res = draft.rotateAndShred(this.nowMs());
      return { commit: true, result: { newVersion: res.newVersion, destroyedVersions: res.destroyedVersions } };
    });
  }

  /** Ciphertext-only backup export (contains ZERO wrapping keys). */
  exportEncryptedBackupSnapshot(): EncryptedBackupSnapshot {
    return {
      snapshotVersion: 1,
      createdAtMs: this.nowMs(),
      activeKeyVersion: this.keyRing.getActiveVersion(),
      records: [...this.records.values()].map(cloneWrappedRecord),
    };
  }

  /** Attempts to decrypt a ciphertext backup record using ONLY currently live wrapping keys. */
  attemptDecryptBackupRecord(record: WrappedBundleRecord): StaticCredentialBundle {
    return this.keyRing.unwrap(record);
  }

  exportPeerState(): KeyLockerPeerState {
    return {
      clusterEpoch: this.clusterEpoch,
      stateRevision: this.stateRevision,
      ...(this.globalWakeFenceUntilMs > this.nowMs() ? { globalWakeFenceUntilMs: this.globalWakeFenceUntilMs } : {}),
      activeKeyVersion: this.keyRing.getActiveVersion(),
      wrappingKeys: this.keyRing.exportKeysForPeerHandoff(),
      records: [...this.records.values()].map(cloneWrappedRecord),
      zeroStorageOptOuts: [...this.zeroStorageOptOuts],
      purgedOwners: Object.fromEntries(this.purgedOwners.entries()),
      leases: [...this.leases.values()].map(l => ({ ...l })),
    };
  }

  importPeerState(state: KeyLockerPeerState): boolean {
    const incomingEpoch =
      typeof state.clusterEpoch === 'number' && Number.isSafeInteger(state.clusterEpoch) && state.clusterEpoch >= 0
        ? state.clusterEpoch
        : this.clusterEpoch;
    const incomingRev =
      typeof state.stateRevision === 'number' && Number.isSafeInteger(state.stateRevision) && state.stateRevision >= 0
        ? state.stateRevision
        : 0;
    if (incomingEpoch < this.clusterEpoch) {
      return false;
    }
    if (incomingEpoch === this.clusterEpoch && incomingRev < this.stateRevision) {
      return false;
    }
    this.keyRing.importKeysFromPeerHandoff(state.activeKeyVersion, state.wrappingKeys);
    this.clusterEpoch = incomingEpoch;
    this.stateRevision = incomingRev;
    this.stateGeneration += 1;
    if (typeof state.globalWakeFenceUntilMs === 'number' && Number.isFinite(state.globalWakeFenceUntilMs)) {
      const maxAllowedFence = this.nowMs() + this.leaseDurationMs + this.fencingGraceMs;
      this.globalWakeFenceUntilMs = Math.max(
        this.globalWakeFenceUntilMs,
        Math.min(state.globalWakeFenceUntilMs, maxAllowedFence),
      );
    }
    this.records = new Map(state.records.map(r => [r.ownerDid, cloneWrappedRecord(r)]));
    this.zeroStorageOptOuts = new Set(state.zeroStorageOptOuts);
    this.purgedOwners = new Map(Object.entries(state.purgedOwners));
    this.leases = new Map(state.leases.map(l => [l.ownerDid, { ...l }]));
    this.rebuildWorkspaceIndex();
    return true;
  }

  /** RAM-to-RAM attested peer handoff to bring a fresh replacement VM online with zero downtime. */
  async preparePeerHandoff(
    replacementEvidence: AttestationEvidence,
    challengeB: string,
    prepareSenderAuth?: () => Promise<PeerHandoffSenderAuth>,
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
      prepareSenderAuth,
    });
  }

  async acceptPeerHandoff(input: {
    packet: EncryptedPeerHandoffPacket;
    recipientPrivateKey: CryptoKey;
    recipientPublicKeyBase64Url: string;
    expectedChallengeB?: string;
    expectedQuoteHash?: string;
    expectedSenderPk?: string;
    expectedSenderQuoteHash?: string;
    expectedSenderChallengeB?: string;
  }): Promise<boolean> {
    const state = await unsealPeerHandoffState(input);
    if (this.role !== 'backup') return false;
    return this.importPeerState(state);
  }

  zeroize(): void {
    this.keyRing.zeroize();
    this.records.clear();
    this.workspaceToOwner.clear();
    this.zeroStorageOptOuts.clear();
    this.purgedOwners.clear();
    this.leases.clear();
    this.challenges.clear();
    this.peerChallenges.clear();
  }
}
