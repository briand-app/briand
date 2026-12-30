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

const KEY_LOCKER_WAS_ENROLLED_PREFIX = 'briand.keyLocker.wasEnrolled.';
const keyLockerWasEnrolledState = new Map<string, boolean>();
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
  const hadCached = Boolean(entry.cached);
  entry.epoch += 1;
  entry.inFlight = undefined;
  if (options.clearCached) {
    entry.cached = undefined;
  }
  return hadCached;
}

function clearAllCachedKeyLockerStatus(): void {
  let hadAnyCached = false;
  for (const entry of keyLockerOwnerEntries.values()) {
    if (invalidateOwnerEntry(entry, { clearCached: true })) {
      hadAnyCached = true;
    }
  }
  if (hadAnyCached) notifyKeyLockerStatus();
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

export function readKeyLockerWasEnrolled(ownerDid?: string): boolean {
  if (!ownerDid) return false;
  if (keyLockerWasEnrolledState.has(ownerDid)) return keyLockerWasEnrolledState.get(ownerDid)!;
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem(KEY_LOCKER_WAS_ENROLLED_PREFIX + ownerDid) : null;
    const value = raw === '1';
    keyLockerWasEnrolledState.set(ownerDid, value);
    return value;
  } catch {
    return false;
  }
}

export function writeKeyLockerWasEnrolled(ownerDid: string, wasEnrolled: boolean): void {
  keyLockerWasEnrolledState.set(ownerDid, wasEnrolled);
  try {
    if (typeof localStorage !== 'undefined') {
      if (wasEnrolled) localStorage.setItem(KEY_LOCKER_WAS_ENROLLED_PREFIX + ownerDid, '1');
      else localStorage.removeItem(KEY_LOCKER_WAS_ENROLLED_PREFIX + ownerDid);
    }
  } catch {
    /* ignore storage quota / private-browsing errors */
  }
  notifyKeyLockerStatus();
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

function syncKeyLockerWasEnrolled(
  ownerDid: string,
  status: KeyLockerOwnerStatus,
  options?: { clearWasEnrolled?: boolean; notifyIfUnchanged?: boolean },
): void {
  if (options?.clearWasEnrolled || (status.available && status.zeroStorageOptOut)) {
    writeKeyLockerWasEnrolled(ownerDid, false);
    return;
  }
  if (status.available && status.enrolled) {
    writeKeyLockerWasEnrolled(ownerDid, true);
    return;
  }
  if (options?.notifyIfUnchanged) {
    notifyKeyLockerStatus();
  }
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
  options?: { clearWasEnrolled?: boolean; sessionId?: string; advanceEpoch?: boolean },
): void {
  ensureTransportCloseSubscription();
  const entry = getOrCreateOwnerEntry(ownerDid);
  if (options?.advanceEpoch) {
    invalidateOwnerEntry(entry, { clearCached: false });
  }
  entry.cached = {
    status,
    sessionId: options?.sessionId ?? confidentialTransport.getActiveSessionId(),
    fetchedAtMs: Date.now(),
  };
  syncKeyLockerWasEnrolled(ownerDid, status, {
    clearWasEnrolled: options?.clearWasEnrolled,
    notifyIfUnchanged: true,
  });
}

export function resetKeyLockerStatusCacheForTesting(): void {
  keyLockerWasEnrolledState.clear();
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
      interactiveDelegateDid: string;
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
  res: { status?: Omit<KeyLockerOwnerStatus, 'available'>; [key: string]: unknown };
}> {
  const startSessionId = confidentialTransport.getActiveSessionId();
  try {
    return { startSessionId, res: await sendSealedKeyLockerAction(action) };
  } catch (err) {
    maybeRefreshOnAmbiguousActionError(ownerDid, err);
    throw err;
  }
}

function applyActionStatusIfSessionUnchanged(
  ownerDid: string,
  startSessionId: string | undefined,
  status: KeyLockerOwnerStatus,
  options?: { clearWasEnrolled?: boolean },
): void {
  if (confidentialTransport.isSessionOpen(ownerDid) && confidentialTransport.getActiveSessionId() === startSessionId) {
    updateCachedKeyLockerStatus(ownerDid, status, {
      sessionId: startSessionId,
      advanceEpoch: true,
      ...(options?.clearWasEnrolled ? { clearWasEnrolled: true } : {}),
    });
    return;
  }
  const entry = getOrCreateOwnerEntry(ownerDid);
  const hadCached = invalidateOwnerEntry(entry, { clearCached: true });
  syncKeyLockerWasEnrolled(ownerDid, status, {
    clearWasEnrolled: options?.clearWasEnrolled,
    notifyIfUnchanged: hadCached,
  });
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
 * Mints a dedicated narrow Key Locker delegate via the user's Enbox wallet, attests Key Locker offline
 * in WASM, and HPKE-seals the static `{ delegatedDwnSession, K_user }` bundle directly to Key Locker.
 */
export async function enrollKeyLocker(
  ownerDid: string,
  options?: {
    grantGeneration?: number;
    permittedWakeReasons?: KeyLockerWakeReason[];
  },
): Promise<KeyLockerOwnerStatus> {
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error('Wait for your private workspace to finish connecting before enabling background wakes.');
  }
  const currentStatus = await getKeyLockerStatus();
  if (!currentStatus.available) {
    throw new Error('Key Locker is currently unavailable for this workspace.');
  }
  const nextGen = Math.max(
    1,
    options?.grantGeneration ?? 1,
    currentStatus.nextGrantGeneration ?? 1,
    (currentStatus.grantGeneration ?? 0) + 1,
  );

  const api = await browserData.access(ownerDid);
  const { record: userKey } = await ensureWorkspaceUserKey(api, ownerDid);
  const minted = await browserData.mintDedicatedKeyLockerSession(ownerDid);
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error('Your private workspace disconnected during wallet approval. Retry once reconnected.');
  }

  // Only clear opt-out when actually set (avoids an unnecessary extra TDX attestation + HPKE round-trip
  // and avoids clearing opt-out prematurely if the user cancels the wallet approval dialog).
  if (currentStatus.zeroStorageOptOut || readStoredKeyLockerOptOut(ownerDid)) {
    await setKeyLockerOptOutSealed(ownerDid, false);
    if (!confidentialTransport.isSessionOpen(ownerDid)) {
      throw new Error(
        'Your private workspace disconnected while updating Key Locker settings. Retry once reconnected.',
      );
    }
  }

  const now = Date.now();
  const { startSessionId, res } = await runSealedOwnerAction(ownerDid, {
    action: 'put_bundle',
    interactiveDelegateDid: minted.interactiveDelegateDid,
    bundle: {
      ownerDid: minted.ownerDid,
      keyId: userKey.keyId,
      kUser: userKey.kUser,
      delegatedDwnSession: minted.delegatedDwnSession,
      allowedProtocols: minted.allowedProtocols,
      grantGeneration: nextGen,
      issuedAt: now,
      expiresAt: minted.expiresAt,
      permittedWakeReasons: options?.permittedWakeReasons ?? ['routine', 'memory.dream', 'push', 'mcp'],
    },
  });
  if (res.stored !== true) {
    if (res.status && typeof res.status === 'object') {
      applyActionStatusIfSessionUnchanged(
        ownerDid,
        startSessionId,
        normalizeActionStatus(res.status, { enrolled: false, zeroStorageOptOut: false }),
      );
    }
    throw new Error(
      typeof res.reason === 'string' && res.reason
        ? `Key Locker did not store the background permission (${res.reason}).`
        : 'Key Locker did not store the background permission.',
    );
  }
  const status = normalizeActionStatus(res.status, { enrolled: true, zeroStorageOptOut: false });
  applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, status);
  return status;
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
  const { startSessionId, res } = await runSealedOwnerAction(ownerDid, {
    action: 'set_opt_out',
    ownerDid,
    optOut,
  });
  const status = normalizeActionStatus(res.status, { enrolled: false, zeroStorageOptOut: optOut });
  // Update cached live Key Locker status immediately after Key Locker confirms (even if relay mirror fails transiently).
  applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, status, { clearWasEnrolled: optOut });
  await confidentialTransport.setKeyLockerOptOut(ownerDid, optOut);
  return status;
}

