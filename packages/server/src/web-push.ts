import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import type { NotificationPreferences, PushSubscriptionPublic } from '@briand/shared/routines';
import { isBlockedEgressIp, type DnsLookupAllFn, type DnsResolvedAddress } from './egress-guard.js';
import type { BackgroundJobLedger } from './background-jobs.js';

const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const DEFAULT_VAPID_SUBJECT = 'mailto:notifications@briand.app';
const MAX_PAYLOAD_BYTES = 3_800;

export type PushNotificationCategory =
  | 'routine_briefing'
  | 'watch_alert'
  | 'job_needs_you'
  | 'app_ready'
  | 'test';

export interface WebPushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

export interface VapidKeyPair {
  publicKey: string; // base64url uncompressed 65-byte P-256 point
  privateKey: KeyObject;
  subject: string;
}

function keyPairFromRawPrivateBytes(rawD: Buffer, subject: string): VapidKeyPair {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(rawD);
  const pubUncompressed = ecdh.getPublicKey();
  const privateKey = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: rawD.toString('base64url'),
      x: pubUncompressed.subarray(1, 33).toString('base64url'),
      y: pubUncompressed.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  return {
    publicKey: pubUncompressed.toString('base64url'),
    privateKey,
    subject,
  };
}

/**
 * Resolves a P-256 VAPID keypair from explicit config or deterministically derives
 * one from the Gateway background secret via HKDF-SHA256 (stable across restarts).
 */
export function resolveVapidKeys(options: {
  secret: Buffer;
  publicKey?: string;
  privateKey?: string;
  subject?: string;
}): VapidKeyPair {
  const subject = options.subject?.trim() || DEFAULT_VAPID_SUBJECT;
  if (options.publicKey?.trim() && options.privateKey?.trim()) {
    const pub = options.publicKey.trim();
    const priv = options.privateKey.trim();
    if (priv.includes('BEGIN ')) {
      return {
        publicKey: pub,
        privateKey: createPrivateKey(priv),
        subject,
      };
    }
    const rawD = Buffer.from(priv, 'base64url');
    if (rawD.byteLength === 32) {
      const derived = keyPairFromRawPrivateBytes(rawD, subject);
      if (derived.publicKey !== pub) {
        throw new Error('Configured ENBOX_VAPID_PUBLIC_KEY does not match ENBOX_VAPID_PRIVATE_KEY.');
      }
      return derived;
    }
    throw new Error('Invalid ENBOX_VAPID_PRIVATE_KEY format (expected PEM or 32-byte base64url scalar).');
  }

  for (let counter = 0; counter < 100; counter += 1) {
    const rawD = Buffer.from(
      hkdfSync('sha256', options.secret, 'briand-web-push-vapid-v1', `p256-d:${counter}`, 32),
    );
    const d = BigInt(`0x${rawD.toString('hex')}`);
    if (d >= 1n && d < P256_ORDER) {
      return keyPairFromRawPrivateBytes(rawD, subject);
    }
  }
  throw new Error('Could not derive a valid P-256 VAPID key.');
}

/** Creates an RFC 8292 ES256 VAPID Authorization header value. */
export function buildVapidAuthorizationHeader(
  endpointUrl: string,
  vapid: VapidKeyPair,
  nowMs = Date.now(),
): string {
  const origin = new URL(endpointUrl).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8').toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      aud: origin,
      exp: Math.floor(nowMs / 1000) + 12 * 3600,
      sub: vapid.subject,
    }),
    'utf8',
  ).toString('base64url');
  const signingInput = `${header}.${claims}`;
  const sig = cryptoSign('sha256', Buffer.from(signingInput, 'ascii'), {
    key: vapid.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `vapid t=${signingInput}.${sig}, k=${vapid.publicKey}`;
}

/** Encrypts a Web Push payload using RFC 8291 (`aes128gcm`). */
export function encryptWebPushPayload(
  plaintext: Buffer,
  subscriberP256dh: string,
  subscriberAuth: string,
  options: { ephemeralPrivateKey?: Buffer; salt?: Buffer } = {},
): Buffer {
  const uaPublic = Buffer.from(subscriberP256dh, 'base64url');
  const authSecret = Buffer.from(subscriberAuth, 'base64url');
  if (uaPublic.byteLength !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid Web Push p256dh public key.');
  }
  if (authSecret.byteLength !== 16) {
    throw new Error('Invalid Web Push auth secret.');
  }
  if (plaintext.byteLength > MAX_PAYLOAD_BYTES) {
    throw new Error('Web Push payload exceeds safe size limit.');
  }

  const asEcdh = createECDH('prime256v1');
  if (options.ephemeralPrivateKey) {
    asEcdh.setPrivateKey(options.ephemeralPrivateKey);
  } else {
    asEcdh.generateKeys();
  }
  const asPublic = asEcdh.getPublicKey();
  const sharedSecret = asEcdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const salt = options.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.byteLength);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.byteLength, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}

