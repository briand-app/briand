import { registerLibraryRoutes } from './library-routes.js';
import { Router, type Request } from 'express';
import { isMeteringErrorCode } from '@briand/shared/account-overview';
import { BACKGROUND_JOB_KINDS, type BackgroundJobKind } from '@briand/shared/background-jobs';
import {
  isValidMediaPurchaseId,
  MAX_MEDIA_RECONCILE_CANDIDATES,
  type VisibleMediaReconcileCandidate,
} from '@briand/shared/external-media';
import { moduleDirectory, moduleFingerprintSource } from '@briand/shared/module-directory';
import { isRecord, protocolPaths } from '@briand/shared/record-schema';
import { createHash } from 'node:crypto';
import { requireExactFields as exact, TurnError, type OwnerAuth } from './http-error.js';
import type { BackgroundWorkspace, ReviewDecision } from './background-workspace.js';
import { JobExecutionError, JobWaitError } from './background-job-runner.js';
import { ExternalMediaProxyError } from './external-media/index.js';
import { BackgroundJobError } from './jobs/index.js';
import { MicroAppBuildError } from './microapp-artifacts.js';
import { WorkerSandboxSecurityError } from './worker-sandbox.js';
import { detectCredentialLeak } from '@briand/shared/memory';
import type { WebPushService } from './web-push.js';

const ROUTINE_FIELDS = [
  'name',
  'kind',
  'prompt',
  'cadence',
  'hourLocal',
  'timeZone',
  'modules',
  'allowWebSearch',
  'stageReviews',
  'notifyPush',
  'enabled',
] as const;

