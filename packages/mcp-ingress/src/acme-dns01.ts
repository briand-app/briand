import { X509Certificate, createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createSecureContext, type SecureContext } from 'node:tls';
import { isLoopbackHttpUrl, isValidMcpHostname } from '../../shared/src/oauth-mcp.js';
import { McpIngressError, type McpIngressRefereeClient, type VolatileTlsCertRecord } from './types.js';

export const DEFAULT_ACME_DIRECTORY_URL = 'https://acme-v02.api.letsencrypt.org/directory';
const DEFAULT_RENEW_BEFORE_MS = 30 * 86_400_000;
const DEFAULT_PROPAGATION_DELAY_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 30;
const ACME_FETCH_TIMEOUT_MS = 30_000;
const ACME_BASE_BACKOFF_MS = 15_000;
const ACME_MAX_BACKOFF_MS = 60 * 60_000;

/** RAM-only TLS 1.3 certificate store with live `SNICallback` hot-swap (zero disk writes). */
export class VolatileTlsStore {
  private certRecord?: VolatileTlsCertRecord;
  private certSha256?: string;
  private secureContext?: SecureContext;

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  setCertificate(input: { certPem: string; keyPem: string; expiresAtMs?: number }): {
    certSha256: string;
    expiresAtMs: number;
  } {
    const x509 = new X509Certificate(input.certPem);
    const derivedPub = createPublicKey(input.keyPem).export({ type: 'spki', format: 'der' });
    if (!derivedPub.equals(x509.publicKey.export({ type: 'spki', format: 'der' }))) {
      throw new McpIngressError('TLS private key does not match certificate public key.', 'TLS_KEY_MISMATCH', 500);
    }
    const expiresAtMs =
      typeof input.expiresAtMs === 'number' && Number.isFinite(input.expiresAtMs)
        ? input.expiresAtMs
        : Date.parse(x509.validTo);
    const certSha256 = createHash('sha256').update(x509.raw).digest('hex');
    const ctx = createSecureContext({ cert: input.certPem, key: input.keyPem, minVersion: 'TLSv1.3' });
    this.certRecord = { certPem: input.certPem, keyPem: input.keyPem, expiresAtMs };
    this.certSha256 = certSha256;
    this.secureContext = ctx;
    return { certSha256, expiresAtMs };
  }

  hasValidCert(now = this.nowMs()): boolean {
    return Boolean(this.secureContext && this.certRecord && now < this.certRecord.expiresAtMs);
  }

  needsRenewal(now = this.nowMs(), renewBeforeMs = DEFAULT_RENEW_BEFORE_MS): boolean {
    return !this.certRecord || !this.secureContext || this.certRecord.expiresAtMs - now <= renewBeforeMs;
  }

  getCertSha256(): string | undefined {
    return this.certSha256;
  }

  exportCert(): VolatileTlsCertRecord | undefined {
    return this.certRecord ? { ...this.certRecord } : undefined;
  }

  sniCallback(_servername: string, cb: (err: Error | null, ctx?: SecureContext) => void): void {
    if (this.secureContext && this.certRecord && this.nowMs() < this.certRecord.expiresAtMs) {
      cb(null, this.secureContext);
      return;
    }
    cb(new Error('TLS certificate not loaded or expired.'));
  }

  zeroize(): void {
    this.certRecord = undefined;
    this.certSha256 = undefined;
    this.secureContext = undefined;
  }
}

