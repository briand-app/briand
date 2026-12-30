import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { constantTimeEqual } from '../../shared/src/confidential-channel.js';
import {
  computeWorkerOAuthApprovalChallenge,
  isValidWorkerOAuthApprovalPayload,
  type WorkerOAuthApprovalPayload,
} from '../../shared/src/confidential-mcp.js';
import type { EnclaveHaHost } from '../../shared/src/enclave-ha.js';
import {
  buildOpenIdConfiguration,
  buildProtectedResourceMetadata,
  isValidMcpHostname,
  matchesRegisteredRedirectUri,
  normalizeAndValidateOAuthScopes,
  normalizeResource,
  OAUTH_ADVERTISED_SCOPES,
  OAUTH_MAX_URI_LENGTH,
  OAUTH_SUPPORTED_SCOPES,
  PKCE_CODE_VERIFIER_RE,
  PKCE_S256_CHALLENGE_RE,
  validateOAuthRedirectUri,
} from '../../shared/src/oauth-mcp.js';
import {
  computeEd25519JwkThumbprint,
  computeS256CodeChallenge,
  fetchCimdDocument,
} from '../../shared/src/oauth-mcp-node.js';
import { VolatileTlsStore } from './acme-dns01.js';
import {
  McpIngressError,
  type ExportedIssuerKeyEntry,
  type FamilySeqEntry,
  type McpIngressPeerState,
  type McpIngressRole,
  type McpIngressStoreOptions,
  type OAuthClientRecord,
  type OAuthTokenResponse,
  type VerifiedAccessGrant,
  type VolatileTlsCertRecord,
} from './types.js';

const SUPPORTED_SCOPES = new Set<string>(OAUTH_SUPPORTED_SCOPES);
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const TERM_REV_STRIDE = 2 ** 30;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_CLIENT_ID_LEN = 512;
const MAX_CONSENT_TOKEN_LEN = 8_196;
const TX_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_SEC = 300;
const REFRESH_TTL_MS = 90 * 86_400_000;
const APPROVAL_SKEW_MS = 120_000;
const CIMD_CACHE_TTL_MS = 60 * 60_000;
const PEER_CHAL_TTL_MS = 60_000;
const MAX_CIMD = 1_000;
const MAX_NONCES = 20_000;
const MAX_FAMILIES = 50_000;
const MAX_JTIS = 50_000;

type SealDomain = 'dcr1' | 'ct1' | 'mc1' | 'at1' | 'mr1';
type SealedDcr = { n: string; u?: string; r: string[] };
type SealedTx = {
  id: string;
  c: string;
  n: string;
  u?: string;
  r: string;
  ch: string;
  ac: string;
  sc: string[];
  st?: string;
  exp: number;
};
type SealedGrant = { fid: string; w: string; a: string; e: string; g: number; sp: string };
type SealedCode = SealedGrant & {
  id: string;
  ch: string;
  c: string;
  r: string;
  sc: string[];
  sub: string;
  exp: number;
};
type SealedRefresh = SealedGrant & { seq: number; c: string; sub: string; sc: string[]; exp: number };

function generateEd25519KeyEntry(nowMs: number): ExportedIssuerKeyEntry {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
  return {
    kid: computeEd25519JwkThumbprint(pubJwk.x),
    privateKeyJwk: privateKey.export({ format: 'jwk' }),
    publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x },
    createdAtMs: nowMs,
  };
}

const oauthErr = (err: string, msg: string, status = 400) => new McpIngressError(msg, err.toUpperCase(), status, err);
const storeOAuthErr = (msg: string, code: string, status: number) =>
  new McpIngressError(msg, code.toUpperCase(), status, code);
const ctEqual = (a: string, b: string) => constantTimeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/**
 * Stateless AEAD-sealed RAM-only OAuth 2.1 Authorization Server + volatile TLS store.
 * DCR (`dcr1_`), consent (`ct1_`), auth codes (`mc1_`), access JWT grant claims (`at1`),
 * and refresh tokens (`mr1_`) are AES-256-GCM sealed under the cluster-synced `stateSecret`.
 * Only TLS certificate commits linearize through Referee; OAuth/token requests do zero Referee RPCs.
 */
export class McpIngressOAuthStore implements EnclaveHaHost {
  readonly zone: string;
  readonly mcpDomain: string;
  readonly issuerUrl: string;
  readonly resourceUrl: string;
  readonly privateWebOrigin: string;
  readonly tlsStore: VolatileTlsStore;

  private role: McpIngressRole;
  private clusterEpoch = 0;
  private stateRevision = 0;
  private stateGeneration = 0;
  private draining = false;
  private peerStateDirty = false;
  private tlsCommitInFlight = false;
  private activeFenceGuard?: () => boolean;
  private readonly nowMs: () => number;
  private readonly accessTokenTtlSeconds: number;
  private readonly maxFamilies: number;
  private readonly maxNonces: number;
  private mutationChain: Promise<void> = Promise.resolve();

  private stateSecret: Buffer;
  private issuerKey: ExportedIssuerKeyEntry;
  private keyCache?: { kid: string; priv: KeyObject; pub: KeyObject };

  private readonly cimdCache = new Map<string, OAuthClientRecord>();
  private readonly usedCodeNonces = new Map<string, number>();
  private readonly usedConsentNonces = new Map<string, number>();
  private readonly familySeq = new Map<string, FamilySeqEntry>();
  private readonly revokedJtis = new Map<string, number>();
  private readonly peerChallenges = new Map<string, number>();

