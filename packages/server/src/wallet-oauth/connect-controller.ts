import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { PortableDid } from '@enbox/dids';
import {
  assertValidConnectorClientId,
  buildConnectorSpiffeId,
  buildCoordinatorSpiffeId,
  connectorLineageGeneration,
  ownerDidHash,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type {
  EnboxConnectGrant,
  SealedDelegatedSessionPayload,
  SessionRevocationEntry,
  WorkloadKeySealer,
} from './workload-sealer.js';
import { OwnerChangeListeners } from '../change-feed.js';
import {
  defaultDnsLookupAll,
  EgressGuardError,
  pinnedHttpsRequest,
  resolveSafeAddress,
  type DnsLookupAllFn,
  type DnsResolvedAddress,
} from '../egress-guard.js';
import { readBoundedBody } from '../openrouter-http.js';

const CIMD_FETCH_TIMEOUT_MS = 5_000;
const CIMD_MAX_RESPONSE_BYTES = 64 * 1024;
const cimdTooLargeError = () =>
  new OAuthEnrollmentError('CIMD metadata document exceeds 64 KiB limit.', 400, 'invalid_client_metadata');

/** Scopes advertised in OAuth metadata (`scopes_supported`). Omits `offline_access` (which is still accepted when explicitly requested). */
export const OAUTH_ADVERTISED_SCOPES = [
  'memory:read',
  'memory:propose',
  'conversation:sync',
  'session:read',
  'module:read',
  'module:prepare',
  'apps:manage',
  'apps:publish',
] as const;

export const OAUTH_SUPPORTED_SCOPES = [...OAUTH_ADVERTISED_SCOPES, 'offline_access'] as const;

export const DEFAULT_OAUTH_SCOPES = OAUTH_ADVERTISED_SCOPES;

/** Minimal default consent profile for new connections: memory recall only until the owner opts in to more. */
export const MINIMAL_INITIAL_OAUTH_SCOPES = ['memory:read'] as const;

/** Sane opt-out defaults pre-checked on interactive consent screens (every write and collection access still requires explicit owner approval in Briand; public web publishing and chat history sync remain opt-in). */
export const DEFAULT_CONSENT_OAUTH_SCOPES = [
  'memory:read',
  'memory:propose',
  'module:read',
  'module:prepare',
  'apps:manage',
  'offline_access',
] as const;

const SUPPORTED_SCOPE_SET = new Set<string>(OAUTH_SUPPORTED_SCOPES);

export const ALLOWED_NATIVE_REDIRECT_SCHEMES = new Set([
  'cursor:',
  'vscode:',
  'vscode-insiders:',
  'claude:',
  'windsurf:',
  'zed:',
]);

export function isLoopbackHttpUrl(parsed: URL): boolean {
  return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname);
}

export function matchesRegisteredRedirectUri(registeredUris: readonly string[], candidate: string): boolean {
  let candUrl: URL;
  try {
    candUrl = new URL(candidate);
  } catch {
    return false;
  }
  if (candUrl.hash || candUrl.username || candUrl.password) return false;
  if (registeredUris.includes(candidate)) return true;
  if (!isLoopbackHttpUrl(candUrl)) return false;
  return registeredUris.some(reg => {
    try {
      const regUrl = new URL(reg);
      return (
        isLoopbackHttpUrl(regUrl) &&
        !regUrl.hash &&
        !regUrl.username &&
        !regUrl.password &&
        regUrl.hostname === candUrl.hostname &&
        regUrl.pathname === candUrl.pathname &&
        regUrl.search === candUrl.search
      );
    } catch {
      return false;
    }
  });
}

function dedupeAndValidateOAuthScopes(scopes: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of scopes) {
    const scope = String(raw || '').trim();
    if (!scope) continue;
    if (!SUPPORTED_SCOPE_SET.has(scope)) {
      throw new OAuthEnrollmentError(`Unsupported OAuth scope: ${scope}.`, 400, 'invalid_scope');
    }
    if (!seen.has(scope)) {
      seen.add(scope);
      unique.push(scope);
    }
  }
  return unique;
}

