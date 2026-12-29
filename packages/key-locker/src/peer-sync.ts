import { createHash, randomBytes } from 'node:crypto';
import { validateKeyLockerBaseUrl } from './client.js';
import type { EncryptedPeerHandoffPacket } from './peer-handoff.js';
import type { KeyLockerService } from './service.js';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  type AttestationEvidence,
  type AttestationVerifier,
  type KeyLockerRefereeClient,
} from './types.js';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_PEER_TIMEOUT_MS = 25_000;
const DEFAULT_SYNC_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
const DEFAULT_LEASE_SAFETY_MARGIN_MS = 3_000;

export type PeerNotifyMode = 'sync' | 'takeover';

export interface PeerNotifyRequest {
  mode?: PeerNotifyMode;
  expectedEpoch?: number;
  expectedRevision?: number;
}

export interface KeyLockerPeerSyncOptions {
  peerUrl: string;
  referee: KeyLockerRefereeClient;
  allowLoopback?: boolean;
  service: KeyLockerService;
  localPrivateKey: CryptoKey;
  localPublicKeyBase64Url: string;
  peerVerifier: AttestationVerifier;
  generateSelfPeerEvidence: (input: { challengeB: string; pkB: string }) => Promise<AttestationEvidence>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  /** Monotonic clock used strictly for relative local lease fencing (immune to wall-clock skew). */
  monotonicNowMs?: () => number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  syncTimeoutMs?: number;
  safetyMarginMs?: number;
  /** Consecutive `stale_state` ticks before wiping stale RAM and starting a clean new epoch (gives a live fresher peer priority). */
  staleEpochConfirmTicks?: number;
  /** Maximum consecutive ticks to yield to a fresher non-active backup before attempting Referee takeover (prevents dual-backup deadlock). */
  maxYieldTicks?: number;
  log?: (msg: string) => void;
}

interface ObservedPeerHealth {
  reachable: boolean;
  active: boolean;
  pkKL?: string;
  clusterEpoch: number;
  stateRevision: number;
}

/**
 * Referee-backed 2-VM Active/Backup HA coordinator for Intel TDX Key Locker.
 *
 * Invariants (eliminating split-brain, rollback races, unconfirmed-enrollment failovers, and ghost purges):
 * 1. Exclusivity: A node serves as `active` ONLY while holding an unexpired exclusive lease from
 *    the external Cloudflare Referee (`private-api`). Local monotonic deadline (`reqStart + ttl - margin`)
 *    steps the active node down strictly BEFORE the Referee can grant leadership to the peer.
 * 2. Rollback-free Referee-First Commit + Post-Commit Sync: Every mutation linearizes
 *    `minSafeRevision = nextRev` on the Referee BEFORE applying to active live RAM, then notifies
 *    backup to pull the committed snapshot OUTSIDE `withStateMutationLock` so a slow or hung backup
 *    never blocks unrelated owners. Any Referee failure or ambiguity steps the leader down immediately
 *    so no `(epoch, revision)` is ever reused for a different state.
 * 3. Deterministic failover resolution: A backup promotes its live RAM when Referee confirms
 *    `liveRev >= minSafeRevision`, or wipes stale RAM into a clean `clusterEpoch + 1` with a
 *    conservative global wake fence if behind `minSafeRevision`.
 */
export class KeyLockerPeerSync {
  readonly peerUrl: string;
  private readonly referee: KeyLockerRefereeClient;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly monotonicNowMs: () => number;
  private readonly timeoutMs: number;
  private readonly syncTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly safetyMarginMs: number;
  private readonly staleEpochConfirmTicks: number;
  private readonly maxYieldTicks: number;
  private readonly log: (msg: string) => void;

  private loopTimer?: ReturnType<typeof setInterval>;
  private leaseExpiryTimer?: ReturnType<typeof setTimeout>;
  private termAbortController?: AbortController;
  private currentTerm = 0;
  private localLeaseDeadlineMonoMs = 0;
  private committedRevision = 0;
  private hasSyncedInitialState = false;
  private consecutiveStaleTicks = 0;
  private yieldTicks = 0;
  private backupRefereeCheckTicks = 0;
  private pullInFlight?: Promise<boolean>;
  private pullRequestedAgain = false;
  private tickInFlight?: Promise<void>;
  private draining = false;
  private stopped = false;