  constructor(private readonly options: McpIngressStoreOptions) {
    const domain = options.mcpDomain.trim().toLowerCase();
    if (!isValidMcpHostname(domain))
      throw new McpIngressError(`Invalid mcpDomain "${options.mcpDomain}".`, 'INVALID_CONFIG', 500);
    this.zone = options.zone;
    this.mcpDomain = domain;
    this.issuerUrl = `https://${domain}`;
    this.resourceUrl = `${this.issuerUrl}/mcp`;
    this.privateWebOrigin = (options.privateWebOrigin ?? 'https://private.briand.app').replace(/\/+$/, '');
    this.role = options.role;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.accessTokenTtlSeconds = Math.max(30, Math.min(900, options.accessTokenTtlSeconds ?? ACCESS_TTL_SEC));
    this.maxFamilies = Math.max(1, options.maxFamilies ?? MAX_FAMILIES);
    this.maxNonces = Math.max(1, options.maxNonces ?? MAX_NONCES);
    this.tlsStore = new VolatileTlsStore(this.nowMs);
    this.stateSecret = randomBytes(32);
    this.issuerKey = generateEd25519KeyEntry(this.nowMs());
  }

  getRole = (): McpIngressRole => this.role;
  getClusterEpoch = (): number => this.clusterEpoch;
  getStateRevision = (): number => this.stateRevision;
  isDraining = (): boolean => this.draining;
  setActiveFenceGuard = (guard?: () => boolean): void => {
    this.activeFenceGuard = guard;
  };
  isActiveLeader = (): boolean => this.role === 'active' && (!this.activeFenceGuard || this.activeFenceGuard());
  isServingActive = (): boolean => this.isActiveLeader();
  isAcceptingRequests = (): boolean => !this.draining && this.isActiveLeader();
  waitForPendingMutations = (): Promise<void> => this.mutationChain.catch(() => {});

  beginDrain(): void {
    this.draining = true;
  }

  /** Lock-protected drain barrier: bumps `stateRevision` once if `familySeq`/`usedConsentNonces` changed before backup sync. */
  async finalizeDrainRevision(): Promise<number> {
    return this.withMutationLock(async () => {
      if (this.isActiveLeader() && this.peerStateDirty) {
        this.stateRevision += 1;
        this.peerStateDirty = false;
      }
      return this.stateRevision;
    });
  }
  promoteToActive(): void {
    this.role = 'active';
    this.stateGeneration += 1;
  }
  demoteToBackup(): void {
    this.role = 'backup';
    this.stateGeneration += 1;
    this.peerChallenges.clear();
  }
  setClusterEpoch(epoch: number): void {
    if (Number.isSafeInteger(epoch) && epoch >= 0) this.clusterEpoch = epoch;
  }
  startLeaderTerm(term: number): void {
    if (!Number.isSafeInteger(term) || term < 1) return;
    const floor = (term - 1) * TERM_REV_STRIDE;
    if (!Number.isSafeInteger(floor)) {
      throw new McpIngressError('Referee leadership term exceeded safe revision range.', 'INTERNAL_ERROR', 500);
    }
    this.stateRevision = Math.max(this.stateRevision, floor);
  }
  resetStateForNewEpoch(newEpoch: number): void {
    this.clusterEpoch = newEpoch;
    this.stateRevision = 0;
    this.stateGeneration += 1;
    this.zeroize();
    this.stateSecret = randomBytes(32);
    this.issuerKey = generateEd25519KeyEntry(this.nowMs());
  }

  private assertActiveWritable(allowDraining = false): void {
    if (!this.isActiveLeader() || (!allowDraining && this.draining)) {
      throw new McpIngressError('MCP Front Door replica is not the active leader.', 'NOT_ACTIVE_LEADER', 503);
    }
  }