// --- Minimal ASN.1 DER PKCS#10 CSR builder (ECDSA P-256 + SHA-256, optional CN <= 64 + SAN DNS) ---

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  for (let n = len; n > 0; n >>>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const derTlv = (tag: number, content: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
const derSeq = (...parts: Buffer[]): Buffer => derTlv(0x30, Buffer.concat(parts));

function derOid(oid: string): Buffer {
  const nums = oid.split('.').map(Number);
  const out: number[] = [nums[0]! * 40 + nums[1]!];
  for (let i = 2; i < nums.length; i += 1) {
    let val = nums[i]!;
    const enc = [val & 0x7f];
    for (val >>>= 7; val > 0; val >>>= 7) enc.unshift((val & 0x7f) | 0x80);
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

/**
 * Builds a valid RFC 2986 DER-encoded PKCS#10 CSR signed with ECDSA P-256 SHA-256 for `domain`.
 * Validates domain length `<= 253` and omits `CN` when domain exceeds RFC 5280's 64-char CN cap
 * (SAN `dNSName` always carries the full domain).
 */
export function buildDnsCsrDer(domain: string, privateKey: KeyObject, publicKey: KeyObject): Buffer {
  const normalized = domain.trim().toLowerCase();
  if (!isValidMcpHostname(normalized)) {
    throw new McpIngressError(`Invalid CSR domain "${domain}".`, 'INVALID_DOMAIN', 400);
  }
  const ascii = Buffer.from(normalized, 'ascii');
  const version = Buffer.from([0x02, 0x01, 0x00]);
  const subject =
    ascii.byteLength <= 64 ? derSeq(derTlv(0x31, derSeq(derOid('2.5.4.3'), derTlv(0x0c, ascii)))) : derSeq();
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const sanExt = derSeq(derOid('2.5.29.17'), derTlv(0x04, derSeq(derTlv(0x82, ascii))));
  const attributes = derTlv(0xa0, derSeq(derOid('1.2.840.113549.1.9.14'), derTlv(0x31, derSeq(sanExt))));
  const info = derSeq(version, subject, spki, attributes);
  const sigDer = sign('sha256', info, privateKey);
  return derSeq(
    info,
    derSeq(derOid('1.2.840.10045.4.3.2')),
    derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sigDer])),
  );
}

/** Reusable RAM-only ACME ECDSA P-256 account state so retries do not spam `newAccount`. */
export interface AcmeAccountState {
  privateKey: KeyObject;
  publicKey: KeyObject;
  jwk: { crv: string; kty: string; x: string; y: string };
  jwkThumbprint: string;
  accountUrl?: string;
}

export function createAcmeAccountState(): AcmeAccountState {
  const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const raw = kp.publicKey.export({ format: 'jwk' }) as { crv: string; kty: string; x: string; y: string };
  const jwk = { crv: raw.crv, kty: raw.kty, x: raw.x, y: raw.y };
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    jwk,
    jwkThumbprint: createHash('sha256').update(JSON.stringify(jwk), 'utf8').digest('base64url'),
  };
}

export interface AcmeDns01ProvisionOptions {
  domain: string;
  referee: Pick<McpIngressRefereeClient, 'putAcmeDns01' | 'deleteAcmeDns01'>;
  directoryUrl?: string;
  account?: AcmeAccountState;
  fetchImpl?: typeof fetch;
  /** Test-only override permitting `http://127.0.0.1` / `localhost` mock ACME directories. */
  allowLoopbackHttp?: boolean;
  fetchTimeoutMs?: number;
  propagationDelayMs?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref?.();
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function assertSafeAcmeUrl(rawUrl: string, allowLoopbackHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpIngressError(`Invalid ACME endpoint URL "${rawUrl}".`, 'ACME_ERROR', 502);
  }
  if (parsed.protocol !== 'https:' && !(allowLoopbackHttp && isLoopbackHttpUrl(parsed))) {
    throw new McpIngressError(`ACME endpoint URL must use https://, got "${parsed.protocol}".`, 'ACME_ERROR', 502);
  }
  if (parsed.username || parsed.password) {
    throw new McpIngressError('ACME endpoint URL must not include embedded credentials.', 'ACME_ERROR', 502);
  }
  return parsed.href;
}

/**
 * Zero-dependency RFC 8555 ACME DNS-01 certificate provisioner.
 * Reuses a persistent RAM-only ECDSA P-256 account key + `accountUrl`, enforces HTTPS with
 * `redirect: 'manual'`, bounds every ACME fetch with a 30s timeout, and deletes the DNS-01 TXT record in `finally`.
 */
