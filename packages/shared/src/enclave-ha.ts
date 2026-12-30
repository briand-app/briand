import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { generateX25519RawKeyPair, importX25519PublicKey } from './confidential-channel.js';
import {
  defaultEnclaveErrorFactory,
  type EnclaveErrorFactory,
  type EnclaveRefereeLeaseClient,
} from './enclave-referee-client.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_PEER_TIMEOUT_MS = 25_000;
const DEFAULT_SYNC_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
const DEFAULT_LEASE_SAFETY_MARGIN_MS = 3_000;

function assertAllNonZero(bytes: Uint8Array, label: string): void {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) acc |= bytes[i]!;
  if (acc === 0) throw new Error(`${label} must not be all zeros.`);
}

// --- Shared Mutually-Authenticated Double-DH Peer Handoff Encryption ---

export interface EncryptedEnclavePeerPacket {
  version: 1;
  quoteHash: string;
  challengeB: string;
  senderPk: string;
  senderAuthPk?: string;
  senderQuoteHash?: string;
  senderChallengeB?: string;
  recipientPk: string;
  nonce: string;
  ciphertext: string;
}

export interface PeerHandoffSenderAuth {
  senderPrivateKey: CryptoKey;
  senderPublicKeyBase64Url: string;
  senderQuoteHash: string;
  senderChallengeB: string;
}

function buildHandoffAad(
  aadPrefix: string,
  quoteHash: string,
  challengeB: string,
  senderPk: string,
  recipientPk: string,
  senderAuth?: { senderAuthPk?: string; senderQuoteHash?: string; senderChallengeB?: string },
): Uint8Array {
  const base = `${aadPrefix}|${quoteHash}|${challengeB}|${senderPk}|${recipientPk}`;
  if (senderAuth?.senderAuthPk || senderAuth?.senderQuoteHash || senderAuth?.senderChallengeB) {
    return encoder.encode(
      `${base}|${senderAuth.senderAuthPk ?? ''}|${senderAuth.senderQuoteHash ?? ''}|${senderAuth.senderChallengeB ?? ''}`,
    );
  }
  return encoder.encode(base);
}

async function derivePeerHandoffKey(input: {
  ephemeral: { privateKey: CryptoKey; peerPublicKey: CryptoKey | string };
  staticDh?: { privateKey: CryptoKey; peerPublicKey: CryptoKey | string };
  quoteHash: string;
  hkdfInfo: string;
  createError: EnclaveErrorFactory;
  error: [string, string, number];
}): Promise<Buffer> {
  const resolveKey = (k: CryptoKey | string) => (typeof k === 'string' ? importX25519PublicKey(k) : Promise.resolve(k));
  let ephShared: Buffer | undefined;
  let staticShared: Buffer | undefined;
  let ikm: Buffer | undefined;
  try {
    ephShared = Buffer.from(
      await crypto.subtle.deriveBits(
        { name: 'X25519', public: await resolveKey(input.ephemeral.peerPublicKey) },
        input.ephemeral.privateKey,
        256,
      ),
    );
    assertAllNonZero(ephShared, 'ephemeral X25519 shared secret');
    if (input.staticDh) {
      staticShared = Buffer.from(
        await crypto.subtle.deriveBits(
          { name: 'X25519', public: await resolveKey(input.staticDh.peerPublicKey) },
          input.staticDh.privateKey,
          256,
        ),
      );
      assertAllNonZero(staticShared, 'static X25519 shared secret');
    }
    ikm = staticShared ? Buffer.concat([ephShared, staticShared]) : ephShared;
    return Buffer.from(hkdfSync('sha256', ikm, Buffer.from(input.quoteHash, 'hex'), input.hkdfInfo, 32));
  } catch {
    throw input.createError(...input.error);
  } finally {
    ephShared?.fill(0);
    staticShared?.fill(0);
    if (ikm && ikm !== ephShared) ikm.fill(0);
  }
}

