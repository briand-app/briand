import { performance } from 'node:perf_hooks';
import { assertX25519PublicJwk } from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import express, { type Request, type Response } from 'express';
import { WalletConnectError, type WalletTransactionStore } from './wallet-transactions.js';

const MAX_CALLBACK_BODY_BYTES = 96 * 1024;
const MAX_HANDSHAKE_BODY_BYTES = 4 * 1024;
const CALLBACK_BODY_DEADLINE_MS = 5_000;
const MAX_ID_TOKEN_CHARS = 65_536;
const CONNECT_TOKEN_RE = /^[A-Za-z0-9_-]{22,128}$/u;
const DEFAULT_WALLET_ORIGINS = ['https://wallet.enbox.id', 'https://orange-enbox-wallet.pages.dev'] as const;

export interface WalletConnectRoutesOptions {
  store: WalletTransactionStore;
  walletOrigins?: readonly string[];
  production?: boolean;
}

function setNoStoreSecurityHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.vary('Origin');
}

function normalizeOrigin(origin: string): string | undefined {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function buildOriginChecker(options: {
  storeWalletOrigin: string;
  walletOrigins?: readonly string[];
  production?: boolean;
}): (originHeader: string) => string | undefined {
  const allowedExact = new Set<string>(DEFAULT_WALLET_ORIGINS);
  const storeNorm = normalizeOrigin(options.storeWalletOrigin);
  if (storeNorm) allowedExact.add(storeNorm);
  for (const candidate of options.walletOrigins ?? []) {
    const norm = normalizeOrigin(candidate);
    if (norm) allowedExact.add(norm);
  }

  return (originHeader: string): string | undefined => {
    const norm = normalizeOrigin(originHeader.trim());
    if (!norm) return undefined;
    if (allowedExact.has(norm)) return norm;
    if (!options.production) {
      const parsed = new URL(norm);
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      ) {
        return norm;
      }
    }
    return undefined;
  };
}

function isStrictJsonContentType(rawHeader: string | undefined): boolean {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return false;
  const parts = rawHeader.split(';').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts[0].toLowerCase() !== 'application/json') {
    return false;
  }
  for (let i = 1; i < parts.length; i++) {
    const [rawParam, rawVal, ...rest] = parts[i].split('=');
    if (rest.length > 0 || !rawParam || !rawVal) return false;
    const param = rawParam.trim().toLowerCase();
    const val = rawVal.trim().replace(/^"|"$/g, '').toLowerCase();
    if (param === 'charset' && val === 'utf-8') continue;
    return false;
  }
  return true;
}

function isStrictFormUrlEncodedContentType(rawHeader: string | undefined): boolean {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return false;
  const parts = rawHeader.split(';').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts[0].toLowerCase() !== 'application/x-www-form-urlencoded') {
    return false;
  }
  for (let i = 1; i < parts.length; i++) {
    const [rawParam, rawVal, ...rest] = parts[i].split('=');
    if (rest.length > 0 || !rawParam || !rawVal) return false;
    const param = rawParam.trim().toLowerCase();
    const val = rawVal.trim().replace(/^"|"$/g, '').toLowerCase();
    if (param === 'charset' && val === 'utf-8') continue;
    return false;
  }
  return true;
}

function isIdentityContentEncoding(rawHeader: string | string[] | undefined): boolean {
  if (rawHeader === undefined) return true;
  if (Array.isArray(rawHeader)) return false;
  const trimmed = rawHeader.trim().toLowerCase();
  return trimmed === '' || trimmed === 'identity';
}

async function readBoundedCallbackStream(
  req: Request,
  maxBytes: number,
  deadlineMs: number,
): Promise<string> {
  const startedAt = performance.now();

  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim() !== '') {
    const declared = Number(contentLengthHeader);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new WalletConnectError('invalid-content-length', 400, 'Invalid Content-Length header.');
    }
    if (declared > maxBytes) {
      throw new WalletConnectError('payload-too-large', 413, 'Callback body exceeds 96 KiB limit.');
    }
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finishError = (err: WalletConnectError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      req.pause();
      reject(err);
    };

    const finishOk = (body: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(body);
    };

    const timer = setTimeout(() => {
      finishError(
        new WalletConnectError('request-timeout', 408, 'Callback body read exceeded 5,000 ms deadline.'),
      );
    }, deadlineMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      if (performance.now() - startedAt > deadlineMs) {
        finishError(
          new WalletConnectError('request-timeout', 408, 'Callback body read exceeded 5,000 ms deadline.'),
        );
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        finishError(
          new WalletConnectError('payload-too-large', 413, 'Callback body exceeds 96 KiB limit.'),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      if (performance.now() - startedAt > deadlineMs) {
        finishError(
          new WalletConnectError('request-timeout', 408, 'Callback body read exceeded 5,000 ms deadline.'),
        );
        return;
      }
      const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
      finishOk(raw);
    };

    const onAborted = () => {
      finishError(new WalletConnectError('request-aborted', 400, 'Request body stream aborted.'));
    };

    const onError = () => {
      finishError(new WalletConnectError('stream-error', 400, 'Failed reading request stream.'));
    };

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('error', onError);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
  });
}