export function normalizeAndValidateOAuthScopes(
  scopes?: readonly string[],
  options?: { fallback?: readonly string[] },
): string[] {
  const fallback = options?.fallback ?? DEFAULT_OAUTH_SCOPES;
  if (!scopes || scopes.length === 0) return [...fallback];
  const unique = dedupeAndValidateOAuthScopes(scopes);
  if (unique.length === 0) return [...fallback];
  if (unique.length === 1 && unique[0] === 'offline_access') {
    return [...fallback, 'offline_access'];
  }
  return unique;
}

const VALID_MEMORY_SCOPE_SET = new Set<string>(['*', 'fact', 'preference', 'decision', 'constraint', 'session']);
const DATA_MEMORY_KIND_SET = new Set<string>(['*', 'fact', 'preference', 'decision', 'constraint']);

/** Validates an explicit memory-kind selection under Option A:
 *  - unknown values are rejected;
 *  - granting `memory:read` or `memory:propose` requires at least one memory kind;
 *  - non-memory grants (e.g. `module:read`, `apps:manage`) may save `[]`. */
export function validateOwnerMemoryScopes(
  approvedScopes: readonly string[],
  memoryScopes: readonly ConnectorMemoryScope[] | undefined,
  explicitMemoryScopes: boolean,
): void {
  if (!explicitMemoryScopes) return;
  const list = memoryScopes ?? [];
  for (const raw of list) {
    if (!VALID_MEMORY_SCOPE_SET.has(String(raw))) {
      throw new OAuthEnrollmentError(`Unsupported memory kind: ${String(raw)}.`, 400, 'invalid_scope');
    }
  }
  const grantsMemoryScope = approvedScopes.includes('memory:read') || approvedScopes.includes('memory:propose');
  if (grantsMemoryScope && !list.some(kind => DATA_MEMORY_KIND_SET.has(kind))) {
    throw new OAuthEnrollmentError(
      'Select at least one memory kind when granting memory access.',
      400,
      'invalid_scope',
    );
  }
}

/** Applies an owner's explicit scope selection, treating `offline_access` independently and requiring `apps:manage` for `apps:publish`.
 *  Unrequested scope expansion is only permitted inside a cryptographically bound interactive browser consent session (`interactiveConsent: true`). */
export function resolveOwnerApprovedOAuthScopes(input: {
  requestedScopes: readonly string[];
  ownerSelectedScopes?: readonly string[];
  interactiveConsent?: boolean;
}): string[] {
  const normalizedRequested = normalizeAndValidateOAuthScopes(input.requestedScopes);
  if (input.ownerSelectedScopes === undefined) {
    return normalizedRequested;
  }
  // Never fall back to defaults when the owner explicitly submitted a scope selection
  // (including an empty HTML checkbox group or offline_access alone).
  const selected = dedupeAndValidateOAuthScopes(input.ownerSelectedScopes);
  const set = new Set(selected);
  if (set.has('apps:publish') && !set.has('apps:manage')) {
    set.delete('apps:publish');
  }
  const dataScopes = [...set].filter(scope => scope !== 'offline_access');
  if (dataScopes.length === 0) {
    throw new OAuthEnrollmentError('Select at least one Briand permission before connecting.', 400, 'invalid_scope');
  }
  if (!input.interactiveConsent) {
    const allowedSet = new Set(normalizedRequested);
    if (allowedSet.has('apps:publish')) {
      allowedSet.add('apps:manage');
    }
    const escalated = selected.filter(scope => !allowedSet.has(scope));
    if (escalated.length > 0) {
      throw new OAuthEnrollmentError(
        `Cannot grant unrequested OAuth scope(s) outside an interactive consent session: ${escalated.join(', ')}.`,
        403,
        'invalid_scope',
      );
    }
  }
  return set.has('offline_access') ? [...dataScopes, 'offline_access'] : dataScopes;
}

export class OAuthEnrollmentError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
    public readonly code: string = 'invalid_request',
  ) {
    super(message);
    this.name = 'OAuthEnrollmentError';
  }
}

export interface RegisteredOAuthClient {
  clientId: string;
  displayName: string;
  verifiedOrigin?: string;
  metadataUrl?: string;
  redirectUris: string[];
  registrationKind: 'cimd' | 'dcr';
  createdAt: string;
}

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