/** Seals RAM-only enclave peer state to an attested replacement peer's X25519 key (ephemeral + optional static DH). */
export async function sealEncryptedPeerPacket<TState>(input: {
  state: TState;
  recipientPk: string;
  recipientQuoteHash: string;
  expectedChallengeB: string;
  aadPrefix: string;
  hkdfInfo: string;
  senderAuth?: PeerHandoffSenderAuth;
  createError?: EnclaveErrorFactory;
}): Promise<EncryptedEnclavePeerPacket> {
  const createError = input.createError ?? defaultEnclaveErrorFactory;
  let recipPub: CryptoKey;
  try {
    recipPub = await importX25519PublicKey(input.recipientPk);
  } catch {
    throw createError('Invalid peer X25519 public key.', 'INVALID_PEER_KEY', 400);
  }
  const eph = await generateX25519RawKeyPair();
  const key = await derivePeerHandoffKey({
    ephemeral: { privateKey: eph.privateKey, peerPublicKey: recipPub },
    staticDh: input.senderAuth ? { privateKey: input.senderAuth.senderPrivateKey, peerPublicKey: recipPub } : undefined,
    quoteHash: input.recipientQuoteHash,
    hkdfInfo: input.hkdfInfo,
    createError,
    error: ['Invalid peer X25519 public key.', 'INVALID_PEER_KEY', 400],
  });
  const nonce = randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify(input.state), 'utf8');
  const authFields = input.senderAuth
    ? {
        senderAuthPk: input.senderAuth.senderPublicKeyBase64Url,
        senderQuoteHash: input.senderAuth.senderQuoteHash,
        senderChallengeB: input.senderAuth.senderChallengeB,
      }
    : undefined;
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(
      buildHandoffAad(
        input.aadPrefix,
        input.recipientQuoteHash,
        input.expectedChallengeB,
        eph.publicKeyBase64Url,
        input.recipientPk,
        authFields,
      ),
    );
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      version: 1,
      quoteHash: input.recipientQuoteHash,
      challengeB: input.expectedChallengeB,
      senderPk: eph.publicKeyBase64Url,
      ...(authFields ?? {}),
      recipientPk: input.recipientPk,
      nonce: nonce.toString('base64url'),
      ciphertext: Buffer.concat([ct, cipher.getAuthTag()]).toString('base64url'),
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export async function unsealEncryptedPeerPacket<TState>(input: {
  packet: EncryptedEnclavePeerPacket;
  recipientPrivateKey: CryptoKey;
  recipientPublicKeyBase64Url: string;
  aadPrefix: string;
  hkdfInfo: string;
  expectedChallengeB?: string;
  expectedQuoteHash?: string;
  expectedSenderPk?: string;
  expectedSenderQuoteHash?: string;
  expectedSenderChallengeB?: string;
  createError?: EnclaveErrorFactory;
}): Promise<TState> {
  const createError = input.createError ?? defaultEnclaveErrorFactory;
  const p = input.packet;
  const requireSenderAuth = Boolean(
    input.expectedSenderPk !== undefined ||
      input.expectedSenderQuoteHash !== undefined ||
      input.expectedSenderChallengeB !== undefined ||
      p?.senderAuthPk !== undefined ||
      p?.senderQuoteHash !== undefined ||
      p?.senderChallengeB !== undefined,
  );
  if (
    !p ||
    p.version !== 1 ||
    !p.challengeB ||
    p.recipientPk !== input.recipientPublicKeyBase64Url ||
    (input.expectedChallengeB !== undefined && p.challengeB !== input.expectedChallengeB) ||
    (input.expectedQuoteHash !== undefined && p.quoteHash !== input.expectedQuoteHash)
  ) {
    throw createError('Peer handoff packet recipient mismatch.', 'PEER_PACKET_MISMATCH', 403);
  }
  if (
    requireSenderAuth &&
    (!p.senderAuthPk ||
      !p.senderQuoteHash ||
      !p.senderChallengeB ||
      (input.expectedSenderPk !== undefined && p.senderAuthPk !== input.expectedSenderPk) ||
      (input.expectedSenderQuoteHash !== undefined && p.senderQuoteHash !== input.expectedSenderQuoteHash) ||
      (input.expectedSenderChallengeB !== undefined && p.senderChallengeB !== input.expectedSenderChallengeB))
  ) {
    throw createError('Peer handoff packet sender authentication mismatch.', 'PEER_PACKET_MISMATCH', 403);
  }
  const key = await derivePeerHandoffKey({
    ephemeral: { privateKey: input.recipientPrivateKey, peerPublicKey: p.senderPk },
    staticDh:
      requireSenderAuth && p.senderAuthPk
        ? { privateKey: input.recipientPrivateKey, peerPublicKey: p.senderAuthPk }
        : undefined,
    quoteHash: p.quoteHash,
    hkdfInfo: input.hkdfInfo,
    createError,
    error: ['Invalid peer handoff sender key.', 'PEER_HANDOFF_AUTH_FAILED', 403],
  });
  const combined = Buffer.from(p.ciphertext, 'base64url');
  const nonce = Buffer.from(p.nonce, 'base64url');
  if (nonce.byteLength !== 12 || combined.byteLength < 16) {
    key.fill(0);
    throw createError('Invalid peer handoff nonce or ciphertext.', 'PEER_HANDOFF_AUTH_FAILED', 403);
  }
  const authFields = requireSenderAuth
    ? { senderAuthPk: p.senderAuthPk, senderQuoteHash: p.senderQuoteHash, senderChallengeB: p.senderChallengeB }
    : undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(buildHandoffAad(input.aadPrefix, p.quoteHash, p.challengeB, p.senderPk, p.recipientPk, authFields));
    decipher.setAuthTag(combined.subarray(combined.byteLength - 16));
    const plaintext = Buffer.concat([
      decipher.update(combined.subarray(0, combined.byteLength - 16)),
      decipher.final(),
    ]);
    try {
      return JSON.parse(decoder.decode(plaintext)) as TState;
    } finally {
      plaintext.fill(0);
    }
  } catch {
    throw createError('Peer handoff decryption failed.', 'PEER_HANDOFF_AUTH_FAILED', 403);
  } finally {
    key.fill(0);
  }
}