function parseExactCallbackForm(rawBody: string): { state: string; idToken: string } {
  if (!rawBody || rawBody.includes('\0')) {
    throw new WalletConnectError('invalid-input', 400, 'Malformed form-urlencoded callback body.');
  }
  const rawPairs = rawBody.split('&');
  if (rawPairs.length !== 2) {
    throw new WalletConnectError(
      'invalid-input',
      400,
      'Callback form must contain exactly state and id_token fields.',
    );
  }

  const params = new URLSearchParams(rawBody);
  const entries = [...params.entries()];
  if (entries.length !== 2) {
    throw new WalletConnectError(
      'invalid-input',
      400,
      'Callback form must contain exactly state and id_token fields.',
    );
  }

  let state: string | undefined;
  let idToken: string | undefined;
  for (const [key, value] of entries) {
    if (key === 'state' && state === undefined) {
      state = value;
    } else if (key === 'id_token' && idToken === undefined) {
      idToken = value;
    } else {
      throw new WalletConnectError(
        'invalid-input',
        400,
        'Unexpected or duplicate form field in callback payload.',
      );
    }
  }

  if (state === undefined || !CONNECT_TOKEN_RE.test(state)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid callback state parameter.');
  }
  if (idToken === undefined || idToken.length === 0) {
    throw new WalletConnectError('invalid-input', 400, 'Missing callback id_token parameter.');
  }
  if (idToken.length > MAX_ID_TOKEN_CHARS) {
    throw new WalletConnectError('payload-too-large', 413, 'id_token exceeds 65,536 characters.');
  }
  if (
    idToken !== 'DENIED' &&
    (idToken.split('.').length !== 5 || !/^[A-Za-z0-9_.-]+$/u.test(idToken))
  ) {
    throw new WalletConnectError(
      'invalid-input',
      400,
      'id_token must be DENIED or a 5-part compact JWE.',
    );
  }

  return { state, idToken };
}

