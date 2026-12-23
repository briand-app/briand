import express, { type NextFunction, type Request, type Response } from 'express';
import { isRecord as object } from '@briand/shared/record-schema';
import { FixedWindowRateLimiter, TurnError } from '../http-error.js';
import type { InferenceAuth } from '../inference-auth.js';
import { formatSafeErrorMessage } from './types.js';

export interface ResolvedAppOrigins {
  configuredOrigins: string[];
  isAllowedOrigin: (candidate: string) => boolean;
  isAllowedWalletOrigin: (candidate: string) => boolean;
  siteOrigin: string;
}

function createOriginMatcher(
  allowedOrigins: readonly string[],
  production: boolean,
  previewOrigin?: string,
  previewHostRe?: RegExp,
): (candidate: string) => boolean {
  const allowPreview = Boolean(previewOrigin && previewHostRe && allowedOrigins.includes(previewOrigin));
  return (candidate: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return false;
    }
    if (parsed.origin !== candidate) return false;
    if (allowedOrigins.includes(candidate)) return true;
    if (allowPreview && parsed.protocol === 'https:' && parsed.port === '' && previewHostRe!.test(parsed.hostname)) {
      return true;
    }
    if (!production && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      return true;
    }
    return false;
  };
}

export function resolveAppOrigins(options: {
  origin?: string;
  walletOrigins?: readonly string[];
  production: boolean;
}): ResolvedAppOrigins {
  const configuredOrigins = (options.origin || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => new URL(item).origin);
  const isAllowedOrigin = createOriginMatcher(configuredOrigins, options.production);
  const configuredWalletOrigins = (
    options.walletOrigins && options.walletOrigins.length
      ? options.walletOrigins
      : ['https://wallet.enbox.id', 'https://orange-enbox-wallet.pages.dev']
  )
    .map(item => {
      try {
        return new URL(item).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  const isAllowedWalletOrigin = createOriginMatcher(
    configuredWalletOrigins,
    options.production,
    'https://orange-enbox-wallet.pages.dev',
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.orange-enbox-wallet\.pages\.dev$/i,
  );
  const siteOrigin = configuredOrigins.includes('https://briand.app')
    ? 'https://briand.app'
    : configuredOrigins.includes('https://briand.pages.dev')
      ? 'https://briand.pages.dev'
      : (configuredOrigins[0] ?? (options.production ? 'https://briand.app' : 'http://localhost:5173'));
  return { configuredOrigins, isAllowedOrigin, isAllowedWalletOrigin, siteOrigin };
}

export function createSecurityMiddleware(options: {
  auth: InferenceAuth;
  production: boolean;
  publicIssuerUrl?: string;
  configuredAdminOrigins: ReadonlySet<string>;
  isAllowedOrigin: (candidate: string) => boolean;
  isAllowedWalletOrigin: (candidate: string) => boolean;
  onStateDirty?: () => void;
}): express.RequestHandler {
  const {
    auth,
    production,
    publicIssuerUrl,
    configuredAdminOrigins,
    isAllowedOrigin,
    isAllowedWalletOrigin,
    onStateDirty,
  } = options;
  return (req, res, next) => {
    res.locals.production = production;
    const pathLower = req.path.toLowerCase();
    const isStateMutation =
      (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) &&
        (pathLower.startsWith('/api/') ||
          pathLower.startsWith('/oauth/') ||
          pathLower.startsWith('/mcp') ||
          pathLower.startsWith('/wallet/connect/'))) ||
      (req.method === 'GET' && pathLower === '/oauth/authorize');
    if (onStateDirty && isStateMutation) {
      res.on('finish', () => {
        if (res.statusCode < (req.method === 'GET' ? 400 : 500)) onStateDirty();
      });
    }
    if (pathLower === '/api/app-data' && ['POST', 'OPTIONS'].includes(req.method)) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method === 'OPTIONS') return res.status(204).end();
      return next();
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'geolocation=(), payment=(), usb=(), microphone=(self)');
    if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob: https://wallet.enbox.id https://orange-enbox-wallet.pages.dev; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' https: wss:; worker-src 'self' blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    if (/^\/assets\/schema-validation\.worker-/.test(pathLower)) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'none'",
      );
    }
    const isOAuthOrMcp =
      pathLower === '/openapi.json' ||
      pathLower === '/mcp' ||
      pathLower.startsWith('/mcp/') ||
      pathLower.startsWith('/oauth/') ||
      pathLower.startsWith('/.well-known/') ||
      pathLower.startsWith('/wallet/connect/');
    const isApiOrHealth = pathLower === '/healthz' || pathLower === '/api' || pathLower.startsWith('/api/');
    const isAdminApi = pathLower === '/api/admin' || pathLower.startsWith('/api/admin/');
    if (isOAuthOrMcp) {
      res.setHeader('Cache-Control', 'no-store');
      return next();
    }
    if (isApiOrHealth) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Origin');
      const reqOrigin = req.headers.origin;
      if (reqOrigin !== undefined) {
        const reqHost = req.get('host');
        const selfOrigin = publicIssuerUrl
          ? (() => {
              try {
                return new URL(publicIssuerUrl).origin;
              } catch {
                return undefined;
              }
            })()
          : undefined;
        const isAdminAllowedOrigin = (candidate: string) => {
          if (configuredAdminOrigins.has(candidate)) return true;
          if (!production) {
            if (candidate === selfOrigin) return true;
            if (reqHost && (candidate === `https://${reqHost}` || candidate === `http://${reqHost}`)) return true;
            try {
              const u = new URL(candidate);
              if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
            } catch {}
          }
          return false;
        };
        if (
          isAdminApi
            ? !isAdminAllowedOrigin(reqOrigin)
            : pathLower.startsWith('/api/onboarding/storage-handoff/') &&
                ['GET', 'POST', 'OPTIONS'].includes(req.method)
              ? !(isAllowedOrigin(reqOrigin) || isAllowedWalletOrigin(reqOrigin))
              : !isAllowedOrigin(reqOrigin)
        ) {
          return next(new TurnError(403, 'Request origin is not allowed.'));
        }
        res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('sec-fetch-site') === 'cross-site') {
        return next(new TurnError(403, 'Request origin is not allowed.'));
      }
      if (req.method === 'OPTIONS') {
        if (reqOrigin !== undefined) {
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Enbox-Owner');
          res.setHeader('Access-Control-Max-Age', '600');
        }
        return res.status(204).end();
      }
      const expectedOwner = req.get('X-Enbox-Owner');
      if (
        expectedOwner &&
        pathLower !== '/api/status' &&
        !pathLower.startsWith('/api/auth/') &&
        !isAdminApi &&
        auth.account(req) !== expectedOwner
      ) {
        return next(
          new TurnError(401, 'The request belongs to a different wallet session. Reconnect before continuing.'),
        );
      }
    } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.get('sec-fetch-site') === 'cross-site' || (req.headers.origin && !isAllowedOrigin(req.headers.origin))) {
        return next(new TurnError(403, 'Request origin is not allowed.'));
      }
    }
    next();
  };
}