// --- Shared Referee-First Active/Backup + Standalone Lease Coordinator ---

export type EnclavePeerNotifyMode = 'sync' | 'takeover';

export interface EnclavePeerNotifyRequest {
  mode?: EnclavePeerNotifyMode;
  expectedEpoch?: number;
  expectedRevision?: number;
}

export interface ObservedEnclavePeerHealth {
  reachable: boolean;
  active: boolean;
  peerPk?: string;
  clusterEpoch: number;
  stateRevision: number;
}

export interface EnclaveHaHost {
  getRole(): 'active' | 'backup';
  getClusterEpoch(): number;
  getStateRevision(): number;
  isServingActive(): boolean;
  isDraining(): boolean;
  beginDrain(): void;
  promoteToActive(): void;
  demoteToBackup(): void;
  setClusterEpoch(epoch: number): void;
  startLeaderTerm(term: number): void;
  resetStateForNewEpoch(newEpoch: number, opts?: { fenceWakes?: boolean }): void;
  setActiveFenceGuard(guard?: () => boolean): void;
  waitForPendingMutations(): Promise<void>;
  /** Optional lock-protected hook invoked during planned drain after pending mutations finish, before backup sync. */
  finalizeDrainRevision?(): Promise<number> | number;
}

export interface EnclaveHaCoordinatorOptions {
  /** Peer VPC base URL in 2-VM HA mode; omit in standalone mode (runs Referee lease loop with zero peer HTTP). */
  peerUrl?: string;
  notifyPath?: string;
  healthPkField?: 'pkKL' | 'pkIngress';
  referee: EnclaveRefereeLeaseClient;
  host: EnclaveHaHost;
  pullStateFromPeer?: (peer: ObservedEnclavePeerHealth, isStopped: () => boolean) => Promise<boolean>;
  fetchImpl?: typeof fetch;
  monotonicNowMs?: () => number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  syncTimeoutMs?: number;
  safetyMarginMs?: number;
  staleEpochConfirmTicks?: number;
  maxYieldTicks?: number;
  fenceWakesOnFreshEpoch?: boolean;
  logPrefix: string;
  log?: (msg: string) => void;
  createError?: EnclaveErrorFactory;
}