function parseExactHandshakeJson(rawBody: string): { state: string; walletEpk: Jwk } {
  if (!rawBody || rawBody.includes('\0')) {
    throw new WalletConnectError('invalid-input', 400, 'Malformed JSON handshake body.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new WalletConnectError('invalid-input', 400, 'Handshake body must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WalletConnectError('invalid-input', 400, 'Handshake body must be a JSON object.');
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !Object.hasOwn(record, 'state') || !Object.hasOwn(record, 'walletEpk')) {
    throw new WalletConnectError(
      'invalid-input',
      400,
      'Handshake body must contain exactly state and walletEpk fields.',
    );
  }
  const { state, walletEpk } = record;
  if (typeof state !== 'string' || !CONNECT_TOKEN_RE.test(state)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid handshake state parameter.');
  }
  try {
    assertX25519PublicJwk(walletEpk);
  } catch {
    throw new WalletConnectError('invalid-input', 400, 'walletEpk must be a valid X25519 public JWK.');
  }
  return { state, walletEpk };
}

function sendWalletError(res: Response, err: unknown): void {
  if (err instanceof WalletConnectError) {
    res.status(err.status).json({
      error: err.code,
      error_description: err.message,
    });
    return;
  }
  res.status(500).json({
    error: 'internal-error',
    error_description: 'Wallet transport request failed.',
  });
}

export function createWalletConnectRoutes(options: WalletConnectRoutesOptions): express.Router {
  const router = express.Router();
  const rateLimits = new Map<string, { count: number; until: number }>();
  const checkRateLimit = (req: Request, res: Response, bucketName: string, limit: number): boolean => {
    const now = Date.now();
    if (rateLimits.size >= 10_000) {
      for (const [k, v] of rateLimits) {
        if (v.until <= now) rateLimits.delete(k);
      }
      while (rateLimits.size >= 10_000) {
        const oldest = rateLimits.keys().next().value;
        if (oldest === undefined) break;
        rateLimits.delete(oldest);
      }
    }
    const key = `${bucketName}:${req.ip || 'unknown'}`;
    let entry = rateLimits.get(key);
    if (!entry || entry.until <= now) {
      entry = { count: 0, until: now + 60_000 };
      rateLimits.set(key, entry);
    }
    if (++entry.count > limit) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({
        error: 'rate-limited',
        error_description: 'Too many wallet connect requests. Try again shortly.',
      });
      return false;
    }
    return true;
  };
  const resolveAllowedOrigin = buildOriginChecker({
    storeWalletOrigin: options.store.walletOrigin,
    walletOrigins: options.walletOrigins,
    production: options.production,
  });

  const applyCors = (
    req: Request,
    res: Response,
    allowedMethods: readonly ('GET' | 'POST')[],
  ): boolean => {
    setNoStoreSecurityHeaders(res);
    const originHeader = req.headers.origin;
    if (typeof originHeader !== 'string') {
      if (req.method === 'OPTIONS') {
        res.status(403).json({
          error: 'origin-not-allowed',
          error_description: 'Missing Origin header on CORS preflight.',
        });
        return false;
      }
      return true;
    }

    const allowedOrigin = resolveAllowedOrigin(originHeader);
    if (!allowedOrigin) {
      res.status(403).json({
        error: 'origin-not-allowed',
        error_description: 'Wallet Origin is not allowed.',
      });
      return false;
    }

    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);

    if (req.method === 'OPTIONS') {
      const requestedMethod = String(req.headers['access-control-request-method'] || '').toUpperCase();
      if (!allowedMethods.includes(requestedMethod as 'GET' | 'POST')) {
        res.status(405).json({
          error: 'method-not-allowed',
          error_description: 'Disallowed CORS preflight method.',
        });
        return false;
      }
      const reqHeadersRaw = req.headers['access-control-request-headers'];
      if (typeof reqHeadersRaw === 'string' && reqHeadersRaw.trim() !== '') {
        const requested = reqHeadersRaw
          .split(',')
          .map(h => h.trim().toLowerCase())
          .filter(Boolean);
        const permitted = new Set(['content-type', 'accept']);
        if (requested.some(h => !permitted.has(h))) {
          res.status(403).json({
            error: 'headers-not-allowed',
            error_description: 'Disallowed CORS request header.',
          });
          return false;
        }
      }
      res.setHeader('Access-Control-Allow-Methods', [...allowedMethods, 'OPTIONS'].join(', '));
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return false;
    }

    return true;
  };

  router.options('/authorize/:handleFile', (req, res) => {
    applyCors(req, res, ['GET']);
  });

  router.get('/authorize/:handleFile', (req, res) => {
    if (!applyCors(req, res, ['GET'])) return;
    if (!checkRateLimit(req, res, 'authorize', 120)) return;
    try {
      const handleFile = String(req.params.handleFile || '');
      if (!handleFile.endsWith('.jwt')) {
        throw new WalletConnectError('request-not-found', 404, 'Connect request not found.');
      }
      const handle = handleFile.slice(0, -'.jwt'.length);
      const { jwe } = options.store.readAuthorizeJwt(handle);
      res.status(200).type('application/jwt; charset=utf-8').send(jwe);
    } catch (err) {
      sendWalletError(res, err);
    }
  });

  router.options('/handshake', (req, res) => {
    applyCors(req, res, ['POST']);
  });

  router.post('/handshake', async (req, res) => {
    if (!applyCors(req, res, ['POST'])) return;
    if (!checkRateLimit(req, res, 'handshake', 60)) return;
    try {
      if (!isIdentityContentEncoding(req.headers['content-encoding'])) {
        throw new WalletConnectError(
          'unsupported-media-type',
          415,
          'Content-Encoding must be identity.',
        );
      }
      if (!isStrictJsonContentType(req.headers['content-type'])) {
        throw new WalletConnectError(
          'unsupported-media-type',
          415,
          'Content-Type must be application/json.',
        );
      }

      const rawBody = await readBoundedCallbackStream(
        req,
        MAX_HANDSHAKE_BODY_BYTES,
        CALLBACK_BODY_DEADLINE_MS,
      );
      const { state, walletEpk } = parseExactHandshakeJson(rawBody);
      const { created } = await options.store.acceptWalletHandshake({ state, walletEpk });
      res.status(created ? 201 : 200).json({ received: true });
    } catch (err) {
      sendWalletError(res, err);
    }
  });

  router.options('/callback', (req, res) => {
    applyCors(req, res, ['POST']);
  });

  router.post('/callback', async (req, res) => {
    if (!applyCors(req, res, ['POST'])) return;
    if (!checkRateLimit(req, res, 'callback', 60)) return;
    try {
      if (!isIdentityContentEncoding(req.headers['content-encoding'])) {
        throw new WalletConnectError(
          'unsupported-media-type',
          415,
          'Content-Encoding must be identity.',
        );
      }
      if (!isStrictFormUrlEncodedContentType(req.headers['content-type'])) {
        throw new WalletConnectError(
          'unsupported-media-type',
          415,
          'Content-Type must be application/x-www-form-urlencoded.',
        );
      }

      const rawBody = await readBoundedCallbackStream(
        req,
        MAX_CALLBACK_BODY_BYTES,
        CALLBACK_BODY_DEADLINE_MS,
      );
      const { state, idToken } = parseExactCallbackForm(rawBody);
      options.store.acceptWalletCallback({ state, idToken });
      res.status(201).json({ received: true });
    } catch (err) {
      sendWalletError(res, err);
    }
  });

  router.options('/complete/:state', (req, res) => {
    applyCors(req, res, ['GET']);
  });

  router.get('/complete/:state', (req, res) => {
    if (!applyCors(req, res, ['GET'])) return;
    if (!checkRateLimit(req, res, 'complete', 120)) return;
    try {
      const state = String(req.params.state || '');
      const completed = options.store.isConnectComplete(state);
      res.status(200).json({ completed });
    } catch (err) {
      sendWalletError(res, err);
    }
  });

  return router;
}