const string = (value: unknown, label: string, max = 240): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TurnError(400, `Invalid ${label}.`);
  return value.trim();
};
export function createBackgroundRouter(options: {
  auth: OwnerAuth;
  workspace: BackgroundWorkspace;
  webPush?: WebPushService | (() => WebPushService | undefined);
}): Router {
  const router = Router();
  const { workspace } = options;
  const requireWebPush = (): WebPushService => {
    const webPush = typeof options.webPush === 'function' ? options.webPush() : options.webPush;
    if (!webPush) throw new TurnError(503, 'Push notifications are unavailable.');
    return webPush;
  };
  const owner = (req: Request) => {
    const id = options.auth.account(req);
    if (!id) throw new TurnError(401, 'Connect your wallet before using background work.');
    return id;
  };
  router.use(async (req, _res, next) => {
    try {
      await options.auth.requireManagement(req);
      next();
    } catch (error) {
      next(error);
    }
  });
  router.post('/forget', async (req, res) => {
    exact(req.body, ['recordIds', 'conversationIds']);
    const idList = (value: unknown, label: string, maxItems = 200): string[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.length > maxItems)
        throw new TurnError(400, `Provide an array of at most ${maxItems} ${label}.`);
      return value.map(item => string(item, label, 256));
    };
    const recordIds = idList(req.body.recordIds, 'record IDs', 200);
    const conversationIds = idList(req.body.conversationIds, 'conversation IDs', 50);
    res.json(await workspace.coordinator.purgeOwner(owner(req), { recordIds, conversationIds }));
  });
  router.get('/jobs', (req, res) =>
    res.json({ jobs: workspace.coordinator.jobs.list(owner(req)), inferenceReady: Boolean(workspace.inference) }),
  );
  // Without `after`, returns only the cursor, so a client can start watching from now.
  router.get('/events', (req, res) => {
    const jobs = workspace.coordinator.jobs,
      id = owner(req);
    const cursor = jobs.latestEventSequence(id);
    res.json({ events: req.query.after === undefined ? [] : jobs.events(id, Number(req.query.after)), cursor });
  });
  router.get('/jobs/:id', (req, res) =>
    res.json({ job: workspace.coordinator.jobs.get(owner(req), string(req.params.id, 'job ID')) }),
  );
  router.post('/jobs', (req, res) => {
    exact(req.body, ['kind', 'input', 'requestId']);
    const kind = string(req.body.kind, 'job kind') as BackgroundJobKind;
    if (!BACKGROUND_JOB_KINDS.includes(kind)) throw new TurnError(400, 'Unsupported background job.');
    if (kind === 'memory.dream') {
      throw Object.assign(new TurnError(403, 'Memory consolidation jobs cannot be submitted directly.'), {
        code: 'DIRECT_DREAM_JOB_FORBIDDEN',
      });
    }
    if (['conversation.sync', 'memory.propose', 'module.access', 'media.generate'].includes(kind))
      throw new TurnError(400, 'This job cannot be submitted directly.');
    let input = req.body.input;
    if (kind === 'capture.records') {
      if (!isRecord(input)) throw new TurnError(400, 'Provide capture evidence.');
      input = { ...input, source: 'site', actorId: owner(req) };
    }
    const job = workspace.submit(owner(req), kind, input, string(req.body.requestId, 'request ID', 160), {
      channel: 'site',
      actorId: options.auth.principal(req)!,
    });
    res.status(202).json({ job });
  });
  router.post('/jobs/:id/retry', (req, res) => {
    const job = workspace.coordinator.jobs.resume(owner(req), string(req.params.id, 'job ID'));
    workspace.coordinator.jobRunner.tick();
    res.status(202).json({ job });
  });
  router.post('/jobs/:id/cancel', (req, res) => {
    const job = workspace.coordinator.jobRunner.cancel(owner(req), string(req.params.id, 'job ID'));
    if (job.kind === 'media.generate' && job.progress?.mediaProgress?.purchaseId) {
      workspace.externalMedia.clearPendingHandoff(job.progress.mediaProgress.purchaseId);
    } else if (job.kind === 'assistant.turn' && job.progress?.pendingMedia?.purchaseId) {
      workspace.externalMedia.clearPendingHandoff(job.progress.pendingMedia.purchaseId);
    }
    res.json({ job });
  });
  router.post('/jobs/:id/authorize', async (req, res) => {
    exact(req.body, ['modules', 'access', 'moduleAccess']);
    const { modules, access, moduleAccess } = req.body;
    if (
      !Array.isArray(modules) ||
      modules.length < 1 ||
      new Set(modules).size !== modules.length ||
      modules.some(uri => typeof uri !== 'string' || uri.length > 2048 || !uri.startsWith('https://')) ||
      !['read', 'write', 'delete'].includes(access)
    ) {
      throw new TurnError(400, 'Choose the permissions shown on the request.');
    }
    let parsedMap: Record<string, 'read' | 'write' | 'delete'> | undefined;
    if (moduleAccess !== undefined) {
      if (
        !isRecord(moduleAccess) ||
        Object.keys(moduleAccess).some(
          uri => !modules.includes(uri) || !['read', 'write', 'delete'].includes(String(moduleAccess[uri])),
        )
      ) {
        throw new TurnError(400, 'Choose the permissions shown on the request.');
      }
      parsedMap = moduleAccess as Record<string, 'read' | 'write' | 'delete'>;
    }
    res.status(202).json({
      job: await workspace.authorizeJob(owner(req), string(req.params.id, 'job ID'), modules, access, parsedMap),
    });
  });
  router.post('/jobs/:id/answer', (req, res) => {
    exact(req.body, ['answer', 'approveSharing']);
    const answer = string(req.body.answer, 'answer', 4000);
    if (detectCredentialLeak(answer).leaked)
      throw new TurnError(400, 'Do not put credentials in an app decision. Describe the required connection instead.');
    const job = workspace.coordinator.jobs.answer(
      owner(req),
      string(req.params.id, 'job ID'),
      answer,
      req.body.approveSharing === true,
    );
    workspace.coordinator.jobRunner.tick();
    res.status(202).json({ job });
  });
  router.post('/jobs/:id/confirm-build', (req, res) => {
    if (req.body !== undefined) {
      exact(req.body, ['request', 'writeModules']);
    }
    const body = isRecord(req.body) ? req.body : {};
    if (body.request !== undefined && typeof body.request !== 'string') {
      throw new TurnError(400, 'Invalid request.');
    }
    if (
      body.writeModules !== undefined &&
      (!Array.isArray(body.writeModules) || body.writeModules.some((m: unknown) => typeof m !== 'string'))
    ) {
      throw new TurnError(400, 'Invalid writeModules.');
    }
    const job = workspace.coordinator.jobs.confirmAppBuild(owner(req), string(req.params.id, 'job ID'), {
      ...(body.request !== undefined ? { request: body.request } : {}),
      ...(body.writeModules !== undefined ? { writeModules: body.writeModules } : {}),
    });
    workspace.coordinator.jobRunner.tick();
    res.status(202).json({ job });
  });
  router.post('/jobs/:id/steer', async (req, res) => {
    exact(req.body, ['text']);
    res.status(202).json(await workspace.steerJob(owner(req), string(req.params.id, 'job ID'), req.body.text));
  });
  router.post('/jobs/:id/plan', async (req, res) => {
    exact(req.body, ['action', 'steps', 'userNote']);
    res.status(202).json({
      job: await workspace.decideTurnPlan(owner(req), string(req.params.id, 'job ID'), req.body as any),
    });
  });
  router.post('/jobs/:id/media-approval', (req, res) => {
    exact(req.body, [
      'requestId',
      'revision',
      'action',
      'prompt',
      'model',
      'aspectRatio',
      'resolution',
      'durationSeconds',
      'generateAudio',
      'filename',
      'expectedCatalogVersion',
      'expectedCeilingMicroUsd',
      'expectedProviderOnly',
      'expectedDataCollection',
    ]);
    const outcome = workspace.decideMediaApproval(owner(req), string(req.params.id, 'job ID'), req.body);
    if (outcome.outcome === 'stale_quote') {
      res.status(409).json({
        code: 'STALE_MEDIA_QUOTE',
        error: 'Pricing or provider terms updated. Review the refreshed quote before approving.',
        pendingMedia: outcome.pendingMedia,
        job: outcome.job,
      });
      return;
    }
    res.status(202).json({ job: outcome.job, replayed: outcome.replayed });
  });
  router.get('/media-orders', async (req, res) => {
    const id = owner(req);
    if (req.query.reconcile === '1' || req.query.reconcile === 'true') {
      await workspace.externalMedia.reconcileActiveMedia(id).catch(() => {});
    }
    const orders = workspace.externalMedia.listActiveOrders(id);
    res.json({
      orders,
      activeCount: orders.length,
      externalMediaEnabled: workspace.isExternalMediaEnabled(),
    });
  });
  router.post('/media-orders/reconcile', async (req, res) => {
    const id = owner(req);
    if (req.body !== undefined) {
      exact(req.body, ['conversationId', 'candidates']);
    }
    const body = isRecord(req.body) ? req.body : {};
    const conversationId =
      body.conversationId !== undefined ? string(body.conversationId, 'conversation ID', 240) : undefined;
    let visibleCandidates: VisibleMediaReconcileCandidate[] | undefined;
    if (body.candidates !== undefined) {
      if (!Array.isArray(body.candidates) || body.candidates.length > MAX_MEDIA_RECONCILE_CANDIDATES) {
        throw new TurnError(
          400,
          `Provide an array of at most ${MAX_MEDIA_RECONCILE_CANDIDATES} media reconcile candidates.`,
        );
      }
      visibleCandidates = body.candidates.map(item => {
        if (!isRecord(item)) throw new TurnError(400, 'Invalid media reconcile candidate.');
        exact(item, ['assistantMessageRecordId', 'purchaseId']);
        const assistantMessageRecordId = string(item.assistantMessageRecordId, 'message record ID', 240);
        const purchaseId = string(item.purchaseId, 'purchase ID', 80);
        if (!isValidMediaPurchaseId(purchaseId)) throw new TurnError(400, 'Invalid purchase ID.');
        return { assistantMessageRecordId, purchaseId };
      });
      if (visibleCandidates.length > 0 && !conversationId) {
        throw new TurnError(400, 'conversationId is required when candidates are provided.');
      }
    }
    await workspace.externalMedia
      .reconcileActiveMedia(
        id,
        conversationId && visibleCandidates?.length ? { conversationId, visibleCandidates } : undefined,
      )
      .catch(() => {});
    const orders = workspace.externalMedia.listActiveOrders(id);
    res.json({
      orders,
      activeCount: orders.length,
      externalMediaEnabled: workspace.isExternalMediaEnabled(),
    });
  });
  router.post('/media-orders/:purchaseId/stop-waiting', async (req, res) => {
    if (req.body !== undefined) {
      exact(req.body, ['conversationId', 'assistantMessageRecordId']);
    }
    const hint = isRecord(req.body)
      ? {
          ...(req.body.conversationId !== undefined
            ? { conversationId: string(req.body.conversationId, 'conversation ID', 240) }
            : {}),
          ...(req.body.assistantMessageRecordId !== undefined
            ? { assistantMessageRecordId: string(req.body.assistantMessageRecordId, 'message record ID', 240) }
            : {}),
        }
      : undefined;
    const result = await workspace.externalMedia.stopWaiting(
      owner(req),
      string(req.params.purchaseId, 'purchase ID', 80),
      hint,
    );
    res.json(result);
  });
  router.get('/session', async (req, res) => {
    const id = owner(req);
    try {
      const status = await workspace.data(id, { operation: 'status' });
      if (status?.ready) {
        try {
          workspace.memoryDream.ensureDefaultSchedule(id);
        } catch {
          /* Best-effort schedule backfill for existing sessions. */
        }
      }
      res.json(status);
    } catch (error) {
      if (
        ['NO_DELEGATED_SESSION', 'REVOKED', 'BACKGROUND_PERMISSION_REQUIRED'].includes(
          (error as { code?: string }).code ?? '',
        )
      ) {
        res.json({ ready: false, modules: [] });
        return;
      }
      throw error;
    }
  });
  router.delete('/session', async (req, res) => {
    await workspace.disable(owner(req));
    res.json({ stopped: true });
  });
  router.get('/access', async (req, res) => {
    const module = string(req.query.module, 'module URI', 2048);
    const access = req.query.access;
    if (!module.startsWith('https://') || (access !== 'read' && access !== 'write' && access !== 'delete'))
      throw new TurnError(400, 'Invalid permission request.');
    try {
      res.json(await workspace.data(owner(req), { operation: 'check-access', module, access }));
    } catch (error) {
      if (
        ['NO_DELEGATED_SESSION', 'REVOKED', 'BACKGROUND_PERMISSION_REQUIRED', 'BACKGROUND_MODULE_OUTDATED'].includes(
          (error as { code?: string }).code ?? '',
        )
      )
        res.json({ ready: false });
      else throw error;
    }
  });
  router.get('/directory', async (req, res) => {
    let entries;
    let backgroundConnected = true;
    try {
      entries = await workspace.capture.directory(owner(req));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (!['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes(code ?? '')) throw error;
      entries = moduleDirectory();
      backgroundConnected = false;
    }
    res.json({
      backgroundConnected,
      modules: entries.map(item => ({
        ...item.bundle,
        capture: item.capture,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(item.bundle)).digest('hex'),
        paths: protocolPaths(item.bundle),
      })),
    });
  });
  router.get('/policies', async (req, res) => res.json({ policies: await workspace.capture.policies(owner(req)) }));
  registerLibraryRoutes(router, workspace, owner);
  router.post('/policies', async (req, res) => {
    exact(req.body, ['module', 'mode', 'requestId']);
    res.json({
      policy: await workspace.setPolicy(
        owner(req),
        string(req.body.module, 'module URI', 2048),
        req.body.mode,
        string(req.body.requestId, 'request ID', 160),
      ),
    });
  });
  // Reviews and receipts live in the wallet and are read through Briand's background session.
  // Right after a wallet connects that session may not be sealed yet: there is simply nothing
  // to list, which is not an authentication failure.
  const beforeBackgroundSession = async <T>(read: () => Promise<T[]>) => {
    try {
      return { items: await read(), backgroundConnected: true };
    } catch (error) {
      if (
        !['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes(
          (error as { code?: string }).code ?? '',
        )
      )
        throw error;
      return { items: [] as T[], backgroundConnected: false };
    }
  };
  router.get('/receipts', async (req, res) => {
    const { items, backgroundConnected } = await beforeBackgroundSession(() => workspace.receipts(owner(req)));
    res.json({ receipts: items, backgroundConnected });
  });
  router.get('/receipts/:operationId', async (req, res) => {
    const operationId = string(req.params.operationId, 'operation ID', 240);
    const detail = await workspace.receiptDetail(owner(req), operationId);
    if (!detail) throw new TurnError(404, 'Receipt not found.');
    res.json(detail);
  });
  router.get('/reviews', async (req, res) => {
    const { items, backgroundConnected } = await beforeBackgroundSession(() => workspace.reviews(owner(req)));
    res.json({ reviews: items, backgroundConnected });
  });
  const reviewDecision = (value: unknown): ReviewDecision => {
    if (!isRecord(value)) throw new TurnError(400, 'Invalid review decision.');
    exact(value, ['reviewId', 'verdict', 'data', 'recordId', 'parentContextId', 'fileLinks', 'keepOriginalFiles']);
    if (
      !['approved', 'dismissed'].includes(value.verdict as string) ||
      (value.data !== undefined && !isRecord(value.data))
    )
      throw new TurnError(400, 'Invalid review decision.');
    if (value.keepOriginalFiles !== undefined && typeof value.keepOriginalFiles !== 'boolean')
      throw new TurnError(400, 'keepOriginalFiles must be a boolean.');
    let fileLinks: ReviewDecision['fileLinks'];
    if (value.fileLinks !== undefined) {
      if (!Array.isArray(value.fileLinks) || value.fileLinks.length > 8) {
        throw new TurnError(400, 'Provide at most 8 file attachments per review.');
      }
      fileLinks = value.fileLinks.map(raw => {
        if (!isRecord(raw)) throw new TurnError(400, 'Invalid file attachment choice.');
        exact(raw, ['field', 'kind', 'recordId']);
        const kind = raw.kind === 'attachment' ? 'attachment' : raw.kind === 'file' ? 'file' : undefined;
        if (!kind) throw new TurnError(400, 'Choose file attachment kind "file" or "attachment".');
        return {
          field: string(raw.field, 'file field', 80),
          kind,
          recordId: string(raw.recordId, 'file record ID', 256),
        };
      });
    }
    return {
      reviewId: string(value.reviewId, 'review ID'),
      verdict: value.verdict as ReviewDecision['verdict'],
      ...(value.data ? { data: value.data as Record<string, unknown> } : {}),
      ...(value.recordId === undefined ? {} : { recordId: string(value.recordId, 'record ID') }),
      ...(value.parentContextId === undefined
        ? {}
        : { parentContextId: string(value.parentContextId, 'parent context ID', 600) }),
      ...(fileLinks?.length ? { fileLinks } : {}),
      ...(value.keepOriginalFiles !== undefined ? { keepOriginalFiles: value.keepOriginalFiles } : {}),
    };
  };
  router.post('/reviews', async (req, res) => {
    exact(req.body, ['decisions', 'requestId']);
    if (!Array.isArray(req.body.decisions) || !req.body.decisions.length || req.body.decisions.length > 50)
      throw new TurnError(400, 'Decide between one and 50 reviews at a time.');
    res.json({
      reviews: await workspace.decideReviews(
        owner(req),
        req.body.decisions.map(reviewDecision),
        string(req.body.requestId, 'request ID', 160),
      ),
    });
  });
  router.get('/apps', async (req, res) => res.json(await workspace.apps(owner(req))));
  router.delete('/apps/:id', async (req, res) => {
    res.json(await workspace.deleteApp(owner(req), string(req.params.id, 'app ID')));
  });
  router.get('/apps/:id/versions', async (req, res) => {
    const versions = await workspace.microapps.versions(owner(req), string(req.params.id, 'app ID'));
    res.json({ versions: versions.map(({ source: _source, ...version }) => version) });
  });
  router.get('/apps/:id/versions/:version/artifact', async (req, res) => {
    const previewsOnly = req.query.previewsOnly === '1' || req.query.previewsOnly === 'true';
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    req.on('close', onClose);
    try {
      res.json(
        await workspace.microapps.artifact(
          owner(req),
          string(req.params.id, 'app ID'),
          string(req.params.version, 'version ID'),
          { ...(previewsOnly ? { previewsOnly: true } : {}), signal: abort.signal },
        ),
      );
    } finally {
      req.off('close', onClose);
    }
  });
  router.get('/apps/:id/versions/:version/source.zip', async (req, res) => {
    const exported = await workspace.microapps.exportAppSourceZip(
      owner(req),
      string(req.params.id, 'app ID'),
      string(req.params.version, 'version ID'),
    );
    if (!exported) throw new TurnError(404, 'App version not found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(exported.zip);
  });
  router.get('/memory/dream', async (req, res) => {
    res.json(await workspace.memoryDream.getOverview(owner(req)));
  });
  router.post('/memory/dream/run', (req, res) => {
    exact(req.body, ['requestId', 'mode']);
    const requestId =
      req.body.requestId !== undefined ? string(req.body.requestId, 'request ID', 160) : `manual-${Date.now()}`;
    const mode = req.body.mode === 'review' ? 'review' : req.body.mode === 'auto' ? 'auto' : undefined;
    if (req.body.mode !== undefined && !mode) throw new TurnError(400, 'Choose "auto" or "review" mode.');
    const job = workspace.memoryDream.runNow(owner(req), requestId, mode);
    res.status(202).json({ job });
  });
  router.put('/memory/dream/schedule', async (req, res) => {
    exact(req.body, ['enabled', 'intervalHours', 'mode']);
    if (req.body.enabled !== undefined && typeof req.body.enabled !== 'boolean')
      throw new TurnError(400, 'enabled must be a boolean.');
    if (
      req.body.intervalHours !== undefined &&
      (!Number.isInteger(req.body.intervalHours) || req.body.intervalHours < 1 || req.body.intervalHours > 720)
    ) {
      throw new TurnError(400, 'Choose an interval between 1 hour and 30 days.');
    }
    if (req.body.mode !== undefined && req.body.mode !== 'auto' && req.body.mode !== 'review') {
      throw new TurnError(400, 'Choose "auto" or "review" mode.');
    }
    res.json(
      await workspace.memoryDream.updateSchedule(owner(req), {
        ...(req.body.enabled !== undefined ? { enabled: req.body.enabled } : {}),
        ...(req.body.intervalHours !== undefined ? { intervalHours: req.body.intervalHours } : {}),
        ...(req.body.mode !== undefined ? { mode: req.body.mode } : {}),
      }),
    );
  });
  router.post('/memory/dream/restore', async (req, res) => {
    exact(req.body, ['memoryId']);
    const memory = await workspace.memoryDream.restoreMemory(owner(req), string(req.body.memoryId, 'memory ID', 200));
    res.json({ memory });
  });
  router.get('/routines', (req, res) => {
    res.json(workspace.routines.list(owner(req)));
  });
  router.post('/routines', (req, res) => {
    exact(req.body, ROUTINE_FIELDS);
    res.status(201).json({ routine: workspace.routines.create(owner(req), req.body as any) });
  });
  router.patch('/routines/:id', (req, res) => {
    exact(req.body, ROUTINE_FIELDS);
    const routine = workspace.routines.update(owner(req), string(req.params.id, 'routine ID', 160), req.body);
    res.json({ routine });
  });
  router.delete('/routines/:id', (req, res) => {
    const deleted = workspace.routines.delete(owner(req), string(req.params.id, 'routine ID', 160));
    if (!deleted) throw new TurnError(404, 'Routine not found.');
    res.json({ ok: true });
  });
  router.post('/routines/:id/run', (req, res) => {
    exact(req.body ?? {}, ['requestId']);
    const requestId =
      req.body?.requestId !== undefined
        ? string(req.body.requestId, 'request ID', 160)
        : `routine-manual-${Date.now()}`;
    const job = workspace.routines.runNow(owner(req), string(req.params.id, 'routine ID', 160), requestId);
    res.status(202).json({ job });
  });
  router.get('/briefings', (req, res) => {
    const data = workspace.routines.list(owner(req));
    res.json({ briefings: data.briefings, unreadCount: data.unreadCount });
  });
  router.post('/briefings/:id/read', (req, res) => {
    const briefing = workspace.routines.markBriefingRead(owner(req), string(req.params.id, 'briefing ID', 160));
    res.json({ briefing });
  });
  router.delete('/briefings/:id', (req, res) => {
    const deleted = workspace.routines.deleteBriefing(owner(req), string(req.params.id, 'briefing ID', 160));
    if (!deleted) throw new TurnError(404, 'Briefing not found.');
    res.json({ ok: true });
  });
  router.get('/push/config', (req, res) => {
    res.json(requireWebPush().getConfig(owner(req)));
  });
  router.post('/push/subscribe', async (req, res) => {
    const webPush = requireWebPush();
    exact(req.body, ['endpoint', 'keys', 'label']);
    if (!isRecord(req.body.keys)) throw new TurnError(400, 'Provide Web Push subscription keys.');
    try {
      const subscription = await webPush.subscribe(owner(req), {
        endpoint: req.body.endpoint,
        keys: { p256dh: req.body.keys.p256dh, auth: req.body.keys.auth },
        label: req.body.label,
      });
      res.status(201).json({ subscription });
    } catch (error) {
      throw new TurnError(400, error instanceof Error ? error.message : 'Invalid push subscription.');
    }
  });
  router.delete('/push/subscriptions/:id', (req, res) => {
    const deleted = requireWebPush().unsubscribe(owner(req), string(req.params.id, 'subscription ID', 160));
    if (!deleted) throw new TurnError(404, 'Notification device not found.');
    res.json({ ok: true });
  });
  router.put('/push/preferences', (req, res) => {
    const webPush = requireWebPush();
    exact(req.body, [
      'pushEnabled',
      'notifyRoutineBriefing',
      'notifyWatchAlert',
      'notifyJobNeedsYou',
      'notifyAppReady',
    ]);
    for (const key of Object.keys(req.body)) {
      if (typeof req.body[key] !== 'boolean') throw new TurnError(400, `${key} must be a boolean.`);
    }
    const preferences = webPush.updatePreferences(owner(req), req.body);
    res.json({ preferences });
  });
  router.post('/push/test', async (req, res) => {
    const result = await requireWebPush().notifyOwner(owner(req), 'test', {
      title: 'Briand notifications are on',
      body: 'You’ll get a nudge here when a routine finishes or a request needs you.',
      url: '/?view=activity&tab=briefings',
      tag: 'briand-test',
    });
    res.json(result);
  });
  router.use((error: unknown, _req: Request, _res: unknown, next: (error?: unknown) => void) => {
    if (error instanceof JobWaitError)
      return next(
        Object.assign(
          new TurnError(
            error.status === 'waiting_permission' ? 403 : error.status === 'waiting_configuration' ? 503 : 409,
            error.message,
          ),
          { code: error.code },
        ),
      );
    if (error instanceof JobExecutionError) {
      const status =
        error.status ??
        (isMeteringErrorCode(error.code) || error.code === 'LLM_CREDITS_REQUIRED' ? 402 : error.retryable ? 503 : 422);
      return next(Object.assign(new TurnError(status, error.message), { code: error.code }));
    }
    if (error instanceof BackgroundJobError) {
      return next(Object.assign(new TurnError(error.status, error.message), { code: error.code }));
    }
    if (error instanceof ExternalMediaProxyError) {
      const status = error.status >= 400 && error.status < 600 ? error.status : 503;
      return next(Object.assign(new TurnError(status, error.message), { code: error.code }));
    }
    if (error instanceof MicroAppBuildError) {
      return next(Object.assign(new TurnError(error.status, error.message), { code: error.code }));
    }
    if (error instanceof WorkerSandboxSecurityError) {
      const status =
        error.code === 'SANDBOX_TIMEOUT' ? 504 : error.status >= 400 && error.status < 600 ? error.status : 503;
      return next(
        Object.assign(new TurnError(status, 'App preview sandbox could not complete this request.'), {
          code: error.code,
        }),
      );
    }
    next(error);
  });
  return router;
}