/** Cryptographically shreds and purges the owner's stored static bundle inside Key Locker RAM. */
export async function purgeKeyLockerBundle(ownerDid: string): Promise<KeyLockerOwnerStatus> {
  if (!confidentialTransport.isSessionOpen(ownerDid)) {
    throw new Error('Wait for your private workspace to finish connecting before removing background permission.');
  }
  const { startSessionId, res } = await runSealedOwnerAction(ownerDid, {
    action: 'purge',
    ownerDid,
    shredNow: true,
  });
  const status = normalizeActionStatus(res.status, { enrolled: false, zeroStorageOptOut: false });
  applyActionStatusIfSessionUnchanged(ownerDid, startSessionId, status, { clearWasEnrolled: true });
  return status;
}

/** Returns true when Key Locker wakes are enabled and not yet configured for `'mcp'`. */
export function needsKeyLockerMcpWake(opts: {
  keyLockerEnabled: boolean;
  optOut: boolean;
  status: KeyLockerOwnerStatus | null;
}): boolean {
  if (!opts.keyLockerEnabled) return false;
  if (opts.optOut) return true;
  if (!opts.status || !opts.status.available) return false;
  return (
    !opts.status.enrolled ||
    (opts.status.permittedWakeReasons !== undefined && !opts.status.permittedWakeReasons.includes('mcp'))
  );
}
