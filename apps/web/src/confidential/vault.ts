import { defineApplicationManifest } from '@enbox/api';
import type { BriandProtocol } from '@briand/shared/briand-protocol';
import { fromBase64Url } from '@briand/shared/capability-contract';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import type { Enbox } from '@enbox/browser';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  BriandPrivateApplication,
  BriandPrivateProtocol,
  generateWorkspaceUserKey,
  isConfidentialVaultModule,
  privateInternalWorkspaceBundle,
  selectCanonicalUserKeyRecord,
  validateWorkspaceUserKeyRecord,
  WorkspaceSecretsProtocol,
  type WorkspaceUserKeyRecord,
} from './contracts';

export function getActiveBriandProtocol(): typeof BriandProtocol {
  return BriandPrivateProtocol as unknown as typeof BriandProtocol;
}

export function getActiveBriandProtocolUri(): string {
  return BRIAND_PRIVATE_PROTOCOL_URI;
}

export function getActiveBriandApplication(): ReturnType<typeof defineApplicationManifest> {
  return BriandPrivateApplication as unknown as ReturnType<typeof defineApplicationManifest>;
}

export function getActiveInternalWorkspaceBundle(uri: string): ProtocolBundle | undefined {
  return privateInternalWorkspaceBundle(uri) ?? undefined;
}

export function isActiveCoreBriandModule(uri: string): boolean {
  return isConfidentialVaultModule(uri);
}

// Per-owner in-memory cache of the singleton `K_user` record (never persisted to localStorage).
const cachedUserKeys = new Map<string, { record: WorkspaceUserKeyRecord; rawBytes: Uint8Array }>();
const inFlightUserKeyLookups = new Map<string, Promise<{ record: WorkspaceUserKeyRecord; rawBytes: Uint8Array }>>();
const cacheEpochs = new Map<string, number>();

function getCacheEpoch(ownerDid: string): number {
  return cacheEpochs.get(ownerDid) ?? 0;
}

function bumpCacheEpoch(ownerDid: string): number {
  const next = getCacheEpoch(ownerDid) + 1;
  cacheEpochs.set(ownerDid, next);
  return next;
}

function deleteInFlightLookupsForOwner(ownerDid?: string): void {
  if (!ownerDid) {
    inFlightUserKeyLookups.clear();
    return;
  }
  inFlightUserKeyLookups.delete(`${ownerDid}:init`);
  inFlightUserKeyLookups.delete(`${ownerDid}:refresh`);
}

export function clearCachedWorkspaceUserKey(ownerDid?: string): void {
  if (ownerDid) {
    bumpCacheEpoch(ownerDid);
    deleteInFlightLookupsForOwner(ownerDid);
    const existing = cachedUserKeys.get(ownerDid);
    if (existing) {
      existing.rawBytes.fill(0);
      cachedUserKeys.delete(ownerDid);
    }
    return;
  }
  const owners = new Set<string>([...cachedUserKeys.keys(), ...cacheEpochs.keys()]);
  for (const key of inFlightUserKeyLookups.keys()) {
    const sep = key.lastIndexOf(':');
    if (sep > 0) owners.add(key.slice(0, sep));
  }
  for (const owner of owners) bumpCacheEpoch(owner);
  deleteInFlightLookupsForOwner();
  for (const entry of cachedUserKeys.values()) entry.rawBytes.fill(0);
  cachedUserKeys.clear();
}

export function getCachedWorkspaceUserKey(
  ownerDid: string,
): { record: WorkspaceUserKeyRecord; rawBytes: Uint8Array } | undefined {
  return cachedUserKeys.get(ownerDid);
}

export function setCachedWorkspaceUserKeyForTesting(ownerDid: string, record: WorkspaceUserKeyRecord): void {
  clearCachedWorkspaceUserKey(ownerDid);
  cachedUserKeys.set(ownerDid, { record, rawBytes: fromBase64Url(record.kUser) });
}

type StoredKeyCandidate = { id: string; dateCreated: string; data: WorkspaceUserKeyRecord; rawBytes: Uint8Array };
type ReadUserKeyResult = { candidates: StoredKeyCandidate[]; unreadableCount: number };

async function readUserKeyRecords(api: Enbox, ownerDid: string, remote: boolean): Promise<ReadUserKeyResult> {
  const page = await api.using(WorkspaceSecretsProtocol).records.query('userKey', {
    ...(remote ? { from: ownerDid } : {}),
    pagination: { limit: 10 },
  });
  const candidates: StoredKeyCandidate[] = [];
  let unreadableCount = 0;
  for (const record of page.records ?? []) {
    try {
      const data = await record.value();
      const material = await validateWorkspaceUserKeyRecord(data);
      candidates.push({
        id: record.id,
        dateCreated: record.dateCreated || material.record.createdAt,
        data: material.record,
        rawBytes: material.keyBytes,
      });
    } catch {
      unreadableCount += 1;
    }
  }
  return { candidates, unreadableCount };
}

