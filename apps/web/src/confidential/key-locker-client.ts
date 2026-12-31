import { browserData } from '../enbox';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  computeEnvelopeSenderAuth,
  generateChallengeB,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  type AttestationEvidenceBundle,
  type ConfidentialChannelBinding,
} from './contracts';
import { confidentialTransport, readStoredKeyLockerOptOut } from './transport';
import { ensureWorkspaceUserKey } from './vault';
import { verificationStore, verifyKeyLockerAttestation } from './verifier';

export type KeyLockerWakeReason = 'routine' | 'memory.dream' | 'push' | 'mcp' | 'interactive_recovery';

export interface KeyLockerOwnerStatus {
  available: boolean;
  enrolled: boolean;
  zeroStorageOptOut: boolean;
  nextGrantGeneration?: number;
  keyVersion?: number;
  grantGeneration?: number;
  expiresAt?: number;
  permittedWakeReasons?: KeyLockerWakeReason[];
  updatedAt?: number;
}

const DEFAULT_WAKE_REASONS: KeyLockerWakeReason[] = ['routine', 'memory.dream', 'push', 'mcp'];

interface KeyLockerOwnerEntry {
  cached?: {
    status: KeyLockerOwnerStatus;
    sessionId?: string;
    fetchedAtMs: number;
  };
  inFlight?: {
    sessionId?: string;
    promise: Promise<KeyLockerOwnerStatus | null>;
  };
  autoEnrollInFlight?: {
    sessionId?: string;
    promise: Promise<KeyLockerOwnerStatus | null>;
  };
  autoEnrollError?: {
    sessionId?: string;
    message: string;
  };
  epoch: number;
}
const keyLockerOwnerEntries = new Map<string, KeyLockerOwnerEntry>();
const keyLockerStatusListeners = new Set<() => void>();
let subscribedTransportClose = false;

function getOrCreateOwnerEntry(ownerDid: string): KeyLockerOwnerEntry {
  let entry = keyLockerOwnerEntries.get(ownerDid);
  if (!entry) {
    entry = { epoch: 0 };
    keyLockerOwnerEntries.set(ownerDid, entry);
  }
  return entry;
}

function notifyKeyLockerStatus(): void {
  for (const listener of keyLockerStatusListeners) listener();
}

function invalidateOwnerEntry(entry: KeyLockerOwnerEntry, options: { clearCached: boolean }): boolean {
  const hadState = Boolean(entry.cached || entry.autoEnrollInFlight || entry.autoEnrollError);
  entry.epoch += 1;
  entry.inFlight = undefined;
  entry.autoEnrollInFlight = undefined;
  entry.autoEnrollError = undefined;
  if (options.clearCached) {
    entry.cached = undefined;
  }
  return hadState;
}

function clearAllCachedKeyLockerStatus(): void {
  let hadAny = false;
  for (const entry of keyLockerOwnerEntries.values()) {
    if (invalidateOwnerEntry(entry, { clearCached: true })) {
      hadAny = true;
    }
  }
  if (hadAny) notifyKeyLockerStatus();
}

function ensureTransportCloseSubscription(): void {
  if (subscribedTransportClose) return;
  subscribedTransportClose = true;
  confidentialTransport.subscribeClose(closedOwner => {
    if (closedOwner) {
      const entry = keyLockerOwnerEntries.get(closedOwner);
      if (entry && invalidateOwnerEntry(entry, { clearCached: true })) {
        notifyKeyLockerStatus();
      }
    } else {
      clearAllCachedKeyLockerStatus();
    }
  });
  verificationStore.subscribe(() => {
    if (verificationStore.getSnapshot().phase === 'idle') {
      clearAllCachedKeyLockerStatus();
    }
  });
}

export function subscribeKeyLockerStatus(listener: () => void): () => void {
  ensureTransportCloseSubscription();
  keyLockerStatusListeners.add(listener);
  return () => {
    keyLockerStatusListeners.delete(listener);
  };
}

