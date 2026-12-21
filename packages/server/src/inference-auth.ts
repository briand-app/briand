import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import type { Request, Response } from 'express';
import {
  inferenceChallengeBytes,
  serializeAccountGrant,
  type InferenceChallenge,
  type InferenceProof,
  type InferenceSessionEstablished,
  type InferenceSessionStatus,
} from '@briand/shared/auth-contract';
import { verifyAccountProof, verifyWorkloadGrantProof } from './account-proof.js';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { WorkspacePermissionCheckError } from './workspace-management.js';

export const INFERENCE_COOKIE = 'enbox_inference_v2';
export const MAX_SESSIONS = 10_000;
export const MAX_PENDING_CHALLENGES = 10_000;
export class InferenceAuthenticationError extends Error {
  constructor(
    message = 'Sign in to inference with this browser again.',
    public status = 401,
    public code?: string,
  ) {
    super(message);
  }
}
function managementCheckFailure(error: unknown): InferenceAuthenticationError {
  if (error instanceof WorkspacePermissionCheckError) {
    // Operational diagnostics omit identity, grants, request contents and keys.
    console.warn(
      JSON.stringify({
        event: 'workspace_permission_check_failed',
        code: error.code,
        endpointStatuses: error.endpointStatuses,
      }),
    );
    return new InferenceAuthenticationError(
      error.message,
      error.code === 'WORKSPACE_TENANT_INACTIVE' ? 403 : 503,
      error.code,
    );
  }
  console.warn(JSON.stringify({ event: 'workspace_permission_check_failed', code: 'WORKSPACE_AUTH_UNAVAILABLE' }));
  return new InferenceAuthenticationError(
    'Workspace permission could not be checked against your DWN. Retry when it is reachable.',
    503,
    'WORKSPACE_AUTH_UNAVAILABLE',
  );
}
interface BrowserSession {
  principal: string;
  ownerDid: string;
  expiresAt: number;
  managementGrantId?: string;
  managementCheckedAt?: number;
}
/** Reads (the UI polls these) may reuse a recent revocation check; writes always check live. */
const MANAGEMENT_READ_REUSE_MS = 60_000;
/** While the owner's DWN cannot answer, reads may rely on the last confirmation for this long. */
const MANAGEMENT_READ_GRACE_MS = 10 * 60_000;
interface ChallengeEntry {
  browser: string;
  value: InferenceChallenge;
  expiresAt: number;
}
export interface InferenceAuthOptions {
  /** Fixed deployment origins, never derived from a caller's Host header. */
  audience: string | readonly string[];
  secure?: boolean;
  sessionTtlMs?: number;
  challengeTtlMs?: number;
  maxEntries?: number;
  maxPendingChallenges?: number;
  now?: () => number;
  /** Public revocation lookup; dependency injection is for tests, never request input. */
  managementVerifier?: (ownerDid: string, grantId: string) => Promise<boolean>;
}

/** Ephemeral browser PoP sessions with verified historical owner association
 * for usage attribution. Public grant verification creates no DWN client and
 * gives this service no signing or decryption authority. */
