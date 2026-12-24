import type { Jwk } from '@enbox/crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { FixedWindowRateLimiter } from '../http-error.js';
import { WalletConnectError, type WalletTransactionStore } from './wallet-transactions.js';

const MAX_CALLBACK_BODY_BYTES = 96 * 1024;
const MAX_HANDSHAKE_BODY_BYTES = 4 * 1024;
const CALLBACK_BODY_DEADLINE_MS = 5_000;
const DEFAULT_WALLET_ORIGINS = ['https://wallet.enbox.id', 'https://orange-enbox-wallet.pages.dev'] as const;
const PERMITTED_CORS_HEADERS = new Set(['content-type', 'accept']);

export interface WalletConnectRoutesOptions {
  store: WalletTransactionStore;
  walletOrigins?: readonly string[];
  production?: boolean;
}

function normalizeOrigin(origin: string): string | undefined {
  try {
    const parsed = new URL(origin);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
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
  for (const candidate of [options.storeWalletOrigin, ...(options.walletOrigins ?? [])]) {
    const norm = normalizeOrigin(candidate);
    if (norm) allowedExact.add(norm);
  }
  return (originHeader: string): string | undefined => {
    const norm = normalizeOrigin(originHeader.trim());
    if (!norm) return undefined;
    if (allowedExact.has(norm)) return norm;
    if (!options.production) {
      const parsed = new URL(norm);
      if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
        return norm;
      }
    }
    return undefined;
  };
}

function isStrictContentType(rawHeader: string | undefined, expectedType: string): boolean {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return false;
  const parts = rawHeader
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts[0].toLowerCase() !== expectedType) return false;
  return parts.slice(1).every(segment => {
    const [rawParam, rawVal, ...rest] = segment.split('=');
    return (
      rest.length === 0 &&
      Boolean(rawParam && rawVal) &&
      rawParam.trim().toLowerCase() === 'charset' &&
      rawVal.trim().replace(/^"|"$/g, '').toLowerCase() === 'utf-8'
    );
  });
}

function parseExactCallbackForm(rawBody: string): { state: string; idToken: string } {
  if (!rawBody || rawBody.includes('\0') || rawBody.split('&').length !== 2) {
    throw new WalletConnectError('invalid-input', 400, 'Callback form must contain exactly state and id_token fields.');
  }
  const entries = [...new URLSearchParams(rawBody).entries()];
  if (entries.length !== 2) {
    throw new WalletConnectError('invalid-input', 400, 'Callback form must contain exactly state and id_token fields.');
  }
  let state: string | undefined;
  let idToken: string | undefined;
  for (const [key, value] of entries) {
    if (key === 'state' && state === undefined) state = value;
    else if (key === 'id_token' && idToken === undefined) idToken = value;
    else throw new WalletConnectError('invalid-input', 400, 'Unexpected or duplicate form field in callback payload.');
  }
  return { state: state!, idToken: idToken! };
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
  if (typeof record.state !== 'string') {
    throw new WalletConnectError('invalid-input', 400, 'Invalid handshake state parameter.');
  }
  return { state: record.state, walletEpk: record.walletEpk as Jwk };
}

function sendWalletError(res: Response, err: unknown): void {
  if (err instanceof WalletConnectError) {
    res.status(err.status).json({ error: err.code, error_description: err.message });
    return;
  }
  res.status(500).json({ error: 'internal-error', error_description: 'Wallet transport request failed.' });
}

function strictTextBody(expectedType: string, limit: number): express.RequestHandler {
  const parser = express.text({ type: () => true, limit, inflate: false });
  const limitLabel = limit % 1024 === 0 ? `${Math.round(limit / 1024)} KiB` : `${limit} bytes`;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!isStrictContentType(req.headers['content-type'], expectedType)) {
      sendWalletError(
        res,
        new WalletConnectError('unsupported-media-type', 415, `Content-Type must be ${expectedType}.`),
      );
      return;
    }
    const contentLength = req.headers['content-length'];
    if (typeof contentLength === 'string' && contentLength.trim() !== '') {
      const declared = Number(contentLength);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        sendWalletError(res, new WalletConnectError('invalid-content-length', 400, 'Invalid Content-Length header.'));
        return;
      }
      if (declared > limit) {
        sendWalletError(
          res,
          new WalletConnectError('payload-too-large', 413, `Request body exceeds ${limitLabel} limit.`),
        );
        return;
      }
    }
    let timedOut = false;
    req.setTimeout(CALLBACK_BODY_DEADLINE_MS, () => {
      if (res.headersSent) return;
      timedOut = true;
      req.pause();
      sendWalletError(
        res,
        new WalletConnectError('request-timeout', 408, 'Callback body read exceeded 5,000 ms deadline.'),
      );
    });
    parser(req, res, (err?: unknown) => {
      if (timedOut || res.headersSent) return;
      if (!err) {
        next();
        return;
      }
      const type = (err as { type?: string }).type;
      if (type === 'encoding.unsupported') {
        sendWalletError(
          res,
          new WalletConnectError('unsupported-media-type', 415, 'Content-Encoding must be identity.'),
        );
      } else if (type === 'entity.too.large') {
        sendWalletError(
          res,
          new WalletConnectError('payload-too-large', 413, `Request body exceeds ${limitLabel} limit.`),
        );
      } else if (type === 'request.aborted') {
        sendWalletError(res, new WalletConnectError('request-aborted', 400, 'Request body stream aborted.'));
      } else {
        sendWalletError(res, new WalletConnectError('stream-error', 400, 'Failed reading request stream.'));
      }
    });
  };
}