export function getCachedKeyLockerStatus(ownerDid?: string): KeyLockerOwnerStatus | null {
  if (!ownerDid) return null;
  const cached = keyLockerOwnerEntries.get(ownerDid)?.cached;
  if (!cached) return null;
  const currentSessionId = confidentialTransport.getActiveSessionId();
  if (cached.sessionId !== currentSessionId) {
    return null;
  }
  return cached.status;
}

export function isKeyLockerAutoEnrolling(ownerDid?: string): boolean {
  if (!ownerDid) return false;
  const inflight = keyLockerOwnerEntries.get(ownerDid)?.autoEnrollInFlight;
  if (!inflight) return false;
  return inflight.sessionId === confidentialTransport.getActiveSessionId();
}

export function getKeyLockerAutoEnrollError(ownerDid?: string): string {
  if (!ownerDid) return '';
  const err = keyLockerOwnerEntries.get(ownerDid)?.autoEnrollError;
  if (!err) return '';
  return err.sessionId === confidentialTransport.getActiveSessionId() ? err.message : '';
}

export function normalizeActionStatus(
  raw: Omit<KeyLockerOwnerStatus, 'available'> | undefined,
  defaults: { enrolled: boolean; zeroStorageOptOut: boolean },
): KeyLockerOwnerStatus {
  return {
    ...(raw ?? {}),
    available: true,
    enrolled: Boolean(raw?.enrolled ?? defaults.enrolled),
    zeroStorageOptOut: Boolean(raw?.zeroStorageOptOut ?? defaults.zeroStorageOptOut),
  };
}

function updateCachedKeyLockerStatus(
  ownerDid: string,
  status: KeyLockerOwnerStatus,
  options?: { sessionId?: string; advanceEpoch?: boolean },
): void {
  ensureTransportCloseSubscription();
  const entry = getOrCreateOwnerEntry(ownerDid);
  if (options?.advanceEpoch) {
    entry.epoch += 1;
    entry.inFlight = undefined;
  }
  entry.cached = {
    status,
    sessionId: options?.sessionId ?? confidentialTransport.getActiveSessionId(),
    fetchedAtMs: Date.now(),
  };
  if (status.enrolled || status.zeroStorageOptOut) {
    entry.autoEnrollError = undefined;
  }
  notifyKeyLockerStatus();
}

export function resetKeyLockerStatusCacheForTesting(): void {
  keyLockerOwnerEntries.clear();
  notifyKeyLockerStatus();
}

/**
 * Fetches and caches live Key Locker status scoped to the active confidential session,
 * deduplicating concurrent requests strictly within the same session and supporting
 * throttled focus rechecks via `minIntervalMs`.
 */
export async function refreshKeyLockerStatus(
  ownerDid: string,
  options?: { minIntervalMs?: number },
): Promise<KeyLockerOwnerStatus | null> {
  ensureTransportCloseSubscription();
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    return null;
  }
  const activeSessionId = confidentialTransport.getActiveSessionId();
  const entry = getOrCreateOwnerEntry(ownerDid);
  if (
    options?.minIntervalMs &&
    entry.cached &&
    entry.cached.sessionId === activeSessionId &&
    Date.now() - entry.cached.fetchedAtMs < options.minIntervalMs
  ) {
    return entry.cached.status;
  }
  if (entry.inFlight && entry.inFlight.sessionId === activeSessionId) {
    return entry.inFlight.promise;
  }
  const startEpoch = entry.epoch;
  const reqPromise = getKeyLockerStatus()
    .then(status => {
      // Drop stale response if transport closed or switched to a different owner/session while in flight.
      const nowSessionId = confidentialTransport.getActiveSessionId();
      if (
        entry.epoch !== startEpoch ||
        nowSessionId !== activeSessionId ||
        !confidentialTransport.isSessionOpen(ownerDid)
      ) {
        return null;
      }
      updateCachedKeyLockerStatus(ownerDid, status, { sessionId: activeSessionId });
      return status;
    })
    .catch(() => null)
    .finally(() => {
      if (entry.inFlight?.promise === reqPromise) {
        entry.inFlight = undefined;
      }
    });
  entry.inFlight = { sessionId: activeSessionId, promise: reqPromise };
  return reqPromise;
}