  private async withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutationChain;
    let release!: () => void;
    this.mutationChain = prev
      .catch(() => {})
      .then(
        () =>
          new Promise<void>(r => {
            release = r;
          }),
      );
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private sealJson(domain: SealDomain, obj: unknown): string {
    if (this.stateSecret.every(b => b === 0)) throw new McpIngressError('OAuth store zeroized.', 'STORE_ZEROIZED', 503);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.stateSecret, iv);
    cipher.setAAD(Buffer.from(`briand-mcp-oauth:${domain}`, 'ascii'));
    const pt = Buffer.from(JSON.stringify(obj), 'utf8');
    try {
      return Buffer.concat([iv, cipher.update(pt), cipher.final(), cipher.getAuthTag()]).toString('base64url');
    } finally {
      pt.fill(0);
    }
  }

  private unsealJson<T>(domain: SealDomain, blob: string): T | null {
    if (!blob || blob.length > 8_192 || !B64URL_RE.test(blob) || this.stateSecret.every(b => b === 0)) return null;
    try {
      const raw = Buffer.from(blob, 'base64url');
      if (raw.byteLength < IV_BYTES + TAG_BYTES + 2) return null;
      const dec = createDecipheriv('aes-256-gcm', this.stateSecret, raw.subarray(0, IV_BYTES));
      dec.setAAD(Buffer.from(`briand-mcp-oauth:${domain}`, 'ascii'));
      dec.setAuthTag(raw.subarray(raw.byteLength - TAG_BYTES));
      const pt = Buffer.concat([dec.update(raw.subarray(IV_BYTES, raw.byteLength - TAG_BYTES)), dec.final()]);
      try {
        return JSON.parse(pt.toString('utf8')) as T;
      } finally {
        pt.fill(0);
      }
    } catch {
      return null;
    }
  }

  private markPeerStateMutated(): void {
    if (this.tlsCommitInFlight) {
      this.peerStateDirty = true;
    } else {
      this.stateRevision += 1;
    }
  }

  /** Fail-closed single-use nonce recorder: prunes expired entries first, never evicts unexpired nonces. */
  private recordNonce(map: Map<string, number>, key: string, expMs: number, now: number, replicate = false): void {
    if (map.size >= this.maxNonces && !map.has(key)) {
      for (const [k, exp] of map) if (exp <= now) map.delete(k);
      if (map.size >= this.maxNonces) {
        throw new McpIngressError(
          'Nonce replay cache capacity reached.',
          'NONCE_CAPACITY_REACHED',
          503,
          'temporarily_unavailable',
        );
      }
    }
    map.set(key, expMs);
    if (replicate) this.markPeerStateMutated();
  }

  private recordRevokedJti(jti: string, expMs: number, now: number): void {
    if (this.revokedJtis.size >= MAX_JTIS && !this.revokedJtis.has(jti)) {
      for (const [k, exp] of this.revokedJtis) if (exp <= now) this.revokedJtis.delete(k);
      if (this.revokedJtis.size >= MAX_JTIS) this.revokedJtis.delete(this.revokedJtis.keys().next().value!);
    }
    this.revokedJtis.set(jti, expMs);
  }

  private setFamilySeq(fid: string, nextSeq: number, expMs: number, replicate = true): void {
    const now = this.nowMs();
    if (this.familySeq.has(fid)) {
      this.familySeq.delete(fid);
    } else if (this.familySeq.size >= this.maxFamilies) {
      for (const [k, v] of this.familySeq) {
        if (v.exp <= now) this.familySeq.delete(k);
      }
      if (this.familySeq.size >= this.maxFamilies) {
        let evictKey: string | undefined;
        for (const [k, v] of this.familySeq) {
          if (v.seq >= 0) {
            evictKey = k;
            break;
          }
        }
        this.familySeq.delete(evictKey ?? this.familySeq.keys().next().value!);
      }
    }
    this.familySeq.set(fid, { seq: nextSeq, exp: expMs });
    if (replicate) this.markPeerStateMutated();
  }

  /**
   * Immediately records a `-1` grant-family revocation in RAM, then acquires `withMutationLock` to
   * advance `stateRevision` and fire-and-forget `onAfterCommit` (without calling Referee `onCommit`).
   */
  private async recordFamilyRevocation(fid: string, expMs: number): Promise<void> {
    if (!this.isActiveLeader()) return;
    const existing = this.familySeq.get(fid);
    const nextExp = Math.max(existing?.exp ?? 0, expMs);
    if (existing?.seq === -1 && existing.exp >= nextExp) return;
    const startGen = this.stateGeneration;
    this.setFamilySeq(fid, -1, nextExp, false);
    this.peerStateDirty = true;
    let revToNotify: number | undefined;
    try {
      await this.withMutationLock(async () => {
        if (!this.isActiveLeader() || this.stateGeneration !== startGen) return;
        this.stateRevision += 1;
        this.peerStateDirty = false;
        revToNotify = this.stateRevision;
      });
    } finally {
      if (revToNotify !== undefined && this.options.onAfterCommit) {
        void Promise.resolve(this.options.onAfterCommit(revToNotify)).catch(() => {});
      }
    }
  }

  private buildCallbackUrl(redirectUri: string, params: Record<string, string>, state?: string): string {
    const redirect = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) redirect.searchParams.set(k, v);
    if (state) redirect.searchParams.set('state', state);
    redirect.searchParams.set('iss', this.issuerUrl);
    return redirect.href;
  }

  issuePeerChallenge(): { challengeB: string; expiresAtMs: number } {
    this.assertActiveWritable(true);
    const now = this.nowMs();
    for (const [k, exp] of this.peerChallenges) if (now >= exp) this.peerChallenges.delete(k);
    if (this.peerChallenges.size >= 128)
      throw new McpIngressError('Peer challenge cap reached.', 'CHALLENGE_CAPACITY_REACHED', 429);
    const challengeB = randomBytes(32).toString('base64url');
    const expiresAtMs = now + PEER_CHAL_TTL_MS;
    this.peerChallenges.set(challengeB, expiresAtMs);
    return { challengeB, expiresAtMs };
  }

  consumePeerChallenge(challengeB: string): void {
    const exp = typeof challengeB === 'string' ? this.peerChallenges.get(challengeB) : undefined;
    if (!exp || this.nowMs() >= exp) {
      if (challengeB) this.peerChallenges.delete(challengeB);
      throw new McpIngressError('Peer challenge missing, expired, or reused.', 'CHALLENGE_INVALID', 403);
    }
    this.peerChallenges.delete(challengeB);
  }

  exportPeerState(): McpIngressPeerState {
    const now = this.nowMs();
    const tlsCert = this.tlsStore.exportCert();
    const familySeq: Record<string, FamilySeqEntry> = {};
    for (const [fid, entry] of this.familySeq) {
      if (entry.exp > now) familySeq[fid] = { seq: entry.seq, exp: entry.exp };
    }
    const usedConsentNonces: Record<string, number> = {};
    for (const [id, exp] of this.usedConsentNonces) {
      if (exp > now) usedConsentNonces[id] = exp;
    }
    return {
      version: 1,
      clusterEpoch: this.clusterEpoch,
      stateRevision: this.stateRevision,
      stateSecret: this.stateSecret.toString('base64url'),
      issuerKey: structuredClone(this.issuerKey),
      ...(tlsCert ? { tlsCert } : {}),
      familySeq,
      usedConsentNonces,
    };
  }

  importPeerState(state: McpIngressPeerState): boolean {
    if (this.role !== 'backup' || state.clusterEpoch < this.clusterEpoch) return false;
    if (state.clusterEpoch === this.clusterEpoch && state.stateRevision < this.stateRevision) return false;
    const secret =
      typeof state.stateSecret === 'string' ? Buffer.from(state.stateSecret, 'base64url') : Buffer.alloc(0);
    if (
      state.version !== 1 ||
      secret.byteLength !== 32 ||
      secret.every(b => b === 0) ||
      !state.issuerKey?.kid ||
      !state.issuerKey.publicKeyJwk?.x
    ) {
      throw new McpIngressError('Invalid stateSecret or issuerKey in peer handoff.', 'PEER_STATE_INVALID', 403);
    }
    const now = this.nowMs();
    if (state.tlsCert) this.tlsStore.setCertificate(state.tlsCert);
    else this.tlsStore.zeroize();
    this.stateSecret.fill(0);
    this.stateSecret = secret;
    this.issuerKey = structuredClone(state.issuerKey);
    this.keyCache = undefined;
    if (state.clusterEpoch !== this.clusterEpoch) {
      this.usedCodeNonces.clear();
      this.revokedJtis.clear();
    } else {
      for (const [k, exp] of this.usedCodeNonces) if (exp <= now) this.usedCodeNonces.delete(k);
    }
    this.familySeq.clear();
    if (state.familySeq && typeof state.familySeq === 'object') {
      for (const [fid, raw] of Object.entries(state.familySeq)) {
        if (typeof fid !== 'string' || !fid) continue;
        let seq: unknown;
        let exp: unknown;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          seq = (raw as { seq?: unknown }).seq;
          exp = (raw as { exp?: unknown }).exp;
        } else if (Array.isArray(raw) && raw.length === 2) {
          [seq, exp] = raw;
        }
        if (
          typeof seq === 'number' &&
          Number.isSafeInteger(seq) &&
          seq >= -1 &&
          typeof exp === 'number' &&
          Number.isSafeInteger(exp) &&
          exp > now
        ) {
          this.setFamilySeq(fid, seq, exp, false);
        }
      }
    }
    this.usedConsentNonces.clear();
    if (state.usedConsentNonces && typeof state.usedConsentNonces === 'object') {
      for (const [id, exp] of Object.entries(state.usedConsentNonces)) {
        if (typeof id === 'string' && id && typeof exp === 'number' && Number.isSafeInteger(exp) && exp > now) {
          if (this.usedConsentNonces.size < this.maxNonces) {
            this.usedConsentNonces.set(id, exp);
          }
        }
      }
    }
    this.peerStateDirty = false;
    this.clusterEpoch = state.clusterEpoch;
    this.stateRevision = state.stateRevision;
    this.stateGeneration += 1;
    return true;
  }

  async commitTlsCertificate(cert: VolatileTlsCertRecord): Promise<{ certSha256: string; expiresAtMs: number }> {
    let committedRev: number | undefined;
    try {
      return await this.withMutationLock(async () => {
        this.assertActiveWritable(false);
        const startGen = this.stateGeneration;
        const info = new VolatileTlsStore(this.nowMs).setCertificate(cert);
        const nextRev = this.stateRevision + 1;
        this.tlsCommitInFlight = true;
        try {
          if (this.options.onCommit) await this.options.onCommit(nextRev);
          this.assertActiveWritable(true);
          if (this.stateGeneration !== startGen)
            throw new McpIngressError('Leader state generation changed before RAM apply.', 'NOT_ACTIVE_LEADER', 503);
          this.tlsStore.setCertificate({ ...cert, expiresAtMs: info.expiresAtMs });
          this.stateRevision = nextRev;
          this.peerStateDirty = false;
          committedRev = nextRev;
          return info;
        } finally {
          this.tlsCommitInFlight = false;
          if (committedRev === undefined && this.peerStateDirty && this.isActiveLeader()) {
            this.stateRevision += 1;
            this.peerStateDirty = false;
          }
        }
      });
    } finally {
      if (committedRev !== undefined && this.options.onAfterCommit) {
        void Promise.resolve(this.options.onAfterCommit(committedRev)).catch(() => {});
      }
    }
  }

  getProtectedResourceMetadata() {
    return buildProtectedResourceMetadata(this.issuerUrl, { resourceUrl: this.resourceUrl });
  }
  getAuthorizationServerMetadata() {
    return buildOpenIdConfiguration(this.issuerUrl);
  }
  getJwks() {
    const {
      kid,
      publicKeyJwk: { x },
    } = this.issuerKey;
    return {
      keys: [{ kty: 'OKP' as const, crv: 'Ed25519' as const, alg: 'EdDSA' as const, use: 'sig' as const, kid, x }],
    };
  }
  private getKeyObjects(): { priv: KeyObject; pub: KeyObject } {
    if (!this.keyCache || this.keyCache.kid !== this.issuerKey.kid) {
      this.keyCache = {
        kid: this.issuerKey.kid,
        priv: createPrivateKey({ format: 'jwk', key: this.issuerKey.privateKeyJwk }),
        pub: createPublicKey({ format: 'jwk', key: this.issuerKey.publicKeyJwk }),
      };
    }
    return this.keyCache;
  }
  derivePairwiseSub(workspaceId: string, clientId: string): string {
    return `sub_${createHmac('sha256', this.stateSecret).update(`oauth-sub-v1\0${workspaceId}\0${clientId}`, 'utf8').digest('hex').slice(0, 32)}`;
  }

  async registerDcrClient(input: {
    client_name?: string;
    client_uri?: string;
    redirect_uris: string[];
  }): Promise<OAuthClientRecord> {
    this.assertActiveWritable();
    if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0 || input.redirect_uris.length > 10) {
      throw oauthErr('invalid_redirect_uri', 'redirect_uris must contain 1–10 URIs.');
    }
    const redirectUris = input.redirect_uris.map(u =>
      validateOAuthRedirectUri(String(u), { createError: storeOAuthErr }),
    );
    const clientName =
      String(input.client_name || 'MCP Client')
        .trim()
        .slice(0, 120) || 'MCP Client';
    let clientUri: string | undefined;
    if (typeof input.client_uri === 'string' && input.client_uri.trim()) {
      const trimmed = input.client_uri.trim();
      if (trimmed.length > OAUTH_MAX_URI_LENGTH)
        throw oauthErr('invalid_client_metadata', 'client_uri exceeds 2048 chars.');
      let u: URL;
      try {
        u = new URL(trimmed);
      } catch {
        throw oauthErr('invalid_client_metadata', 'Invalid client_uri URL.');
      }
      if (u.protocol !== 'https:') throw oauthErr('invalid_client_metadata', 'client_uri must use https://.');
      clientUri = u.href;
    }
    const clientId = `dcr1_${this.sealJson('dcr1', { n: clientName, ...(clientUri ? { u: clientUri } : {}), r: redirectUris } satisfies SealedDcr)}`;
    if (clientId.length > MAX_CLIENT_ID_LEN) {
      throw oauthErr('invalid_client_metadata', 'DCR client metadata exceeds maximum sealed client_id length.');
    }
    return {
      clientId,
      clientName,
      ...(clientUri ? { clientUri } : {}),
      redirectUris,
      registrationKind: 'dcr',
      createdAtMs: this.nowMs(),
    };
  }

  async registerCimdClient(metadataUrl: string): Promise<OAuthClientRecord> {
    this.assertActiveWritable();
    const trimmed = metadataUrl.trim();
    const now = this.nowMs();
    if (trimmed.length <= MAX_CLIENT_ID_LEN) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash) {
          const cached = this.cimdCache.get(parsed.href);
          if (cached && (cached.cachedUntilMs ?? 0) > now) {
            this.cimdCache.delete(parsed.href);
            this.cimdCache.set(parsed.href, cached);
            return structuredClone(cached);
          }
        }
      } catch {
        /* fetchCimdDocument validates */
      }
    }
    const doc = await fetchCimdDocument(trimmed, {
      maxLength: MAX_CLIENT_ID_LEN,
      timeoutMs: 5_000,
      maxBytes: 64 * 1024,
      maxRedirectUris: 10,
      requireNoneAuthMethod: true,
      fetchImpl: this.options.fetchImpl,
      lookupImpl: this.options.lookupImpl,
      createError: storeOAuthErr,
    });
    const record: OAuthClientRecord = {
      clientId: doc.metadataUrl,
      clientName: doc.clientName,
      ...(doc.clientUri ? { clientUri: doc.clientUri } : {}),
      redirectUris: doc.redirectUris,
      registrationKind: 'cimd',
      verifiedOrigin: doc.verifiedOrigin,
      metadataUrl: doc.metadataUrl,
      createdAtMs: now,
      cachedUntilMs: now + CIMD_CACHE_TTL_MS,
    };
    if (this.cimdCache.size >= MAX_CIMD && !this.cimdCache.has(record.clientId)) {
      for (const [k, v] of this.cimdCache) if ((v.cachedUntilMs ?? 0) <= now) this.cimdCache.delete(k);
      if (this.cimdCache.size >= MAX_CIMD) this.cimdCache.delete(this.cimdCache.keys().next().value!);
    }
    this.cimdCache.set(record.clientId, record);
    return structuredClone(record);
  }

  private async resolveClient(clientId: string): Promise<OAuthClientRecord | null> {
    if (clientId.startsWith('dcr1_')) {
      const s = this.unsealJson<SealedDcr>('dcr1', clientId.slice(5));
      if (!s || typeof s.n !== 'string' || !Array.isArray(s.r) || s.r.length === 0) return null;
      return {
        clientId,
        clientName: s.n,
        ...(typeof s.u === 'string' ? { clientUri: s.u } : {}),
        redirectUris: s.r,
        registrationKind: 'dcr',
        createdAtMs: 0,
      };
    }
    return clientId.startsWith('https://') ? this.registerCimdClient(clientId) : null;
  }

  async createAuthorizeTransaction(input: {
    responseType: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    resource?: string;
    scope?: string;
    state?: string;
  }): Promise<{ transactionId: string; consentToken: string; redirectToPrivateWeb: string }> {
    this.assertActiveWritable();
    if (input.responseType !== 'code')
      throw oauthErr('unsupported_response_type', 'Only response_type=code is supported.');
    if (input.codeChallengeMethod !== 'S256' || !PKCE_S256_CHALLENGE_RE.test(input.codeChallenge)) {
      throw oauthErr('invalid_request', 'Valid S256 PKCE code_challenge (43 base64url chars) is required.');
    }
    const rawRes = (input.resource ?? '').trim();
    if (rawRes && normalizeResource(rawRes) !== this.resourceUrl) {
      throw oauthErr('invalid_target', `resource must be "${this.resourceUrl}".`);
    }
    const client = await this.resolveClient(input.clientId.trim());
    if (!client) throw oauthErr('invalid_client', 'Unknown OAuth client_id.');
    if (!matchesRegisteredRedirectUri(client.redirectUris, input.redirectUri)) {
      throw oauthErr('invalid_redirect_uri', 'redirect_uri does not match registered client.');
    }
    const requestedScopes = normalizeAndValidateOAuthScopes((input.scope ?? '').trim().split(/\s+/).filter(Boolean), {
      fallback: OAUTH_ADVERTISED_SCOPES,
      createError: storeOAuthErr,
    });
    if (input.state && input.state.length > 512) throw oauthErr('invalid_request', 'state exceeds 512 chars.');
    const transactionId = `tx_${randomBytes(16).toString('base64url')}`;
    const consentToken = `ct1_${this.sealJson('ct1', {
      id: transactionId,
      c: client.clientId,
      n: client.clientName,
      ...(client.clientUri ? { u: client.clientUri } : {}),
      r: input.redirectUri,
      ch: input.codeChallenge,
      ac: randomBytes(32).toString('base64url'),
      sc: requestedScopes,
      ...(input.state ? { st: input.state } : {}),
      exp: this.nowMs() + TX_TTL_MS,
    } satisfies SealedTx)}`;
    if (consentToken.length > MAX_CONSENT_TOKEN_LEN) {
      throw oauthErr('invalid_request', 'Authorization transaction exceeds maximum consent token length.');
    }
    return {
      transactionId,
      consentToken,
      redirectToPrivateWeb: `${this.privateWebOrigin}/?oauth_tx=${encodeURIComponent(transactionId)}#consent=${encodeURIComponent(consentToken)}`,
    };
  }

  private unsealConsentTx(txId: string, consentToken: string): SealedTx {
    const tx = consentToken.startsWith('ct1_') ? this.unsealJson<SealedTx>('ct1', consentToken.slice(4)) : null;
    if (!tx || tx.id !== txId) throw oauthErr('access_denied', 'Invalid consent token.', 401);
    if (this.nowMs() >= tx.exp || this.usedConsentNonces.has(txId))
      throw oauthErr('invalid_request', 'Transaction not found or expired.', 404);
    return tx;
  }

  async getAuthorizeTransaction(txId: string, consentToken: string, mcpIngressPk: string) {
    this.assertActiveWritable();
    const tx = this.unsealConsentTx(txId, consentToken);
    return {
      transactionId: tx.id,
      clientId: tx.c,
      clientName: tx.n,
      ...(tx.u ? { clientUri: tx.u } : {}),
      redirectUri: tx.r,
      scope: tx.sc.join(' '),
      requestedScopes: [...tx.sc],
      resource: this.resourceUrl,
      expiresAtMs: tx.exp,
      approvalChallenge: tx.ac,
      mcpIngressPk,
    };
  }

  async approveAuthorizeTransaction(input: {
    txId: string;
    consentToken: string;
    approval: unknown;
    evidence: AttestationEvidenceBundle;
  }): Promise<{ redirectUrl: string }> {
    this.assertActiveWritable();
    const tx = this.unsealConsentTx(input.txId, input.consentToken);
    if (!isValidWorkerOAuthApprovalPayload(input.approval))
      throw oauthErr('invalid_request', 'Malformed worker approval payload.');
    const approval = input.approval as WorkerOAuthApprovalPayload;
    if (approval.transactionId !== tx.id || approval.clientId !== tx.c) {
      throw oauthErr('access_denied', 'Approval transactionId or clientId mismatch.', 403);
    }
    const now = this.nowMs();
    if (Math.abs(now - approval.issuedAtMs) > APPROVAL_SKEW_MS) {
      throw oauthErr('access_denied', 'Approval issuedAtMs outside ±120s freshness window.', 403);
    }
    const grantedScopes = [...new Set(approval.grantedScopes)];
    const allowedScopes = new Set([...tx.sc, 'offline_access']);
    if (
      grantedScopes.some(s => !SUPPORTED_SCOPES.has(s) || !allowedScopes.has(s)) ||
      !grantedScopes.some(s => s !== 'offline_access')
    ) {
      throw oauthErr('invalid_scope', 'Granted scopes exceed requested transaction scopes or are invalid.');
    }
    const check = await this.options.verifier.verify({
      bundle: input.evidence,
      expectedRole: 'worker',
      expectedChallengeB: await computeWorkerOAuthApprovalChallenge(tx.ac, approval),
      referenceTimeSeconds: Math.floor(now / 1000),
      requireRekorCoolingOff: false,
    });
    if (!check.ok) {
      throw new McpIngressError(
        check.reason ?? 'Worker TDX attestation failed.',
        check.code ?? 'ATTESTATION_FAILED',
        403,
        'access_denied',
      );
    }
    this.assertActiveWritable();
    const commitNow = this.nowMs();
    if (commitNow >= tx.exp || this.usedConsentNonces.has(tx.id))
      throw oauthErr('invalid_request', 'Transaction already consumed or expired.', 404);
    this.recordNonce(this.usedConsentNonces, tx.id, tx.exp, commitNow, true);
    const code = `mc1_${this.sealJson('mc1', {
      id: `ac_${randomBytes(16).toString('base64url')}`,
      fid: `gf_${randomBytes(16).toString('base64url')}`,
      ch: tx.ch,
      c: tx.c,
      r: tx.r,
      w: approval.workspaceId,
      a: approval.accountId,
      e: approval.entryId,
      g: approval.grantGeneration,
      sc: grantedScopes,
      sp: approval.spiffeId,
      sub: this.derivePairwiseSub(approval.workspaceId, tx.c),
      exp: commitNow + CODE_TTL_MS,
    } satisfies SealedCode)}`;
    return { redirectUrl: this.buildCallbackUrl(tx.r, { code }, tx.st) };
  }

  async declineAuthorizeTransaction(input: { txId: string; consentToken: string }): Promise<{ redirectUrl: string }> {
    this.assertActiveWritable();
    const tx = this.unsealConsentTx(input.txId, input.consentToken);
    this.recordNonce(this.usedConsentNonces, tx.id, tx.exp, this.nowMs(), true);
    return { redirectUrl: this.buildCallbackUrl(tx.r, { error: 'access_denied' }, tx.st) };
  }

  private mintTokenPair(
    grant: SealedGrant & { c: string; sub: string },
    seq: number,
    scopes: string[],
    now: number,
  ): OAuthTokenResponse {
    const nowSec = Math.floor(now / 1000);
    const scope = scopes.join(' ');
    const binding: SealedGrant = { fid: grant.fid, w: grant.w, a: grant.a, e: grant.e, g: grant.g, sp: grant.sp };
    const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt', kid: this.issuerKey.kid })).toString(
      'base64url',
    );
    const p = Buffer.from(
      JSON.stringify({
        iss: this.issuerUrl,
        sub: grant.sub,
        aud: this.resourceUrl,
        client_id: grant.c,
        scope,
        iat: nowSec,
        exp: nowSec + this.accessTokenTtlSeconds,
        jti: `at-${randomUUID()}`,
        g: this.sealJson('at1', binding),
      }),
    ).toString('base64url');
    const jwt = `${h}.${p}.${sign(null, Buffer.from(`${h}.${p}`, 'ascii'), this.getKeyObjects().priv).toString('base64url')}`;
    const refresh_token = `mr1_${this.sealJson('mr1', { ...binding, seq, c: grant.c, sub: grant.sub, sc: scopes, exp: now + REFRESH_TTL_MS } satisfies SealedRefresh)}`;
    return {
      access_token: jwt,
      token_type: 'Bearer',
      expires_in: this.accessTokenTtlSeconds,
      refresh_token,
      scope,
      resource: this.resourceUrl,
    };
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
  }): Promise<OAuthTokenResponse> {
    this.assertActiveWritable();
    const rec = input.code.startsWith('mc1_') ? this.unsealJson<SealedCode>('mc1', input.code.slice(4)) : null;
    if (!rec) throw oauthErr('invalid_grant', 'Invalid authorization code.');
    const now = this.nowMs();
    // Check single-use BEFORE PKCE (using both local usedCodeNonces and replicated familySeq)
    // so replaying a code — including after HA failover or with a malformed verifier — revokes the family.
    if (this.usedCodeNonces.has(rec.id) || this.familySeq.has(rec.fid)) {
      const revExp = Math.max(this.familySeq.get(rec.fid)?.exp ?? now + REFRESH_TTL_MS, rec.exp);
      await this.recordFamilyRevocation(rec.fid, revExp);
      throw oauthErr(
        'invalid_grant',
        'Authorization code has already been used (replay detected; grant family revoked).',
      );
    }
    if (now >= rec.exp) throw oauthErr('invalid_grant', 'Authorization code expired.');
    if (!PKCE_CODE_VERIFIER_RE.test(input.codeVerifier)) throw oauthErr('invalid_grant', 'Invalid PKCE code_verifier.');
    const suppliedRes = input.resource ? normalizeResource(input.resource) : '';
    if (
      input.clientId !== rec.c ||
      input.redirectUri !== rec.r ||
      (suppliedRes && suppliedRes !== this.resourceUrl) ||
      !ctEqual(computeS256CodeChallenge(input.codeVerifier), rec.ch)
    ) {
      throw oauthErr('invalid_grant', 'Authorization code binding or PKCE mismatch.');
    }
    this.recordNonce(this.usedCodeNonces, rec.id, rec.exp, now);
    this.setFamilySeq(rec.fid, 0, now + REFRESH_TTL_MS);
    return this.mintTokenPair(rec, 0, rec.sc, now);
  }

  async rotateRefreshToken(input: {
    refreshToken: string;
    clientId: string;
    resource?: string;
    scope?: string;
  }): Promise<OAuthTokenResponse> {
    this.assertActiveWritable();
    const rec = input.refreshToken.startsWith('mr1_')
      ? this.unsealJson<SealedRefresh>('mr1', input.refreshToken.slice(4))
      : null;
    if (!rec) throw oauthErr('invalid_grant', 'Invalid refresh token.');
    const expected = this.familySeq.get(rec.fid);
    if (expected?.seq === -1) throw oauthErr('invalid_grant', 'Refresh token grant family revoked.');
    if (expected !== undefined && rec.seq < expected.seq) {
      await this.recordFamilyRevocation(rec.fid, Math.max(expected.exp, rec.exp));
      throw oauthErr('invalid_grant', 'Refresh token replay detected; grant family revoked.');
    }
    const now = this.nowMs();
    if (now >= rec.exp) throw oauthErr('invalid_grant', 'Refresh token expired.');
    const suppliedRes = input.resource ? normalizeResource(input.resource) : '';
    if (input.clientId !== rec.c || (suppliedRes && suppliedRes !== this.resourceUrl)) {
      throw oauthErr('invalid_grant', 'Refresh token client_id or resource mismatch.');
    }
    let nextScopes = rec.sc;
    if (input.scope?.trim()) {
      const requested = [...new Set(input.scope.trim().split(/\s+/).filter(Boolean))];
      const granted = new Set(rec.sc);
      if (
        requested.some(s => !SUPPORTED_SCOPES.has(s) || !granted.has(s)) ||
        !requested.some(s => s !== 'offline_access')
      ) {
        throw oauthErr('invalid_scope', 'Requested refresh scope exceeds originally granted scopes.');
      }
      nextScopes =
        granted.has('offline_access') && !requested.includes('offline_access')
          ? [...requested, 'offline_access']
          : requested;
    }
    const nextSeq = rec.seq + 1;
    this.setFamilySeq(rec.fid, nextSeq, now + REFRESH_TTL_MS);
    return this.mintTokenPair(rec, nextSeq, nextScopes, now);
  }

  private parseAndVerifyJwt(rawToken: string): VerifiedAccessGrant | null {
    const parts = rawToken.split('.');
    if (parts.length !== 3) return null;
    const [hB64, pB64, sB64] = parts as [string, string, string];
    try {
      const hdr = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8')) as {
        alg?: string;
        typ?: string;
        kid?: string;
      };
      const sig = Buffer.from(sB64, 'base64url');
      if (hdr.alg !== 'EdDSA' || hdr.typ !== 'at+jwt' || hdr.kid !== this.issuerKey.kid || sig.byteLength !== 64)
        return null;
      if (!verify(null, Buffer.from(`${hB64}.${pB64}`, 'ascii'), this.getKeyObjects().pub, sig)) return null;
      const c = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      const nowSec = Math.floor(this.nowMs() / 1000);
      if (
        c.iss !== this.issuerUrl ||
        c.aud !== this.resourceUrl ||
        typeof c.sub !== 'string' ||
        typeof c.client_id !== 'string' ||
        typeof c.scope !== 'string' ||
        typeof c.jti !== 'string' ||
        typeof c.g !== 'string' ||
        typeof c.iat !== 'number' ||
        typeof c.exp !== 'number' ||
        c.iat > nowSec + 30 ||
        c.exp <= nowSec
      )
        return null;
      const s = this.unsealJson<SealedGrant>('at1', c.g);
      if (!s || !s.fid || !s.w || !s.a || !s.e || !s.sp) return null;
      return {
        grantFamilyId: s.fid,
        workspaceId: s.w,
        accountId: s.a,
        entryId: s.e,
        grantGeneration: s.g,
        clientId: c.client_id,
        spiffeId: s.sp,
        sub: c.sub,
        scope: c.scope,
        jti: c.jti,
        exp: c.exp,
      };
    } catch {
      return null;
    }
  }

  verifyAccessToken(rawToken: string): VerifiedAccessGrant {
    const grant = this.parseAndVerifyJwt(rawToken);
    if (!grant) throw oauthErr('invalid_token', 'Invalid or expired access token.', 401);
    const revokedExp = this.revokedJtis.get(grant.jti);
    if (
      (revokedExp !== undefined && revokedExp > this.nowMs()) ||
      this.familySeq.get(grant.grantFamilyId)?.seq === -1
    ) {
      throw oauthErr('invalid_token', 'Access token or connector grant family is revoked.', 401);
    }
    return grant;
  }

  async revokeToken(rawToken: string): Promise<void> {
    this.assertActiveWritable();
    const token = rawToken.trim();
    if (!token) return;
    if (token.startsWith('mr1_')) {
      const rec = this.unsealJson<SealedRefresh>('mr1', token.slice(4));
      if (rec?.fid) await this.recordFamilyRevocation(rec.fid, Math.max(rec.exp, this.nowMs() + REFRESH_TTL_MS));
      return;
    }
    const grant = this.parseAndVerifyJwt(token);
    if (grant) await this.revokeGrantFamily(grant.grantFamilyId, grant.jti, grant.exp);
  }

  async revokeGrantFamily(grantFamilyId: string, jti?: string, expSec?: number): Promise<void> {
    if (!this.isActiveLeader()) return;
    const now = this.nowMs();
    if (jti) {
      const expMs = (expSec ? expSec * 1000 : now + this.accessTokenTtlSeconds * 1000) + 60_000;
      this.recordRevokedJti(jti, expMs, now);
    }
    await this.recordFamilyRevocation(grantFamilyId, now + REFRESH_TTL_MS);
  }

  zeroize(): void {
    this.tlsStore.zeroize();
    this.stateSecret.fill(0);
    this.keyCache = undefined;
    this.cimdCache.clear();
    this.usedCodeNonces.clear();
    this.usedConsentNonces.clear();
    this.familySeq.clear();
    this.peerStateDirty = false;
    this.revokedJtis.clear();
    this.peerChallenges.clear();
  }
}
