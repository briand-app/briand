import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { lookup as defaultDnsLookup } from 'node:dns/promises';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { PortableDid } from '@enbox/dids';
import {
  assertValidConnectorClientId,
  buildConnectorSpiffeId,
  buildCoordinatorSpiffeId,
  connectorLineageGeneration,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  ownerDidHash,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import type {
  EnboxConnectGrant,
  SealedDelegatedSessionPayload,
  SessionRevocationEntry,
  WorkloadKeySealer,
} from './workload-sealer.js';
import { OwnerChangeListeners } from '../change-feed.js';

const CIMD_FETCH_TIMEOUT_MS = 5_000;
const CIMD_MAX_RESPONSE_BYTES = 64 * 1024;
const PIN_CHALLENGE_CIPHER_VERSION = 0x01;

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

export const OAUTH_SUPPORTED_SCOPES = [
  ...OAUTH_ADVERTISED_SCOPES,
  'offline_access',
] as const;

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
  return (
    parsed.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)
  );
}

export function matchesRegisteredRedirectUri(
  registeredUris: readonly string[],
  candidate: string,
): boolean {
  if (registeredUris.includes(candidate)) return true;
  let candUrl: URL;
  try {
    candUrl = new URL(candidate);
  } catch {
    return false;
  }
  if (!isLoopbackHttpUrl(candUrl)) return false;
  return registeredUris.some(reg => {
    try {
      const regUrl = new URL(reg);
      return (
        isLoopbackHttpUrl(regUrl) &&
        regUrl.hostname === candUrl.hostname &&
        regUrl.pathname === candUrl.pathname
      );
    } catch {
      return false;
    }
  });
}