interface KeyLockerAttestationPayload {
  sessionId: string;
  challengeB: string;
  pkKL: string;
  evidence: AttestationEvidenceBundle;
}

type BrowserKeyLockerActionPayload =
  | {
      action: 'put_bundle';
      bundle: {
        ownerDid: string;
        keyId: string;
        kUser: string;
        delegatedDwnSession: Record<string, unknown>;
        allowedProtocols: string[];
        grantGeneration: number;
        issuedAt: number;
        expiresAt: number;
        permittedWakeReasons: KeyLockerWakeReason[];
      };
    }
  | {
      action: 'set_opt_out';
      ownerDid: string;
      optOut: boolean;
    }
  | {
      action: 'purge';
      ownerDid: string;
      shredNow?: boolean;
      grantGeneration?: number;
    };

async function readJsonOrThrow<T>(res: Response, fallbackMessage: string): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof data.error === 'string' && data.error ? data.error : fallbackMessage;
    const err = new Error(message) as Error & { status?: number; code?: string };
    err.status = res.status;
    if (typeof data.code === 'string' && data.code) err.code = data.code;
    throw err;
  }
  return data as T;
}

function maybeRefreshOnAmbiguousActionError(ownerDid: string, err: unknown): void {
  const status = (err as { status?: unknown } | undefined)?.status;
  const code = (err as { code?: unknown } | undefined)?.code;
  if (
    code === 'REPLICATION_FENCE_FAILED' ||
    (typeof status === 'number' && status >= 500) ||
    typeof status !== 'number'
  ) {
    const entry = getOrCreateOwnerEntry(ownerDid);
    if (invalidateOwnerEntry(entry, { clearCached: true })) {
      notifyKeyLockerStatus();
    }
    if (confidentialTransport.isSessionOpen(ownerDid)) {
      void refreshKeyLockerStatus(ownerDid);
    }
  }
}

async function runSealedOwnerAction(
  ownerDid: string,
  action: BrowserKeyLockerActionPayload,
): Promise<{
  startSessionId: string | undefined;
  startEpoch: number;
  res: { status?: Omit<KeyLockerOwnerStatus, 'available'>; [key: string]: unknown };
}> {
  const startSessionId = confidentialTransport.getActiveSessionId();
  const startEpoch = getOrCreateOwnerEntry(ownerDid).epoch;
  try {
    return { startSessionId, startEpoch, res: await sendSealedKeyLockerAction(action) };
  } catch (err) {
    maybeRefreshOnAmbiguousActionError(ownerDid, err);
    throw err;
  }
}

function applyActionStatusIfSessionUnchanged(
  ownerDid: string,
  startSessionId: string | undefined,
  startEpoch: number,
  status: KeyLockerOwnerStatus,
): void {
  const entry = getOrCreateOwnerEntry(ownerDid);
  if (
    entry.epoch === startEpoch &&
    confidentialTransport.isSessionOpen(ownerDid) &&
    confidentialTransport.getActiveSessionId() === startSessionId
  ) {
    updateCachedKeyLockerStatus(ownerDid, status, {
      sessionId: startSessionId,
      advanceEpoch: true,
    });
    return;
  }
  if (entry.epoch !== startEpoch) {
    return;
  }
  const hadState = invalidateOwnerEntry(entry, { clearCached: true });
  if (hadState) notifyKeyLockerStatus();
  if (confidentialTransport.isSessionOpen(ownerDid)) {
    void refreshKeyLockerStatus(ownerDid);
  }
}

/** Fetches non-secret Key Locker enrollment metadata via the verified worker channel. */
export async function getKeyLockerStatus(): Promise<KeyLockerOwnerStatus> {
  const res = await confidentialTransport.encryptedFetch('/confidential/key-locker/status', { method: 'GET' });
  return readJsonOrThrow<KeyLockerOwnerStatus>(res, 'Could not read Key Locker status.');
}

/**
 * Performs a fresh offline WASM Intel TDX attestation of the Key Locker VM (enforcing `role: 'key-locker'`,
 * 2-of-3 cosigning, and the 48-hour Sigstore Rekor cooling-off window), then HPKE-seals `action`
 * directly to Key Locker's attested `pkKL` so the proxying worker VM can never read or forge it.
 */