function mapCimdUrlToClientIdSlug(metadataUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(metadataUrl);
  } catch {
    throw new OAuthEnrollmentError('CIMD metadata_url must be a valid URL.', 400, 'invalid_client_metadata');
  }
  if (parsed.protocol !== 'https:') {
    throw new OAuthEnrollmentError('CIMD metadata_url must use https://.', 400, 'invalid_client_metadata');
  }
  const hostSlug = parsed.hostname
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const digest = createHash('sha256').update(`enbox:cimd-client:v1\0${parsed.href}`).digest('hex').slice(0, 16);
  return assertValidConnectorClientId(`cimd-${hostSlug || 'client'}-${digest}`);
}

async function fetchPinnedHttpsJson(
  parsedUrl: URL,
  pinnedAddress: DnsResolvedAddress,
): Promise<{ status: number; bodyText: string }> {
  try {
    const res = await pinnedHttpsRequest(parsedUrl, pinnedAddress, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        Host: parsedUrl.host,
      },
      timeoutMs: CIMD_FETCH_TIMEOUT_MS,
      rejectRedirects: true,
    });
    const bodyText = await readBoundedBody(res, {
      maxBytes: CIMD_MAX_RESPONSE_BYTES,
      tooLargeError: cimdTooLargeError,
    });
    return { status: res.status, bodyText };
  } catch (err) {
    if (err instanceof OAuthEnrollmentError) throw err;
    if (err instanceof EgressGuardError && err.code === 'REDIRECT_BLOCKED') {
      throw new OAuthEnrollmentError('CIMD metadata fetch rejected redirect response.', 400, 'invalid_client_metadata');
    }
    if (err instanceof EgressGuardError && err.code === 'TIMEOUT') {
      throw new OAuthEnrollmentError('CIMD metadata fetch timed out after 5,000 ms.', 400, 'invalid_client_metadata');
    }
    throw new OAuthEnrollmentError(
      `CIMD metadata network error: ${err instanceof Error ? err.message : String(err)}`,
      400,
      'invalid_client_metadata',
    );
  }
}

function parseValidatedRedirectUri(rawUrl: string, cimdOrigin?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OAuthEnrollmentError(
      cimdOrigin ? 'Invalid redirect_uri in CIMD document.' : 'Invalid redirect_uri URL.',
      400,
      'invalid_redirect_uri',
    );
  }
  if (parsed.hash || parsed.username || parsed.password) {
    throw new OAuthEnrollmentError(
      `${cimdOrigin ? 'CIMD ' : ''}redirect_uri must not contain a fragment or embedded credentials.`,
      400,
      'invalid_redirect_uri',
    );
  }
  if (cimdOrigin) {
    if (parsed.origin !== cimdOrigin) {
      throw new OAuthEnrollmentError(
        'CIMD redirect_uris must share origin with metadata_url.',
        400,
        'invalid_redirect_uri',
      );
    }
  } else if (
    parsed.protocol !== 'https:' &&
    !isLoopbackHttpUrl(parsed) &&
    !ALLOWED_NATIVE_REDIRECT_SCHEMES.has(parsed.protocol)
  ) {
    throw new OAuthEnrollmentError(
      'redirect_uri must use https://, http loopback, or a supported editor URI scheme.',
      400,
      'invalid_redirect_uri',
    );
  }
  return parsed.href;
}

export class WalletConnectController {
  /** Told which owner's connectors changed after an enrollment, scope change or revocation. */
  readonly changes = new OwnerChangeListeners();
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly customFetch?: typeof fetch;
  private readonly lookupImpl: DnsLookupAllFn;
  private readonly pendingProtocolSyncs = new Map<string, Promise<void>>();
  private readonly insertDcrClientStmt: StatementSync;
  private readonly pruneStaleDcrClientsStmt: StatementSync;
  private readonly upsertCimdClientStmt: StatementSync;
  private readonly selectClientStmt: StatementSync;
  private readonly upsertConnectorStmt: StatementSync;
  private readonly selectConnectorByIdStmt: StatementSync;
  private readonly selectConnectorByClientStmt: StatementSync;
  private readonly listConnectorsForOwnerStmt: StatementSync;
  private readonly revokeConnectorStmt: StatementSync;