/**
 * Ensures the singleton `K_user` master key in `https://briand.app/modules/workspace-secrets/v1`
 * (`$recordLimit: { max: 1 }`). When two devices race on first setup, re-reading remote records
 * and choosing oldest `dateCreated` then lexicographical `recordId` deterministically converges
 * both devices onto the exact same `K_user`.
 *
 * NEVER generates a new `K_user` unless both remote and local reads succeeded authoritatively
 * with zero candidates and zero unreadable entries.
 */
export async function ensureWorkspaceUserKey(
  api: Enbox,
  ownerDid: string,
  options?: { forceRemoteRefresh?: boolean },
): Promise<{ record: WorkspaceUserKeyRecord; rawBytes: Uint8Array }> {
  const cached = cachedUserKeys.get(ownerDid);
  if (cached && !options?.forceRemoteRefresh) return cached;

  const forceRefresh = Boolean(options?.forceRemoteRefresh);
  const initKey = `${ownerDid}:init`;
  const refreshKey = `${ownerDid}:refresh`;
  const lookupKey = forceRefresh ? refreshKey : initKey;
  const inFlight = inFlightUserKeyLookups.get(lookupKey);
  if (inFlight) return inFlight;

  if (forceRefresh && inFlightUserKeyLookups.has(initKey)) {
    bumpCacheEpoch(ownerDid);
    inFlightUserKeyLookups.delete(initKey);
  }
  const startEpoch = getCacheEpoch(ownerDid);

  const operation = (async () => {
    const storeEntry = (record: WorkspaceUserKeyRecord, rawBytes: Uint8Array) => {
      if (getCacheEpoch(ownerDid) !== startEpoch) {
        rawBytes.fill(0);
        return { record, rawBytes };
      }
      const previous = cachedUserKeys.get(ownerDid);
      if (previous && previous.rawBytes !== rawBytes) {
        previous.rawBytes.fill(0);
      }
      const entry = { record, rawBytes };
      cachedUserKeys.set(ownerDid, entry);
      return entry;
    };

    let remoteOk = false;
    let remoteBefore: ReadUserKeyResult = { candidates: [], unreadableCount: 0 };
    let remoteError: unknown;
    try {
      remoteBefore = await readUserKeyRecords(api, ownerDid, true);
      remoteOk = true;
    } catch (err) {
      remoteError = err;
    }

    let localOk = false;
    let localBefore: ReadUserKeyResult = { candidates: [], unreadableCount: 0 };
    let localError: unknown;
    try {
      localBefore = await readUserKeyRecords(api, ownerDid, false);
      localOk = true;
    } catch (err) {
      localError = err;
    }

    const beforeAll = [...remoteBefore.candidates, ...localBefore.candidates];
    const existing = selectCanonicalUserKeyRecord(beforeAll);
    if (existing) {
      for (const candidate of beforeAll) {
        if (candidate !== existing) candidate.rawBytes.fill(0);
      }
      return storeEntry(existing.data, existing.rawBytes);
    }

    if (!remoteOk || !localOk) {
      const cause = remoteError ?? localError;
      throw new Error(
        `Could not verify existing workspace encryption key (K_user) due to a storage error. Please retry.`,
        { cause },
      );
    }
    if (remoteBefore.unreadableCount > 0 || localBefore.unreadableCount > 0) {
      throw new Error(
        'Found an unreadable workspace encryption key record (K_user). Refusing to overwrite existing workspace key.',
      );
    }

    // Authoritative empty state on both remote and local — create a fresh 32-byte K_user and converge.
    const fresh = await generateWorkspaceUserKey();
    fresh.keyBytes.fill(0);
    try {
      await api.using(WorkspaceSecretsProtocol).records.create('userKey', {
        from: ownerDid,
        data: fresh.record,
      });
    } catch {
      // Another device may have just won the `$recordLimit: { max: 1 }` race; re-read below.
    }

    const afterAll: StoredKeyCandidate[] = [];
    let afterReadError: unknown;
    try {
      const remoteAfter = await readUserKeyRecords(api, ownerDid, true);
      afterAll.push(...remoteAfter.candidates);
    } catch (err) {
      afterReadError = err;
    }
    try {
      const localAfter = await readUserKeyRecords(api, ownerDid, false);
      afterAll.push(...localAfter.candidates);
    } catch (err) {
      afterReadError ??= err;
    }
    const winner = selectCanonicalUserKeyRecord(afterAll);
    if (!winner) {
      throw new Error('Could not initialize or converge workspace encryption key (K_user).', {
        ...(afterReadError ? { cause: afterReadError } : {}),
      });
    }
    for (const candidate of afterAll) {
      if (candidate !== winner) candidate.rawBytes.fill(0);
    }
    return storeEntry(winner.data, winner.rawBytes);
  })();

  inFlightUserKeyLookups.set(lookupKey, operation);
  try {
    return await operation;
  } finally {
    if (inFlightUserKeyLookups.get(lookupKey) === operation) {
      inFlightUserKeyLookups.delete(lookupKey);
    }
  }
}