/**
 * Shared Referee-backed exclusive leadership, commit fencing, and 2-VM Active/Backup HA coordinator.
 * Supports both 2-VM HA (with mutually TDX-attested backup pull sync) and standalone Referee leasing (`peerUrl` omitted).
 */
export class EnclaveHaCoordinator {
  readonly peerUrl?: string;
  private readonly referee: EnclaveRefereeLeaseClient;
  private readonly host: EnclaveHaHost;
  private readonly fetchImpl: typeof fetch;
  private readonly monotonicNowMs: () => number;
  private readonly syncTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly safetyMarginMs: number;
  private readonly staleEpochConfirmTicks: number;
  private readonly maxYieldTicks: number;
  private readonly logPrefix: string;
  private readonly log: (msg: string) => void;
  private readonly createError: EnclaveErrorFactory;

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

  constructor(private readonly options: EnclaveHaCoordinatorOptions) {
    this.peerUrl = options.peerUrl;
    this.referee = options.referee;
    this.host = options.host;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.monotonicNowMs = options.monotonicNowMs ?? (() => performance.now());
    const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS);
    this.syncTimeoutMs = Math.max(1_000, options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS);
    this.healthTimeoutMs = Math.min(timeoutMs, DEFAULT_HEALTH_TIMEOUT_MS);
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.safetyMarginMs = Math.max(100, options.safetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS);
    this.staleEpochConfirmTicks = Math.max(1, options.staleEpochConfirmTicks ?? 2);
    this.maxYieldTicks = Math.max(1, options.maxYieldTicks ?? 12);
    this.logPrefix = options.logPrefix;
    this.log = options.log ?? (() => {});
    this.createError = options.createError ?? defaultEnclaveErrorFactory;