  constructor(
    private readonly options: {
      db: DatabaseSync;
      sealer: WorkloadKeySealer;
      now?: () => number;
      fetchImpl?: typeof fetch;
      fetchFn?: typeof fetch;
      lookupImpl?: DnsLookupFn;
    },
  ) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.customFetch = options.fetchImpl ?? options.fetchFn;
    const customLookup = options.lookupImpl;
    this.lookupImpl = customLookup
      ? async hostname =>
          (await customLookup(hostname)).map(r => ({ address: r.address, family: r.family === 6 ? 6 : 4 }))
      : defaultDnsLookupAll;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        verified_origin TEXT,
        metadata_url TEXT,
        redirect_uris_json TEXT NOT NULL,
        registration_kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      DROP TABLE IF EXISTS oauth_enrollment_tx;
      CREATE TABLE IF NOT EXISTS connector_entries (
        entry_id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        client_id TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_did, client_id)
      );
    `);

    this.insertDcrClientStmt = this.db.prepare(
      `INSERT INTO oauth_clients (client_id, display_name, verified_origin, metadata_url, redirect_uris_json, registration_kind, created_at) VALUES (?, ?, NULL, NULL, ?, 'dcr', ?)`,
    );
    this.pruneStaleDcrClientsStmt = this.db.prepare(
      `DELETE FROM oauth_clients WHERE registration_kind = 'dcr' AND created_at <= ? AND client_id NOT IN (SELECT client_id FROM connector_entries)`,
    );
    this.upsertCimdClientStmt = this.db.prepare(
      `INSERT INTO oauth_clients (client_id, display_name, verified_origin, metadata_url, redirect_uris_json, registration_kind, created_at) VALUES (?, ?, ?, ?, ?, 'cimd', ?) ON CONFLICT(client_id) DO UPDATE SET display_name = excluded.display_name, verified_origin = excluded.verified_origin, redirect_uris_json = excluded.redirect_uris_json`,
    );
    this.selectClientStmt = this.db.prepare(`SELECT * FROM oauth_clients WHERE client_id = ?`);
    this.upsertConnectorStmt = this.db.prepare(
      `INSERT INTO connector_entries (entry_id, owner_did, client_id, entry_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_did, client_id) DO UPDATE SET entry_json = excluded.entry_json, updated_at = excluded.updated_at`,
    );
    this.selectConnectorByIdStmt = this.db.prepare(`SELECT entry_json FROM connector_entries WHERE entry_id = ?`);
    this.selectConnectorByClientStmt = this.db.prepare(
      `SELECT entry_json FROM connector_entries WHERE owner_did = ? AND client_id = ?`,
    );
    this.listConnectorsForOwnerStmt = this.db.prepare(
      `SELECT entry_json FROM connector_entries WHERE owner_did = ? ORDER BY updated_at DESC`,
    );
    this.revokeConnectorStmt = this.db.prepare(
      `UPDATE connector_entries SET entry_json = ?, updated_at = ? WHERE entry_id = ?`,
    );
  }

  registerDcrClient(input: {
    client_name?: string;
    redirect_uris: string[];
    verified_origin?: unknown;
    verifiedOrigin?: unknown;
  }): RegisteredOAuthClient {
    // Explicitly ignore any caller-supplied verified_origin / verifiedOrigin on DCR.
    const rawName = String(input.client_name ?? '').trim();
    const displayName = rawName || 'MCP Client';
    if (displayName.length > 120) {
      throw new OAuthEnrollmentError('client_name must be 120 characters or fewer.', 400, 'invalid_client_metadata');
    }
    if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
      throw new OAuthEnrollmentError('Provide at least one redirect_uri.', 400, 'invalid_redirect_uri');
    }
    const redirectUris = input.redirect_uris.map(u => parseValidatedRedirectUri(String(u)));

    const clientId = assertValidConnectorClientId(`dcr-${randomBytes(8).toString('hex')}`);
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const staleCutoff = new Date(nowMs - 30 * 86_400_000).toISOString();
    const record: RegisteredOAuthClient = {
      clientId,
      displayName,
      redirectUris,
      registrationKind: 'dcr',
      createdAt,
    };

    this.pruneStaleDcrClientsStmt.run(staleCutoff);
    this.insertDcrClientStmt.run(clientId, displayName, JSON.stringify(redirectUris), createdAt);

    return record;
  }

  async registerCimdClient(metadataUrl: string): Promise<RegisteredOAuthClient> {
    let parsed: URL;
    try {
      parsed = new URL(metadataUrl);
    } catch {
      throw new OAuthEnrollmentError('Invalid CIMD metadata_url.', 400, 'invalid_client_metadata');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new OAuthEnrollmentError(
        'CIMD metadata_url must use https:// without embedded credentials.',
        400,
        'invalid_client_metadata',
      );
    }
    let pinnedIp: DnsResolvedAddress;
    try {
      pinnedIp = await resolveSafeAddress(parsed, {
        allowLoopback: false,
        allowHttp: false,
        dnsLookup: this.lookupImpl,
      });
    } catch (err) {
      if (err instanceof EgressGuardError) {
        throw new OAuthEnrollmentError(
          'CIMD metadata_url resolved to a disallowed private, loopback, or reserved IP address.',
          400,
          'invalid_client_metadata',
        );
      }
      throw err;
    }

    let statusCode: number;
    let bodyText: string;

    if (this.customFetch) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CIMD_FETCH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const res = await this.customFetch(parsed.href, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            Accept: 'application/json',
            'X-Enbox-Pinned-Ip': pinnedIp.address,
          },
        });
        if (res.status >= 300 && res.status < 400) {
          throw new OAuthEnrollmentError(
            'CIMD metadata fetch rejected redirect response.',
            400,
            'invalid_client_metadata',
          );
        }
        statusCode = res.status;
        bodyText = await readBoundedBody(res, controller.signal, {
          maxBytes: CIMD_MAX_RESPONSE_BYTES,
          tooLargeError: cimdTooLargeError,
        });
      } catch (err) {
        if (err instanceof OAuthEnrollmentError) throw err;
        throw new OAuthEnrollmentError(
          `CIMD metadata fetch failed: ${err instanceof Error ? err.message : String(err)}`,
          400,
          'invalid_client_metadata',
        );
      } finally {
        clearTimeout(timer);
      }
    } else {
      const pinned = await fetchPinnedHttpsJson(parsed, pinnedIp);
      statusCode = pinned.status;
      bodyText = pinned.bodyText;
    }

    if (statusCode !== 200) {
      throw new OAuthEnrollmentError(
        `CIMD metadata fetch failed with HTTP ${statusCode}.`,
        400,
        'invalid_client_metadata',
      );
    }

    let doc: Record<string, unknown>;
    try {
      const parsedJson = JSON.parse(bodyText);
      if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
        throw new Error('Metadata must be a JSON object');
      }
      doc = parsedJson as Record<string, unknown>;
    } catch {
      throw new OAuthEnrollmentError('CIMD metadata response was not valid JSON.', 400, 'invalid_client_metadata');
    }

    if (doc.client_id !== parsed.href) {
      throw new OAuthEnrollmentError(
        'CIMD document client_id must exactly match metadata_url.',
        400,
        'invalid_client_metadata',
      );
    }
    const displayName = String(doc.client_name || parsed.hostname)
      .trim()
      .slice(0, 120);
    const rawRedirects = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.map(String) : [];
    if (!rawRedirects.length) {
      throw new OAuthEnrollmentError('CIMD document must include redirect_uris.', 400, 'invalid_client_metadata');
    }
    const redirectUris = rawRedirects.map(u => parseValidatedRedirectUri(u, parsed.origin));

    const clientId = mapCimdUrlToClientIdSlug(parsed.href);
    const createdAt = new Date(this.now()).toISOString();
    const record: RegisteredOAuthClient = {
      clientId,
      displayName,
      verifiedOrigin: parsed.origin,
      metadataUrl: parsed.href,
      redirectUris,
      registrationKind: 'cimd',
      createdAt,
    };

    this.upsertCimdClientStmt.run(
      clientId,
      displayName,
      parsed.origin,
      parsed.href,
      JSON.stringify(redirectUris),
      createdAt,
    );

    return record;
  }

  getClient(clientId: string): RegisteredOAuthClient | undefined {
    const raw = String(clientId || '').trim();
    if (!raw) return undefined;
    let row = this.selectClientStmt.get(raw) as Record<string, unknown> | undefined;
    if (!row && raw.startsWith('https://')) {
      try {
        const slug = mapCimdUrlToClientIdSlug(raw);
        row = this.selectClientStmt.get(slug) as Record<string, unknown> | undefined;
      } catch {
        /* ignore invalid CIMD URL */
      }
    }
    if (!row) return undefined;
    const registrationKind = row.registration_kind as 'cimd' | 'dcr';
    return {
      clientId: String(row.client_id),
      displayName: String(row.display_name),
      ...(registrationKind === 'cimd' && row.verified_origin ? { verifiedOrigin: String(row.verified_origin) } : {}),
      ...(row.metadata_url ? { metadataUrl: String(row.metadata_url) } : {}),
      redirectUris: JSON.parse(String(row.redirect_uris_json)) as string[],
      registrationKind,
      createdAt: String(row.created_at),
    };
  }

  matchesClientId(storedClientId: string, suppliedClientId: string): boolean {
    const stored = String(storedClientId || '').trim();
    const supplied = String(suppliedClientId || '').trim();
    if (!stored || !supplied) return false;
    if (stored === supplied) return true;
    const resolved = this.getClient(supplied);
    if (resolved?.clientId === stored || resolved?.metadataUrl === stored) return true;
    const storedRecord = this.getClient(stored);
    return storedRecord?.clientId === supplied || storedRecord?.metadataUrl === supplied;
  }

  async upsertConnectorEntry(input: {
    ownerDid: string;
    clientId: string;
    displayName: string;
    verifiedOrigin?: string;
    /** 'upgrade' preserves connection lineage and approved collections when an active non-revoked entry re-authorizes via OAuth; 'replace' rotates lineage. */
    mode?: 'upgrade' | 'replace';
    /** True when the owner explicitly chose memory scopes during this consent step (otherwise upgrades keep existing allowedMemoryScopes). */
    explicitMemoryScopes?: boolean;
    allowedProtocols: string[];
    allowedMemoryScopes: ConnectorMemoryScope[];
    grantedScopes?: string[];
    delegatedGrant?: Record<string, unknown>;
    providerDid?: string;
    delegatePortableDid?: PortableDid;
    delegateGrants?: EnboxConnectGrant[];
    sessionRevocations?: SessionRevocationEntry[];
    dwnEndpoints?: string[];
    scopeProtocols?: string[];
    delegatedSession?: SealedDelegatedSessionPayload;
  }): Promise<ConnectorRegistrationEntry> {
    const validClientId = assertValidConnectorClientId(input.clientId);
    // Security rule: NEVER trust caller-supplied verifiedOrigin on DCR or ad-hoc client strings.
    // Only populate verifiedOrigin when registered via HTTPS CIMD metadata fetch.
    const registeredClient = this.getClient(validClientId);
    const cimdVerifiedOrigin =
      registeredClient?.registrationKind === 'cimd' ? registeredClient.verifiedOrigin : undefined;

    const hash = await ownerDidHash(input.ownerDid);
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.getConnectorByClient(input.ownerDid, validClientId);
    const grantGeneration = existing ? existing.grantGeneration + 1 : 1;
    const isUpgrade = input.mode === 'upgrade' && Boolean(existing) && !existing!.revokedAt;
    const lineageGeneration = isUpgrade ? connectorLineageGeneration(existing!) : grantGeneration;
    const entryId = existing?.entryId ?? `conn-${hash.slice(0, 10)}-${validClientId}`;
    const grantedScopes = input.grantedScopes
      ? resolveOwnerApprovedOAuthScopes({
          requestedScopes: input.grantedScopes,
          ownerSelectedScopes: input.grantedScopes,
        })
      : undefined;
    const allowedProtocols = isUpgrade
      ? Array.from(new Set([...existing!.allowedProtocols, ...input.allowedProtocols]))
      : [...input.allowedProtocols];
    const allowedMemoryScopes =
      isUpgrade && !input.explicitMemoryScopes ? [...existing!.allowedMemoryScopes] : [...input.allowedMemoryScopes];
    const moduleAccess = isUpgrade && existing!.moduleAccess ? { ...existing!.moduleAccess } : undefined;

    const entry: ConnectorRegistrationEntry = {
      entryId,
      ownerDid: input.ownerDid,
      parentSpiffeId: buildCoordinatorSpiffeId(hash, 'coordinator'),
      spiffeId: buildConnectorSpiffeId(hash, validClientId),
      clientId: validClientId,
      displayName: input.displayName,
      ...(cimdVerifiedOrigin ? { verifiedOrigin: cimdVerifiedOrigin } : {}),
      allowedProtocols,
      allowedMemoryScopes,
      ...(grantedScopes ? { grantedScopes } : {}),
      ...(moduleAccess && Object.keys(moduleAccess).length ? { moduleAccess } : {}),
      grantGeneration,
      lineageGeneration,
      defaultTtlSeconds: 300,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    await this.options.sealer.sealDelegate({
      ownerDid: input.ownerDid,
      entryId: entry.entryId,
      clientId: entry.clientId,
      grantGeneration: entry.grantGeneration,
      allowedProtocols: entry.allowedProtocols,
      allowedMemoryScopes: entry.allowedMemoryScopes,
      delegatedGrant: input.delegatedGrant ?? {},
      ...(input.providerDid ? { providerDid: input.providerDid } : {}),
      ...(input.delegatePortableDid ? { delegatePortableDid: input.delegatePortableDid } : {}),
      ...(input.delegateGrants ? { delegateGrants: input.delegateGrants } : {}),
      ...(input.sessionRevocations ? { sessionRevocations: input.sessionRevocations } : {}),
      ...(input.dwnEndpoints ? { dwnEndpoints: input.dwnEndpoints } : {}),
      ...(input.scopeProtocols ? { scopeProtocols: input.scopeProtocols } : {}),
      ...(input.delegatedSession ? { delegatedSession: input.delegatedSession } : {}),
      sealedAt: nowIso,
    });

    this.upsertConnectorStmt.run(entry.entryId, input.ownerDid, validClientId, JSON.stringify(entry), nowIso);
    this.changes.emit(input.ownerDid);

    return entry;
  }

  getConnectorById(entryId: string): ConnectorRegistrationEntry | undefined {
    const row = this.selectConnectorByIdStmt.get(entryId) as { entry_json?: string } | undefined;
    return row?.entry_json ? (JSON.parse(row.entry_json) as ConnectorRegistrationEntry) : undefined;
  }

  getConnectorByClient(ownerDid: string, clientId: string): ConnectorRegistrationEntry | undefined {
    const row = this.selectConnectorByClientStmt.get(ownerDid, clientId) as { entry_json?: string } | undefined;
    return row?.entry_json ? (JSON.parse(row.entry_json) as ConnectorRegistrationEntry) : undefined;
  }

  listConnectorsForOwner(ownerDid: string): ConnectorRegistrationEntry[] {
    const rows = this.listConnectorsForOwnerStmt.all(ownerDid) as Array<{ entry_json: string }>;
    return rows.map(r => JSON.parse(r.entry_json) as ConnectorRegistrationEntry);
  }

  private activeConnector(owner: string, actorId: string, lineage: number): ConnectorRegistrationEntry | undefined {
    return this.listConnectorsForOwner(owner).find(
      entry =>
        entry.spiffeId === actorId &&
        !entry.revokedAt &&
        (connectorLineageGeneration(entry) === lineage || entry.grantGeneration === lineage),
    );
  }

  connectorModuleAccess(owner: string, actorId: string, lineage: number, module: string) {
    const entry = this.activeConnector(owner, actorId, lineage);
    if (!entry) return undefined;
    const access = entry.moduleAccess?.[module];
    return {
      name: entry.displayName,
      read: access === 'read' || access === 'write',
      write: access === 'write',
      ...(entry.grantedScopes ? { grantedScopes: [...entry.grantedScopes] } : {}),
    };
  }

  /** Invoked only after the owner accepts the pending job and its DWN permission is verified. */
  approveConnectorModules(
    owner: string,
    actorId: string,
    lineage: number,
    modules: string[],
    access: 'read' | 'write',
  ): void {
    const entry = this.activeConnector(owner, actorId, lineage);
    if (!entry)
      throw new OAuthEnrollmentError(
        'This connector registration has changed. Reconnect to continue.',
        403,
        'access_denied',
      );
    if (
      !['read', 'write'].includes(access) ||
      !modules.length ||
      modules.some(uri => !uri.startsWith('https://') || isReservedModule(uri))
    ) {
      throw new OAuthEnrollmentError('Choose a personal data module.', 400);
    }
    const moduleAccess = { ...entry.moduleAccess };
    for (const uri of modules) {
      if (moduleAccess[uri] !== 'write') moduleAccess[uri] = access;
    }
    const updated = { ...entry, moduleAccess, updatedAt: new Date(this.now()).toISOString() };
    this.upsertConnectorStmt.run(entry.entryId, owner, entry.clientId, JSON.stringify(updated), updated.updatedAt);
    this.changes.emit(owner);
  }

  /** Revokes a single per-module grant previously approved for this connector without disconnecting it. */
  revokeConnectorModule(ownerDid: string, entryId: string, moduleUri: string): ConnectorRegistrationEntry | undefined {
    const existing = this.getConnectorById(entryId);
    if (!existing || existing.ownerDid !== ownerDid || existing.revokedAt) return undefined;
    const nextModuleAccess = { ...(existing.moduleAccess ?? {}) };
    delete nextModuleAccess[moduleUri];
    const nextAllowedProtocols = existing.allowedProtocols.filter(uri => uri !== moduleUri);
    const protocolsNarrowed = nextAllowedProtocols.length !== existing.allowedProtocols.length;
    const nowIso = new Date(this.now()).toISOString();
    const updated: ConnectorRegistrationEntry = {
      ...existing,
      allowedProtocols: nextAllowedProtocols,
      moduleAccess: Object.keys(nextModuleAccess).length ? nextModuleAccess : undefined,
      updatedAt: nowIso,
    };
    this.upsertConnectorStmt.run(existing.entryId, ownerDid, existing.clientId, JSON.stringify(updated), nowIso);
    if (protocolsNarrowed && this.options.sealer.updateDelegateAllowedProtocols) {
      const syncKey = `${ownerDid}\0${existing.entryId}`;
      const prev = this.pendingProtocolSyncs.get(syncKey) ?? Promise.resolve();
      const nextSync = prev
        .catch(() => {})
        .then(() =>
          this.options.sealer.updateDelegateAllowedProtocols!(
            ownerDid,
            existing.entryId,
            existing.grantGeneration,
            nextAllowedProtocols,
          ),
        )
        .catch(() => {})
        .finally(() => {
          if (this.pendingProtocolSyncs.get(syncKey) === nextSync) {
            this.pendingProtocolSyncs.delete(syncKey);
          }
        });
      this.pendingProtocolSyncs.set(syncKey, nextSync);
    }
    this.changes.emit(ownerDid);
    return updated;
  }

  /** Awaits any in-flight sealer / worker enclave `allowedProtocols` narrowing triggered by `revokeConnectorModule`. */
  async flushDelegateProtocolSync(ownerDid: string, entryId: string): Promise<void> {
    await this.pendingProtocolSyncs.get(`${ownerDid}\0${entryId}`);
  }

  revokeConnectorEntry(ownerDid: string, entryId: string): ConnectorRegistrationEntry | undefined {
    const existing = this.getConnectorById(entryId);
    if (!existing || existing.ownerDid !== ownerDid) return undefined;
    const nowIso = new Date(this.now()).toISOString();
    const updated: ConnectorRegistrationEntry = {
      ...existing,
      grantGeneration: existing.grantGeneration + 1,
      revokedAt: nowIso,
      updatedAt: nowIso,
    };
    this.revokeConnectorStmt.run(JSON.stringify(updated), nowIso, entryId);
    this.options.sealer.deleteDelegate(ownerDid, entryId);
    this.changes.emit(ownerDid);
    return updated;
  }

  close(): void {}
}
