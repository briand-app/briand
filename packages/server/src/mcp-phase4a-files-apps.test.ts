import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI, isSafeInlineImageMime } from '@briand/shared/files-protocol';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { BackgroundJobLedger } from './background-jobs.js';
import { until } from './test-support/background-workspace-harness.js';
import { createMcpBackgroundHarness } from './test-support/mcp-http-harness.js';

const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;
const FILES_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'files')!;

test('Plan 17: raw file bytes in MCP arguments are rejected, MIME safety classifies inline images, and field-only saves retain no files', async () => {
  const h = await createMcpBackgroundHarness({
    prefix: 'p17',
    clientId: 'p17-client',
    displayName: 'Files Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
  });
  const { f, owner, dwn, ledger, issuer, workspace, entry, mcp } = h;
  const grants = issuer.connectController;

  try {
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

    // 1. Raw binary fields in MCP arguments are strictly rejected with guidance to use fileRequests
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'p17-raw-bytes-reject',
          sourceText: 'Save electric bill with receipt.',
          items: [{ protocol: BILLS_URI, path: 'bill', data: { name: 'Electric', base64: 'AAAA' } }],
        }),
      (err: unknown) =>
        (err as { code?: string; message?: string }).code === 'RAW_FILE_BYTES_FORBIDDEN' &&
        /fileRequests/.test((err as { message?: string }).message ?? ''),
    );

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
    await until(
      () => {
        const s = ledger.get(owner, plainBill.jobId).status;
        return s === 'succeeded' || s === 'waiting_review' || s === 'failed';
      },
      () => JSON.stringify(ledger.get(owner, plainBill.jobId)),
    );
    if (ledger.get(owner, plainBill.jobId).status === 'waiting_review') {
      const revs = (await workspace.capture.reviews(owner)).filter(
        r => r.jobId === plainBill.jobId && r.status === 'pending',
      );
      await workspace.decideReviews(
        owner,
        revs.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const })),
        `approve-${plainBill.jobId}`,
      );
      await until(
        () => ledger.get(owner, plainBill.jobId).status === 'succeeded',
        () => JSON.stringify(ledger.get(owner, plainBill.jobId)),
      );
    }
    assert.equal(ledger.get(owner, plainBill.jobId).status, 'succeeded');
    const filesAfterPlain = await dwn.execute({ operation: 'query', module: FILES_PROTOCOL_URI, path: 'file' });
    assert.equal(filesAfterPlain.records?.length ?? 0, 0, 'saving fields alone retains no new original file');
  } finally {
    await h.close();
  }
});