export function createApiRateLimitMiddleware(): express.RequestHandler {
  const apiRateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000 });
  return (req, _res, next) => {
    const check = apiRateLimiter.check(req.ip || 'unknown', 600);
    if (!check.allowed) {
      return next(
        check.overloaded
          ? new TurnError(503, 'The inference service is busy.')
          : new TurnError(429, 'Too many requests. Please wait a minute.'),
      );
    }
    next();
  };
}

export function createJsonBodyMiddleware(): express.RequestHandler {
  const parser = express.json({ limit: '256kb' });
  return (req, res, next) => {
    const p = req.path.toLowerCase();
    return p.startsWith('/wallet/connect/') || p.startsWith('/oauth/') || p === '/mcp' || p.startsWith('/mcp/')
      ? next()
      : parser(req, res, next);
  };
}

export function createApiBodyObjectMiddleware(): express.RequestHandler {
  return (req, _res, next) => {
    if (req.body === undefined) req.body = {};
    if (!object(req.body)) return next(new TurnError(400, 'The request body must be a JSON object.'));
    next();
  };
}

export function createErrorHandler(
  expandedSecrets: readonly string[],
  options?: { production?: boolean },
): express.ErrorRequestHandler {
  return (error: any, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return res.end();
    const rawStatus = Number(error?.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
    const isProduction =
      options?.production ?? (res.locals.production === true || process.env.NODE_ENV === 'production');
    if (status >= 500) {
      console.warn(
        JSON.stringify({
          event: 'request_failed',
          method: req.method,
          route: `${req.baseUrl}${req.route?.path ?? ''}`,
          status,
          code: typeof error?.code === 'string' ? error.code : error instanceof Error ? error.name : 'unknown',
        }),
      );
    }
    const isExplicitHttpError =
      error instanceof TurnError || (error instanceof Error && (error as { expose?: unknown }).expose === true);
    const redactInternal500 = status === 500 && isProduction && !isExplicitHttpError;
    res.status(status).json({
      error: redactInternal500 ? 'Internal server error.' : formatSafeErrorMessage(error, expandedSecrets),
      ...(typeof error?.code === 'string' && !redactInternal500 ? { code: error.code } : {}),
    });
  };
}
