import express, { type Request } from 'express';
import { dirname, resolve } from 'node:path';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import { isRecord as object } from '@briand/shared/record-schema';
import { buildAccountOverview } from '../account-overview.js';
import type { AppDataSources } from '../app-data-sources.js';
import type { BriandBlindTokenVerifier } from '../blind-token-verifier.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import { EntitlementError, type EntitlementLedger } from '../entitlement-ledger.js';
import { FeedbackValidationError, type FeedbackStore } from '../feedback-store.js';
import { FixedWindowRateLimiter, TurnError } from '../http-error.js';
import type { InferenceAuth } from '../inference-auth.js';
import type { InferenceProvider, InferenceTool } from '../inference.js';
import type { AttachmentAnalyzer } from '../media-analysis.js';
import type { AppPublisher } from '../microapps/index.js';
import { OnboardingHandoffError, type OnboardingStorageHandoffStore } from '../onboarding-handoff.js';
import type { SpeechSynthesisProvider } from '../speech-synthesis.js';
import type { SpeechTranscriptionProvider } from '../speech-transcription.js';
import type { UsageLedger } from '../usage-ledger.js';
import { requireExactFields, requireText } from './types.js';

export function mountFeedbackRoute(
  app: express.Express,
  deps: { auth: InferenceAuth; feedbackStore?: FeedbackStore },
): void {
  const { auth, feedbackStore } = deps;
  const feedbackRateLimiter = new FixedWindowRateLimiter({ windowMs: 3_600_000 });
  // Dedicated 10 MB JSON limit for owner-approved conversation + trace feedback bundles.
  app.post(
    '/api/feedback',
    (req, res, next) => {
      const owner = auth.account(req);
      if (!owner) return next(new TurnError(401, 'Verify this browser’s account before submitting feedback.'));
      if (!feedbackStore) return next(new TurnError(503, 'Feedback storage is not configured.'));
      const check = feedbackRateLimiter.check(owner, 20);
      if (!check.allowed) {
        if (check.overloaded) return next(new TurnError(503, 'Feedback service is busy.'));
        res.setHeader('Retry-After', String(check.retryAfterSeconds ?? 1));
        return next(new TurnError(429, 'Too many feedback submissions. Please wait before trying again.'));
      }
      res.locals.feedbackOwner = owner;
      next();
    },
    express.json({ limit: '10mb' }),
    async (req, res) => {
      try {
        const saved = await feedbackStore!.save(res.locals.feedbackOwner as string, req.body);
        res.status(201).json(saved);
      } catch (err) {
        if (err instanceof FeedbackValidationError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    },
  );
}

export function mountCoreApiRoutes(
  app: express.Express,
  deps: {
    auth: InferenceAuth;
    inference?: InferenceProvider;
    attachmentAnalyzer?: Pick<AttachmentAnalyzer, 'analyze'>;
    speechTranscriber?: Pick<SpeechTranscriptionProvider, 'transcribe'>;
    speechSynthesizer?: Pick<SpeechSynthesisProvider, 'model' | 'defaultVoice' | 'voices' | 'synthesize'>;
    searchTools?: () => readonly InferenceTool[];
    usageLedger?: UsageLedger;
    appPublisher?: AppPublisher;
    dataSources?: AppDataSources;
  },
): void {
  const {
    auth,
    inference,
    attachmentAnalyzer,
    speechTranscriber,
    speechSynthesizer,
    searchTools,
    usageLedger,
    appPublisher,
    dataSources,
  } = deps;
  const account = (req: Request) => {
    const owner = auth.account(req);
    if (!owner) throw new TurnError(401, 'Verify this browser’s account before requesting inference.');
    return owner;
  };

  app.get('/api/status', (req, res) =>
    res.json({
      ...auth.status(req),
      version: process.env.ENBOX_BUILD_SHA || 'dev',
      inferenceReady: !!inference,
      attachmentAnalysisReady: !!attachmentAnalyzer,
      speechReady: !!speechTranscriber,
      ttsReady: !!speechSynthesizer,
      ...(speechSynthesizer
        ? { ttsDefaultVoice: speechSynthesizer.defaultVoice, ttsVoices: speechSynthesizer.voices }
        : {}),
      webSearchReady: !!searchTools,
      usageReady: !!usageLedger,
      model: inference?.model,
      ...(inference?.models ? { models: inference.models } : {}),
      storage: 'personal-dwn',
      serverDwnAccess: false,
      gatewayDwnKeys: false,
      backgroundJobsReady: true,
      backgroundAccess: 'separate-wallet-delegation',
      appPublishingReady: appPublisher?.configured === true,
    }),
  );

  app.get('/api/usage', (req, res) => {
    const accountId = account(req);
    if (!usageLedger) throw new TurnError(503, 'Usage tracking is not configured.');
    if (Object.keys(req.query).some(key => !['from', 'to', 'limit', 'cursor'].includes(key))) {
      throw new TurnError(400, 'Unsupported usage query fields.');
    }
    for (const value of Object.values(req.query)) {
      if (typeof value !== 'string') throw new TurnError(400, 'Invalid usage query value.');
    }
    const now = Date.now();
    const from = req.query.from === undefined ? now - 30 * 86400000 : Date.parse(String(req.query.from));
    const to = req.query.to === undefined ? now : Date.parse(String(req.query.to));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > 366 * 86400000) {
      throw new TurnError(400, 'Select a valid usage period of at most 366 days.');
    }
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new TurnError(400, 'Usage page size must be between 1 and 100.');
    }
    const cursor = req.query.cursor === undefined ? undefined : String(req.query.cursor);
    if (cursor !== undefined && (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
      throw new TurnError(400, 'Invalid usage cursor.');
    }
    const range = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
    // The customer view covers answer-model usage only. Internal safety, media,
    // memory, search and specialist calls remain in the operator ledger.
    const summary = usageLedger.summary(accountId, { ...range, purpose: 'answer' });
    const page = usageLedger.list(accountId, { ...range, limit, cursor, purpose: 'answer' });
    res.json({
      accountId,
      trackingOnly: true,
      summary: {
        from: summary.from,
        to: summary.to,
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        byModel: summary.byModel.map(row => ({
          actualModel: row.actualModel,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
        })),
      },
      entries: page.entries
        .filter(row => !row.duplicateOf)
        .map(row => ({
          id: row.id,
          accountId: row.accountId,
          startedAt: row.startedAt,
          actualModel: row.actualModel,
          requestedModel: row.requestedModel,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
        })),
      nextCursor: page.nextCursor,
    });
  });

  app.post('/api/auth/challenge', (req, res) => res.json(auth.challenge(req, res)));
  app.post('/api/auth/session', async (req, res) => res.json(await auth.establish(req, res, req.body)));
  app.post('/api/auth/logout', (req, res) => {
    auth.logout(req, res);
    res.json({ ok: true });
  });

  const sourceRateLimiter = new FixedWindowRateLimiter({ windowMs: 60_000 });
  app.post('/api/app-data', async (req, res) => {
    if (!dataSources) throw new TurnError(503, 'External data-source access is unavailable.');
    const check = sourceRateLimiter.check(req.ip || 'unknown', 60);
    if (!check.allowed) {
      throw check.overloaded
        ? new TurnError(503, 'External data is busy.')
        : new TurnError(429, 'Please wait before refreshing external data again.');
    }
    requireExactFields(req.body, ['token', 'sourceId', 'parameters']);
    if (!object(req.body.parameters)) throw new TurnError(400, 'Provide source parameters.');
    res.json(
      await dataSources.readCapability(
        requireText(req.body.token, 'Source capability', 33000),
        requireText(req.body.sourceId, 'Source ID', 40),
        req.body.parameters,
      ),
    );
  });
}

export function mountAccountAndOnboardingRoutes(
  app: express.Express,
  deps: {
    auth: InferenceAuth;
    entitlementLedger?: EntitlementLedger;
    blindTokenVerifier?: BriandBlindTokenVerifier;
    usageLedger?: UsageLedger;
    coordinator: CloudCoordinator;
    onboardingHandoffs: OnboardingStorageHandoffStore;
    provider?: 'cloudflare' | 'local';
    mintUrl?: string;
    walletConnectUrl?: string;
    dwnEastUrl?: string;
    dwnWestUrl?: string;
    dwnEastAdminToken?: string;
    dwnWestAdminToken?: string;
    didResolver?: ConnectAuthenticationResolver;
    didDhtNetwork?: DidDhtNetworkConfig;
    defaultDwnEndpoints?: readonly string[];
    production: boolean;
    onStateDirty?: () => void;
    onStateFlush?: () => Promise<void>;
  },
): void {
  const {
    auth,
    entitlementLedger,
    blindTokenVerifier,
    usageLedger,
    coordinator,
    onboardingHandoffs,
    provider,
    mintUrl,
    walletConnectUrl,
    dwnEastUrl,
    dwnWestUrl,
    dwnEastAdminToken,
    dwnWestAdminToken,
    didResolver,
    didDhtNetwork,
    defaultDwnEndpoints,
    production,
    onStateDirty,
    onStateFlush,
  } = deps;

  // Explicit transition responses: no compatibility handler may resurrect DWN
  // access or accept another server delegation after the inference-only release.
  app.get('/api/entitlements', (req, res) => {
    const accountId = auth.account(req);
    if (!accountId) throw new TurnError(401, 'Wallet sign-in is required.');
    if (!entitlementLedger) throw new TurnError(503, 'Entitlements are not configured on this server.');
    const spent = usageLedger?.accountSpentMicros(accountId) ?? 0;
    const { notes: _notes, ...publicStatus } = entitlementLedger.getAccountStatus(accountId, spent, true);
    res.json(publicStatus);
  });

  app.get('/api/account/overview', async (req, res) => {
    const accountId = auth.account(req);
    if (!accountId) throw new TurnError(401, 'Wallet sign-in is required.');
    const walletOrigin = (() => {
      try {
        return walletConnectUrl ? new URL(walletConnectUrl).origin : 'https://wallet.enbox.id';
      } catch {
        return 'https://wallet.enbox.id';
      }
    })();
    const overview = await buildAccountOverview({
      accountId,
      entitlementLedger,
      usageLedger,
      coordinator,
      provider,
      mintUrl: mintUrl ?? blindTokenVerifier?.mintUrl ?? 'https://mint.enbox.id',
      walletUrl: walletOrigin,
      dwnEastUrl,
      dwnWestUrl,
      dwnEastAdminToken,
      dwnWestAdminToken,
      didResolver,
      didDhtNetwork,
      defaultDwnEndpoints,
      production,
    });
    res.json(overview);
  });

  app.post('/api/entitlements/redeem', async (req, res) => {
    const accountId = auth.account(req);
    if (!accountId) throw new TurnError(401, 'Wallet sign-in is required.');
    if (!entitlementLedger || !blindTokenVerifier) {
      throw new TurnError(503, 'Entitlement redemption is not configured on this server.');
    }
    const validation = await blindTokenVerifier.validateTokens(
      (req.body as { blindTokens?: unknown } | undefined)?.blindTokens,
    );
    if (!validation.isValid) {
      res.status(validation.status).json({ error: validation.detail, code: validation.code });
      return;
    }
    try {
      const redeemed = entitlementLedger.redeemVerifiedTokens(accountId, validation.verified);
      if (onStateFlush) {
        await onStateFlush().catch(() => onStateDirty?.());
      } else {
        onStateDirty?.();
      }
      const spent = usageLedger?.accountSpentMicros(accountId) ?? 0;
      const { notes: _notes, ...publicStatus } = entitlementLedger.getAccountStatus(accountId, spent, true);
      res.json({ redeemed, status: publicStatus });
    } catch (err) {
      if (err instanceof EntitlementError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });

  app.post('/api/onboarding/storage-handoff', (req, res) => {
    try {
      res.status(201).json(onboardingHandoffs.create(req.body));
    } catch (err) {
      if (err instanceof OnboardingHandoffError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });

  app.get('/api/onboarding/storage-handoff/:id', (req, res) => {
    const info = onboardingHandoffs.peek(String(req.params.id || ''));
    if (!info) {
      res
        .status(404)
        .json({ error: 'Starter storage credit handoff was not found or has expired.', code: 'HANDOFF_NOT_FOUND' });
      return;
    }
    res.json(info);
  });

  app.post('/api/onboarding/storage-handoff/:id/claim', (req, res) => {
    const claimed = onboardingHandoffs.claim(String(req.params.id || ''));
    if (!claimed) {
      res
        .status(404)
        .json({ error: 'Starter storage credit handoff was not found or has expired.', code: 'HANDOFF_NOT_FOUND' });
      return;
    }
    res.json(claimed);
  });

  app.delete('/api/onboarding/storage-handoff/:id', (req, res) => {
    const secret =
      req.get('X-Handoff-Secret') ||
      (object(req.body) && typeof req.body.reclaimSecret === 'string' ? req.body.reclaimSecret : '');
    try {
      res.json(onboardingHandoffs.reclaim(String(req.params.id || ''), secret));
    } catch (err) {
      if (err instanceof OnboardingHandoffError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });
}

export function mountStaticHosting(
  app: express.Express,
  options: { adminHost?: string; adminHtmlPath?: string; webDistDir: string },
): void {
  const normalizedAdminHost = options.adminHost?.trim().toLowerCase();
  const resolvedAdminHtmlPath = options.adminHtmlPath ? resolve(options.adminHtmlPath) : undefined;
  const adminStatic = resolvedAdminHtmlPath
    ? express.static(dirname(resolvedAdminHtmlPath), { index: false })
    : undefined;
  const webStatic = express.static(resolve(options.webDistDir));
  const isAdminHostReq = (req: Request) => {
    if (!normalizedAdminHost) return false;
    const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim()?.toLowerCase();
    const host = (forwardedHost || req.hostname || '').toLowerCase();
    return host === normalizedAdminHost;
  };
  if (resolvedAdminHtmlPath) {
    app.get(['/admin', '/admin/{*path}'], (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(resolvedAdminHtmlPath);
    });
  }
  app.get('/', (req, res, next) => {
    if (resolvedAdminHtmlPath && isAdminHostReq(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.sendFile(resolvedAdminHtmlPath);
    }
    next();
  });
  app.use((req, res, next) => {
    if (adminStatic && isAdminHostReq(req)) return adminStatic(req, res, next);
    return webStatic(req, res, err => {
      if (err) return next(err);
      if (adminStatic) return adminStatic(req, res, next);
      next();
    });
  });
  app.get('/assets/{*path}', (_req, res) => {
    res.status(404).type('text/plain').send('Asset not found.');
  });
  app.get('/{*path}', (req, res) => {
    const p = req.path.toLowerCase();
    if (
      p === '/api' ||
      p.startsWith('/api/') ||
      p === '/oauth' ||
      p.startsWith('/oauth/') ||
      p === '/mcp' ||
      p.startsWith('/mcp/') ||
      p === '/.well-known' ||
      p.startsWith('/.well-known/')
    ) {
      res.status(404).type('text/plain').send('Not found.');
      return;
    }
    if (resolvedAdminHtmlPath && isAdminHostReq(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.sendFile(resolvedAdminHtmlPath);
    }
    res.sendFile(resolve(options.webDistDir, 'index.html'));
  });
}