export async function provisionAcmeDns01Certificate(
  options: AcmeDns01ProvisionOptions,
): Promise<VolatileTlsCertRecord> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const directoryUrl = options.directoryUrl || DEFAULT_ACME_DIRECTORY_URL;
  const fetchTimeoutMs = Math.max(1_000, options.fetchTimeoutMs ?? ACME_FETCH_TIMEOUT_MS);
  const propagationDelayMs = Math.max(0, options.propagationDelayMs ?? DEFAULT_PROPAGATION_DELAY_MS);
  const pollIntervalMs = Math.max(5, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const maxPollAttempts = Math.max(1, options.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS);
  const account = options.account ?? createAcmeAccountState();

  const acmeFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const safeUrl = assertSafeAcmeUrl(url, allowLoopbackHttp);
    const t = AbortSignal.timeout(fetchTimeoutMs);
    const res = await fetchImpl(safeUrl, {
      ...init,
      redirect: 'manual',
      signal: options.signal ? AbortSignal.any([options.signal, t]) : t,
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new McpIngressError(`ACME endpoint returned unexpected redirect (${res.status}).`, 'ACME_ERROR', 502);
    }
    return res;
  };

  const dirRes = await acmeFetch(directoryUrl, { headers: { Accept: 'application/json' } });
  if (!dirRes.ok) throw new McpIngressError(`ACME directory fetch failed (${dirRes.status}).`, 'ACME_ERROR', 502);
  const dir = (await dirRes.json()) as { newNonce?: string; newAccount?: string; newOrder?: string };
  if (!dir.newNonce || !dir.newAccount || !dir.newOrder) {
    throw new McpIngressError('Malformed ACME directory.', 'ACME_ERROR', 502);
  }

  let cachedNonce = '';
  const nextNonce = async (): Promise<string> => {
    if (cachedNonce) {
      const n = cachedNonce;
      cachedNonce = '';
      return n;
    }
    const r = await acmeFetch(dir.newNonce!, { method: 'HEAD' });
    const n = r.headers.get('replay-nonce') ?? '';
    await r.body?.cancel().catch(() => {});
    if (!n) throw new McpIngressError('ACME newNonce returned no Replay-Nonce.', 'ACME_ERROR', 502);
    return n;
  };

  const acmePost = async (
    url: string,
    payload: Record<string, unknown> | null,
    opts?: { useJwk?: boolean; accept?: string },
  ): Promise<{ res: Response; text: string }> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const nonce = await nextNonce();
      const protectedObj =
        opts?.useJwk || !account.accountUrl
          ? { alg: 'ES256', jwk: account.jwk, nonce, url }
          : { alg: 'ES256', kid: account.accountUrl, nonce, url };
      const protectedB64 = Buffer.from(JSON.stringify(protectedObj)).toString('base64url');
      const payloadB64 = payload === null ? '' : Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`, 'ascii'), {
        key: account.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      const res = await acmeFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/jose+json', Accept: opts?.accept ?? 'application/json' },
        body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: sig }),
      });
      const freshNonce = res.headers.get('replay-nonce');
      if (freshNonce) cachedNonce = freshNonce;
      const text = await res.text();
      if (res.status === 400 && attempt === 0 && text.includes('badNonce')) continue;
      if (!res.ok) {
        if (!opts?.useJwk && (res.status === 400 || res.status === 404) && text.includes('accountDoesNotExist')) {
          account.accountUrl = undefined;
        }
        throw new McpIngressError(`ACME POST ${url} failed (${res.status}): ${text.slice(0, 200)}`, 'ACME_ERROR', 502);
      }
      return { res, text };
    }
    throw new McpIngressError(`ACME POST ${url} failed after nonce retry.`, 'ACME_ERROR', 502);
  };

  if (!account.accountUrl) {
    const acctRes = await acmePost(dir.newAccount, { termsOfServiceAgreed: true }, { useJwk: true });
    const loc = acctRes.res.headers.get('location') ?? '';
    if (!loc) throw new McpIngressError('ACME newAccount returned no Location kid.', 'ACME_ERROR', 502);
    account.accountUrl = loc;
  }

  const orderRes = await acmePost(dir.newOrder, { identifiers: [{ type: 'dns', value: options.domain }] });
  const orderUrl = orderRes.res.headers.get('location') ?? '';
  let order = JSON.parse(orderRes.text) as {
    status: string;
    authorizations?: string[];
    finalize?: string;
    certificate?: string;
  };
  const authzUrl = order.authorizations?.[0];
  if (!authzUrl || !order.finalize || !orderUrl) {
    throw new McpIngressError('Malformed ACME newOrder response.', 'ACME_ERROR', 502);
  }

  let authz = JSON.parse((await acmePost(authzUrl, null)).text) as {
    status: string;
    challenges?: Array<{
      type: string;
      url: string;
      token: string;
      status: string;
      error?: { type?: string; detail?: string; status?: number };
    }>;
  };

  if (authz.status !== 'valid') {
    const dnsChallenge = authz.challenges?.find(c => c.type === 'dns-01');
    if (!dnsChallenge?.url || !dnsChallenge.token) {
      throw new McpIngressError('ACME authorization missing dns-01 challenge.', 'ACME_ERROR', 502);
    }
    const txtValue = createHash('sha256')
      .update(`${dnsChallenge.token}.${account.jwkThumbprint}`, 'utf8')
      .digest('base64url');
    const putRes = await options.referee.putAcmeDns01(txtValue, { signal: options.signal });
    try {
      if (propagationDelayMs > 0) await sleep(propagationDelayMs, options.signal);
      await acmePost(dnsChallenge.url, {});
      for (let i = 0; i < maxPollAttempts; i += 1) {
        authz = JSON.parse((await acmePost(authzUrl, null)).text) as typeof authz;
        if (authz.status === 'valid') break;
        if (authz.status === 'invalid') {
          const failedChal = authz.challenges?.find(c => c.type === 'dns-01');
          const errDetail = failedChal?.error
            ? `: ${[failedChal.error.type, failedChal.error.detail].filter(Boolean).join(' - ') || JSON.stringify(failedChal.error)}`.slice(
                0,
                240,
              )
            : '';
          throw new McpIngressError(`ACME dns-01 authorization invalid${errDetail}.`, 'ACME_ERROR', 502);
        }
        await sleep(pollIntervalMs, options.signal);
      }
      if (authz.status !== 'valid')
        throw new McpIngressError('Timed out waiting for ACME dns-01 authz.', 'ACME_ERROR', 504);
    } finally {
      await options.referee.deleteAcmeDns01({ recordId: putRes.recordId, value: txtValue }).catch(() => {});
    }
  }

  const leafKp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const csrDer = buildDnsCsrDer(options.domain, leafKp.privateKey, leafKp.publicKey);
  order = JSON.parse((await acmePost(order.finalize, { csr: csrDer.toString('base64url') })).text) as typeof order;

  for (let i = 0; i < maxPollAttempts && (!order.certificate || order.status !== 'valid'); i += 1) {
    if (order.status === 'invalid') throw new McpIngressError('ACME order became invalid.', 'ACME_ERROR', 502);
    await sleep(pollIntervalMs, options.signal);
    order = JSON.parse((await acmePost(orderUrl, null)).text) as typeof order;
  }
  if (order.status !== 'valid' || !order.certificate) {
    throw new McpIngressError('Timed out waiting for ACME certificate issuance.', 'ACME_ERROR', 504);
  }

  const certPem = (await acmePost(order.certificate, null, { accept: 'application/pem-certificate-chain' })).text;
  const keyPem = leafKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { certPem, keyPem, expiresAtMs: Date.parse(new X509Certificate(certPem).validTo) };
}

/** Single self-rescheduling ACME certificate monitor with exponential backoff and persistent account reuse. */
export class AcmeCertScheduler {
  readonly account: AcmeAccountState;
  private readonly ac = new AbortController();
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly renewCheckMs: number;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight = false;
  private backoffMs: number;
  private stopped = false;

  constructor(
    private readonly options: {
      isActiveLeader: () => boolean;
      needsRenewal: () => boolean;
      provision: (account: AcmeAccountState, signal: AbortSignal) => Promise<VolatileTlsCertRecord>;
      commitCert: (cert: VolatileTlsCertRecord) => Promise<{ certSha256: string; expiresAtMs: number }>;
      baseBackoffMs?: number;
      maxBackoffMs?: number;
      renewCheckMs?: number;
      log?: (msg: string) => void;
    },
  ) {
    this.account = createAcmeAccountState();
    this.baseBackoffMs = Math.max(10, options.baseBackoffMs ?? ACME_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? ACME_MAX_BACKOFF_MS);
    this.renewCheckMs = Math.max(this.baseBackoffMs, options.renewCheckMs ?? ACME_MAX_BACKOFF_MS);
    this.backoffMs = this.baseBackoffMs;
  }

  getCurrentBackoffMs(): number {
    return this.backoffMs;
  }

  start(initialDelayMs = 0): void {
    if (this.stopped) return;
    this.scheduleNext(initialDelayMs);
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.runOnce(), delayMs);
    this.timer.unref?.();
  }

  async runOnce(): Promise<boolean> {
    if (this.stopped || this.inFlight) return false;
    if (!this.options.isActiveLeader()) {
      this.backoffMs = this.baseBackoffMs;
      this.scheduleNext(this.baseBackoffMs);
      return false;
    }
    if (!this.options.needsRenewal()) {
      this.backoffMs = this.baseBackoffMs;
      this.scheduleNext(this.renewCheckMs);
      return false;
    }
    this.inFlight = true;
    try {
      const cert = await this.options.provision(this.account, this.ac.signal);
      if (this.stopped) return false;
      if (!this.options.isActiveLeader()) {
        this.backoffMs = this.baseBackoffMs;
        this.scheduleNext(this.baseBackoffMs);
        return false;
      }
      const info = await this.options.commitCert(cert);
      this.backoffMs = this.baseBackoffMs;
      this.options.log?.(
        `[briand-mcp-ingress] provisioned RAM-only TLS cert (sha256=${info.certSha256.slice(0, 16)}...)`,
      );
      this.scheduleNext(this.renewCheckMs);
      return true;
    } catch (err) {
      this.options.log?.(
        `[briand-mcp-ingress] ACME DNS-01 attempt failed (retry in ${this.backoffMs}ms): ${err instanceof Error ? err.message : String(err)}`,
      );
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.maxBackoffMs, this.backoffMs * 2);
      this.scheduleNext(delay);
      return false;
    } finally {
      this.inFlight = false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.ac.abort();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