export function normalizeAndValidateOAuthScopes(
  scopes?: readonly string[],
  options?: { fallback?: readonly string[] },
): string[] {
  const fallback = options?.fallback ?? DEFAULT_OAUTH_SCOPES;
  if (!scopes || scopes.length === 0) return [...fallback];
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

/** Applies an owner's explicit scope selection, treating `offline_access` independently and requiring `apps:manage` for `apps:publish`. */
export function resolveOwnerApprovedOAuthScopes(input: {
  requestedScopes: readonly string[];
  ownerSelectedScopes?: readonly string[];
}): string[] {
  if (input.ownerSelectedScopes === undefined) {
    return normalizeAndValidateOAuthScopes(input.requestedScopes);
  }
  // Never fall back to defaults when the owner explicitly submitted a scope selection
  // (including an empty HTML checkbox group or offline_access alone).
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.ownerSelectedScopes) {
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
  const set = new Set(unique);
  if (set.has('apps:publish') && !set.has('apps:manage')) {
    set.delete('apps:publish');
  }
  const dataScopes = [...set].filter(scope => scope !== 'offline_access');
  if (dataScopes.length === 0) {
    throw new OAuthEnrollmentError(
      'Select at least one Briand permission before connecting.',
      400,
      'invalid_scope',
    );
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

export interface EnrollmentTransaction {
  transactionId: string;
  clientId: string;
  displayName: string;
  verifiedOrigin?: string;
  ownerDid?: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  state?: string;
  requestedScopes: string[];
  pinHash: string;
  pinAttempts: number;
  maxPinAttempts: number;
  status: 'pending' | 'approved' | 'exhausted' | 'expired';
  expiresAt: string;
  createdAt: string;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export function mapCimdUrlToClientIdSlug(metadataUrl: string): string {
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
  const digest = createHash('sha256')
    .update(`enbox:cimd-client:v1\0${parsed.href}`)
    .digest('hex')
    .slice(0, 16);
  return assertValidConnectorClientId(`cimd-${hostSlug || 'client'}-${digest}`);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  if (isIP(ip) !== 4) return undefined;
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  const nums = parts.map(p => (/^\d{1,3}$/u.test(p) ? Number(p) : NaN));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Words(rawIp: string): Uint16Array | undefined {
  let cleaned = rawIp.trim().toLowerCase();
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx !== -1) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (isIP(cleaned) !== 6) return undefined;

  // Handle trailing dotted IPv4 quad (e.g. ::ffff:127.0.0.1)
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon !== -1 && cleaned.slice(lastColon + 1).includes('.')) {
    const v4Octets = parseIpv4Octets(cleaned.slice(lastColon + 1));
    if (!v4Octets) return undefined;
    const hi = ((v4Octets[0] << 8) | v4Octets[1]).toString(16);
    const lo = ((v4Octets[2] << 8) | v4Octets[3]).toString(16);
    const prefix = cleaned.slice(0, lastColon);
    cleaned = prefix.endsWith(':') ? `${prefix}${hi}:${lo}` : `${prefix}:${hi}:${lo}`;
  }

  const doubleColonParts = cleaned.split('::');
  if (doubleColonParts.length > 2) return undefined;

  const parseGroupList = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const groups = segment.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/u.test(g)) return undefined;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  const words = new Uint16Array(8);
  if (doubleColonParts.length === 2) {
    const left = parseGroupList(doubleColonParts[0]);
    const right = parseGroupList(doubleColonParts[1]);
    if (!left || !right || left.length + right.length >= 8) return undefined;
    for (let i = 0; i < left.length; i++) words[i] = left[i];
    const rightOffset = 8 - right.length;
    for (let i = 0; i < right.length; i++) words[rightOffset + i] = right[i];
  } else {
    const full = parseGroupList(cleaned);
    if (!full || full.length !== 8) return undefined;
    for (let i = 0; i < 8; i++) words[i] = full[i];
  }
  return words;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const raw = ip.trim();
  if (!raw) return true;
  const unbracketed =
    raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;

  const v4 = parseIpv4Octets(unbracketed);
  if (v4) {
    return isPrivateOrReservedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  const w = parseIpv6Words(unbracketed);
  if (!w) return true;

  // Unspecified ::/128 and loopback ::1/128
  const first7Zero =
    w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0 && w[6] === 0;
  if (first7Zero && (w[7] === 0 || w[7] === 1)) return true;

  // IPv4-compatible ::/96 (deprecated; block entirely)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96 (covers both ::ffff:127.0.0.1 and hex ::ffff:7f00:1 / ::ffff:a9fe:a9fe)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff) {
    return isPrivateOrReservedIpv4Octets(w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff);
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    return isPrivateOrReservedIpv4Octets(w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff);
  }

  // NAT64 well-known prefix 64:ff9b::/96 and local-use NAT64 64:ff9b:1::/48
  if (w[0] === 0x0064 && w[1] === 0xff9b) {
    if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) return true;
    if (w[2] === 0x0001) return true;
  }

  // 6to4 2002::/16 (embeds arbitrary IPv4 in w[1], w[2])
  if (w[0] === 0x2002) return true;

  // Teredo 2001:0000::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
  if (w[0] === 0x2001) {
    if (w[1] === 0x0000 || w[1] === 0x0db8 || (w[1] === 0x0002 && w[2] === 0x0000)) {
      return true;
    }
  }

  // Link-local fe80::/10
  if ((w[0] & 0xffc0) === 0xfe80) return true;

  // Unique local fc00::/7 (fc00::/8 + fd00::/8)
  if ((w[0] & 0xfe00) === 0xfc00) return true;

  // Multicast ff00::/8
  if ((w[0] & 0xff00) === 0xff00) return true;

  return false;
}

function hashPin(pin: string): string {
  return createHash('sha256').update(`enbox:wallet-pin:v1\0${pin}`).digest('hex');
}

function generateFourDigitPin(): string {
  return randomInt(0, 10_000).toString().padStart(4, '0');
}

async function fetchPinnedHttpsJson(
  parsedUrl: URL,
  pinnedAddress: { address: string; family: number },
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const finishOk = (result: { status: number; bodyText: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = https.request(
      {
        protocol: 'https:',
        hostname: parsedUrl.hostname,
        servername: isIP(parsedUrl.hostname) === 0 ? parsedUrl.hostname : undefined,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          Host: parsedUrl.host,
        },
        lookup: (_hostname, lookupOpts, callback) => {
          const family = pinnedAddress.family === 6 ? 6 : 4;
          const optsObj = typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : {};
          if ('all' in optsObj && optsObj.all) {
            callback(null, [{ address: pinnedAddress.address, family }]);
          } else {
            callback(null, pinnedAddress.address, family);
          }
        },
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finishErr(
            new OAuthEnrollmentError(
              'CIMD metadata fetch rejected redirect response.',
              400,
              'invalid_client_metadata',
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          total += buf.byteLength;
          if (total > CIMD_MAX_RESPONSE_BYTES) {
            req.destroy();
            finishErr(
              new OAuthEnrollmentError(
                'CIMD metadata document exceeds 64 KiB limit.',
                400,
                'invalid_client_metadata',
              ),
            );
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          finishOk({
            status,
            bodyText: Buffer.concat(chunks, total).toString('utf8'),
          });
        });
        res.on('error', err => {
          finishErr(
            new OAuthEnrollmentError(
              `CIMD metadata response error: ${err.message}`,
              400,
              'invalid_client_metadata',
            ),
          );
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finishErr(
        new OAuthEnrollmentError(
          'CIMD metadata fetch timed out after 5,000 ms.',
          400,
          'invalid_client_metadata',
        ),
      );
    }, CIMD_FETCH_TIMEOUT_MS);
    timer.unref?.();

    req.on('error', err => {
      finishErr(
        new OAuthEnrollmentError(
          `CIMD metadata network error: ${err.message}`,
          400,
          'invalid_client_metadata',
        ),
      );
    });
    req.end();
  });
}

async function readBoundedFetchBody(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new OAuthEnrollmentError(
        'CIMD metadata document exceeds 64 KiB limit.',
        400,
        'invalid_client_metadata',
      );
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new OAuthEnrollmentError(
            'CIMD metadata document exceeds 64 KiB limit.',
            400,
            'invalid_client_metadata',
          );
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export class WalletConnectController {
  /** Told which owner's connectors changed after an enrollment, scope change or revocation. */
  readonly changes = new OwnerChangeListeners();
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly customFetch?: typeof fetch;
  private readonly lookupImpl: DnsLookupFn;
  private readonly pinSealKey: Buffer;
  private readonly insertDcrClientStmt: StatementSync;
  private readonly pruneStaleDcrClientsStmt: StatementSync;
  private readonly upsertCimdClientStmt: StatementSync;
  private readonly selectClientStmt: StatementSync;
  private readonly insertTxStmt: StatementSync;
  private readonly selectTxStmt: StatementSync;
  private readonly bindTxOwnerStmt: StatementSync;
  private readonly expireTxStmt: StatementSync;
  private readonly updateTxPinAttemptStmt: StatementSync;
  private readonly approveTxStmt: StatementSync;
  private readonly pruneExpiredTxStmt: StatementSync;
  private readonly upsertConnectorStmt: StatementSync;
  private readonly selectConnectorByIdStmt: StatementSync;
  private readonly selectConnectorByClientStmt: StatementSync;
  private readonly listConnectorsForOwnerStmt: StatementSync;
  private readonly revokeConnectorStmt: StatementSync;

  constructor(
    private readonly options: {
      db: DatabaseSync;
      sealer: WorkloadKeySealer;
      pinWrappingKey?: Uint8Array | string;
      now?: () => number;
      fetchImpl?: typeof fetch;
      fetchFn?: typeof fetch;
      lookupImpl?: DnsLookupFn;
    },
  ) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.customFetch = options.fetchImpl ?? options.fetchFn;
    this.lookupImpl =
      options.lookupImpl ??
      (async (hostname: string) => defaultDnsLookup(hostname, { all: true }));

    const rawWrap =
      options.pinWrappingKey ??
      options.sealer.getMasterKeyBytes?.() ??
      randomBytes(32);
    this.pinSealKey = Buffer.from(
      hkdfSync(
        'sha256',
        typeof rawWrap === 'string' ? Buffer.from(rawWrap, 'utf8') : Buffer.from(rawWrap),
        'enbox-enrollment-pin-seal-v1',
        'oauth_enrollment_tx:pin',
        32,
      ),
    );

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
      CREATE TABLE IF NOT EXISTS oauth_enrollment_tx (
        transaction_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        verified_origin TEXT,
        owner_did TEXT,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        resource TEXT NOT NULL,
        state TEXT,
        requested_scopes_json TEXT NOT NULL,
        pin_hash TEXT NOT NULL,
        sealed_pin BLOB,
        pin_attempts INTEGER NOT NULL DEFAULT 0,
        max_pin_attempts INTEGER NOT NULL DEFAULT 5,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS connector_entries (
        entry_id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        client_id TEXT NOT NULL,
        entry_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_did, client_id)
      );
    `);

    // Ensure forward migration if table existed without owner_did or sealed_pin
    const txCols = this.db
      .prepare(`PRAGMA table_info(oauth_enrollment_tx)`)
      .all() as Array<{ name: string }>;
    const colNames = new Set(txCols.map(c => c.name));
    if (!colNames.has('owner_did')) {
      this.db.exec(`ALTER TABLE oauth_enrollment_tx ADD COLUMN owner_did TEXT`);
    }
    if (!colNames.has('sealed_pin')) {
      this.db.exec(`ALTER TABLE oauth_enrollment_tx ADD COLUMN sealed_pin BLOB`);
    }

    this.insertDcrClientStmt = this.db.prepare(`
      INSERT INTO oauth_clients (
        client_id, display_name, verified_origin, metadata_url, redirect_uris_json, registration_kind, created_at
      ) VALUES (?, ?, NULL, NULL, ?, 'dcr', ?)
    `);
    this.pruneStaleDcrClientsStmt = this.db.prepare(`
      DELETE FROM oauth_clients
      WHERE registration_kind = 'dcr'
        AND created_at <= ?
        AND client_id NOT IN (SELECT client_id FROM connector_entries)
        AND client_id NOT IN (SELECT client_id FROM oauth_enrollment_tx WHERE expires_at > ?)
    `);
    this.upsertCimdClientStmt = this.db.prepare(`
      INSERT INTO oauth_clients (
        client_id, display_name, verified_origin, metadata_url, redirect_uris_json, registration_kind, created_at
      ) VALUES (?, ?, ?, ?, ?, 'cimd', ?)
      ON CONFLICT(client_id) DO UPDATE SET
        display_name = excluded.display_name,
        verified_origin = excluded.verified_origin,
        redirect_uris_json = excluded.redirect_uris_json
    `);
    this.selectClientStmt = this.db.prepare(`SELECT * FROM oauth_clients WHERE client_id = ?`);
    this.insertTxStmt = this.db.prepare(`
      INSERT INTO oauth_enrollment_tx (
        transaction_id, client_id, display_name, verified_origin, owner_did, redirect_uri,
        code_challenge, code_challenge_method, resource, state, requested_scopes_json,
        pin_hash, sealed_pin, pin_attempts, max_pin_attempts, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 5, 'pending', ?, ?)
    `);
    this.selectTxStmt = this.db.prepare(
      `SELECT * FROM oauth_enrollment_tx WHERE transaction_id = ?`,
    );
    this.bindTxOwnerStmt = this.db.prepare(
      `UPDATE oauth_enrollment_tx SET owner_did = ? WHERE transaction_id = ? AND owner_did IS NULL`,
    );
    this.expireTxStmt = this.db.prepare(
      `UPDATE oauth_enrollment_tx SET status = 'expired', sealed_pin = NULL WHERE transaction_id = ?`,
    );
    this.updateTxPinAttemptStmt = this.db.prepare(
      `UPDATE oauth_enrollment_tx SET pin_attempts = ?, status = ?, sealed_pin = CASE WHEN ? = 'exhausted' THEN NULL ELSE sealed_pin END WHERE transaction_id = ?`,
    );
    this.approveTxStmt = this.db.prepare(
      `UPDATE oauth_enrollment_tx SET pin_attempts = ?, status = 'approved', owner_did = COALESCE(owner_did, ?), sealed_pin = NULL WHERE transaction_id = ?`,
    );
    this.pruneExpiredTxStmt = this.db.prepare(
      `DELETE FROM oauth_enrollment_tx WHERE expires_at <= ?`,
    );
    this.upsertConnectorStmt = this.db.prepare(`
      INSERT INTO connector_entries (entry_id, owner_did, client_id, entry_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, client_id) DO UPDATE SET
        entry_json = excluded.entry_json,
        updated_at = excluded.updated_at
    `);
    this.selectConnectorByIdStmt = this.db.prepare(
      `SELECT entry_json FROM connector_entries WHERE entry_id = ?`,
    );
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

  private sealPin(transactionId: string, pin: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.pinSealKey, iv);
    cipher.setAAD(Buffer.from(`enrollment_pin:${transactionId}:v1`, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(Buffer.from(pin, 'utf8')), cipher.final()]);
    return Buffer.concat([Buffer.from([PIN_CHALLENGE_CIPHER_VERSION]), iv, cipher.getAuthTag(), encrypted]);
  }

  private openSealedPin(transactionId: string, blob: Uint8Array | null): string | undefined {
    if (!blob || blob.byteLength < 1 + 12 + 16 + 4 || blob[0] !== PIN_CHALLENGE_CIPHER_VERSION) {
      return undefined;
    }
    try {
      const bytes = Buffer.from(blob);
      const decipher = createDecipheriv('aes-256-gcm', this.pinSealKey, bytes.subarray(1, 13));
      decipher.setAAD(Buffer.from(`enrollment_pin:${transactionId}:v1`, 'utf8'));
      decipher.setAuthTag(bytes.subarray(13, 29));
      const plain = Buffer.concat([decipher.update(bytes.subarray(29)), decipher.final()]);
      return plain.toString('utf8');
    } catch {
      return undefined;
    }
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
    const redirectUris = input.redirect_uris.map(u => {
      let parsed: URL;
      try {
        parsed = new URL(String(u));
      } catch {
        throw new OAuthEnrollmentError('Invalid redirect_uri URL.', 400, 'invalid_redirect_uri');
      }
      const allowedScheme =
        (parsed.protocol === 'https:' && !parsed.username && !parsed.password) ||
        isLoopbackHttpUrl(parsed) ||
        ALLOWED_NATIVE_REDIRECT_SCHEMES.has(parsed.protocol);
      if (!allowedScheme) {
        throw new OAuthEnrollmentError(
          'redirect_uri must use https://, http loopback, or a supported editor URI scheme.',
          400,
          'invalid_redirect_uri',
        );
      }
      return parsed.href;
    });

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

    this.pruneStaleDcrClientsStmt.run(staleCutoff, createdAt);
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
    const cleanHost =
      parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
    if (isIP(cleanHost) !== 0 && isPrivateOrReservedIp(cleanHost)) {
      throw new OAuthEnrollmentError(
        'CIMD metadata_url cannot target private or loopback IP addresses.',
        400,
        'invalid_client_metadata',
      );
    }

    const resolved = await this.lookupImpl(cleanHost);
    if (!resolved.length || resolved.some(addr => isPrivateOrReservedIp(addr.address))) {
      throw new OAuthEnrollmentError(
        'CIMD metadata_url resolved to a disallowed private, loopback, or reserved IP address.',
        400,
        'invalid_client_metadata',
      );
    }
    const pinnedIp = resolved[0];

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
        bodyText = await readBoundedFetchBody(res, CIMD_MAX_RESPONSE_BYTES);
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
      throw new OAuthEnrollmentError(
        'CIMD metadata response was not valid JSON.',
        400,
        'invalid_client_metadata',
      );
    }

    if (doc.client_id !== parsed.href) {
      throw new OAuthEnrollmentError(
        'CIMD document client_id must exactly match metadata_url.',
        400,
        'invalid_client_metadata',
      );
    }
    const displayName = String(doc.client_name || parsed.hostname).trim().slice(0, 120);
    const rawRedirects = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.map(String) : [];
    if (!rawRedirects.length) {
      throw new OAuthEnrollmentError(
        'CIMD document must include redirect_uris.',
        400,
        'invalid_client_metadata',
      );
    }
    const redirectUris = rawRedirects.map(u => {
      let rp: URL;
      try {
        rp = new URL(u);
      } catch {
        throw new OAuthEnrollmentError('Invalid redirect_uri in CIMD document.', 400, 'invalid_redirect_uri');
      }
      if (rp.origin !== parsed.origin) {
        throw new OAuthEnrollmentError(
          'CIMD redirect_uris must share origin with metadata_url.',
          400,
          'invalid_redirect_uri',
        );
      }
      return rp.href;
    });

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
      ...(registrationKind === 'cimd' && row.verified_origin
        ? { verifiedOrigin: String(row.verified_origin) }
        : {}),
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
    if (resolved && (resolved.clientId === stored || resolved.metadataUrl === stored)) {
      return true;
    }
    const storedRecord = this.getClient(stored);
    if (
      storedRecord &&
      (storedRecord.clientId === supplied || storedRecord.metadataUrl === supplied)
    ) {
      return true;
    }
    return false;
  }

  /**
   * Starts an enrollment transaction with a server-generated CSPRNG 4-digit PIN (`/^\d{4}$/u`).
   * Caller-supplied PINs are NEVER accepted.
   */
  startEnrollmentTransaction(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource: string;
    state?: string;
    requestedScopes?: string[];
    ownerDid?: string;
  }): EnrollmentTransaction & { generatedPin: string } {
    const client = this.getClient(input.clientId);
    if (!client) {
      throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
    }
    if (!matchesRegisteredRedirectUri(client.redirectUris, input.redirectUri)) {
      throw new OAuthEnrollmentError(
        'redirect_uri does not match registered client redirect_uris.',
        400,
        'invalid_redirect_uri',
      );
    }
    if (input.codeChallengeMethod !== 'S256' || !input.codeChallenge || input.codeChallenge.length < 32) {
      throw new OAuthEnrollmentError(
        'OAuth 2.1 requires S256 PKCE code_challenge.',
        400,
        'invalid_request',
      );
    }
    const normalizedResource = String(input.resource || '').trim().replace(/\/+$/, '');
    let parsedResource: URL | undefined;
    try {
      parsedResource = new URL(normalizedResource);
    } catch {
      parsedResource = undefined;
    }
    if (!parsedResource || !normalizedResource.endsWith('/mcp')) {
      throw new OAuthEnrollmentError(
        'RFC 8707 resource indicator targeting /mcp is required.',
        400,
        'invalid_target',
      );
    }
    const requestedScopes = normalizeAndValidateOAuthScopes(input.requestedScopes, {
      fallback: MINIMAL_INITIAL_OAUTH_SCOPES,
    });

    const generatedPin = generateFourDigitPin();
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 10 * 60_000).toISOString();
    const transactionId = `tx-${randomUUID()}`;
    const verifiedOrigin =
      client.registrationKind === 'cimd' ? client.verifiedOrigin : undefined;

    const tx: EnrollmentTransaction = {
      transactionId,
      clientId: client.clientId,
      displayName: client.displayName,
      ...(verifiedOrigin ? { verifiedOrigin } : {}),
      ...(input.ownerDid ? { ownerDid: input.ownerDid } : {}),
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      resource: normalizedResource,
      ...(input.state ? { state: input.state } : {}),
      requestedScopes,
      pinHash: hashPin(generatedPin),
      pinAttempts: 0,
      maxPinAttempts: 5,
      status: 'pending',
      expiresAt,
      createdAt,
    };

    this.pruneExpiredTxStmt.run(createdAt);
    this.insertTxStmt.run(
      tx.transactionId,
      tx.clientId,
      tx.displayName,
      tx.verifiedOrigin ?? null,
      tx.ownerDid ?? null,
      tx.redirectUri,
      tx.codeChallenge,
      tx.codeChallengeMethod,
      tx.resource,
      tx.state ?? null,
      JSON.stringify(tx.requestedScopes),
      tx.pinHash,
      this.sealPin(tx.transactionId, generatedPin),
      tx.expiresAt,
      tx.createdAt,
    );

    return { ...tx, generatedPin };
  }

  /**
   * Returns the pending 4-digit CSPRNG PIN to the authenticated browser account
   * and binds `owner_did` on the transaction so no other account can claim or approve it.
   */
  readChallengeForAuthenticatedOwner(
    transactionId: string,
    callerOwnerDid: string,
  ): { transaction: EnrollmentTransaction; pin: string } {
    if (!callerOwnerDid || !callerOwnerDid.startsWith('did:')) {
      throw new OAuthEnrollmentError('Authenticated owner DID is required.', 401, 'unauthorized');
    }
    const row = this.selectTxStmt.get(transactionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new OAuthEnrollmentError('Enrollment transaction not found.', 404, 'invalid_transaction');
    }
    if (Date.parse(String(row.expires_at)) <= this.now()) {
      this.expireTxStmt.run(transactionId);
      throw new OAuthEnrollmentError('Enrollment transaction has expired.', 400, 'expired_token');
    }
    if (row.status !== 'pending') {
      throw new OAuthEnrollmentError(
        `Enrollment transaction is already ${String(row.status)}.`,
        400,
        'invalid_grant',
      );
    }
    const existingOwner = typeof row.owner_did === 'string' && row.owner_did ? row.owner_did : undefined;
    if (existingOwner && existingOwner !== callerOwnerDid) {
      throw new OAuthEnrollmentError(
        'Enrollment transaction is bound to a different account.',
        403,
        'access_denied',
      );
    }
    if (!existingOwner) {
      this.bindTxOwnerStmt.run(callerOwnerDid, transactionId);
    }
    const pin = this.openSealedPin(transactionId, row.sealed_pin as Uint8Array | null);
    if (!pin) {
      throw new OAuthEnrollmentError('Enrollment PIN challenge is no longer available.', 410, 'expired_token');
    }
    return {
      transaction: this.getTransaction(transactionId)!,
      pin,
    };
  }

  getTransaction(transactionId: string): EnrollmentTransaction | undefined {
    const row = this.selectTxStmt.get(transactionId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      transactionId: String(row.transaction_id),
      clientId: String(row.client_id),
      displayName: String(row.display_name),
      ...(row.verified_origin ? { verifiedOrigin: String(row.verified_origin) } : {}),
      ...(row.owner_did ? { ownerDid: String(row.owner_did) } : {}),
      redirectUri: String(row.redirect_uri),
      codeChallenge: String(row.code_challenge),
      codeChallengeMethod: 'S256',
      resource: String(row.resource),
      ...(row.state ? { state: String(row.state) } : {}),
      requestedScopes: JSON.parse(String(row.requested_scopes_json)) as string[],
      pinHash: String(row.pin_hash),
      pinAttempts: Number(row.pin_attempts),
      maxPinAttempts: Number(row.max_pin_attempts),
      status: row.status as EnrollmentTransaction['status'],
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
    };
  }

  async approveEnrollmentTransaction(input: {
    transactionId: string;
    pin: string;
    ownerDid: string;
    allowedProtocols?: string[];
    allowedMemoryScopes?: ConnectorMemoryScope[];
    grantedScopes?: string[];
    delegatedGrant?: Record<string, unknown>;
    providerDid?: string;
    delegatePortableDid?: PortableDid;
    delegateGrants?: EnboxConnectGrant[];
    sessionRevocations?: SessionRevocationEntry[];
    dwnEndpoints?: string[];
    scopeProtocols?: string[];
    delegatedSession?: SealedDelegatedSessionPayload;
  }): Promise<{
    transaction: EnrollmentTransaction;
    connectorEntry: ConnectorRegistrationEntry;
  }> {
    const tx = this.getTransaction(input.transactionId);
    if (!tx) {
      throw new OAuthEnrollmentError('Enrollment transaction not found.', 404, 'invalid_transaction');
    }
    if (Date.parse(tx.expiresAt) <= this.now()) {
      this.expireTxStmt.run(tx.transactionId);
      throw new OAuthEnrollmentError('Enrollment transaction has expired.', 400, 'expired_token');
    }
    if (tx.ownerDid && tx.ownerDid !== input.ownerDid) {
      throw new OAuthEnrollmentError(
        'Authenticated account does not match transaction owner.',
        403,
        'access_denied',
      );
    }
    if (!tx.ownerDid) {
      this.bindTxOwnerStmt.run(input.ownerDid, tx.transactionId);
    }
    if (tx.status === 'exhausted' || tx.pinAttempts >= tx.maxPinAttempts) {
      throw new OAuthEnrollmentError(
        'PIN verification budget exhausted for this enrollment transaction.',
        429,
        'PIN_BUDGET_EXHAUSTED',
      );
    }
    if (tx.status !== 'pending') {
      throw new OAuthEnrollmentError(
        `Enrollment transaction is already ${tx.status}.`,
        400,
        'invalid_grant',
      );
    }

    const rawPin = String(input.pin || '');
    const nextAttempts = tx.pinAttempts + 1;
    const suppliedHash = Buffer.from(hashPin(rawPin), 'utf8');
    const expectedHash = Buffer.from(tx.pinHash, 'utf8');
    const pinValid =
      /^\d{4}$/u.test(rawPin) &&
      suppliedHash.length === expectedHash.length &&
      timingSafeEqual(suppliedHash, expectedHash);

    if (!pinValid) {
      const nextStatus = nextAttempts >= tx.maxPinAttempts ? 'exhausted' : 'pending';
      this.updateTxPinAttemptStmt.run(nextAttempts, nextStatus, nextStatus, tx.transactionId);
      if (nextStatus === 'exhausted') {
        throw new OAuthEnrollmentError(
          'PIN verification budget exhausted after 5 failed attempts.',
          429,
          'PIN_BUDGET_EXHAUSTED',
        );
      }
      throw new OAuthEnrollmentError(
        `Invalid enrollment PIN (${tx.maxPinAttempts - nextAttempts} attempts remaining).`,
        401,
        'invalid_pin',
      );
    }

    this.approveTxStmt.run(nextAttempts, input.ownerDid, tx.transactionId);

    const entry = await this.upsertConnectorEntry({
      ownerDid: input.ownerDid,
      clientId: tx.clientId,
      displayName: tx.displayName,
      verifiedOrigin: tx.verifiedOrigin,
      mode: 'upgrade',
      allowedProtocols: input.allowedProtocols ?? [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
      explicitMemoryScopes: input.allowedMemoryScopes !== undefined,
      ...(input.grantedScopes ? { grantedScopes: input.grantedScopes } : {}),
      delegatedGrant: input.delegatedGrant ?? {
        protocol: ASSISTANT_PROTOCOL_URI,
        scope: 'connector-delegated',
      },
      providerDid: input.providerDid,
      delegatePortableDid: input.delegatePortableDid,
      delegateGrants: input.delegateGrants,
      sessionRevocations: input.sessionRevocations,
      dwnEndpoints: input.dwnEndpoints,
      scopeProtocols: input.scopeProtocols,
      delegatedSession: input.delegatedSession,
    });

    return {
      transaction: this.getTransaction(tx.transactionId)!,
      connectorEntry: entry,
    };
  }

  async approveEnrollmentWithVerifiedWalletClaim(input: {
    transactionId: string;
    ownerDid: string;
    allowedProtocols?: string[];
    allowedMemoryScopes?: ConnectorMemoryScope[];
    grantedScopes?: string[];
    providerDid?: string;
    delegatePortableDid?: PortableDid;
    delegateGrants?: EnboxConnectGrant[];
    sessionRevocations?: SessionRevocationEntry[];
    dwnEndpoints?: string[];
    scopeProtocols?: string[];
    delegatedSession?: SealedDelegatedSessionPayload;
  }): Promise<{
    transaction: EnrollmentTransaction;
    connectorEntry: ConnectorRegistrationEntry;
  }> {
    const tx = this.getTransaction(input.transactionId);
    if (!tx) {
      throw new OAuthEnrollmentError('Enrollment transaction not found.', 404, 'invalid_transaction');
    }
    if (Date.parse(tx.expiresAt) <= this.now()) {
      this.expireTxStmt.run(tx.transactionId);
      throw new OAuthEnrollmentError('Enrollment transaction has expired.', 400, 'expired_token');
    }
    if (tx.ownerDid && tx.ownerDid !== input.ownerDid) {
      throw new OAuthEnrollmentError(
        'Verified wallet owner does not match transaction owner.',
        403,
        'access_denied',
      );
    }
    if (tx.status !== 'pending') {
      throw new OAuthEnrollmentError(
        `Enrollment transaction is already ${tx.status}.`,
        400,
        'invalid_grant',
      );
    }
    this.approveTxStmt.run(tx.pinAttempts, input.ownerDid, tx.transactionId);

    const entry = await this.upsertConnectorEntry({
      ownerDid: input.ownerDid,
      clientId: tx.clientId,
      displayName: tx.displayName,
      verifiedOrigin: tx.verifiedOrigin,
      mode: 'upgrade',
      allowedProtocols: input.allowedProtocols ?? input.scopeProtocols ?? [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
      explicitMemoryScopes: input.allowedMemoryScopes !== undefined,
      ...(input.grantedScopes ? { grantedScopes: input.grantedScopes } : {}),
      delegatedGrant: {
        protocol: ASSISTANT_PROTOCOL_URI,
        scope: 'wallet-connect-delegated',
      },
      providerDid: input.providerDid,
      delegatePortableDid: input.delegatePortableDid,
      delegateGrants: input.delegateGrants,
      sessionRevocations: input.sessionRevocations,
      dwnEndpoints: input.dwnEndpoints,
      scopeProtocols: input.scopeProtocols,
      delegatedSession: input.delegatedSession,
    });

    return {
      transaction: this.getTransaction(tx.transactionId)!,
      connectorEntry: entry,
    };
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
    const lineageGeneration = isUpgrade
      ? connectorLineageGeneration(existing!)
      : grantGeneration;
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
    const allowedMemoryScopes = isUpgrade && !input.explicitMemoryScopes
      ? [...existing!.allowedMemoryScopes]
      : [...input.allowedMemoryScopes];
    const moduleAccess = isUpgrade && existing!.moduleAccess
      ? { ...existing!.moduleAccess }
      : undefined;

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
      allowedCapabilities: ['inference', 'validator'],
      fidesPolicy: {
        allowWithPrivateDwnTaint: true,
        taintAdded: ['untrusted-external'],
      },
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

    this.upsertConnectorStmt.run(
      entry.entryId,
      input.ownerDid,
      validClientId,
      JSON.stringify(entry),
      nowIso,
    );
    this.changes.emit(input.ownerDid);

    return entry;
  }

  getConnectorById(entryId: string): ConnectorRegistrationEntry | undefined {
    const row = this.selectConnectorByIdStmt.get(entryId) as { entry_json?: string } | undefined;
    return row?.entry_json
      ? (JSON.parse(row.entry_json) as ConnectorRegistrationEntry)
      : undefined;
  }

  getConnectorByClient(
    ownerDid: string,
    clientId: string,
  ): ConnectorRegistrationEntry | undefined {
    const row = this.selectConnectorByClientStmt.get(ownerDid, clientId) as
      | { entry_json?: string }
      | undefined;
    return row?.entry_json
      ? (JSON.parse(row.entry_json) as ConnectorRegistrationEntry)
      : undefined;
  }

  listConnectorsForOwner(ownerDid: string): ConnectorRegistrationEntry[] {
    const rows = this.listConnectorsForOwnerStmt.all(ownerDid) as Array<{ entry_json: string }>;
    return rows.map(r => JSON.parse(r.entry_json) as ConnectorRegistrationEntry);
  }

  private activeConnector(owner: string, actorId: string, lineage: number): ConnectorRegistrationEntry | undefined {
    return this.listConnectorsForOwner(owner).find(entry =>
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
  approveConnectorModules(owner: string, actorId: string, lineage: number, modules: string[], access: 'read' | 'write'): void {
    const entry = this.activeConnector(owner, actorId, lineage);
    if (!entry) throw new OAuthEnrollmentError('This connector registration has changed. Reconnect to continue.', 403, 'access_denied');
    if (!['read', 'write'].includes(access) || !modules.length || modules.some(uri => !uri.startsWith('https://') || isReservedModule(uri))) {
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
    const nowIso = new Date(this.now()).toISOString();
    const updated: ConnectorRegistrationEntry = {
      ...existing,
      allowedProtocols: nextAllowedProtocols,
      moduleAccess: Object.keys(nextModuleAccess).length ? nextModuleAccess : undefined,
      updatedAt: nowIso,
    };
    this.upsertConnectorStmt.run(existing.entryId, ownerDid, existing.clientId, JSON.stringify(updated), nowIso);
    this.changes.emit(ownerDid);
    return updated;
  }

  revokeConnectorEntry(
    ownerDid: string,
    entryId: string,
  ): ConnectorRegistrationEntry | undefined {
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

  close(): void {
    this.pinSealKey.fill(0);
  }
}