/** Inverse of `encryptWebPushPayload` for RFC 8291 round-trip verification. */
export function decryptWebPushPayload(
  body: Buffer,
  uaPrivateKey: Buffer,
  subscriberAuth: string,
): Buffer {
  if (body.byteLength < 21 + 65 + 17) throw new Error('Truncated aes128gcm payload.');
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  if (idlen !== 65) throw new Error('Unexpected key id length.');
  const asPublic = body.subarray(21, 21 + idlen);
  const encrypted = body.subarray(21 + idlen);
  const tag = encrypted.subarray(encrypted.byteLength - 16);
  const ct = encrypted.subarray(0, encrypted.byteLength - 16);

  const uaEcdh = createECDH('prime256v1');
  uaEcdh.setPrivateKey(uaPrivateKey);
  const uaPublic = uaEcdh.getPublicKey();
  const sharedSecret = uaEcdh.computeSecret(asPublic);
  const authSecret = Buffer.from(subscriberAuth, 'base64url');
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ct), decipher.final()]);
  let end = padded.byteLength - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  if (end < 0 || padded[end] !== 0x02) throw new Error('Invalid aes128gcm delimiter.');
  return padded.subarray(0, end);
}

export function validatePushEndpoint(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) {
    throw new Error('Provide a valid Web Push endpoint URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('Provide a valid Web Push endpoint URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Web Push endpoint must use https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Web Push endpoint must not contain credentials.');
  }
  return parsed;
}

export interface WebPushTransportResult {
  statusCode: number;
}

export type WebPushTransportFn = (input: {
  url: URL;
  address: DnsResolvedAddress;
  headers: Record<string, string>;
  body: Buffer;
}) => Promise<WebPushTransportResult>;

export interface WebPushServiceOptions {
  jobs: BackgroundJobLedger;
  vapidSecret: Buffer;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
  siteOrigin: string;
  dnsLookup?: DnsLookupAllFn;
  transport?: WebPushTransportFn;
  allowLoopbackForTests?: boolean;
  now?: () => number;
}

const defaultDnsLookup: DnsLookupAllFn = async hostname => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map(r => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

const defaultHttpsTransport: WebPushTransportFn = ({ url, address, headers, body }) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(body.byteLength),
        },
        servername: url.hostname,
        lookup: (_hostname, _opts, cb) => cb(null, address.address, address.family),
        timeout: 10_000,
      },
      res => {
        res.resume();
        res.once('end', () => resolve({ statusCode: res.statusCode ?? 0 }));
      },
    );
    req.once('timeout', () => {
      req.destroy(new Error('Web Push request timed out.'));
    });
    req.once('error', reject);
    req.end(body);
  });

function categoryEnabled(prefs: NotificationPreferences, category: PushNotificationCategory): boolean {
  if (!prefs.pushEnabled) return false;
  switch (category) {
    case 'test':
      return true;
    case 'routine_briefing':
      return prefs.notifyRoutineBriefing;
    case 'watch_alert':
      return prefs.notifyWatchAlert;
    case 'job_needs_you':
      return prefs.notifyJobNeedsYou;
    case 'app_ready':
      return prefs.notifyAppReady;
  }
}

function safeRelativeUrl(raw: string, siteOrigin: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) return `${siteOrigin.replace(/\/+$/, '')}${trimmed}`;
  try {
    const parsed = new URL(trimmed);
    const origin = new URL(siteOrigin).origin;
    if (parsed.origin === origin) return parsed.toString();
  } catch {
    // Fall through to root.
  }
  return siteOrigin;
}

export class WebPushService {
  readonly vapid: VapidKeyPair;
  private readonly jobs: BackgroundJobLedger;
  private readonly siteOrigin: string;
  private readonly dnsLookup: DnsLookupAllFn;
  private readonly transport: WebPushTransportFn;
  private readonly allowLoopbackForTests: boolean;
  private readonly now: () => number;

  constructor(options: WebPushServiceOptions) {
    this.jobs = options.jobs;
    this.vapid = resolveVapidKeys({
      secret: options.vapidSecret,
      publicKey: options.vapidPublicKey,
      privateKey: options.vapidPrivateKey,
      subject: options.vapidSubject,
    });
    this.siteOrigin = options.siteOrigin;
    this.dnsLookup = options.dnsLookup ?? defaultDnsLookup;
    this.transport = options.transport ?? defaultHttpsTransport;
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.now = options.now ?? Date.now;
  }

