import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { FILES_PROTOCOL_URI, isSafeInlineImageMime, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { issueFileSelectionHandle } from './mcp/file-selection.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;
const FILES_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'files')!;

const until = async (check: () => boolean, explain: () => string, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting: ${explain()}`);
};

test('Plan 17: opaque file selection links approved attachment/file without raw bytes in MCP args, checkpoints promotion, and rejects wrong-account/expired handles', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'p17-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'p17-jobs.sqlite'),
    secret: 'p17-ledger-secret-32-bytes-long-abc',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'p17-issuer-secret-at-least-32-bytes-long' });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'p17-client',
    displayName: 'Files Client',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
  });
  const versionSecret = issuer.deriveSecret(`briand-mcp-version-v1:${owner}`);
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants });
  let clockMs = Date.now();
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: new InMemoryMcpStore(),
    siteOrigin: 'https://briand.example',
    versionSecret,
    now: () => clockMs,
  });

  try {
    workspace.start();
    await f.approveModule(BILLS_BUNDLE, 'write');
    await f.approveModule(FILES_BUNDLE, 'write');
    grants.approveConnectorModules(
      owner,
      entry.spiffeId,
      entry.grantGeneration,
      [BILLS_URI, FILES_PROTOCOL_URI],
      'write',
    );

    // Verify safe inline image vs download-only MIME classification
    assert.equal(isSafeInlineImageMime('image/png'), true);
    assert.equal(isSafeInlineImageMime('image/jpeg'), true);
    assert.equal(isSafeInlineImageMime('image/svg+xml'), false);
    assert.equal(isSafeInlineImageMime('application/pdf'), false);

    // 1. Raw binary fields in MCP arguments are strictly rejected
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p17-raw-bytes-reject',
          sourceText: 'Save electric bill with receipt.',
          items: [{ protocol: BILLS_URI, path: 'bill', data: { name: 'Electric', base64: 'AAAA' } }],
        }),
      (err: unknown) => (err as { code?: string }).code === 'RAW_FILE_BYTES_FORBIDDEN',
    );

    const settleCapture = async (jobId: string) => {
      await until(
        () => {
          const s = ledger.get(owner, jobId).status;
          return s === 'succeeded' || s === 'waiting_review' || s === 'failed';
        },
        () => JSON.stringify(ledger.get(owner, jobId)),
      );
      if (ledger.get(owner, jobId).status === 'waiting_review') {
        const revs = (await workspace.capture.reviews(owner)).filter(r => r.jobId === jobId && r.status === 'pending');
        await workspace.decideReviews(
          owner,
          revs.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const })),
          `approve-${jobId}`,
        );
        await until(
          () => ledger.get(owner, jobId).status === 'succeeded',
          () => JSON.stringify(ledger.get(owner, jobId)),
        );
      }
      assert.equal(ledger.get(owner, jobId).status, 'succeeded');
    };

    // 2. Saving fields alone retains NO new Files record
    const plainBill = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p17-plain-bill',
      sourceText: 'Add a bill for Water Utility due on 2026-12-28.',
      items: [
        {
          protocol: BILLS_URI,
          path: 'bill',
          data: {
            payee: 'Water Utility',
            state: 'due',
            amount: { amount: '45.00', currency: 'USD' },
            dueOn: '2026-12-28',
          },
        },
      ],
    })) as { jobId: string };
    await settleCapture(plainBill.jobId);
    const filesAfterPlain = await dwn.execute({ operation: 'query', module: FILES_PROTOCOL_URI, path: 'file' });
    assert.equal(filesAfterPlain.records?.length ?? 0, 0, 'saving fields alone retains no new original file');

    // 3. Seed an owner attachment in DWN and verify attachment -> Files promotion with valid RecordReference
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const pngSha = createHash('sha256').update(pngBytes).digest('hex');
    const writtenAtt = await dwn.execute({
      operation: 'write-attachment',
      operationId: 'att-receipt-1',
      filename: 'electric-receipt.png',
      mimeType: 'image/png',
      data: pngBytes.toString('base64'),
    });
    assert.ok(writtenAtt.recordId);

    // Wrong-account handle is rejected
    const wrongAccountHandle = issueFileSelectionHandle(
      versionSecret,
      { ownerDid: 'did:jwk:other-owner', actorId: entry.spiffeId, grantGeneration: entry.grantGeneration },
      {
        kind: 'attachment',
        targetRecordId: writtenAtt.recordId,
        name: 'electric-receipt.png',
        mediaType: 'image/png',
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        nowMs: clockMs,
      },
    );
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p17-wrong-account',
          sourceText: 'Save electric bill with receipt.',
          items: [
            {
              protocol: BILLS_URI,
              path: 'bill',
              data: {
                payee: 'Electric Bill',
                state: 'due',
                amount: { amount: '92.00', currency: 'USD' },
                dueOn: '2026-12-30',
              },
              fileLinks: [{ field: 'document', selectionRef: wrongAccountHandle.handle }],
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_FILE_SELECTION',
    );

    // Expired handle is rejected
    const expiredHandle = issueFileSelectionHandle(
      versionSecret,
      { ownerDid: owner, actorId: entry.spiffeId, grantGeneration: entry.grantGeneration },
      {
        kind: 'attachment',
        targetRecordId: writtenAtt.recordId,
        name: 'electric-receipt.png',
        mediaType: 'image/png',
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        ttlMs: 10_000,
        nowMs: clockMs - 60_000,
      },
    );
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p17-expired',
          sourceText: 'Save electric bill with receipt.',
          items: [
            {
              protocol: BILLS_URI,
              path: 'bill',
              data: {
                payee: 'Electric Bill',
                state: 'due',
                amount: { amount: '92.00', currency: 'USD' },
                dueOn: '2026-12-30',
              },
              fileLinks: [{ field: 'document', selectionRef: expiredHandle.handle }],
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'EXPIRED_FILE_SELECTION',
    );

    // Non-RecordReference field (e.g. `payee`) is rejected
    const validAttHandle = issueFileSelectionHandle(
      versionSecret,
      { ownerDid: owner, actorId: entry.spiffeId, grantGeneration: entry.grantGeneration },
      {
        kind: 'attachment',
        targetRecordId: writtenAtt.recordId,
        name: 'electric-receipt.png',
        mediaType: 'image/png',
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        nowMs: clockMs,
      },
    );
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p17-bad-field',
          sourceText: 'Save electric bill.',
          items: [
            {
              protocol: BILLS_URI,
              path: 'bill',
              data: {
                payee: 'Electric Bill',
                state: 'due',
                amount: { amount: '92.00', currency: 'USD' },
                dueOn: '2026-12-30',
              },
              fileLinks: [{ field: 'payee', selectionRef: validAttHandle.handle }],
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_FILE_LINK_FIELD',
    );

    // Find a RecordReference file field on Bills or check schemaAllowsFileReference
    const billSchema = Object.values(BILLS_BUNDLE.schemas)[0];
    const refField = Object.keys((billSchema as { properties?: Record<string, unknown> }).properties ?? {}).find(
      k => schemaAllowsFileReference(billSchema, k).allowed,
    );
    assert.ok(refField, 'Bills schema has an approved RecordReference field');

    // Valid promotion succeeds: promotes attachment -> files/v1 once, verifies via read-file, and links valid RecordReference!
    const promotedJob = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p17-promote-1',
      sourceText: 'Add a bill for Electric Utility for $92 due 2026-12-30 and attach receipt.',
      items: [
        {
          protocol: BILLS_URI,
          path: 'bill',
          data: {
            payee: 'Electric Utility',
            state: 'due',
            amount: { amount: '92.00', currency: 'USD' },
            dueOn: '2026-12-30',
          },
          fileLinks: [{ field: refField, selectionRef: validAttHandle.handle }],
        },
      ],
    })) as { jobId: string };
    // Confirm job payload contains ZERO raw file bytes
    const sealedInput = JSON.stringify(ledger.input(owner, promotedJob.jobId));
    assert.equal(
      sealedInput.includes(pngBytes.toString('base64')),
      false,
      'job payload keeps binary bytes out of /accounting',
    );

    await settleCapture(promotedJob.jobId);
    const filesAfterPromote = await dwn.execute({ operation: 'query', module: FILES_PROTOCOL_URI, path: 'file' });
    assert.equal(filesAfterPromote.records?.length, 1, 'confirmed promotion produces exactly one portable file');
    const fileRec = filesAfterPromote.records![0];
    const readBack = await dwn.execute({ operation: 'read-file', recordId: fileRec.id });
    assert.equal(readBack.file?.sha256, pngSha, 'verified encrypted file content matches original SHA-256');

    // Verify linked bill record carries canonical RecordReference
    const savedStatus = (await mcp.callTool('job_status', { jobId: promotedJob.jobId })) as {
      records: Array<{ recordId: string }>;
    };
    const savedBill = (
      await dwn.execute({
        operation: 'query',
        module: BILLS_URI,
        path: 'bill',
        recordId: savedStatus.records[0].recordId,
      })
    ).records![0];
    const linkVal = savedBill.data[refField];
    const linkedObj = (Array.isArray(linkVal) ? linkVal[0] : linkVal) as Record<string, unknown>;
    assert.equal(linkedObj.recordId, fileRec.id);
    assert.equal(linkedObj.moduleUri, FILES_PROTOCOL_URI);
    assert.equal(linkedObj.modulePath, 'file');

    // Reusing an existing Files record directly (kind: 'file') produces ZERO duplicate files!
    const existingFileHandle = issueFileSelectionHandle(
      versionSecret,
      { ownerDid: owner, actorId: entry.spiffeId, grantGeneration: entry.grantGeneration },
      {
        kind: 'file',
        targetRecordId: fileRec.id,
        name: 'electric-receipt.png',
        mediaType: 'image/png',
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        nowMs: clockMs,
      },
    );
    const reuseJob = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'p17-reuse-file',
      sourceText: 'Add a bill for Gas Utility for $60 due 2026-12-31 with existing receipt file.',
      items: [
        {
          protocol: BILLS_URI,
          path: 'bill',
          data: {
            payee: 'Gas Utility',
            state: 'due',
            amount: { amount: '60.00', currency: 'USD' },
            dueOn: '2026-12-31',
          },
          fileLinks: [{ field: refField, selectionRef: existingFileHandle.handle }],
        },
      ],
    })) as { jobId: string };
    await settleCapture(reuseJob.jobId);
    const filesAfterReuse = await dwn.execute({ operation: 'query', module: FILES_PROTOCOL_URI, path: 'file' });
    assert.equal(filesAfterReuse.records?.length, 1, 'reusing existing file creates no duplicate');
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Plan 18 & Plan 20: single-query app_list (zero N+1), additive/breaking/unknown schemaUpdates, stale expectedPublishedVersion guard, and refresh status/schedules', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'p18-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  let appVersionQueries = 0;
  let failVersionQuery = false;
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'p18-jobs.sqlite'),
    secret: 'p18-ledger-secret-32-bytes-long-abc',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => {
      if (req.operation === 'query' && req.module === APPS_PROTOCOL_URI && req.path === 'appVersion') {
        appVersionQueries += 1;
        if (failVersionQuery) throw new Error('Simulated DWN timeout on appVersion');
      }
      return dwn.execute(req, options?.assertActive);
    },
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'p18-issuer-secret-at-least-32-bytes-long' });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'p18-client',
    displayName: 'Apps Client',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['apps:manage', 'apps:publish', 'module:read'],
  });
  const workspace = new BackgroundWorkspace(coordinator, {
    connectorAccess: grants,
    publisher: {
      configured: true,
      publish: async (_owner, artifact) => ({
        url: `https://maple-brook.on.briand.app`,
        deploymentId: `dep-${artifact.versionId.slice(0, 8)}`,
        publishedAt: new Date().toISOString(),
        generation: 1,
      }),
    },
  });
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: new InMemoryMcpStore(),
    siteOrigin: 'https://briand.example',
  });

  try {
    workspace.start();

    // Seed an imported private module that we will upgrade additively, then breakingly
    const baseCustomUri = 'https://private.enbox.id/modules/custom-tracker/v1';
    const baseCustomSchemaUri = 'https://private.enbox.id/schemas/custom-tracker-item/v1';
    const baseBundle = {
      id: 'custom-tracker',
      label: 'Custom Tracker',
      description: 'Personal tracker',
      source: 'imported' as const,
      definition: {
        module: baseCustomUri,
        published: false,
        types: { item: { schema: baseCustomSchemaUri, dataFormats: ['application/json'], encryptionRequired: true } },
        structure: { item: {} },
      },
      schemas: {
        [baseCustomSchemaUri]: {
          type: 'object',
          properties: { title: { type: 'string' }, count: { type: 'number' } },
          required: ['title'],
        },
      },
    };
    // Upgraded additive version adds optional `notes` field
    const additiveBundle = {
      ...baseBundle,
      schemas: {
        [baseCustomSchemaUri]: {
          type: 'object',
          properties: { title: { type: 'string' }, count: { type: 'number' }, notes: { type: 'string' } },
          required: ['title'],
        },
      },
    };
    await workspace.capture.upsertModule(
      owner,
      DATA_PROTOCOL_URI,
      'catalog',
      'custom-tracker',
      {
        key: 'custom-tracker',
        value: additiveBundle,
        updatedAt: new Date().toISOString(),
      },
      'seed-custom-additive',
    );

    // Seed 3 apps:
    // 1. app-alpha (owned by connector, wallet-only, additive schema update + 2 versions)
    // 2. app-beta (owned by connector, has cached public source + 5-min refresh schedule + breaking schema update)
    // 3. app-gamma (owned by connector, missing live module -> unknown schema update)
    // 4. app-other (created by different actor -> must be hidden from this connector!)
    const v1 = `v-${'a'.repeat(40)}`;
    const v2 = `v-${'b'.repeat(40)}`;
    const appAlpha: PersonalApp = {
      schemaVersion: 1,
      appId: 'app-alpha-123456',
      name: 'Alpha Tracker',
      description: 'Wallet-only tracker',
      status: 'published',
      currentVersion: v2,
      publishedVersion: v1,
      publishedUrl: 'https://alpha-demo.on.briand.app',
      verification: {
        status: 'verified',
        structuralPassed: true,
        requiredViews: [
          { id: 'desktop', completed: true },
          { id: 'mobile', completed: true },
        ],
        requestedCheckIds: ['boot'],
        executedCheckIds: ['boot'],
        passedCheckIds: ['boot'],
        failedChecks: [],
        timedOut: false,
      },
      manifest: {
        schemaVersion: 1,
        appId: 'app-alpha-123456',
        name: 'Alpha Tracker',
        description: 'Wallet-only tracker',
        runtimeVersion: 1,
        bindings: [
          {
            module: baseCustomUri,
            fingerprint: createHash('sha256')
              .update(moduleFingerprintSource(baseBundle as any))
              .digest('hex'),
            paths: ['item'],
            permissions: ['read'],
            schemaSnapshot: { definition: baseBundle.definition as any, schemas: baseBundle.schemas as any },
          },
        ],
        dataSources: [],
      },
      createdAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
      createdByActor: entry.spiffeId,
      createdByGeneration: entry.grantGeneration,
    };

    const breakingPrevSchema = {
      ...baseBundle.schemas[baseCustomSchemaUri],
      properties: { title: { type: 'string' }, count: { type: 'string' } }, // changed string -> number in additiveBundle = breaking!
    };
    const appBeta: PersonalApp = {
      schemaVersion: 1,
      appId: 'app-beta-1234567',
      name: 'Beta Quotes',
      description: 'Cached public data app',
      status: 'preview',
      currentVersion: v1,
      lastRefreshedAt: '2026-12-18T09:30:00.000Z',
      manifest: {
        schemaVersion: 1,
        appId: 'app-beta-1234567',
        name: 'Beta Quotes',
        description: 'Cached public data app',
        runtimeVersion: 1,
        bindings: [
          {
            module: baseCustomUri,
            fingerprint: 'older-breaking-fp',
            paths: ['item'],
            permissions: ['read'],
            schemaSnapshot: {
              definition: baseBundle.definition as any,
              schemas: { [baseCustomSchemaUri]: breakingPrevSchema as any },
            },
          },
        ],
        dataSources: [
          {
            id: 'prices',
            label: 'Prices',
            url: 'https://api.example.com/prices',
            format: 'json',
            purpose: 'Fetch public prices',
          },
        ],
      },
      createdAt: '2026-12-17T11:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
      createdByActor: entry.spiffeId,
      createdByGeneration: entry.grantGeneration,
    };

    const appGamma: PersonalApp = {
      schemaVersion: 1,
      appId: 'app-gamma-123456',
      name: 'Gamma Missing Mod',
      description: 'References removed module',
      status: 'preview',
      currentVersion: v1,
      manifest: {
        schemaVersion: 1,
        appId: 'app-gamma-123456',
        name: 'Gamma Missing Mod',
        description: 'References removed module',
        runtimeVersion: 1,
        bindings: [
          {
            module: 'https://private.enbox.id/modules/removed-module/v1',
            fingerprint: 'removed-fp',
            paths: ['entry'],
            permissions: ['read'],
          },
        ],
        dataSources: [],
      },
      createdAt: '2026-12-17T12:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
      createdByActor: entry.spiffeId,
      createdByGeneration: entry.grantGeneration,
    };

    const appOther: PersonalApp = {
      ...appAlpha,
      appId: 'app-other-123456',
      name: 'Other Connector App',
      createdByActor: 'spiffe://enbox.id/owner/other/connector/other',
      createdByGeneration: 1,
    };

    for (const app of [appAlpha, appBeta, appGamma, appOther]) {
      await workspace.capture.upsertModule(
        owner,
        APPS_PROTOCOL_URI,
        'app',
        app.appId,
        app as unknown as Record<string, unknown>,
        `seed-${app.appId}`,
      );
    }
    const ver1: PersonalAppVersion = {
      schemaVersion: 1,
      appId: appAlpha.appId,
      versionId: v1,
      manifest: appAlpha.manifest,
      createdAt: '2026-12-17T10:00:00.000Z',
      artifactDigest: 'dig1',
      sourceArchive: '',
      source: { tsx: '', css: '' },
    };
    const ver2: PersonalAppVersion = {
      schemaVersion: 1,
      appId: appAlpha.appId,
      versionId: v2,
      manifest: appAlpha.manifest,
      createdAt: '2026-12-18T10:00:00.000Z',
      artifactDigest: 'dig2',
      sourceArchive: '',
      source: { tsx: '', css: '' },
    };
    await workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appAlpha.appId}:${v1}`,
      ver1 as unknown as Record<string, unknown>,
      'seed-v1',
    );
    await workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appAlpha.appId}:${v2}`,
      ver2 as unknown as Record<string, unknown>,
      'seed-v2',
    );

    // Configure a 5-minute refresh schedule for appBeta (Plan 20)
    ledger.upsertSchedule({
      ownerDid: owner,
      id: workspace.appRefreshScheduleId(owner, appBeta.appId),
      kind: 'apps.refresh',
      title: `Refresh ${appBeta.name}`,
      input: { appId: appBeta.appId },
      intervalMs: 5 * 60_000,
      enabled: true,
    });

    // 1. Multiple apps require AT MOST ONE full version listing (zero N+1!)
    appVersionQueries = 0;
    const listed = (await mcp.callTool('app_list', {})) as {
      versionHistoryStatus: string;
      apps: Array<{
        appId: string;
        schemaUpdates?: Array<{ compatibility: string }>;
        verification?: { status: string };
        versionsUrl: string;
        rebuildUrl: string;
        exportUrl?: string;
        versions?: Array<{ versionId: string }>;
        refresh: {
          hasCachedSources: boolean;
          mode: string;
          enabled?: boolean;
          intervalMinutes?: number;
          lastCompletedAt?: string;
          nextDueEstimateAt?: string;
          cadenceNote?: string;
          ownerScheduleNote?: string;
          scheduleUrl?: string;
        };
      }>;
    };
    assert.equal(appVersionQueries, 1, 'Multiple apps require at most one full version listing (no N+1)');
    assert.equal(listed.versionHistoryStatus, 'ok');
    assert.equal(listed.apps.length, 3, 'hides app owned by different actor');

    const a = listed.apps.find(x => x.appId === appAlpha.appId)!;
    const b = listed.apps.find(x => x.appId === appBeta.appId)!;
    const g = listed.apps.find(x => x.appId === appGamma.appId)!;

    // Distinct additive / breaking / unknown schemaUpdates, separated from verification
    assert.equal(a.schemaUpdates?.[0]?.compatibility, 'additive');
    assert.equal(a.verification?.status, 'verified');
    assert.equal(a.versions?.[0]?.versionId, v2, 'sorted newest first');
    assert.equal(a.versions?.[1]?.versionId, v1);
    assert.ok(a.versionsUrl.includes(appAlpha.appId));
    assert.ok(a.rebuildUrl.includes('action=rebuild'));
    assert.equal(a.refresh.hasCachedSources, false, 'wallet-only app offers no unnecessary refresh');
    assert.equal(a.refresh.mode, 'direct_wallet');

    assert.equal(b.schemaUpdates?.[0]?.compatibility, 'breaking');
    assert.equal(b.refresh.hasCachedSources, true);
    assert.equal(b.refresh.enabled, true);
    assert.equal(b.refresh.intervalMinutes, 5);
    assert.equal(b.refresh.lastCompletedAt, '2026-12-18T09:30:00.000Z');
    assert.ok(b.refresh.nextDueEstimateAt, 'includes estimated next due instant');
    assert.match(b.refresh.cadenceNote ?? '', /requested cadence.*15 minutes/i);
    assert.match(b.refresh.ownerScheduleNote ?? '', /continue.*disconnect/i);
    assert.ok(b.refresh.scheduleUrl?.includes('#refresh'));

    assert.equal(g.schemaUpdates?.[0]?.compatibility, 'unknown');

    // 2. Failed version history lookup is distinguished from empty history!
    failVersionQuery = true;
    const degraded = (await mcp.callTool('app_list', {})) as {
      versionHistoryStatus: string;
      apps: Array<{ appId: string; versionHistoryStatus: string; versions?: unknown[] }>;
    };
    failVersionQuery = false;
    assert.equal(degraded.versionHistoryStatus, 'unavailable');
    assert.equal(degraded.apps[0].versionHistoryStatus, 'unavailable');
    assert.equal(degraded.apps[0].versions, undefined, 'does not report fake empty versions[] when lookup failed');

    // 3. Stale expectedPublishedVersion on app_publish fails safely (Plan 18)!
    const stalePub = (await mcp.callTool('app_publish', {
      appId: appAlpha.appId,
      versionId: v2,
      expectedPublishedVersion: `v-${'9'.repeat(40)}`, // mismatch against live v1!
      idempotencyKey: 'pub-stale-1',
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, stalePub.jobId).status === 'failed',
      () => JSON.stringify(ledger.get(owner, stalePub.jobId)),
    );
    const failedPub = ledger.get(owner, stalePub.jobId);
    assert.equal(failedPub.error?.code, 'STALE_PUBLISHED_VERSION');
    assert.equal(failedPub.error?.retryable, false);

    // 4. Missed wake / repeated tick yields ONE due refresh execution (Plan 20)
    let schedNow = Date.now();
    const dueLedger = new BackgroundJobLedger({
      path: join(f.dir, 'p20-sched.sqlite'),
      secret: 'p20-sched-secret-32-bytes-long-abc',
      now: () => schedNow,
    });
    try {
      dueLedger.upsertSchedule({
        ownerDid: owner,
        id: 'refresh-coalesce-1',
        kind: 'apps.refresh',
        title: 'Refresh Beta',
        input: { appId: appBeta.appId },
        intervalMs: 5 * 60_000,
        enabled: true,
      });
      // Advance 2 hours (24 missed intervals) and tick twice -> coalesces into ONE execution!
      schedNow += 2 * 60 * 60_000;
      const enq1 = dueLedger.enqueueDueSchedules();
      const enq2 = dueLedger.enqueueDueSchedules();
      assert.equal(enq1, 1, 'missed intervals coalesce into one due execution');
      assert.equal(enq2, 0, 'repeated tick does not duplicate execution');
    } finally {
      dueLedger.close();
    }
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});