  constructor(private readonly options: KeyLockerPeerSyncOptions) {
    this.peerUrl = validateKeyLockerBaseUrl(options.peerUrl, { allowLoopback: options.allowLoopback });
    this.referee = options.referee;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.monotonicNowMs = options.monotonicNowMs ?? (() => performance.now());
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS);
    this.syncTimeoutMs = Math.max(1_000, options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS);
    this.healthTimeoutMs = Math.min(this.timeoutMs, DEFAULT_HEALTH_TIMEOUT_MS);
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.safetyMarginMs = Math.max(100, options.safetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS);
    this.staleEpochConfirmTicks = Math.max(1, options.staleEpochConfirmTicks ?? 2);
    this.maxYieldTicks = Math.max(1, options.maxYieldTicks ?? 12);
    this.log = options.log ?? (() => {});
    // Inline hard fencing check on every active service operation & /healthz probe:
    // invoke `stepDownToBackup` immediately on expiry so `termAbortController` aborts any hanging commit!
    this.options.service.setActiveFenceGuard(() => {
      if (this.hasValidLocalLease()) return true;
      this.stepDownIfActive('local_lease_fence_expired');
      return false;
    });
  }

  getCurrentTerm(): number {
    return this.currentTerm;
  }

  hasValidLocalLease(): boolean {
    return !this.stopped && this.currentTerm > 0 && this.monotonicNowMs() < this.localLeaseDeadlineMonoMs;
  }

  /** Marks draining immediately, stops the coordination loop, and blocks new/resuming control-plane writes. */
  beginDrain(): void {
    this.draining = true;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = undefined;
    }
    this.options.service.beginDrain();
  }

  private stepDownIfActive(reason: string): void {
    if (this.currentTerm > 0 || this.options.service.getRole() === 'active') {
      this.stepDownToBackup(reason);
    }
  }

  private armLocalLeaseDeadline(reqStartMonoMs: number, leaseTtlMs: number): void {
    const effectiveMs = Math.max(0, leaseTtlMs - this.safetyMarginMs);
    this.localLeaseDeadlineMonoMs = Math.max(this.localLeaseDeadlineMonoMs, reqStartMonoMs + effectiveMs);
    if (this.leaseExpiryTimer) clearTimeout(this.leaseExpiryTimer);
    const delayMs = Math.max(0, Math.floor(this.localLeaseDeadlineMonoMs - this.monotonicNowMs()));
    this.leaseExpiryTimer = setTimeout(() => {
      if (!this.hasValidLocalLease()) this.stepDownIfActive('local_lease_deadline_expired');
    }, delayMs);
    this.leaseExpiryTimer.unref?.();
  }

  private stepDownToBackup(reason: string): void {
    if (this.leaseExpiryTimer) {
      clearTimeout(this.leaseExpiryTimer);
      this.leaseExpiryTimer = undefined;
    }
    const ac = this.termAbortController;
    this.termAbortController = undefined;
    this.currentTerm = 0;
    this.localLeaseDeadlineMonoMs = 0;
    if (this.options.service.getRole() !== 'backup') {
      this.options.service.demoteToBackup();
      this.log(`[key-locker-peer] stepped down to backup (${reason})`);
    }
    ac?.abort();
  }

  private async postPeerJson<T>(path: string, body: unknown, signal: AbortSignal): Promise<T | undefined> {
    const res = await this.fetchImpl(`${this.peerUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    return (await res.json()) as T;
  }

  private raceWithTermAbort<T>(promise: Promise<T>, termSignal?: AbortSignal): Promise<T> {
    if (!termSignal) return promise;
    if (termSignal.aborted) {
      promise.catch(() => {});
      return Promise.reject(
        new KeyLockerError('Key Locker stepped down before commit completed.', 'NOT_ACTIVE_LEADER', 503),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new KeyLockerError('Key Locker stepped down before commit completed.', 'NOT_ACTIVE_LEADER', 503));
      };
      termSignal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        val => {
          termSignal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        err => {
          termSignal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  /** Starts the unified Referee lease renewal / backup sync & failover loop. */
  start(): void {
    if (this.loopTimer || this.stopped) return;
    this.loopTimer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.loopTimer.unref?.();
  }

  /**
   * Rollback-free Referee-first commit invoked by `KeyLockerService` BEFORE mutating live RAM:
   * Linearizes `minSafeRevision = nextRevision` on the external Cloudflare Referee.
   * - On `ok: true`, returns so `KeyLockerService` atomically applies draft state to live RAM and
   *   triggers best-effort post-commit backup sync outside `withStateMutationLock`.
   * - On `lease_lost`, steps down and throws 503 `NOT_ACTIVE_LEADER`.
   * - On malformed response or ANY other error (transport failure or HTTP 5xx), steps down immediately
   *   (`referee_commit_uncertain`) so `(clusterEpoch, nextRevision)` is never reused, and throws 503
   *   `REPLICATION_FENCE_FAILED`.
   */
  async commitMutation(nextRevision: number): Promise<void> {
    if (
      this.stopped ||
      !this.options.service.isServingActive() ||
      this.currentTerm <= 0 ||
      !this.hasValidLocalLease()
    ) {
      this.stepDownIfActive('local_lease_expired_before_referee_commit');
      throw new KeyLockerError('Key Locker is no longer the active leader.', 'NOT_ACTIVE_LEADER', 503);
    }
    const termAtStart = this.currentTerm;
    const termSignal = this.termAbortController?.signal;

    // Single linearization point on the Cloudflare Referee.
    const reqStart = this.monotonicNowMs();
    try {
      const adv = await this.raceWithTermAbort(
        this.referee.renew({
          term: termAtStart,
          minSafeRevision: nextRevision,
          signal: termSignal,
        }),
        termSignal,
      );
      if (!adv.ok) {
        if (adv.reason === 'lease_lost') {
          this.stepDownToBackup('referee_commit_lease_lost');
          throw new KeyLockerError('Key Locker leader lease was lost during commit.', 'NOT_ACTIVE_LEADER', 503);
        }
        throw new Error('Malformed Referee renew response.');
      }
      if (this.stopped || this.currentTerm !== termAtStart || !this.options.service.isServingActive()) {
        throw new KeyLockerError('Key Locker stepped down during commit.', 'NOT_ACTIVE_LEADER', 503);
      }
      this.armLocalLeaseDeadline(reqStart, adv.leaseTtlMs);
      if (!this.hasValidLocalLease()) {
        this.stepDownToBackup('referee_commit_lease_expired_in_flight');
        throw new KeyLockerError('Key Locker leader lease expired during commit.', 'NOT_ACTIVE_LEADER', 503);
      }
      this.committedRevision = Math.max(this.committedRevision, nextRevision, adv.minSafeRevision);
    } catch (err) {
      if (err instanceof KeyLockerError && err.code === 'NOT_ACTIVE_LEADER') {
        this.stepDownToBackup('referee_commit_aborted_on_step_down');
        throw err;
      }
      // ANY other error (transport failure, malformed response, or HTTP 5xx from Referee) leaves the
      // Referee outcome ambiguous: step down immediately so no subsequent mutation can ever reuse `nextRevision`!
      this.stepDownToBackup('referee_commit_uncertain');
      throw new KeyLockerError('Unable to confirm mutation with external Referee.', 'REPLICATION_FENCE_FAILED', 503);
    }
  }

  /** Asks the backup peer to pull committed live state up to `expectedRevision` and confirms exact epoch+revision. */
  async syncBackupToRevision(expectedRevision: number, timeoutMs = this.syncTimeoutMs): Promise<boolean> {
    if (this.stopped || !this.options.service.isServingActive()) return false;
    const expectedEpoch = this.options.service.getClusterEpoch();
    try {
      const termSignal = this.termAbortController?.signal;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const body = await this.postPeerJson<{
        ok?: boolean;
        clusterEpoch?: number;
        stateRevision?: number;
      }>(
        '/kl/v1/peer/notify',
        { mode: 'sync', expectedEpoch, expectedRevision } satisfies PeerNotifyRequest,
        termSignal ? AbortSignal.any([timeoutSignal, termSignal]) : timeoutSignal,
      );
      return (
        body?.ok === true &&
        body.clusterEpoch === expectedEpoch &&
        typeof body.stateRevision === 'number' &&
        body.stateRevision >= expectedRevision
      );
    } catch {
      return false;
    }
  }

  /**
   * Planned `SIGTERM` drain: blocks new/resuming control-plane writes, waits for any in-flight
   * mutation or tick to settle, pushes final committed snapshot to backup, steps down BEFORE
   * releasing the Referee lease (zero split-brain window), and pokes backup for instant takeover.
   */
  async drainAndReleaseLease(timeoutMs = 15_000): Promise<{ synced: boolean; released: boolean }> {
    this.beginDrain();
    await Promise.all([this.options.service.waitForPendingMutations(), this.tickInFlight?.catch(() => {})]);
    if (this.options.service.getRole() !== 'active' || this.currentTerm <= 0 || !this.hasValidLocalLease()) {
      this.stop();
      return { synced: false, released: false };
    }
    const termToRelease = this.currentTerm;
    const finalRev = this.options.service.getStateRevision();
    const synced = await this.syncBackupToRevision(finalRev, timeoutMs).catch(() => false);
    const stillOwnedTerm = this.currentTerm === termToRelease && this.hasValidLocalLease();
    const minSafe = synced ? Math.max(this.committedRevision, finalRev) : this.committedRevision;
    // Step down strictly BEFORE releasing Referee lease so backup cannot overlap active serving.
    this.stepDownToBackup('planned_drain');
    let released = false;
    if (stillOwnedTerm) {
      try {
        const rel = await this.referee.release({ term: termToRelease, minSafeRevision: minSafe });
        released = rel.ok === true;
      } catch {
        released = false;
      }
    }
    if (released) {
      await this.postPeerJson(
        '/kl/v1/peer/notify',
        { mode: 'takeover' } satisfies PeerNotifyRequest,
        AbortSignal.timeout(5_000),
      ).catch(() => {});
    }
    this.stop();
    return { synced, released };
  }

  /** Handles incoming `POST /kl/v1/peer/notify` on a backup node (`sync` or `takeover`). */
  async handlePeerNotify(options?: PeerNotifyRequest): Promise<boolean> {
    if (
      this.stopped ||
      this.draining ||
      this.options.service.isDraining() ||
      this.options.service.getRole() !== 'backup'
    ) {
      return false;
    }
    if (options?.mode === 'takeover') {
      // If a backup tick started before the active peer stepped down, let it finish and run a fresh post-drain tick.
      await this.tickInFlight?.catch(() => {});
      if (this.stopped || this.draining || this.options.service.isDraining()) return false;
      await this.tick();
      return this.options.service.isServingActive();
    }
    const synced = await this.pullIfStale();
    if (!synced) return false;
    if (
      typeof options?.expectedEpoch === 'number' &&
      this.options.service.getClusterEpoch() !== options.expectedEpoch
    ) {
      return false;
    }
    if (
      typeof options?.expectedRevision === 'number' &&
      this.options.service.getStateRevision() < options.expectedRevision
    ) {
      return false;
    }
    return true;
  }

  /** Coalesces concurrent backup pulls into one mutually TDX-attested handoff at a time. */
  async pullIfStale(knownPeer?: ObservedPeerHealth): Promise<boolean> {
    if (this.stopped || this.options.service.getRole() !== 'backup') return false;
    if (this.pullInFlight) {
      this.pullRequestedAgain = true;
      return this.pullInFlight;
    }
    this.pullInFlight = (async () => {
      try {
        let lastOk = false;
        let peerHint = knownPeer;
        do {
          this.pullRequestedAgain = false;
          try {
            lastOk = await this.pullStateFromActive(peerHint);
          } catch (err) {
            this.log(`[key-locker-peer] peer pull failed: ${err instanceof Error ? err.message : String(err)}`);
            lastOk = false;
          }
          peerHint = undefined;
        } while (this.pullRequestedAgain && !this.stopped && this.options.service.getRole() === 'backup');
        return lastOk;
      } finally {
        this.pullInFlight = undefined;
      }
    })();
    return this.pullInFlight;
  }

  /** Mutually TDX-attests with the active peer and imports its committed RAM state via `/kl/v1/peer/handoff`. */
  async pullStateFromActive(knownPeer?: ObservedPeerHealth): Promise<boolean> {
    if (this.options.service.getRole() !== 'backup') return false;
    const peer = knownPeer?.active && knownPeer.pkKL ? knownPeer : await this.probePeer();
    if (!peer.active || !peer.pkKL) return false;
    if (
      this.hasSyncedInitialState &&
      peer.clusterEpoch === this.options.service.getClusterEpoch() &&
      peer.stateRevision <= this.options.service.getStateRevision()
    ) {
      return true;
    }

    const chalBody = await this.postPeerJson<{ challengeB: string }>(
      '/kl/v1/peer/challenge',
      { purpose: 'handoff' },
      AbortSignal.timeout(this.timeoutMs),
    );
    if (!chalBody) return false;
    const { challengeB } = chalBody;

    const replacementEvidence = await this.options.generateSelfPeerEvidence({
      challengeB,
      pkB: peer.pkKL,
    });
    const senderChallengeB = randomBytes(32).toString('base64url');

    const handoffBody = await this.postPeerJson<{
      packet: EncryptedPeerHandoffPacket;
      senderEvidence: AttestationEvidence;
    }>(
      '/kl/v1/peer/handoff',
      {
        challengeB,
        replacementEvidence,
        senderChallengeB,
      },
      AbortSignal.timeout(this.timeoutMs),
    );
    if (!handoffBody) return false;
    const { packet, senderEvidence } = handoffBody;
    if (!senderEvidence || senderEvidence.challengeB !== senderChallengeB || senderEvidence.pkW !== peer.pkKL) {
      throw new KeyLockerError('Active peer handoff attestation mismatch.', 'PEER_ATTESTATION_FAILED', 403);
    }
    const refSec = Math.floor(this.nowMs() / 1000);
    const senderCheck = await this.options.peerVerifier.verify({
      evidence: senderEvidence,
      expectedRole: 'key-locker',
      expectedChallengeB: senderChallengeB,
      referenceTimeSeconds: refSec,
    });
    if (!senderCheck.ok || !senderCheck.quoteHash) {
      throw new KeyLockerError(
        senderCheck.reason ?? 'Active Key Locker peer attestation failed during peer handoff.',
        senderCheck.code ?? 'PEER_ATTESTATION_FAILED',
        403,
      );
    }
    assertReleaseGovernanceResult(senderCheck, 'key-locker', refSec);

    if (this.stopped || this.options.service.getRole() !== 'backup') {
      return false;
    }
    const expectedQuoteHash = createHash('sha256')
      .update(Buffer.from(replacementEvidence.quote, 'base64url'))
      .digest('hex');
    const imported = await this.options.service.acceptPeerHandoff({
      packet,
      recipientPrivateKey: this.options.localPrivateKey,
      recipientPublicKeyBase64Url: this.options.localPublicKeyBase64Url,
      expectedChallengeB: challengeB,
      expectedQuoteHash,
      expectedSenderPk: peer.pkKL,
      expectedSenderQuoteHash: senderCheck.quoteHash,
      expectedSenderChallengeB: senderChallengeB,
    });
    if (!imported) {
      return false;
    }
    this.hasSyncedInitialState = true;
    this.log(
      `[key-locker-peer] synced RAM state from active peer (epoch=${this.options.service.getClusterEpoch()}, rev=${this.options.service.getStateRevision()})`,
    );
    return true;
  }

  /**
   * Single serialized coordination tick:
   * - Active: renews Referee lease (or steps down on loss/expiry).
   * - Backup: pulls from active peer if reachable; otherwise attempts exclusive Referee acquisition
   *   (promoting with live RAM if fresh, or wiping stale RAM into a clean new epoch if behind `minSafeRevision`).
   */
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.tickInFlight) return this.tickInFlight;
    this.tickInFlight = this.runTickOnce().finally(() => {
      this.tickInFlight = undefined;
    });
    return this.tickInFlight;
  }

  private async probePeer(): Promise<ObservedPeerHealth> {
    try {
      const res = await this.fetchImpl(`${this.peerUrl}/healthz`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          ok?: boolean;
          role?: string;
          pkKL?: string;
          clusterEpoch?: number;
          stateRevision?: number;
        };
        if (body.ok) {
          return {
            reachable: true,
            active: body.role === 'active',
            ...(typeof body.pkKL === 'string' && body.pkKL ? { pkKL: body.pkKL } : {}),
            clusterEpoch: typeof body.clusterEpoch === 'number' ? body.clusterEpoch : 0,
            stateRevision: typeof body.stateRevision === 'number' ? body.stateRevision : 0,
          };
        }
      } else {
        await res.body?.cancel().catch(() => {});
      }
    } catch {
      // peer unreachable
    }
    return { reachable: false, active: false, clusterEpoch: 0, stateRevision: 0 };
  }

  private isPeerStrictlyFresher(peer: ObservedPeerHealth): boolean {
    if (!peer.reachable) return false;
    const localEpoch = this.options.service.getClusterEpoch();
    const localRev = this.options.service.getStateRevision();
    return peer.clusterEpoch > localEpoch || (peer.clusterEpoch === localEpoch && peer.stateRevision > localRev);
  }

  private async runTickOnce(): Promise<void> {
    if (this.stopped) return;

    // 1. Active leader path: enforce monotonic local lease deadline and renew with Referee.
    if (this.options.service.getRole() === 'active') {
      this.yieldTicks = 0;
      this.consecutiveStaleTicks = 0;
      if (!this.hasValidLocalLease()) {
        this.stepDownToBackup('local_lease_expired_in_tick');
        return;
      }
      const reqStart = this.monotonicNowMs();
      const termAtStart = this.currentTerm;
      try {
        const res = await this.referee.renew({
          term: termAtStart,
          minSafeRevision: this.committedRevision,
          signal: this.termAbortController?.signal,
        });
        if (!res.ok) {
          if (res.reason === 'lease_lost') {
            this.stepDownToBackup('referee_renew_lease_lost');
          }
          return;
        }
        if (this.stopped || this.currentTerm !== termAtStart || this.options.service.getRole() !== 'active') {
          return;
        }
        this.armLocalLeaseDeadline(reqStart, res.leaseTtlMs);
        this.committedRevision = Math.max(this.committedRevision, res.minSafeRevision);
      } catch (err) {
        this.log(`[key-locker-peer] referee renew failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!this.hasValidLocalLease()) {
          this.stepDownToBackup('referee_renew_timeout');
        }
      }
      return;
    }

    // 2. Backup path: if peer is actively serving, sync from it using the observed health and stay backup.
    const peer = await this.probePeer();
    if (peer.active) {
      this.yieldTicks = 0;
      this.consecutiveStaleTicks = 0;
      if (
        !this.hasSyncedInitialState ||
        peer.clusterEpoch !== this.options.service.getClusterEpoch() ||
        peer.stateRevision > this.options.service.getStateRevision()
      ) {
        await this.pullIfStale(peer);
      }
      // Periodically verify backup Referee reachability so broken backup egress is logged before failover.
      this.backupRefereeCheckTicks += 1;
      if (this.backupRefereeCheckTicks >= this.maxYieldTicks) {
        this.backupRefereeCheckTicks = 0;
        await this.referee.status().catch(err => {
          this.log(
            `[key-locker-peer] backup referee health check failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      return;
    }

    // If a reachable backup peer has strictly fresher RAM (e.g. we just cold-rebooted empty while
    // the backup holds live enrollments), yield up to `maxYieldTicks` so the fresher peer acquires
    // leadership intact — bounded so a fresher peer with broken Referee egress cannot deadlock the pair.
    if (this.isPeerStrictlyFresher(peer)) {
      this.yieldTicks += 1;
      if (this.yieldTicks < this.maxYieldTicks) {
        this.consecutiveStaleTicks = 0;
        return;
      }
    } else {
      this.yieldTicks = 0;
    }

    // 3. No active peer (or fresher peer failed to claim within yield budget): ask Referee for exclusive lease.
    const stoppingOrDraining = () => this.stopped || this.draining || this.options.service.isDraining();
    const activateLeader = async (
      acq: { term: number; clusterEpoch: number; minSafeRevision: number; leaseTtlMs: number },
      reqStart: number,
      label: string,
    ): Promise<void> => {
      if (stoppingOrDraining()) {
        // Coordinator stopped or began draining while acquire was in flight: release the orphaned lease
        // immediately so the surviving peer is never locked out for 20s.
        await this.referee.release({ term: acq.term, minSafeRevision: acq.minSafeRevision }).catch(() => {});
        return;
      }
      const effectiveMs = Math.max(0, acq.leaseTtlMs - this.safetyMarginMs);
      if (this.monotonicNowMs() >= reqStart + effectiveMs) {
        this.log('[key-locker-peer] acquired Referee lease already expired locally; staying backup');
        return;
      }
      this.yieldTicks = 0;
      this.consecutiveStaleTicks = 0;
      this.options.service.setClusterEpoch(acq.clusterEpoch);
      this.termAbortController?.abort();
      this.termAbortController = new AbortController();
      this.currentTerm = acq.term;
      this.committedRevision = acq.minSafeRevision;
      this.options.service.startLeaderTerm(acq.term);
      this.armLocalLeaseDeadline(reqStart, acq.leaseTtlMs);
      this.options.service.promoteToActive();
      this.log(label);
    };

    try {
      if (stoppingOrDraining()) return;
      const reqStart = this.monotonicNowMs();
      const acq = await this.referee.acquire({
        clusterEpoch: this.options.service.getClusterEpoch(),
        stateRevision: this.options.service.getStateRevision(),
        allowFreshEpoch: false,
      });
      if (acq.ok) {
        await activateLeader(
          acq,
          reqStart,
          `[key-locker-peer] acquired exclusive Referee lease (term=${acq.term}, epoch=${acq.clusterEpoch}, rev=${this.options.service.getStateRevision()})`,
        );
        return;
      }
      if (stoppingOrDraining()) return;
      if (acq.reason === 'lease_held') {
        this.consecutiveStaleTicks = 0;
        return;
      }
      if (acq.reason !== 'stale_state') {
        return;
      }
      // Re-check whether a concurrent `/peer/notify` sync caught our live RAM up while `acquire` ran.
      const caughtUpToReferee = () =>
        this.options.service.getClusterEpoch() > acq.clusterEpoch ||
        (this.options.service.getClusterEpoch() === acq.clusterEpoch &&
          this.options.service.getStateRevision() >= acq.minSafeRevision);
      if (caughtUpToReferee()) {
        this.consecutiveStaleTicks = 0;
        return;
      }
      // Otherwise our RAM genuinely missed a committed mutation: wait `staleEpochConfirmTicks` ticks so any
      // live healthier peer has priority to claim the current epoch intact before wiping into `clusterEpoch + 1`.
      this.consecutiveStaleTicks += 1;
      if (this.consecutiveStaleTicks < this.staleEpochConfirmTicks) {
        return;
      }
      const recheck = await this.probePeer();
      if (stoppingOrDraining()) return;
      if (recheck.active) {
        this.yieldTicks = 0;
        this.consecutiveStaleTicks = 0;
        await this.pullIfStale(recheck);
        return;
      }
      if (this.isPeerStrictlyFresher(recheck) && this.yieldTicks < this.maxYieldTicks) {
        this.consecutiveStaleTicks = 0;
        return;
      }
      if (stoppingOrDraining() || caughtUpToReferee()) {
        this.consecutiveStaleTicks = 0;
        return;
      }
      this.options.service.resetStateForNewEpoch(0);
      this.hasSyncedInitialState = false;
      const freshStart = this.monotonicNowMs();
      const freshAcq = await this.referee.acquire({
        clusterEpoch: 0,
        stateRevision: 0,
        allowFreshEpoch: true,
      });
      if (freshAcq.ok) {
        if (!stoppingOrDraining()) {
          this.options.service.resetStateForNewEpoch(freshAcq.clusterEpoch, { fenceWakes: true });
        }
        await activateLeader(
          { ...freshAcq, minSafeRevision: 0 },
          freshStart,
          `[key-locker-peer] wiped stale RAM and acquired fresh Referee epoch=${freshAcq.clusterEpoch} term=${freshAcq.term}`,
        );
      }
    } catch (err) {
      this.log(`[key-locker-peer] referee acquire failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = undefined;
    }
    this.stepDownToBackup('stopped');
    this.options.service.setActiveFenceGuard(undefined);
    // Defer Referee token zeroization until any in-flight tick completes its orphaned-lease release.
    if (this.tickInFlight) {
      void this.tickInFlight.finally(() => this.referee.zeroize?.());
    } else {
      this.referee.zeroize?.();
    }
  }
}