export async function sendSealedKeyLockerAction(
  action: BrowserKeyLockerActionPayload,
  options?: {
    verifyAttestation?: typeof verifyKeyLockerAttestation;
    encryptedFetch?: typeof confidentialTransport.encryptedFetch;
  },
): Promise<{ status?: Omit<KeyLockerOwnerStatus, 'available'>; [key: string]: unknown }> {
  const encryptedFetch = options?.encryptedFetch ?? confidentialTransport.encryptedFetch.bind(confidentialTransport);
  const verifyFn = options?.verifyAttestation ?? verifyKeyLockerAttestation;

  const challengeB = generateChallengeB();
  const browserKeys = await generateX25519RawKeyPair();

  const attRes = await encryptedFetch('/confidential/key-locker/attestation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeB, pkB: browserKeys.publicKeyBase64Url }),
  });
  const att = await readJsonOrThrow<KeyLockerAttestationPayload>(
    attRes,
    'Could not obtain Key Locker attestation evidence.',
  );
  if (att.challengeB !== challengeB || !att.pkKL || !att.sessionId || !att.evidence) {
    throw new Error('Malformed Key Locker attestation response.');
  }

  const verified = await verifyFn({
    evidence: att.evidence,
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    sessionId: att.sessionId,
  });
  if (!verified.ok) {
    throw new Error(verified.userMessage || verified.reason || 'Key Locker hardware verification failed.');
  }
  if (att.evidence.pkW !== att.pkKL) {
    throw new Error('Key Locker public key did not match verified TDX attestation evidence.');
  }

  const binding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: att.sessionId,
    quoteHash: verified.quoteHash,
    challengeB,
    pkB: browserKeys.publicKeyBase64Url,
    pkW: att.pkKL,
    role: 'browser',
    peerRole: 'key-locker',
  };
  const sealedAction = await sealWorkerCredentials(binding, att.pkKL, action);
  const senderAuth = await computeEnvelopeSenderAuth(browserKeys.privateKey, att.pkKL, binding, sealedAction);

  const actRes = await encryptedFetch('/confidential/key-locker/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeB, sealedAction, senderAuth }),
  });
  return readJsonOrThrow(actRes, 'Key Locker rejected the sealed request.');
}

/**
 * Exports the active wallet session in memory (zero extra wallet prompts), filters it to the
 * Key Locker allowlist, attests Key Locker offline in WASM, and HPKE-seals the static
 * `{ delegatedDwnSession, K_user }` bundle directly to Key Locker RAM.
 */