test('Plan 18 & Plan 20: single-query app_list (zero N+1), additive/breaking/unknown schemaUpdates, stale expectedPublishedVersion guard, and schedule coalescing', async () => {
  let appVersionQueries = 0;
  let failVersionQuery = false;
  const h = await createMcpBackgroundHarness({
    prefix: 'p18',
    clientId: 'p18-client',
    displayName: 'Apps Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    grantedScopes: ['apps:manage', 'apps:publish', 'module:read'],
    publisher: {
      configured: true,
      publish: async (_owner, artifact) => ({
        url: 'https://maple-brook.on.briand.app',
        deploymentId: `dep-${artifact.versionId.slice(0, 8)}`,
        publishedAt: new Date().toISOString(),
        generation: 1,
      }),
    },
    executeBackgroundDataWrapper: async (req, next) => {
      if (req.operation === 'query' && req.module === APPS_PROTOCOL_URI && req.path === 'appVersion') {
        appVersionQueries += 1;
        if (failVersionQuery) throw new Error('Simulated DWN timeout on appVersion');
      }
      return next();
    },
  });
  const { f, owner, ledger, workspace, entry, mcp } = h;

  try {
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
      BRIAND_PROTOCOL_URI,
      'catalog',
      'custom-tracker',
      {
        key: 'custom-tracker',
        value: additiveBundle,
        updatedAt: new Date().toISOString(),
      },
      'seed-custom-additive',
    );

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
      properties: { title: { type: 'string' }, count: { type: 'string' } },
    };
    const appBeta: PersonalApp = {
      schemaVersion: 1,
      appId: 'app-beta-1234567',
      name: 'Beta Quotes',
      description: 'Public data app',
      status: 'preview',
      currentVersion: v1,
      manifest: {
        schemaVersion: 1,
        appId: 'app-beta-1234567',
        name: 'Beta Quotes',
        description: 'Public data app',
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
      source: { tsx: '', css: '' },
    };
    const ver2: PersonalAppVersion = {
      schemaVersion: 1,
      appId: appAlpha.appId,
      versionId: v2,
      manifest: appAlpha.manifest,
      createdAt: '2026-12-18T10:00:00.000Z',
      artifactDigest: 'dig2',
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

    // 1. Multiple apps require AT MOST ONE full version listing (zero N+1!)
    appVersionQueries = 0;
    const listed = (await mcp.callTool('app_list', {})) as {
      versionHistoryStatus: string;
      apps: Array<{
        appId: string;
        schemaUpdates?: Array<{ module: string; currentFingerprint: string; summary: string }>;
        verification?: { status: string };
        versionsUrl: string;
        rebuildUrl: string;
        exportUrl?: string;
        versions?: Array<{ versionId: string }>;
      }>;
    };
    assert.equal(appVersionQueries, 1, 'Multiple apps require at most one full version listing (no N+1)');
    assert.equal(listed.versionHistoryStatus, 'ok');
    assert.equal(listed.apps.length, 3, 'hides app owned by different actor');

    const a = listed.apps.find(x => x.appId === appAlpha.appId)!;
    const b = listed.apps.find(x => x.appId === appBeta.appId)!;
    const g = listed.apps.find(x => x.appId === appGamma.appId)!;

    assert.equal(a.schemaUpdates?.[0]?.summary, 'Schema changed — rebuild app');
    assert.ok(a.schemaUpdates?.[0]?.currentFingerprint);
    assert.equal(a.verification?.status, 'verified');
    assert.equal(a.versions?.[0]?.versionId, v2, 'sorted newest first');
    assert.equal(a.versions?.[1]?.versionId, v1);
    assert.ok(a.versionsUrl.includes(appAlpha.appId));
    assert.ok(a.rebuildUrl.includes('action=rebuild'));
    assert.equal(b.schemaUpdates?.[0]?.summary, 'Schema changed — rebuild app');
    assert.equal(g.schemaUpdates?.[0]?.currentFingerprint, '');
    assert.match(g.schemaUpdates?.[0]?.summary ?? '', /unavailable/i);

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
      expectedPublishedVersion: `v-${'9'.repeat(40)}`,
      idempotencyKey: 'pub-stale-1',
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, stalePub.jobId).status === 'failed',
      () => JSON.stringify(ledger.get(owner, stalePub.jobId)),
    );
    const failedPub = ledger.get(owner, stalePub.jobId);
    assert.equal(failedPub.error?.code, 'STALE_PUBLISHED_VERSION');
    assert.equal(failedPub.error?.retryable, false);

    // 4. Missed wake / repeated tick yields ONE due schedule execution (Plan 20)
    let schedNow = Date.now();
    const dueLedger = new BackgroundJobLedger({
      path: join(f.dir, 'p20-sched.sqlite'),
      secret: 'p20-sched-secret-32-bytes-long-abc',
      now: () => schedNow,
    });
    try {
      dueLedger.upsertSchedule({
        ownerDid: owner,
        id: 'dream-coalesce-1',
        kind: 'memory.dream',
        title: 'Consolidate memories',
        input: {},
        intervalMs: 5 * 60_000,
        enabled: true,
      });
      schedNow += 2 * 60 * 60_000;
      const enq1 = dueLedger.enqueueDueSchedules();
      const enq2 = dueLedger.enqueueDueSchedules();
      assert.equal(enq1, 1, 'missed intervals coalesce into one due execution');
      assert.equal(enq2, 0, 'repeated tick does not duplicate execution');
    } finally {
      dueLedger.close();
    }
  } finally {
    await h.close();
  }
});
