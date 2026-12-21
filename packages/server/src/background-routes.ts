import { Router, type Request } from 'express';
import { BACKGROUND_JOB_KINDS, type BackgroundJobKind } from '@briand/shared/background-jobs';
import { moduleDirectory, moduleFingerprintSource } from '@briand/shared/module-directory';
import { isRecord, protocolPaths } from '@briand/shared/record-schema';
import { createHash } from 'node:crypto';
import type { BackgroundWorkspace, ReviewDecision } from './background-workspace.js';
import type { ChangeFeed } from './change-feed.js';
import type { InferenceAuth } from './inference-auth.js';
import { TurnError } from './inference-turns.js';
import { JobExecutionError, JobWaitError } from './background-job-runner.js';
import { sourceArchiveZip } from './zip-archive.js';
import { detectCredentialLeak } from '@briand/shared/memory';
import { connectorLineageGeneration } from '@briand/shared/capability-contract';
import { MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';
import { issueFileSelectionHandle } from './mcp/file-selection.js';
import type { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import type { WebPushService } from './web-push.js';
import { ROUTINE_CADENCES, ROUTINE_KINDS } from '@briand/shared/routines';

const string = (value: unknown, label: string, max = 240): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TurnError(400, `Invalid ${label}.`);
  return value.trim();
};
function exact(body: unknown, fields: string[]): asserts body is Record<string, any> {
  if (!isRecord(body) || Object.keys(body).some(key => !fields.includes(key)))
    throw new TurnError(400, 'Unsupported request fields.');
}
export function createBackgroundRouter(options: {
  auth: InferenceAuth;
  workspace: BackgroundWorkspace;
  changes?: ChangeFeed;
  oauthIssuer?: OAuthIssuer;
  webPush?: WebPushService;
}): Router {
  const router = Router();
  const { workspace } = options;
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
  // One long-lived stream per tab announcing which topics changed (see ChangeFeed).
  router.get('/stream', (req, res) => {
    const id = owner(req);
    const stillAuthorized = async () => (await options.auth.requireManagement(req)) === id;
    if (!options.changes?.open(id, res, stillAuthorized))
      throw new TurnError(503, 'Live updates are unavailable. Reload to retry.');
  });
  router.get('/jobs/:id', (req, res) =>
    res.json({ job: workspace.coordinator.jobs.get(owner(req), string(req.params.id, 'job ID')) }),
  );
  router.post('/jobs', (req, res) => {
    exact(req.body, ['kind', 'input', 'requestId']);
    const kind = string(req.body.kind, 'job kind') as BackgroundJobKind;
    if (!BACKGROUND_JOB_KINDS.includes(kind)) throw new TurnError(400, 'Unsupported background job.');
    if (['conversation.sync', 'memory.propose', 'module.access', 'records.read'].includes(kind))
      throw new TurnError(400, 'This job is submitted through its authenticated connector.');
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
  router.post('/jobs/:id/cancel', (req, res) =>
    res.json({ job: workspace.coordinator.jobRunner.cancel(owner(req), string(req.params.id, 'job ID')) }),
  );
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
  router.post('/jobs/:id/steer', async (req, res) => {
    exact(req.body, ['text']);
    const text = string(req.body.text, 'steering note', 1500);
    try {
      res.status(202).json(await workspace.steerJob(owner(req), string(req.params.id, 'job ID'), text));
    } catch (error) {
      const code = (error as { code?: string }).code;
      const status = (error as { status?: number }).status;
      if (status && code)
        throw Object.assign(new TurnError(status, error instanceof Error ? error.message : 'Steering rejected.'), {
          code,
        });
      throw error;
    }
  });
  router.post('/jobs/:id/plan', async (req, res) => {
    exact(req.body, ['action', 'steps', 'userNote']);
    const action = req.body.action === 'approve' ? 'approve' : req.body.action === 'skip' ? 'skip' : undefined;
    if (!action) throw new TurnError(400, 'Choose "approve" or "skip".');
    if (req.body.steps !== undefined && (!Array.isArray(req.body.steps) || req.body.steps.length > 8)) {
      throw new TurnError(400, 'Provide at most 8 plan steps.');
    }
    if (req.body.userNote !== undefined && (typeof req.body.userNote !== 'string' || req.body.userNote.length > 800)) {
      throw new TurnError(400, 'Plan note must be 800 characters or fewer.');
    }
    try {
      const job = await workspace.decideTurnPlan(owner(req), string(req.params.id, 'job ID'), {
        action,
        ...(req.body.steps !== undefined ? { steps: req.body.steps } : {}),
        ...(req.body.userNote !== undefined ? { userNote: req.body.userNote } : {}),
      });
      res.status(202).json({ job });
    } catch (error) {
      const code = (error as { code?: string }).code;
      const status = (error as { status?: number }).status;
      if (status && code)
        throw Object.assign(new TurnError(status, error instanceof Error ? error.message : 'Plan decision rejected.'), {
          code,
        });
      throw error;
    }
  });
  router.get('/jobs/:id/module-proposal', (req, res) => {
    res.json(workspace.getModuleProposal(owner(req), string(req.params.id, 'job ID')));
  });
  router.post('/jobs/:id/module-proposal/decide', async (req, res) => {
    exact(req.body, [
      'proposalId',
      'revision',
      'proposalHash',
      'contractHash',
      'action',
      'draft',
      'existingModuleUri',
      'importedBundleHash',
      'requestAccess',
    ]);
    const action = req.body.action;
    if (
      !['reserve_import', 'approve_imported', 'bump_version', 'edit', 'use_existing', 'cancel'].includes(String(action))
    ) {
      throw new TurnError(400, 'Choose a valid collection proposal decision.');
    }
    if (!Number.isInteger(req.body.revision) || req.body.revision < 1 || req.body.revision > 100) {
      throw new TurnError(400, 'Invalid proposal revision.');
    }
    const proposalId = string(req.body.proposalId, 'proposal ID', 120);
    const proposalHash = string(req.body.proposalHash, 'proposal hash', 128);
    const contractHash = string(req.body.contractHash, 'contract hash', 128);
    if (!/^[a-f0-9]{64}$/.test(proposalHash) || !/^[a-f0-9]{64}$/.test(contractHash)) {
      throw new TurnError(400, 'Invalid proposal fingerprint.');
    }
    if (
      req.body.existingModuleUri !== undefined &&
      (typeof req.body.existingModuleUri !== 'string' || req.body.existingModuleUri.length > 2048)
    ) {
      throw new TurnError(400, 'Invalid existing collection URI.');
    }
    if (
      req.body.importedBundleHash !== undefined &&
      (typeof req.body.importedBundleHash !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.importedBundleHash))
    ) {
      throw new TurnError(400, 'Invalid imported bundle hash.');
    }
    if (req.body.draft !== undefined) {
      if (!isRecord(req.body.draft) || Buffer.byteLength(JSON.stringify(req.body.draft), 'utf8') > 131_072) {
        throw new TurnError(400, 'Collection draft must be a bounded JSON object.');
      }
    }
    if (req.body.requestAccess !== undefined && typeof req.body.requestAccess !== 'boolean') {
      throw new TurnError(400, 'requestAccess must be a boolean.');
    }
    const job = await workspace.decideModuleProposal(owner(req), string(req.params.id, 'job ID'), {
      proposalId,
      revision: req.body.revision,
      proposalHash,
      contractHash,
      action,
      ...(req.body.draft !== undefined ? { draft: req.body.draft } : {}),
      ...(req.body.existingModuleUri !== undefined ? { existingModuleUri: req.body.existingModuleUri } : {}),
      ...(req.body.importedBundleHash !== undefined ? { importedBundleHash: req.body.importedBundleHash } : {}),
      ...(req.body.requestAccess !== undefined ? { requestAccess: req.body.requestAccess } : {}),
    });
    res.status(200).json({ job });
  });
  router.post('/directory/notify', (req, res) => {
    workspace.notifyDirectoryChanged(owner(req));
    res.json({ ok: true });
  });
  router.post('/session', async (req, res) => {
    exact(req.body, ['grantGeneration', 'allowedProtocols', 'envelope']);
    const id = owner(req);
    const result = await workspace.registerSession(id, req.body as any);
    options.changes?.notify(id, 'reviews');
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
      res.json({ ...status, moduleAuthoring: workspace.moduleAuthoringMode });
    } catch (error) {
      // A valid Briand login can have no worker copy yet. New clients represent
      // that setup state explicitly; preserve the older client's 401 contract.
      if (
        req.query.state === '1' &&
        ['NO_DELEGATED_SESSION', 'REVOKED', 'BACKGROUND_PERMISSION_REQUIRED'].includes(
          (error as { code?: string }).code ?? '',
        )
      ) {
        res.json({ ready: false, modules: [], moduleAuthoring: workspace.moduleAuthoringMode });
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
  router.get('/records', async (req, res) => {
    const module = string(req.query.module, 'module URI', 2048),
      path = string(req.query.path, 'record path', 256);
    const parentContextId =
      req.query.parentContextId === undefined ? undefined : string(req.query.parentContextId, 'parent context', 600);
    res.json(await workspace.data(owner(req), { operation: 'query', module, path, parentContextId, limit: 100 }));
  });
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
  // One request's records are decided together; the single-review form is kept for older tabs.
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
  router.post('/reviews/:id', async (req, res) => {
    exact(req.body, ['verdict', 'data', 'requestId', 'recordId', 'parentContextId', 'fileLinks']);
    const { requestId, ...decision } = req.body;
    const [review] = await workspace.decideReviews(
      owner(req),
      [reviewDecision({ ...decision, reviewId: req.params.id })],
      string(requestId, 'request ID', 160),
    );
    res.json({ review });
  });
  router.get('/apps', async (req, res) => res.json(await workspace.apps(owner(req))));
  router.delete('/apps/:id', async (req, res) => {
    res.json(await workspace.deleteApp(owner(req), string(req.params.id, 'app ID')));
  });
  router.get('/apps/:id/versions', async (req, res) => {
    const versions = await workspace.microapps.versions(owner(req), string(req.params.id, 'app ID'));
    res.json({ versions: versions.map(({ sourceArchive: _archive, source: _source, ...version }) => version) });
  });
  router.get('/apps/:id/versions/:version/artifact', async (req, res) => {
    const artifact = await workspace.microapps.artifact(
      owner(req),
      string(req.params.id, 'app ID'),
      string(req.params.version, 'version ID'),
    );
    const { sourceArchive: _source, ...response } = artifact;
    if (req.query.preview === '1') {
      // In-app previews render builder-captured screenshots and only need manifest.json
      // for external-service disclosure.
      res.json({ ...response, files: response.files.filter(file => file.path === 'manifest.json') });
    } else res.json(response);
  });
  router.get('/apps/:id/versions/:version/source.zip', async (req, res) => {
    const versions = await workspace.microapps.versions(owner(req), string(req.params.id, 'app ID'));
    const version = versions.find(version => version.versionId === req.params.version);
    if (!version) throw new TurnError(404, 'App version not found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${version.appId}-${version.versionId}.zip"`);
    res.send(sourceArchiveZip(version.sourceArchive));
  });
  router.post('/files/selection', async (req, res) => {
    exact(req.body, ['connectorId', 'kind', 'recordId', 'ttlSeconds']);
    const ownerDid = owner(req);
    const kind = req.body.kind === 'attachment' ? 'attachment' : req.body.kind === 'file' ? 'file' : undefined;
    if (!kind) throw new TurnError(400, 'Choose kind "file" or "attachment".');
    const recordId = string(req.body.recordId, 'record ID', 256);
    const connectorId = string(req.body.connectorId, 'connector ID', 200);
    const ttlSeconds = req.body.ttlSeconds === undefined ? 900 : Number(req.body.ttlSeconds);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86_400) {
      throw new TurnError(400, 'Choose ttlSeconds between 30 and 86400.');
    }
    const connector = options.oauthIssuer?.connectController.getConnectorById(connectorId);
    if (!connector || connector.ownerDid !== ownerDid || connector.revokedAt) {
      throw new TurnError(404, 'Active connected tool not found.');
    }
    let name: string | undefined;
    let mediaType: string | undefined;
    let byteLength: number | undefined;
    let sha256: string | undefined;
    if (kind === 'file') {
      const read = await workspace.data(ownerDid, {
        operation: 'read-file',
        recordId,
        maxBytes: MAX_BACKGROUND_FILE_BYTES,
      });
      if (!read.file) throw new TurnError(404, 'File not found.');
      if (read.file.byteLength <= 0 || read.file.byteLength > MAX_BACKGROUND_FILE_BYTES) {
        throw new TurnError(422, 'File exceeds the 16 MiB limit.');
      }
      name = read.file.name;
      mediaType = read.file.mediaType;
      byteLength = read.file.byteLength;
      sha256 = read.file.sha256;
    } else {
      const read = await workspace.data(ownerDid, { operation: 'attachment', recordId });
      if (!read.attachment?.data) throw new TurnError(404, 'Attachment not found.');
      const buf = Buffer.from(read.attachment.data, 'base64');
      if (buf.byteLength <= 0 || buf.byteLength > MAX_BACKGROUND_FILE_BYTES) {
        throw new TurnError(422, 'Attachment exceeds the 16 MiB limit.');
      }
      name = read.attachment.filename;
      mediaType = read.attachment.mimeType;
      byteLength = buf.byteLength;
      sha256 = createHash('sha256').update(buf).digest('hex');
    }
    const secret = options.oauthIssuer
      ? options.oauthIssuer.deriveSecret(`briand-mcp-version-v1:${ownerDid}`)
      : createHash('sha256').update(`briand-mcp-version-v1:${ownerDid}`).digest('hex');
    const issued = issueFileSelectionHandle(
      secret,
      { ownerDid, actorId: connector.spiffeId, grantGeneration: connectorLineageGeneration(connector) },
      { kind, targetRecordId: recordId, name, mediaType, byteLength, sha256, ttlMs: ttlSeconds * 1000 },
    );
    res.json({
      selectionRef: issued.handle,
      expiresAt: issued.expiresAt,
      kind,
      recordId,
      ...(name ? { name } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
      ...(sha256 ? { sha256 } : {}),
    });
  });
  router.post('/apps/:id/refresh-schedule', async (req, res) => {
    exact(req.body, ['intervalMinutes', 'enabled']);
    const appId = string(req.params.id, 'app ID');
    const app = (await workspace.apps(owner(req))).apps.find(app => app.appId === appId);
    if (!app) throw new TurnError(404, 'App not found.');
    if (!app.manifest.dataSources.length) {
      throw new TurnError(
        400,
        'This app reads current wallet records directly and has no cached public sources to refresh.',
      );
    }
    if (
      !Number.isInteger(req.body.intervalMinutes) ||
      req.body.intervalMinutes < 5 ||
      req.body.intervalMinutes > 10080 ||
      typeof req.body.enabled !== 'boolean'
    )
      throw new TurnError(400, 'Choose a refresh interval between five minutes and one week.');
    const schedule = workspace.coordinator.jobs.upsertSchedule({
      ownerDid: owner(req),
      id: workspace.appRefreshScheduleId(owner(req), appId),
      kind: 'apps.refresh',
      title: `Refresh ${app.name}`,
      input: { appId },
      intervalMs: req.body.intervalMinutes * 60_000,
      enabled: req.body.enabled,
    });
    res.json({ schedule });
  });
  router.get('/apps/:id/refresh-schedule', async (req, res) => {
    const appId = string(req.params.id, 'app ID');
    res.json({ schedule: workspace.appRefreshSchedule(owner(req), appId) });
  });
  router.post('/suggestions/:id/dismiss', async (req, res) => {
    exact(req.body, ['requestId']);
    await workspace.dismissSuggestion(
      owner(req),
      string(req.params.id, 'suggestion ID'),
      string(req.body.requestId, 'request ID', 160),
    );
    res.json({ ok: true });
  });
  router.get('/schedules', (req, res) => res.json({ schedules: workspace.coordinator.jobs.listSchedules(owner(req)) }));
  router.delete('/schedules/:id', (req, res) => {
    workspace.coordinator.jobs.deleteSchedule(owner(req), string(req.params.id, 'schedule ID'));
    res.json({ ok: true });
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
    exact(req.body, [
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
    ]);
    const kind =
      typeof req.body.kind === 'string' && (ROUTINE_KINDS as readonly string[]).includes(req.body.kind)
        ? req.body.kind
        : undefined;
    if (!kind) throw new TurnError(400, 'Choose "briefing" or "watch".');
    const cadence =
      typeof req.body.cadence === 'string' && (ROUTINE_CADENCES as readonly string[]).includes(req.body.cadence)
        ? req.body.cadence
        : undefined;
    if (!cadence) throw new TurnError(400, 'Choose a valid cadence.');
    const routine = workspace.routines.create(owner(req), {
      name: string(req.body.name, 'routine name', 80),
      kind: kind as 'briefing' | 'watch',
      prompt: string(req.body.prompt, 'routine instructions', 2_000),
      cadence: cadence as 'hourly' | 'every_6h' | 'daily' | 'weekdays' | 'weekly',
      ...(req.body.hourLocal !== undefined ? { hourLocal: req.body.hourLocal } : {}),
      ...(req.body.timeZone !== undefined ? { timeZone: req.body.timeZone } : {}),
      ...(req.body.modules !== undefined ? { modules: req.body.modules } : {}),
      ...(req.body.allowWebSearch !== undefined ? { allowWebSearch: Boolean(req.body.allowWebSearch) } : {}),
      ...(req.body.stageReviews !== undefined ? { stageReviews: Boolean(req.body.stageReviews) } : {}),
      ...(req.body.notifyPush !== undefined ? { notifyPush: Boolean(req.body.notifyPush) } : {}),
      ...(req.body.enabled !== undefined ? { enabled: Boolean(req.body.enabled) } : {}),
    });
    res.status(201).json({ routine });
  });
  router.patch('/routines/:id', (req, res) => {
    exact(req.body, [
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
    ]);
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
    if (!options.webPush) throw new TurnError(503, 'Push notifications are unavailable.');
    res.json(options.webPush.getConfig(owner(req)));
  });
  router.post('/push/subscribe', async (req, res) => {
    if (!options.webPush) throw new TurnError(503, 'Push notifications are unavailable.');
    exact(req.body, ['endpoint', 'keys', 'label']);
    if (!isRecord(req.body.keys)) throw new TurnError(400, 'Provide Web Push subscription keys.');
    try {
      const subscription = await options.webPush.subscribe(owner(req), {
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
    if (!options.webPush) throw new TurnError(503, 'Push notifications are unavailable.');
    const deleted = options.webPush.unsubscribe(owner(req), string(req.params.id, 'subscription ID', 160));
    if (!deleted) throw new TurnError(404, 'Notification device not found.');
    res.json({ ok: true });
  });
  router.put('/push/preferences', (req, res) => {
    if (!options.webPush) throw new TurnError(503, 'Push notifications are unavailable.');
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
    const preferences = options.webPush.updatePreferences(owner(req), req.body);
    res.json({ preferences });
  });
  router.post('/push/test', async (req, res) => {
    if (!options.webPush) throw new TurnError(503, 'Push notifications are unavailable.');
    const result = await options.webPush.notifyOwner(owner(req), 'test', {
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
    if (error instanceof JobExecutionError)
      return next(Object.assign(new TurnError(error.retryable ? 503 : 422, error.message), { code: error.code }));
    next(error);
  });
  return router;
}