export async function enrollKeyLocker(
  ownerDid: string,
  options?: {
    grantGeneration?: number;
    permittedWakeReasons?: KeyLockerWakeReason[];
    currentStatus?: KeyLockerOwnerStatus;
    /** Clear an existing zero-storage opt-out before enrolling (only for explicit Settings actions). */
    clearOptOut?: boolean;
  },
): Promise<KeyLockerOwnerStatus> {
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error('Wait for your private workspace to finish connecting before enabling background wakes.');
  }
  const currentStatus = options?.currentStatus ?? (await getKeyLockerStatus());
  if (!currentStatus.available) {
    throw new Error('Key Locker is currently unavailable for this workspace.');
  }
  const isOptedOut = currentStatus.zeroStorageOptOut || readStoredKeyLockerOptOut(ownerDid);
  if (isOptedOut && !options?.clearOptOut) {
    return currentStatus;
  }

  const nextGen = Math.max(
    1,
    options?.grantGeneration ?? 1,
    currentStatus.nextGrantGeneration ?? 1,
    (currentStatus.grantGeneration ?? 0) + 1,
  );

  const api = await browserData.access(ownerDid);
  const { record: userKey } = await ensureWorkspaceUserKey(api, ownerDid);
  const prepared = await browserData.exportKeyLockerSessionPayload(ownerDid);
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error('Your private workspace disconnected before background access could be synced.');
  }

  if (isOptedOut && options?.clearOptOut) {
    await setKeyLockerOptOutSealed(ownerDid, false);
    if (!confidentialTransport.isSessionOpen(ownerDid)) {
      throw new Error(
        'Your private workspace disconnected while updating Key Locker settings. Retry once reconnected.',
      );
    }
  } else if (!options?.clearOptOut && readStoredKeyLockerOptOut(ownerDid)) {
    return currentStatus;
  }

  const now = Date.now();
  const { startSessionId, startEpoch, res } = await runSealedOwnerAction(ownerDid, {
    action: 'put_bundle',
    bundle: {
      ownerDid: prepared.ownerDid,
      keyId: userKey.keyId,
      kUser: userKey.kUser,
      delegatedDwnSession: prepared.delegatedDwnSession,
      allowedProtocols: prepared.allowedProtocols,
      grantGeneration: nextGen,
      issuedAt: now,
      expiresAt: prepared.expiresAt,
      permittedWakeReasons: options?.permittedWakeReasons ?? DEFAULT_WAKE_REASONS,
    },
  });
  if (res.stored !== true) {
    const fallbackOptOut = res.reason === 'zero_storage_opt_out';
    const nextStatus = normalizeActionStatus(res.status, {
      enrolled: false,
      zeroStorageOptOut: fallbackOptOut,
    });
    if (res.status && typeof res.status === 'object') {
      applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, startEpoch, nextStatus);
    }
    if (fallbackOptOut && !options?.clearOptOut) {
      return nextStatus;
    }
    throw new Error(
      typeof res.reason === 'string' && res.reason
        ? `Key Locker did not store the background permission (${res.reason}).`
        : 'Key Locker did not store the background permission.',
    );
  }
  const status = normalizeActionStatus(res.status, { enrolled: true, zeroStorageOptOut: false });
  applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, startEpoch, status);
  return status;
}

function hasAllDefaultWakeReasons(status: KeyLockerOwnerStatus): boolean {
  if (!Array.isArray(status.permittedWakeReasons)) return false;
  return DEFAULT_WAKE_REASONS.every(reason => status.permittedWakeReasons!.includes(reason));
}

function needsAutoEnrollmentForStatus(status: KeyLockerOwnerStatus, options?: { forceRefresh?: boolean }): boolean {
  if (!status.available || status.zeroStorageOptOut) return false;
  if (!status.enrolled) return true;
  if (!hasAllDefaultWakeReasons(status)) return true;
  if (options?.forceRefresh) return true;
  const sessionExpiresRaw = browserData.getSnapshot().expiresAt;
  const sessionExpiresMs = typeof sessionExpiresRaw === 'string' ? Date.parse(sessionExpiresRaw) : Number.NaN;
  if (Number.isFinite(sessionExpiresMs) && status.expiresAt && sessionExpiresMs > status.expiresAt + 60_000) {
    return true;
  }
  return false;
}

/**
 * Silently ensures the owner's filtered wallet session is sealed in Key Locker RAM whenever
 * background access is not paused in Settings. Deduplicates concurrent runs per session,
 * gracefully recovers from multi-tab generation races, and never throws to disrupt chat.
 */