    this.host.setActiveFenceGuard(() => {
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

  beginDrain(): void {
    this.draining = true;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = undefined;
    }
    this.host.beginDrain();
  }

  start(): void {
    if (this.loopTimer || this.stopped) return;
    this.loopTimer = setInterval(() => void this.tick(), this.pollIntervalMs);
    this.loopTimer.unref?.();
  }

  private stepDownIfActive(reason: string): void {
    if (this.currentTerm > 0 || this.host.getRole() === 'active') {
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
    if (this.host.getRole() !== 'backup') {
      this.host.demoteToBackup();
      this.log(`${this.logPrefix} stepped down to backup (${reason})`);
    }
    ac?.abort();
  }

  private async postPeerJson<T>(path: string, body: unknown, signal: AbortSignal): Promise<T | undefined> {
    if (!this.peerUrl) return undefined;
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
      return Promise.reject(this.createError('Stepped down before commit completed.', 'NOT_ACTIVE_LEADER', 503));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(this.createError('Stepped down before commit completed.', 'NOT_ACTIVE_LEADER', 503));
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

  /** Rollback-free Referee-first commit linearizing `minSafeRevision = nextRevision` before RAM mutation. */
  async commitMutation(nextRevision: number): Promise<void> {
    if (this.stopped || !this.host.isServingActive() || this.currentTerm <= 0 || !this.hasValidLocalLease()) {
      this.stepDownIfActive('local_lease_expired_before_referee_commit');
      throw this.createError('Node is no longer the active leader.', 'NOT_ACTIVE_LEADER', 503);
    }
    const termAtStart = this.currentTerm;
    const termSignal = this.termAbortController?.signal;
    const reqStart = this.monotonicNowMs();
    try {
      const adv = await this.raceWithTermAbort(
        this.referee.renew({ term: termAtStart, minSafeRevision: nextRevision, signal: termSignal }),
        termSignal,
      );
      if (!adv.ok) {
        if (adv.reason === 'lease_lost') {
          this.stepDownToBackup('referee_commit_lease_lost');
          throw this.createError('Leader lease was lost during commit.', 'NOT_ACTIVE_LEADER', 503);
        }
        throw new Error('Malformed Referee renew response.');
      }
      if (this.stopped || this.currentTerm !== termAtStart || !this.host.isServingActive()) {
        throw this.createError('Stepped down during commit.', 'NOT_ACTIVE_LEADER', 503);
      }
      this.armLocalLeaseDeadline(reqStart, adv.leaseTtlMs);
      if (!this.hasValidLocalLease()) {
        this.stepDownToBackup('referee_commit_lease_expired_in_flight');
        throw this.createError('Leader lease expired during commit.', 'NOT_ACTIVE_LEADER', 503);
      }
      this.committedRevision = Math.max(this.committedRevision, nextRevision, adv.minSafeRevision);
    } catch (err) {
      if ((err as { code?: string })?.code === 'NOT_ACTIVE_LEADER') {
        this.stepDownToBackup('referee_commit_aborted_on_step_down');
        throw err;
      }
      this.stepDownToBackup('referee_commit_uncertain');
      throw this.createError('Unable to confirm mutation with external Referee.', 'REPLICATION_FENCE_FAILED', 503);
    }
  }

  async syncBackupToRevision(expectedRevision: number, timeoutMs = this.syncTimeoutMs): Promise<boolean> {
    if (!this.peerUrl || !this.options.notifyPath || this.stopped || !this.host.isServingActive()) return false;
    const expectedEpoch = this.host.getClusterEpoch();
    try {
      const termSignal = this.termAbortController?.signal;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const body = await this.postPeerJson<{ ok?: boolean; clusterEpoch?: number; stateRevision?: number }>(
        this.options.notifyPath,
        { mode: 'sync', expectedEpoch, expectedRevision } satisfies EnclavePeerNotifyRequest,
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

  async drainAndReleaseLease(timeoutMs = 15_000): Promise<{ synced: boolean; released: boolean }> {
    this.beginDrain();
    await Promise.all([this.host.waitForPendingMutations(), this.tickInFlight?.catch(() => {})]);
    if (this.host.getRole() !== 'active' || this.currentTerm <= 0 || !this.hasValidLocalLease()) {
      this.stop();
      return { synced: false, released: false };
    }
    const termToRelease = this.currentTerm;
    const finalRev = this.host.finalizeDrainRevision
      ? await this.host.finalizeDrainRevision()
      : this.host.getStateRevision();
    if (this.host.getRole() !== 'active' || this.currentTerm !== termToRelease || !this.hasValidLocalLease()) {
      this.stop();
      return { synced: false, released: false };
    }
    const synced = this.peerUrl ? await this.syncBackupToRevision(finalRev, timeoutMs).catch(() => false) : true;
    const stillOwnedTerm = this.currentTerm === termToRelease && this.hasValidLocalLease();
    const minSafe = synced ? Math.max(this.committedRevision, finalRev) : this.committedRevision;
    this.stepDownToBackup('planned_drain');
    let released = false;
    if (stillOwnedTerm) {
      released = await this.referee
        .release({ term: termToRelease, minSafeRevision: minSafe })
        .then(r => r.ok === true)
        .catch(() => false);
    }
    if (released && this.peerUrl && this.options.notifyPath) {
      await this.postPeerJson(
        this.options.notifyPath,
        { mode: 'takeover' } satisfies EnclavePeerNotifyRequest,
        AbortSignal.timeout(5_000),
      ).catch(() => {});
    }
    this.stop();
    return { synced, released };
  }

  async handlePeerNotify(options?: EnclavePeerNotifyRequest): Promise<boolean> {
    if (!this.peerUrl || this.stopped || this.draining || this.host.isDraining() || this.host.getRole() !== 'backup') {
      return false;
    }
    if (options?.mode === 'takeover') {
      await this.tickInFlight?.catch(() => {});
      if (this.stopped || this.draining || this.host.isDraining()) return false;
      await this.tick();
      return this.host.isServingActive();
    }
    const synced = await this.pullIfStale();
    if (!synced) return false;
    if (typeof options?.expectedEpoch === 'number' && this.host.getClusterEpoch() !== options.expectedEpoch)
      return false;
    if (typeof options?.expectedRevision === 'number' && this.host.getStateRevision() < options.expectedRevision)
      return false;
    return true;
  }

  async pullIfStale(knownPeer?: ObservedEnclavePeerHealth): Promise<boolean> {
    if (!this.peerUrl || !this.options.pullStateFromPeer || this.stopped || this.host.getRole() !== 'backup') {
      return false;
    }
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
            this.log(`${this.logPrefix} peer pull failed: ${err instanceof Error ? err.message : String(err)}`);
            lastOk = false;
          }
          peerHint = undefined;
        } while (this.pullRequestedAgain && !this.stopped && this.host.getRole() === 'backup');
        return lastOk;
      } finally {
        this.pullInFlight = undefined;
      }
    })();
    return this.pullInFlight;
  }

  async pullStateFromActive(knownPeer?: ObservedEnclavePeerHealth): Promise<boolean> {
    if (!this.peerUrl || !this.options.pullStateFromPeer || this.host.getRole() !== 'backup') return false;
    const peer = knownPeer?.active && knownPeer.peerPk ? knownPeer : await this.probePeer();
    if (!peer.active || !peer.peerPk) return false;
    if (
      this.hasSyncedInitialState &&
      peer.clusterEpoch === this.host.getClusterEpoch() &&
      peer.stateRevision <= this.host.getStateRevision()
    ) {
      return true;
    }
    const ok = await this.options.pullStateFromPeer(peer, () => this.stopped);
    if (ok) this.hasSyncedInitialState = true;
    return ok;
  }

  async probePeer(): Promise<ObservedEnclavePeerHealth> {
    if (!this.peerUrl) return { reachable: false, active: false, clusterEpoch: 0, stateRevision: 0 };
    try {
      const res = await this.fetchImpl(`${this.peerUrl}/healthz`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      });
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        if (body.ok) {
          const pkField = this.options.healthPkField ?? 'pkKL';
          const pk = typeof body[pkField] === 'string' && body[pkField] ? (body[pkField] as string) : undefined;
          return {
            reachable: true,
            active: body.role === 'active',
            ...(pk ? { peerPk: pk } : {}),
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

  private isPeerStrictlyFresher(peer: ObservedEnclavePeerHealth): boolean {
    if (!peer.reachable) return false;
    const localEpoch = this.host.getClusterEpoch();
    const localRev = this.host.getStateRevision();
    return peer.clusterEpoch > localEpoch || (peer.clusterEpoch === localEpoch && peer.stateRevision > localRev);
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.tickInFlight) return this.tickInFlight;
    this.tickInFlight = this.runTickOnce().finally(() => {
      this.tickInFlight = undefined;
    });
    return this.tickInFlight;
  }

  private async runTickOnce(): Promise<void> {
    if (this.stopped) return;

    // 1. Active leader path: renew exclusive Referee lease before monotonic local fence expires.
    if (this.host.getRole() === 'active') {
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
          if (res.reason === 'lease_lost') this.stepDownToBackup('referee_renew_lease_lost');
          return;
        }
        if (this.stopped || this.currentTerm !== termAtStart || this.host.getRole() !== 'active') return;
        this.armLocalLeaseDeadline(reqStart, res.leaseTtlMs);
        this.committedRevision = Math.max(this.committedRevision, res.minSafeRevision);
      } catch (err) {
        this.log(`${this.logPrefix} referee renew failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!this.hasValidLocalLease()) this.stepDownToBackup('referee_renew_timeout');
      }
      return;
    }

    // 2. HA backup path (skipped in standalone mode where peerUrl is undefined).
    if (this.peerUrl) {
      const peer = await this.probePeer();
      if (peer.active) {
        this.yieldTicks = 0;
        this.consecutiveStaleTicks = 0;
        if (
          !this.hasSyncedInitialState ||
          peer.clusterEpoch !== this.host.getClusterEpoch() ||
          peer.stateRevision > this.host.getStateRevision()
        ) {
          await this.pullIfStale(peer);
        }
        this.backupRefereeCheckTicks += 1;
        if (this.backupRefereeCheckTicks >= this.maxYieldTicks) {
          this.backupRefereeCheckTicks = 0;
          await this.referee.status().catch(err => {
            this.log(
              `${this.logPrefix} backup referee health check failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
        return;
      }
      if (this.isPeerStrictlyFresher(peer)) {
        this.yieldTicks += 1;
        if (this.yieldTicks < this.maxYieldTicks) {
          this.consecutiveStaleTicks = 0;
          return;
        }
      } else {
        this.yieldTicks = 0;
      }
    }

    // 3. No active peer (or standalone mode): acquire exclusive Referee leader lease.
    const stoppingOrDraining = () => this.stopped || this.draining || this.host.isDraining();
    const activateLeader = async (
      acq: { term: number; clusterEpoch: number; minSafeRevision: number; leaseTtlMs: number },
      reqStart: number,
      label: string,
    ): Promise<void> => {
      if (stoppingOrDraining()) {
        await this.referee.release({ term: acq.term, minSafeRevision: acq.minSafeRevision }).catch(() => {});
        return;
      }
      if (this.monotonicNowMs() >= reqStart + Math.max(0, acq.leaseTtlMs - this.safetyMarginMs)) {
        this.log(`${this.logPrefix} acquired Referee lease already expired locally; staying backup`);
        return;
      }
      this.yieldTicks = 0;
      this.consecutiveStaleTicks = 0;
      this.host.setClusterEpoch(acq.clusterEpoch);
      this.termAbortController?.abort();
      this.termAbortController = new AbortController();
      this.currentTerm = acq.term;
      this.committedRevision = acq.minSafeRevision;
      this.host.startLeaderTerm(acq.term);
      this.armLocalLeaseDeadline(reqStart, acq.leaseTtlMs);
      this.host.promoteToActive();
      this.log(label);
    };

    try {
      if (stoppingOrDraining()) return;
      const reqStart = this.monotonicNowMs();
      const acq = await this.referee.acquire({
        clusterEpoch: this.host.getClusterEpoch(),
        stateRevision: this.host.getStateRevision(),
        allowFreshEpoch: !this.peerUrl,
      });
      if (acq.ok) {
        await activateLeader(
          acq,
          reqStart,
          `${this.logPrefix} acquired exclusive Referee lease (term=${acq.term}, epoch=${acq.clusterEpoch}, rev=${this.host.getStateRevision()})`,
        );
        return;
      }
      if (stoppingOrDraining() || acq.reason !== 'stale_state' || !this.peerUrl) {
        this.consecutiveStaleTicks = 0;
        return;
      }
      const caughtUpToReferee = () =>
        this.host.getClusterEpoch() > acq.clusterEpoch ||
        (this.host.getClusterEpoch() === acq.clusterEpoch && this.host.getStateRevision() >= acq.minSafeRevision);
      if (caughtUpToReferee()) {
        this.consecutiveStaleTicks = 0;
        return;
      }
      this.consecutiveStaleTicks += 1;
      if (this.consecutiveStaleTicks < this.staleEpochConfirmTicks) return;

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
      this.host.resetStateForNewEpoch(0);
      this.hasSyncedInitialState = false;
      const freshStart = this.monotonicNowMs();
      const freshAcq = await this.referee.acquire({ clusterEpoch: 0, stateRevision: 0, allowFreshEpoch: true });
      if (freshAcq.ok) {
        if (!stoppingOrDraining()) {
          this.host.resetStateForNewEpoch(
            freshAcq.clusterEpoch,
            this.options.fenceWakesOnFreshEpoch ? { fenceWakes: true } : undefined,
          );
        }
        await activateLeader(
          { ...freshAcq, minSafeRevision: 0 },
          freshStart,
          `${this.logPrefix} wiped stale RAM and acquired fresh Referee epoch=${freshAcq.clusterEpoch} term=${freshAcq.term}`,
        );
      }
    } catch (err) {
      this.log(`${this.logPrefix} referee acquire failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = undefined;
    }
    this.stepDownToBackup('stopped');
    this.host.setActiveFenceGuard(undefined);
    if (this.tickInFlight) {
      void this.tickInFlight.finally(() => this.referee.zeroize?.());
    } else {
      this.referee.zeroize?.();
    }
  }
}