const ROUTE_CORS_METHODS: ReadonlyArray<[RegExp, readonly ('GET' | 'POST')[]]> = [
  [/^\/authorize\/[^/]+$/, ['GET']],
  [/^\/complete\/[^/]+$/, ['GET']],
  [/^\/(?:handshake|callback)$/, ['POST']],
];

export function createWalletConnectRoutes(options: WalletConnectRoutesOptions): express.Router {
  const router = express.Router();
  const rateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, evictOldestOnFull: true });
  const checkRateLimit = (req: Request, res: Response, bucketName: string, limit: number): boolean => {
    const check = rateLimiter.check(`${bucketName}:${req.ip || 'unknown'}`, limit);
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds ?? 60));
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

  // Unified no-store security headers, Origin check, and CORS preflight handling for all 4 routes.
  router.use((req, res, next) => {
    const matched = ROUTE_CORS_METHODS.find(([re]) => re.test(req.path));
    if (!matched) {
      next();
      return;
    }
    const allowedMethods = matched[1];
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.vary('Origin');

    const originHeader = req.headers.origin;
    if (typeof originHeader !== 'string') {
      if (req.method === 'OPTIONS') {
        res.status(403).json({
          error: 'origin-not-allowed',
          error_description: 'Missing Origin header on CORS preflight.',
        });
        return;
      }
      next();
      return;
    }

    const allowedOrigin = resolveAllowedOrigin(originHeader);
    if (!allowedOrigin) {
      res.status(403).json({ error: 'origin-not-allowed', error_description: 'Wallet Origin is not allowed.' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);

    if (req.method === 'OPTIONS') {
      const requestedMethod = String(req.headers['access-control-request-method'] || '').toUpperCase();
      if (!allowedMethods.includes(requestedMethod as 'GET' | 'POST')) {
        res.status(405).json({ error: 'method-not-allowed', error_description: 'Disallowed CORS preflight method.' });
        return;
      }
      const reqHeadersRaw = req.headers['access-control-request-headers'];
      if (typeof reqHeadersRaw === 'string' && reqHeadersRaw.trim() !== '') {
        const invalid = reqHeadersRaw
          .split(',')
          .map(h => h.trim().toLowerCase())
          .filter(Boolean)
          .some(h => !PERMITTED_CORS_HEADERS.has(h));
        if (invalid) {
          res.status(403).json({
            error: 'headers-not-allowed',
            error_description: 'Disallowed CORS request header.',
          });
          return;
        }
      }
      res.setHeader('Access-Control-Allow-Methods', [...allowedMethods, 'OPTIONS'].join(', '));
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }

    next();
  });

  router.get('/authorize/:handleFile', (req, res) => {
    if (!checkRateLimit(req, res, 'authorize', 120)) return;
    try {
      const handleFile = String(req.params.handleFile || '');
      if (!handleFile.endsWith('.jwt')) {
        throw new WalletConnectError('request-not-found', 404, 'Connect request not found.');
      }
      const { jwe } = options.store.readAuthorizeJwt(handleFile.slice(0, -'.jwt'.length));
      res.status(200).type('application/jwt; charset=utf-8').send(jwe);
    } catch (err) {
      sendWalletError(res, err);
    }
  });

  router.post(
    '/handshake',
    (req, res, next) => {
      if (checkRateLimit(req, res, 'handshake', 60)) next();
    },
    strictTextBody('application/json', MAX_HANDSHAKE_BODY_BYTES),
    async (req, res) => {
      try {
        const { state, walletEpk } = parseExactHandshakeJson(typeof req.body === 'string' ? req.body : '');
        const { created } = await options.store.acceptWalletHandshake({ state, walletEpk });
        res.status(created ? 201 : 200).json({ received: true });
      } catch (err) {
        sendWalletError(res, err);
      }
    },
  );

  router.post(
    '/callback',
    (req, res, next) => {
      if (checkRateLimit(req, res, 'callback', 60)) next();
    },
    strictTextBody('application/x-www-form-urlencoded', MAX_CALLBACK_BODY_BYTES),
    (req, res) => {
      try {
        const { state, idToken } = parseExactCallbackForm(typeof req.body === 'string' ? req.body : '');
        options.store.acceptWalletCallback({ state, idToken });
        res.status(201).json({ received: true });
      } catch (err) {
        sendWalletError(res, err);
      }
    },
  );

  router.get('/complete/:state', (req, res) => {
    if (!checkRateLimit(req, res, 'complete', 120)) return;
    try {
      const completed = options.store.isConnectComplete(String(req.params.state || ''));
      res.status(200).json({ completed });
    } catch (err) {
      sendWalletError(res, err);
    }
  });

  return router;
}