export async function ensureKeyLockerAutoEnrolled(
  ownerDid: string,
  options?: { forceRefresh?: boolean; currentStatus?: KeyLockerOwnerStatus | null },
): Promise<KeyLockerOwnerStatus | null> {
  ensureTransportCloseSubscription();
  if (!ownerDid || !confidentialTransport.isSessionOpen(ownerDid) || readStoredKeyLockerOptOut(ownerDid)) {
    return null;
  }
  const activeSessionId = confidentialTransport.getActiveSessionId();
  const entry = getOrCreateOwnerEntry(ownerDid);
  if (entry.autoEnrollInFlight && entry.autoEnrollInFlight.sessionId === activeSessionId) {
    if (!options?.forceRefresh) {
      return entry.autoEnrollInFlight.promise;
    }
    await entry.autoEnrollInFlight.promise.catch(() => null);
    if (
      !confidentialTransport.isSessionOpen(ownerDid) ||
      confidentialTransport.getActiveSessionId() !== activeSessionId
    ) {
      return null;
    }
    if (readStoredKeyLockerOptOut(ownerDid)) return null;
  }

  const startEpoch = entry.epoch;
  const work = (async (): Promise<KeyLockerOwnerStatus | null> => {
    const status = options?.currentStatus ?? (await refreshKeyLockerStatus(ownerDid));
    if (
      !status ||
      entry.epoch !== startEpoch ||
      !confidentialTransport.isSessionOpen(ownerDid) ||
      confidentialTransport.getActiveSessionId() !== activeSessionId
    ) {
      return status;
    }
    if (!needsAutoEnrollmentForStatus(status, options)) {
      if (entry.autoEnrollError) {
        entry.autoEnrollError = undefined;
        notifyKeyLockerStatus();
      }
      return status;
    }
    try {
      return await enrollKeyLocker(ownerDid, { currentStatus: status });
    } catch (err) {
      const code = (err as { code?: unknown } | undefined)?.code;
      const httpStatus = (err as { status?: unknown } | undefined)?.status;
      if (code === 'STALE_GRANT_GENERATION' || httpStatus === 409) {
        const refreshed = await refreshKeyLockerStatus(ownerDid);
        if (refreshed?.enrolled && !options?.forceRefresh) {
          return refreshed;
        }
        if (refreshed && needsAutoEnrollmentForStatus(refreshed, options)) {
          try {
            return await enrollKeyLocker(ownerDid, { currentStatus: refreshed });
          } catch (retryErr) {
            err = retryErr;
          }
        }
      }
      if (
        confidentialTransport.isSessionOpen(ownerDid) &&
        confidentialTransport.getActiveSessionId() === activeSessionId &&
        !readStoredKeyLockerOptOut(ownerDid)
      ) {
        entry.autoEnrollError = {
          sessionId: activeSessionId,
          message: err instanceof Error ? err.message : 'Could not sync background access right now.',
        };
        notifyKeyLockerStatus();
      }
      return null;
    }
  })().finally(() => {
    if (entry.autoEnrollInFlight?.promise === work) {
      entry.autoEnrollInFlight = undefined;
      notifyKeyLockerStatus();
    }
  });

  entry.autoEnrollInFlight = { sessionId: activeSessionId, promise: work };
  notifyKeyLockerStatus();
  return work;
}

/**
 * Sends an HPKE-sealed `set_opt_out` to Key Locker FIRST (so a failed Key Locker write or
 * closed session can never leave a stored bundle in RAM while the UI/relay claims opt-out),
 * then mirrors the zero-storage opt-out flag on Cloudflare relay policy.
 */
export async function setKeyLockerOptOutSealed(ownerDid: string, optOut: boolean): Promise<KeyLockerOwnerStatus> {
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error(
      optOut
        ? 'Wait for your private workspace to finish connecting so your stored Key Locker permission can be deleted.'
        : 'Wait for your private workspace to finish connecting before updating Key Locker settings.',
    );
  }
  const { startSessionId, startEpoch, res } = await runSealedOwnerAction(ownerDid, {
    action: 'set_opt_out',
    ownerDid,
    optOut,
  });
  const status = normalizeActionStatus(res.status, { enrolled: false, zeroStorageOptOut: optOut });
  // Update cached live Key Locker status immediately after Key Locker confirms (even if relay mirror fails transiently).
  applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, startEpoch, status);
  await confidentialTransport.setKeyLockerOptOut(ownerDid, optOut);
  return status;
}

/** Cryptographically shreds and purges the owner's stored static bundle inside Key Locker RAM. */
export async function purgeKeyLockerBundle(ownerDid: string): Promise<KeyLockerOwnerStatus> {
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error('Wait for your private workspace to finish connecting before removing background permission.');
  }
  const { startSessionId, startEpoch, res } = await runSealedOwnerAction(ownerDid, {
    action: 'purge',
    ownerDid,
    shredNow: true,
  });
  const status = normalizeActionStatus(res.status, { enrolled: false, zeroStorageOptOut: false });
  applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, startEpoch, status);
  return status;
}