  getConfig(ownerDid: string): {
    vapidPublicKey: string;
    preferences: NotificationPreferences;
    subscriptions: PushSubscriptionPublic[];
  } {
    return {
      vapidPublicKey: this.vapid.publicKey,
      preferences: this.jobs.getNotificationPreferences(ownerDid),
      subscriptions: this.jobs.listPublicPushSubscriptions(ownerDid),
    };
  }

  async subscribe(
    ownerDid: string,
    input: { endpoint: unknown; keys: { p256dh: unknown; auth: unknown }; label?: unknown },
  ): Promise<PushSubscriptionPublic> {
    const url = validatePushEndpoint(input.endpoint);
    const p256dh = typeof input.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : '';
    const auth = typeof input.keys?.auth === 'string' ? input.keys.auth.trim() : '';
    // Validate key formats & lengths early.
    encryptWebPushPayload(Buffer.from('{}', 'utf8'), p256dh, auth);
    await this.resolveSafeAddress(url);
    const label = typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 80)
      : `Browser (${url.hostname})`;
    return this.jobs.upsertPushSubscription(ownerDid, {
      id: `push-${randomUUID()}`,
      endpoint: url.toString(),
      p256dh,
      auth,
      label,
      endpointHost: url.hostname,
    });
  }

  unsubscribe(ownerDid: string, id: string): boolean {
    return this.jobs.deletePushSubscription(ownerDid, id);
  }

  updatePreferences(ownerDid: string, patch: Partial<NotificationPreferences>): NotificationPreferences {
    return this.jobs.setNotificationPreferences(ownerDid, patch);
  }

  private async resolveSafeAddress(url: URL): Promise<DnsResolvedAddress> {
    const addresses = await this.dnsLookup(url.hostname);
    if (!addresses.length) throw new Error('Could not resolve Web Push endpoint host.');
    for (const addr of addresses) {
      if (isBlockedEgressIp(addr.address, this.allowLoopbackForTests)) {
        throw new Error('Web Push endpoint resolves to a disallowed network address.');
      }
    }
    return addresses[0]!;
  }

  /**
   * Sends an encrypted push notification to all subscribed devices for `ownerDid`
   * if enabled by user preferences. Always fails open and removes HTTP 404/410 devices.
   */
  async notifyOwner(
    ownerDid: string,
    category: PushNotificationCategory,
    payload: WebPushPayload,
  ): Promise<{ attempted: number; delivered: number; removed: number }> {
    const prefs = this.jobs.getNotificationPreferences(ownerDid);
    if (!categoryEnabled(prefs, category)) {
      return { attempted: 0, delivered: 0, removed: 0 };
    }
    const subs = this.jobs.listPushSubscriptions(ownerDid);
    if (!subs.length) return { attempted: 0, delivered: 0, removed: 0 };

    const safePayload: WebPushPayload = {
      title: payload.title.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Briand',
      body: payload.body.replace(/\s+/g, ' ').trim().slice(0, 180) || 'Open Briand to view this update.',
      url: safeRelativeUrl(payload.url, this.siteOrigin),
      ...(payload.tag ? { tag: payload.tag.slice(0, 80) } : {}),
    };
    const plaintext = Buffer.from(JSON.stringify(safePayload), 'utf8');
    let delivered = 0;
    let removed = 0;

    for (const sub of subs) {
      try {
        const url = validatePushEndpoint(sub.endpoint);
        const address = await this.resolveSafeAddress(url);
        const encrypted = encryptWebPushPayload(plaintext, sub.p256dh, sub.auth);
        const authHeader = buildVapidAuthorizationHeader(url.toString(), this.vapid, this.now());
        const res = await this.transport({
          url,
          address,
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'aes128gcm',
            TTL: '86400',
            Urgency: category === 'job_needs_you' || category === 'watch_alert' ? 'high' : 'normal',
          },
          body: encrypted,
        });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          delivered += 1;
          this.jobs.updatePushSubscriptionDelivery(ownerDid, sub.id, {
            lastDeliveredAt: new Date(this.now()).toISOString(),
            lastError: null,
          });
        } else if (res.statusCode === 404 || res.statusCode === 410) {
          this.jobs.deletePushSubscription(ownerDid, sub.id);
          removed += 1;
        } else {
          this.jobs.updatePushSubscriptionDelivery(ownerDid, sub.id, {
            lastError: `Push service returned HTTP ${res.statusCode}.`,
          });
        }
      } catch (err) {
        this.jobs.updatePushSubscriptionDelivery(ownerDid, sub.id, {
          lastError: err instanceof Error ? err.message.slice(0, 120) : 'Push delivery failed.',
        });
      }
    }
    return { attempted: subs.length, delivered, removed };
  }
}
