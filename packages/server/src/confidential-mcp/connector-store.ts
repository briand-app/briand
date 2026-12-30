import { createHash, randomBytes } from 'node:crypto';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import {
  assertValidConnectorClientId,
  buildConnectorSpiffeId,
  connectorLineageGeneration,
  ownerDidHash,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { resolveOwnerApprovedOAuthScopes } from '@briand/shared/oauth-mcp';
import { canonicalJson } from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { TurnError } from '../http-error.js';
import {
  assertConnectorModuleAccessAllowedByScopes,
  validateConnectorModuleAccessMap,
  validateConnectorModuleUri,
} from '../mcp/connector-helpers.js';
import {
  computeSearchHandle,
  normalizeSearchHandleTarget,
  type SearchRecordHandleTarget,
} from '../mcp/server/types.js';
import type { ConnectorAccess, WorkspaceAccess } from '../workspace/types.js';

const IDEMPOTENCY_TTL_MS = 7 * 86_400_000;
const MAX_IDEMPOTENCY_ENTRIES = 2_000;
const SEARCH_HANDLE_TTL_MS = 30 * 86_400_000;
const MAX_SEARCH_HANDLES = 5_000;
const VALID_MEMORY_SCOPES = new Set<string>(['fact', 'preference', 'decision', 'constraint', 'session', '*']);
const GENERAL_MEMORY_SCOPES: readonly ConnectorMemoryScope[] = ['fact', 'preference', 'decision', 'constraint'];

export type ConnectorInvalidationReason = 'revoked' | 'lineage_replaced' | 'grant_updated';

export const deriveConfidentialWorkspaceId = (ownerDid: string): string =>
  `ws_${createHash('sha256').update(`briand-private-workspace-v1:${ownerDid}`, 'utf8').digest('hex').slice(0, 32)}`;

export const deriveConfidentialAccountId = (ownerDid: string): string =>
  `ac_${createHash('sha256').update(`briand-private-account-v1:${ownerDid}`, 'utf8').digest('hex').slice(0, 32)}`;

export function pruneExpired<T extends { expiresAtMs: number }>(map: Map<string, T>, nowMs: number): void {
  for (const [k, v] of map) {
    if (nowMs < v.expiresAtMs) break;
    map.delete(k);
  }
}

function deriveConnectorSpiffeSlug(clientId: string): string {
  if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(clientId) && !clientId.includes('..')) return clientId;
  const digest = createHash('sha256')
    .update(`briand:conf-connector:v1\0${clientId}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  if (clientId.startsWith('https://')) {
    try {
      const host = new URL(clientId).hostname
        .toLowerCase()
        .replace(/[^a-z0-9.-]/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28);
      return assertValidConnectorClientId(`cimd-${host || 'client'}-${digest}`);
    } catch {}
  }
  return assertValidConnectorClientId(`oauth-${digest}`);
}

export function normalizeConfidentialMemoryScopes(
  rawScopes: readonly string[] | undefined,
  grantedScopes: readonly string[],
): ConnectorMemoryScope[] {
  const hasGeneralMemoryGrant = grantedScopes.includes('memory:read') || grantedScopes.includes('memory:propose');
  const hasSessionGrant = grantedScopes.includes('session:read') || grantedScopes.includes('conversation:sync');
  if (rawScopes === undefined) {
    return [
      ...(hasGeneralMemoryGrant ? GENERAL_MEMORY_SCOPES : []),
      ...(hasSessionGrant ? (['session'] as const) : []),
    ];
  }
  const out = new Set<ConnectorMemoryScope>();
  for (const raw of rawScopes) {
    const scope = String(raw || '').trim();
    if (scope === 'general') for (const s of GENERAL_MEMORY_SCOPES) out.add(s);
    else if (VALID_MEMORY_SCOPES.has(scope)) out.add(scope as ConnectorMemoryScope);
  }
  if (hasSessionGrant && !out.has('*')) out.add('session');
  if (!hasSessionGrant) out.delete('session');
  if (hasGeneralMemoryGrant) {
    const hasGeneralKind = out.has('*') || GENERAL_MEMORY_SCOPES.some(s => out.has(s));
    if (!hasGeneralKind) {
      throw new TurnError(400, 'Select at least one memory kind when granting memory access.');
    }
  }
  return [...out];
}

function assertModuleAccessMapAllowedByScopes(
  moduleAccess: Readonly<Record<string, 'read' | 'write'>>,
  grantedScopes: readonly string[] | undefined,
): void {
  for (const access of Object.values(moduleAccess)) {
    assertConnectorModuleAccessAllowedByScopes(grantedScopes, access);
  }
}

function filterModuleAccessForScopes(
  existingAccess: Record<string, 'read' | 'write'> | undefined,
  grantedScopes: readonly string[],
): Record<string, 'read' | 'write'> {
  if (!existingAccess) return {};
  const canWrite = grantedScopes.includes('module:prepare');
  const canRead = grantedScopes.includes('module:read') || canWrite;
  if (!canRead) return {};
  const out: Record<string, 'read' | 'write'> = {};
  for (const [uri, access] of Object.entries(existingAccess)) {
    if (isReservedModule(uri) || !uri.startsWith('https://') || uri.length > 1024) continue;
    out[uri] = access === 'write' && canWrite ? 'write' : 'read';
  }
  return out;
}

function applyModuleGrant(
  existing: ConnectorRegistrationEntry,
  patch: Record<string, 'read' | 'write'>,
  nowIso: string,
): ConnectorRegistrationEntry {
  const moduleAccess = { ...(existing.moduleAccess ?? {}) };
  const protocols = new Set(existing.allowedProtocols);
  for (const [uri, access] of Object.entries(patch)) {
    if (moduleAccess[uri] !== 'write') moduleAccess[uri] = access;
    protocols.add(uri);
  }
  return { ...existing, allowedProtocols: [...protocols], moduleAccess, updatedAt: nowIso };
}

function findActiveEntryByActor(
  entries: Iterable<ConnectorRegistrationEntry>,
  ownerDid: string,
  owner: string,
  actor: string,
  lineage: number,
): ConnectorRegistrationEntry | undefined {
  if (owner !== ownerDid) return undefined;
  for (const e of entries) {
    if (
      !e.revokedAt &&
      e.spiffeId === actor &&
      (connectorLineageGeneration(e) === lineage || e.grantGeneration === lineage)
    ) {
      return e;
    }
  }
  return undefined;
}

export interface UpsertOAuthConnectorInput {
  clientId: string;
  clientName: string;
  requestedScopes?: string[];
  grantedScopes: string[];
  allowedMemoryScopes?: string[];
  moduleAccess?: Record<string, 'read' | 'write'>;
  /** Optional optimistic concurrency guard validated inside `computeNext` before any DWN write. */
  expectedGrantGeneration?: number;
}

export interface ConfidentialConnectorStoreOptions {
  ownerDid: string;
  now?: () => number;
  /** Copy-first, commit-then-swap persistence hook (backed by `ConfidentialDwnStateSync.commitConnectorsDraft`). */
  onCommitDraft?: (
    computeNext: (current: readonly ConnectorRegistrationEntry[]) => ConnectorRegistrationEntry[] | null,
  ) => Promise<ConnectorRegistrationEntry[]>;
  onChange?: () => void;
  onInvalidated?: (entry: ConnectorRegistrationEntry, meta: { reason: ConnectorInvalidationReason }) => void;
}

/** In-RAM connector registry persisted copy-first via `ConfidentialDwnStateSync` (`briand-state:connectors:v1`). */
export class ConfidentialConnectorStore implements ConnectorAccess {
  private readonly entries = new Map<string, ConnectorRegistrationEntry>();
  private readonly now: () => number;
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: ConfidentialConnectorStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  private withMutationLock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(work, work);
    this.mutationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private emitInvalidation(entry: ConnectorRegistrationEntry, reason: ConnectorInvalidationReason): void {
    this.options.onInvalidated?.(structuredClone(entry), { reason });
  }

  private async commitDraft(
    computeNext: (current: readonly ConnectorRegistrationEntry[]) => ConnectorRegistrationEntry[] | null,
  ): Promise<ConnectorRegistrationEntry[]> {
    if (this.options.onCommitDraft) {
      return this.options.onCommitDraft(computeNext);
    }
    const current = this.list();
    const next = computeNext(current);
    if (next !== null) this.replaceAll(next);
    return this.list();
  }

  list(): ConnectorRegistrationEntry[] {
    return [...this.entries.values()]
      .sort(
        (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.entryId.localeCompare(b.entryId),
      )
      .map(e => structuredClone(e));
  }

  getByEntryId(entryId: string): ConnectorRegistrationEntry | undefined {
    const found = this.entries.get(entryId);
    return found ? structuredClone(found) : undefined;
  }

  getByClientId(clientId: string): ConnectorRegistrationEntry | undefined {
    for (const e of this.entries.values()) {
      if (e.clientId === clientId) return structuredClone(e);
    }
    return undefined;
  }

  replaceAll(entries: readonly ConnectorRegistrationEntry[]): void {
    const prevEntries = new Map(this.entries);
    const prevSnapshot = canonicalJson(this.list());
    this.entries.clear();
    for (const e of entries) {
      if (e.ownerDid === this.options.ownerDid && e.entryId) this.entries.set(e.entryId, structuredClone(e));
    }
    for (const [entryId, prev] of prevEntries) {
      if (prev.revokedAt) continue;
      const next = this.entries.get(entryId);
      if (!next || next.revokedAt) {
        this.emitInvalidation(next ?? prev, 'revoked');
      } else if (connectorLineageGeneration(next) !== connectorLineageGeneration(prev)) {
        this.emitInvalidation(next, 'lineage_replaced');
      } else if (next.grantGeneration !== prev.grantGeneration) {
        this.emitInvalidation(next, 'grant_updated');
      }
    }
    if (canonicalJson(this.list()) !== prevSnapshot) {
      this.options.onChange?.();
    }
  }

  upsertOAuthConnector(input: UpsertOAuthConnectorInput): Promise<ConnectorRegistrationEntry> {
    return this.withMutationLock(async () => {
      const clientId = String(input.clientId || '').trim();
      if (!clientId || clientId.length > 512) throw new TurnError(400, 'Invalid OAuth clientId.');
      const displayName =
        String(input.clientName || 'MCP Client')
          .trim()
          .slice(0, 120) || 'MCP Client';
      if (input.requestedScopes !== undefined) {
        if (input.requestedScopes.length === 0) throw new TurnError(400, 'requestedScopes cannot be empty.');
        const allowedSet = new Set([...input.requestedScopes, 'offline_access']);
        if (input.grantedScopes.some(scope => !allowedSet.has(scope))) {
          throw new TurnError(400, 'Approved permissions must be a subset of requested permissions.');
        }
      }
      const grantedScopes = resolveOwnerApprovedOAuthScopes({
        requestedScopes: input.requestedScopes ?? input.grantedScopes,
        ownerSelectedScopes: input.grantedScopes,
        interactiveConsent: true,
        createError: (msg, _code, status) => new TurnError(status, msg),
      });
      const validatedModuleAccess =
        input.moduleAccess !== undefined ? validateConnectorModuleAccessMap(input.moduleAccess) : {};
      assertModuleAccessMapAllowedByScopes(validatedModuleAccess, grantedScopes);
      const allowedMemoryScopes = normalizeConfidentialMemoryScopes(input.allowedMemoryScopes, grantedScopes);

      const hash = await ownerDidHash(this.options.ownerDid);
      const spiffeSlug = deriveConnectorSpiffeSlug(clientId);
      const spiffeId = buildConnectorSpiffeId(hash, spiffeSlug);
      let verifiedOrigin: string | undefined;
      if (clientId.startsWith('https://')) {
        try {
          verifiedOrigin = new URL(clientId).origin;
        } catch {}
      }

      let targetEntryId = `conn-${hash.slice(0, 10)}-${spiffeSlug}`;
      const committedList = await this.commitDraft(current => {
        const nowIso = new Date(this.now()).toISOString();
        const existing = current.find(item => item.clientId === clientId);
        const grantGeneration = existing ? existing.grantGeneration + 1 : 1;
        if (input.expectedGrantGeneration !== undefined && grantGeneration !== input.expectedGrantGeneration) {
          throw new TurnError(
            409,
            'Connector authorization changed concurrently in encrypted storage. Please refresh and approve again.',
          );
        }
        const isActiveUpgrade = Boolean(existing && !existing.revokedAt);
        const lineageGeneration = isActiveUpgrade ? connectorLineageGeneration(existing!) : grantGeneration;
        const moduleAccess = {
          ...(isActiveUpgrade ? filterModuleAccessForScopes(existing?.moduleAccess, grantedScopes) : {}),
          ...validatedModuleAccess,
        };
        const allowedProtocols = [BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI, ...Object.keys(moduleAccess)];
        targetEntryId = existing?.entryId ?? targetEntryId;
        const entry: ConnectorRegistrationEntry = {
          entryId: targetEntryId,
          ownerDid: this.options.ownerDid,
          spiffeId,
          clientId,
          displayName,
          ...(verifiedOrigin ? { verifiedOrigin } : {}),
          allowedProtocols,
          allowedMemoryScopes,
          grantedScopes,
          ...(Object.keys(moduleAccess).length > 0 ? { moduleAccess } : {}),
          grantGeneration,
          lineageGeneration,
          defaultTtlSeconds: 300,
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
        };
        return existing ? current.map(item => (item.entryId === targetEntryId ? entry : item)) : [...current, entry];
      });
      const committed = committedList.find(item => item.entryId === targetEntryId);
      if (!committed) {
        throw new TurnError(409, 'Connector registration was removed concurrently in encrypted storage.');
      }
      return structuredClone(committed);
    });
  }

  grantModules(entryId: string, patchInput: Record<string, 'read' | 'write'>): Promise<ConnectorRegistrationEntry> {
    return this.withMutationLock(async () => {
      const patch = validateConnectorModuleAccessMap(patchInput);
      if (Object.keys(patch).length === 0) throw new TurnError(400, 'Provide at least one collection to grant.');
      const committedList = await this.commitDraft(current => {
        const existing = current.find(item => item.entryId === entryId);
        if (!existing || existing.revokedAt) {
          throw new TurnError(404, 'Active connector registration entry not found.');
        }
        if (existing.grantedScopes !== undefined) {
          assertModuleAccessMapAllowedByScopes(patch, existing.grantedScopes);
        }
        const updated = applyModuleGrant(existing, patch, new Date(this.now()).toISOString());
        return current.map(item => (item.entryId === entryId ? updated : item));
      });
      const committed = committedList.find(item => item.entryId === entryId);
      if (!committed || committed.revokedAt) {
        throw new TurnError(409, 'Connector was revoked concurrently in encrypted storage.');
      }
      return structuredClone(committed);
    });
  }

  revokeModules(entryId: string, moduleUris: readonly string[]): Promise<ConnectorRegistrationEntry> {
    return this.withMutationLock(async () => {
      const toRemove = new Set(moduleUris.map(u => String(u || '').trim()).filter(Boolean));
      if (toRemove.size === 0) throw new TurnError(400, 'Provide at least one collection URI to revoke.');
      const committedList = await this.commitDraft(current => {
        const existing = current.find(item => item.entryId === entryId);
        if (!existing || existing.revokedAt) {
          throw new TurnError(404, 'Active connector registration entry not found.');
        }
        const moduleAccess = { ...(existing.moduleAccess ?? {}) };
        for (const uri of toRemove) delete moduleAccess[uri];
        const updated: ConnectorRegistrationEntry = {
          ...existing,
          allowedProtocols: existing.allowedProtocols.filter(uri => !toRemove.has(uri)),
          moduleAccess: Object.keys(moduleAccess).length > 0 ? moduleAccess : undefined,
          updatedAt: new Date(this.now()).toISOString(),
        };
        return current.map(item => (item.entryId === entryId ? updated : item));
      });
      const committed = committedList.find(item => item.entryId === entryId);
      if (!committed || committed.revokedAt) {
        throw new TurnError(409, 'Connector was revoked concurrently in encrypted storage.');
      }
      return structuredClone(committed);
    });
  }

  revokeConnector(entryId: string): Promise<ConnectorRegistrationEntry | undefined> {
    return this.withMutationLock(async () => {
      let found = false;
      const committedList = await this.commitDraft(current => {
        const existing = current.find(item => item.entryId === entryId);
        if (!existing) {
          found = false;
          return null;
        }
        found = true;
        if (existing.revokedAt) return null;
        const nowIso = new Date(this.now()).toISOString();
        const updated: ConnectorRegistrationEntry = {
          ...existing,
          grantGeneration: existing.grantGeneration + 1,
          revokedAt: nowIso,
          updatedAt: nowIso,
        };
        return current.map(item => (item.entryId === entryId ? updated : item));
      });
      if (!found) return undefined;
      const committed = committedList.find(item => item.entryId === entryId);
      if (!committed?.revokedAt) {
        throw new TurnError(
          409,
          'Connector state changed concurrently in encrypted storage. Please refresh and retry.',
        );
      }
      return structuredClone(committed);
    });
  }

  connectorModuleAccess(owner: string, actor: string, generation: number, module: string) {
    const entry = findActiveEntryByActor(this.entries.values(), this.options.ownerDid, owner, actor, generation);
    if (!entry) return undefined;
    const access = entry.moduleAccess?.[module];
    return {
      name: entry.displayName,
      read: access === 'read' || access === 'write',
      write: access === 'write',
      ...(entry.grantedScopes ? { grantedScopes: [...entry.grantedScopes] } : {}),
    };
  }

  approveConnectorModules(
    owner: string,
    actor: string,
    generation: number,
    modules: string[],
    access: WorkspaceAccess,
  ): Promise<void> {
    return this.withMutationLock(async () => {
      if (owner !== this.options.ownerDid) {
        throw new TurnError(403, 'This connector registration has changed. Reconnect to continue.');
      }
      if ((access !== 'read' && access !== 'write') || !modules.length) {
        throw new TurnError(400, 'Choose a personal data module.');
      }
      const patch: Record<string, 'read' | 'write'> = {};
      for (const raw of modules) patch[validateConnectorModuleUri(raw)] = access;
      let targetEntryId = '';
      const committedList = await this.commitDraft(current => {
        const entry = findActiveEntryByActor(current, this.options.ownerDid, owner, actor, generation);
        if (!entry) {
          throw new TurnError(403, 'This connector registration has changed. Reconnect to continue.');
        }
        if (entry.grantedScopes !== undefined) {
          assertModuleAccessMapAllowedByScopes(patch, entry.grantedScopes);
        }
        targetEntryId = entry.entryId;
        const updated = applyModuleGrant(entry, patch, new Date(this.now()).toISOString());
        return current.map(item => (item.entryId === entry.entryId ? updated : item));
      });
      const committed = committedList.find(item => item.entryId === targetEntryId);
      if (!committed || committed.revokedAt) {
        throw new TurnError(409, 'Connector was revoked concurrently in encrypted storage.');
      }
    });
  }
}

/** Bounded in-RAM idempotency key & HMAC search handle store (zero SQLite). */
export class ConfidentialMcpRamStaging {
  private readonly idempotency = new Map<
    string,
    { payloadDigest: string; result?: Record<string, unknown>; expiresAtMs: number }
  >();
  private readonly searchHandles = new Map<string, { target: SearchRecordHandleTarget; expiresAtMs: number }>();
  private readonly handleSecret: Uint8Array;
  private readonly now: () => number;

  constructor(options: { handleSecret?: Uint8Array; now?: () => number } = {}) {
    this.handleSecret = options.handleSecret ? new Uint8Array(options.handleSecret) : new Uint8Array(randomBytes(32));
    this.now = options.now ?? Date.now;
  }

  checkIdempotencyBatch(
    ownerDid: string,
    input: {
      actorSpiffeId: string;
      grantGeneration: number;
      operation: string;
      idempotencyKey: string;
      payloadDigest: string;
      reserve?: boolean;
      result?: Record<string, unknown>;
    },
  ): { conflict: boolean; existingResult?: Record<string, unknown> } {
    const nowMs = this.now();
    pruneExpired(this.idempotency, nowMs);
    const key = `${ownerDid}\0${input.actorSpiffeId}\0${input.grantGeneration}\0${input.operation}\0${input.idempotencyKey}`;
    const existing = this.idempotency.get(key);
    if (existing) {
      if (existing.payloadDigest !== input.payloadDigest) return { conflict: true };
      if (existing.result) return { conflict: false, existingResult: structuredClone(existing.result) };
    }
    if (input.result !== undefined || (!existing && input.reserve)) {
      if (!existing && this.idempotency.size >= MAX_IDEMPOTENCY_ENTRIES) {
        const oldest = this.idempotency.keys().next().value;
        if (oldest !== undefined) this.idempotency.delete(oldest);
      }
      this.idempotency.set(key, {
        payloadDigest: input.payloadDigest,
        result: input.result ? structuredClone(input.result) : existing?.result,
        expiresAtMs: existing?.expiresAtMs ?? nowMs + IDEMPOTENCY_TTL_MS,
      });
    }
    return { conflict: false };
  }

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    const normalized = normalizeSearchHandleTarget(input.target);
    if (!normalized) throw new Error('Invalid search handle target.');
    const nowMs = this.now();
    pruneExpired(this.searchHandles, nowMs);
    const handle = computeSearchHandle(this.handleSecret, input.ownerDid, input.connectorEntryId, normalized);
    const mapKey = `${input.ownerDid}\0${input.connectorEntryId}\0${handle}`;
    if (this.searchHandles.has(mapKey)) this.searchHandles.delete(mapKey);
    else if (this.searchHandles.size >= MAX_SEARCH_HANDLES) {
      const oldest = this.searchHandles.keys().next().value;
      if (oldest !== undefined) this.searchHandles.delete(oldest);
    }
    this.searchHandles.set(mapKey, { target: normalized, expiresAtMs: nowMs + SEARCH_HANDLE_TTL_MS });
    return handle;
  }

  getSearchHandle(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined {
    const mapKey = `${input.ownerDid}\0${input.connectorEntryId}\0${input.handle.trim()}`;
    const entry = this.searchHandles.get(mapKey);
    if (!entry || this.now() >= entry.expiresAtMs) {
      if (entry) this.searchHandles.delete(mapKey);
      return undefined;
    }
    return { ...entry.target };
  }

  zeroize(): void {
    this.handleSecret.fill(0);
    this.idempotency.clear();
    this.searchHandles.clear();
  }
}