export class InferenceAuth {
  private managementVerifier?: (ownerDid: string, grantId: string) => Promise<boolean>;
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly challenges = new Map<string, ChallengeEntry>();
  private readonly inFlightChallenges = new Map<string, string>();
  private readonly audiences: string[];
  private readonly allowPagesPreview: boolean;
  private readonly sessionTtl: number;
  private readonly challengeTtl: number;
  private readonly maxEntries: number;
  private readonly maxPendingChallenges: number;
  private readonly now: () => number;
  constructor(private readonly options: InferenceAuthOptions) {
    this.managementVerifier = options.managementVerifier;
    const supplied = (typeof options.audience === 'string' ? options.audience.split(',') : [...options.audience])
      .map(value => value.trim())
      .filter(Boolean);
    if (!supplied.length) throw new Error('Inference authentication requires a configured audience.');
    this.audiences = supplied.map(value => {
      const url = new URL(value);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && !options.secure)) ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      ) {
        throw new Error('Inference authentication audience must be an HTTPS origin (or development loopback origin).');
      }
      return url.origin;
    });
    this.allowPagesPreview = this.audiences.includes('https://enbox.pages.dev');
    this.sessionTtl = options.sessionTtlMs ?? 12 * 60 * 60 * 1000;
    this.challengeTtl = options.challengeTtlMs ?? 2 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? MAX_SESSIONS;
    this.maxPendingChallenges = options.maxPendingChallenges ?? MAX_PENDING_CHALLENGES;
    this.now = options.now ?? Date.now;
    if (
      ![this.sessionTtl, this.challengeTtl, this.maxEntries, this.maxPendingChallenges].every(
        value => Number.isSafeInteger(value) && value > 0,
      )
    )
      throw new Error('Inference authentication limits must be positive integers.');
  }
  private hash(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }
  private isAllowedAudience(requestedOrigin: string): boolean {
    if (this.audiences.includes(requestedOrigin)) return true;
    if (this.allowPagesPreview) {
      try {
        const url = new URL(requestedOrigin);
        if (url.origin !== requestedOrigin || url.protocol !== 'https:' || url.port !== '') return false;
        if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.enbox\.pages\.dev$/i.test(url.hostname)) return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  private cookieKey(req: Request) {
    const value = /(?:^|;\s*)enbox_inference_v2=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    return value ? this.hash(value) : undefined;
  }
  private bearerKey(req: Request): { present: boolean; key?: string } {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.trim()) return { present: false };
    const value = /^Bearer\s+([A-Za-z0-9_-]{43})$/i.exec(header.trim())?.[1];
    return { present: true, key: value ? this.hash(value) : undefined };
  }
  private sessionKey(req: Request) {
    const bearer = this.bearerKey(req);
    return bearer.present ? bearer.key : this.cookieKey(req);
  }
  private prune() {
    const now = this.now();
    for (const [key, value] of this.sessions) if (value.expiresAt <= now) this.sessions.delete(key);
    for (const [key, value] of this.challenges) if (value.expiresAt <= now) this.challenges.delete(key);
  }
  private issueSession(res: Response, session: BrowserSession) {
    const token = randomBytes(32).toString('base64url');
    const key = this.hash(token);
    this.sessions.set(key, session);
    res.cookie(INFERENCE_COOKIE, token, {
      httpOnly: true,
      secure: this.options.secure ?? false,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.max(0, session.expiresAt - this.now()),
    });
    return { key, token };
  }
  private browser(req: Request, res: Response) {
    this.prune();
    const key = this.cookieKey(req);
    if (key) return key;
    const token = randomBytes(32).toString('base64url');
    res.cookie(INFERENCE_COOKIE, token, {
      httpOnly: true,
      secure: this.options.secure ?? false,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.max(0, this.challengeTtl),
    });
    return this.hash(token);
  }
  challenge(req: Request, res: Response): InferenceChallenge {
    const requestedOrigin = req.headers.origin;
    if (requestedOrigin && !this.isAllowedAudience(requestedOrigin))
      throw new InferenceAuthenticationError('Request origin is not allowed.', 403);
    const browser = this.browser(req, res);
    // One outstanding challenge per browser; a fresh attempt invalidates its old nonce.
    for (const [id, entry] of this.challenges) if (entry.browser === browser) this.challenges.delete(id);
    while (this.challenges.size >= this.maxPendingChallenges) {
      const oldestId = this.challenges.keys().next().value;
      if (oldestId === undefined) break;
      this.challenges.delete(oldestId);
    }
    const expiresAt = this.now() + this.challengeTtl;
    const value: InferenceChallenge = {
      id: randomBytes(24).toString('base64url'),
      nonce: randomBytes(32).toString('base64url'),
      audience: requestedOrigin || this.audiences[0],
      expiresAt: new Date(expiresAt).toISOString(),
    };
    this.challenges.set(value.id, { browser, value, expiresAt });
    return value;
  }
  async establish(req: Request, res: Response, value: unknown): Promise<InferenceSessionEstablished> {
    this.prune();
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some(key => !['challengeId', 'delegateDid', 'ownerDid', 'grant', 'signature'].includes(key))
    ) {
      throw new InferenceAuthenticationError('Invalid inference sign-in proof.', 400);
    }
    const proof = { ...(value as Partial<InferenceProof>) };
    if (
      typeof proof.challengeId !== 'string' ||
      typeof proof.delegateDid !== 'string' ||
      typeof proof.ownerDid !== 'string' ||
      !proof.grant ||
      typeof proof.signature !== 'string' ||
      proof.challengeId.length > 100 ||
      proof.delegateDid.length > 2000 ||
      proof.ownerDid.length > 2000 ||
      proof.signature.length > 100
    ) {
      throw new InferenceAuthenticationError('Invalid inference sign-in proof.', 400);
    }
    const cookieBrowser = this.cookieKey(req);
    const entry = this.challenges.get(proof.challengeId);
    if (!entry || (cookieBrowser !== undefined && entry.browser !== cookieBrowser) || entry.expiresAt <= this.now()) {
      throw new InferenceAuthenticationError('The inference sign-in challenge is missing or expired. Please retry.');
    }
    const browser = entry.browser;
    // Atomically consume before verification. Failed proofs and concurrent/replayed
    // requests cannot reuse a nonce. No asynchronous external resolver is invoked.
    this.challenges.delete(proof.challengeId);
    this.inFlightChallenges.set(proof.challengeId, browser);
    if (req.headers.origin && req.headers.origin !== entry.value.audience) {
      this.inFlightChallenges.delete(proof.challengeId);
      throw new InferenceAuthenticationError('Request origin is not allowed.', 403);
    }
    let account: { ownerDid: string; expiresAt: number };
    let managementGrantId: string | undefined;
    try {
      const grant = JSON.parse(serializeAccountGrant(proof.grant));
      const grantDigest = createHash('sha256').update(serializeAccountGrant(grant)).digest('hex');
      if (!proof.delegateDid.startsWith('did:jwk:')) throw new Error('Unsupported DID method');
      const encoded = proof.delegateDid.slice('did:jwk:'.length);
      if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('Invalid DID');
      const bytes = Buffer.from(encoded, 'base64url');
      if (bytes.toString('base64url') !== encoded) throw new Error('Non-canonical DID');
      const jwk = JSON.parse(bytes.toString('utf8'));
      if (
        !jwk ||
        typeof jwk !== 'object' ||
        Array.isArray(jwk) ||
        jwk.kty !== 'OKP' ||
        jwk.crv !== 'Ed25519' ||
        typeof jwk.x !== 'string' ||
        Object.keys(jwk).some(key => !['kty', 'crv', 'x', 'alg', 'kid', 'use', 'key_ops', 'ext'].includes(key)) ||
        (jwk.alg !== undefined && jwk.alg !== 'EdDSA') ||
        (jwk.use !== undefined && jwk.use !== 'sig')
      )
        throw new Error('Invalid public signing key');
      const publicBytes = Buffer.from(jwk.x, 'base64url');
      if (publicBytes.length !== 32 || publicBytes.toString('base64url') !== jwk.x)
        throw new Error('Invalid public signing key');
      if (!/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) throw new Error('Invalid signature');
      const signature = Buffer.from(proof.signature, 'base64url');
      if (signature.length !== 64 || signature.toString('base64url') !== proof.signature)
        throw new Error('Invalid signature');
      const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x } });
      if (
        !verify(
          null,
          inferenceChallengeBytes(entry.value, proof.delegateDid, proof.ownerDid, grantDigest),
          key,
          signature,
        )
      )
        throw new Error('Invalid signature');
      let management;
      try {
        management = await verifyWorkloadGrantProof(
          grant,
          proof.ownerDid,
          proof.delegateDid,
          [WORKSPACE_PROTOCOL_URI],
          this.now(),
          true,
          'Write',
        );
      } catch {
        /* The historical read proof remains valid only for inference/usage. */
      }
      if (management) {
        if (!this.managementVerifier)
          throw new InferenceAuthenticationError(
            'Workspace permission verification is unavailable.',
            503,
            'WORKSPACE_AUTH_UNAVAILABLE',
          );
        let valid;
        try {
          valid = await this.managementVerifier(proof.ownerDid, management.grantId);
        } catch (error) {
          throw managementCheckFailure(error);
        }
        if (!valid)
          throw new InferenceAuthenticationError(
            'Workspace permission was revoked. Renew wallet access in your wallet.',
            401,
            'WORKSPACE_MANAGEMENT_REVOKED',
          );
        account = management;
        managementGrantId = management.grantId;
      } else account = await verifyAccountProof(grant, proof.ownerDid, proof.delegateDid, this.now());
    } catch (error) {
      this.inFlightChallenges.delete(proof.challengeId);
      if (error instanceof InferenceAuthenticationError) throw error;
      throw new InferenceAuthenticationError('The browser key could not verify this inference sign-in. Please retry.');
    }
    const stillInFlight = this.inFlightChallenges.delete(proof.challengeId);
    if (!stillInFlight || entry.expiresAt <= this.now() || account.expiresAt <= this.now())
      throw new InferenceAuthenticationError('The inference sign-in challenge is missing or expired. Please retry.');
    this.prune();
    if (!this.sessions.has(browser) && this.sessions.size >= this.maxEntries) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    this.sessions.delete(browser);
    const session = {
      principal: proof.delegateDid,
      ownerDid: account.ownerDid,
      expiresAt: Math.min(this.now() + this.sessionTtl, account.expiresAt),
      ...(managementGrantId ? { managementGrantId, managementCheckedAt: this.now() } : {}),
    };
    const { token } = this.issueSession(res, session);
    return {
      authenticated: true,
      principal: session.principal,
      ownerDid: session.ownerDid,
      expiresAt: new Date(session.expiresAt).toISOString(),
      token,
      ...(managementGrantId ? { canManageWorkspace: true } : {}),
    };
  }
  private activeSession(req: Request) {
    const key = this.sessionKey(req);
    if (!key) return undefined;
    const session = this.sessions.get(key);
    if (!session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(key);
      return undefined;
    }
    return session;
  }
  principal(req: Request): string | undefined {
    return this.activeSession(req)?.principal;
  }
  account(req: Request): string | undefined {
    return this.activeSession(req)?.ownerDid;
  }
  configureManagementVerifier(verifier: (ownerDid: string, grantId: string) => Promise<boolean>): void {
    this.managementVerifier ??= verifier;
  }
  async requireManagement(req: Request, options?: { fresh?: boolean }): Promise<string> {
    const session = this.activeSession(req);
    if (!session) throw new InferenceAuthenticationError();
    if (!session.managementGrantId || !this.managementVerifier)
      throw new InferenceAuthenticationError(
        'Renew this browser’s wallet permissions for background controls. A read-only Assistant grant cannot manage this workspace.',
        403,
        'WORKSPACE_MANAGEMENT_REQUIRED',
      );
    const read = !options?.fresh && (req.method === 'GET' || req.method === 'HEAD');
    const age = session.managementCheckedAt === undefined ? Infinity : this.now() - session.managementCheckedAt;
    if (read && age < MANAGEMENT_READ_REUSE_MS) return session.ownerDid;
    let valid: boolean;
    try {
      valid = await this.managementVerifier(session.ownerDid, session.managementGrantId);
    } catch (error) {
      // The DWN could not confirm either way. A recent confirmation keeps reads working
      // through a brief outage; a confirmed revocation or inactive tenant still ends access below.
      if (
        read &&
        age < MANAGEMENT_READ_GRACE_MS &&
        error instanceof WorkspacePermissionCheckError &&
        error.code !== 'WORKSPACE_TENANT_INACTIVE'
      )
        return session.ownerDid;
      throw managementCheckFailure(error);
    }
    if (!valid || this.activeSession(req) !== session) {
      if (!valid) {
        const key = this.sessionKey(req);
        if (key) this.sessions.delete(key);
      }
      throw new InferenceAuthenticationError(
        'Workspace permission expired or was revoked. Renew wallet access in your wallet.',
        401,
        'WORKSPACE_MANAGEMENT_REVOKED',
      );
    }
    session.managementCheckedAt = this.now();
    return session.ownerDid;
  }
  status(req: Request): InferenceSessionStatus {
    const session = this.activeSession(req);
    return session?.principal && session.ownerDid
      ? {
          authenticated: true,
          principal: session.principal,
          ownerDid: session.ownerDid,
          expiresAt: new Date(session.expiresAt).toISOString(),
          ...(session.managementGrantId ? { canManageWorkspace: true } : {}),
        }
      : { authenticated: false };
  }
  logout(req: Request, res: Response): void {
    const keys = new Set<string>();
    const bearer = this.bearerKey(req);
    if (bearer.key) keys.add(bearer.key);
    const cookie = this.cookieKey(req);
    if (cookie) keys.add(cookie);
    for (const key of keys) {
      this.sessions.delete(key);
      for (const [id, entry] of this.challenges) if (entry.browser === key) this.challenges.delete(id);
      for (const [id, inFlightBrowser] of this.inFlightChallenges)
        if (inFlightBrowser === key) this.inFlightChallenges.delete(id);
    }
    res.clearCookie(INFERENCE_COOKIE, {
      path: '/',
      httpOnly: true,
      secure: this.options.secure ?? false,
      sameSite: 'strict',
    });
  }
}
