import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { createApp } from './app.js';
import { backupEncryptedStateDir, restoreEncryptedStateDir } from './cf-state-sync.js';
import { InferenceAuth } from './inference-auth.js';
import {
  LEGACY_TELEMETRY_HEARTBEAT_MS,
  LEGACY_TELEMETRY_MAX_GAP_MS,
  PersistentMcpStagingStore,
  type LegacyMcpTelemetryReport,
} from './mcp/delegated-dwn-store.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

const TEST_MASTER_KEY = 'pr3b-legacy-telemetry-master-key-32-bytes!';
const DAY_MS = 86_400_000;

const TEST_STEP_MS = 30 * 60_000;

function recordFullDay(store: PersistentMcpStagingStore, dayStartMs: number, stepMs = TEST_STEP_MS) {
  for (let offset = 0; offset < DAY_MS; offset += stepMs) {
    store.recordTelemetryObservation(dayStartMs + offset);
  }
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

test('PR3b: migrates legacy 5-column mcp_legacy_url_usage idempotently, preserves counts as real, and tracks both traffic classes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr3b-mig-'));
  const dbPath = join(dir, 'oauth.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE mcp_legacy_url_usage (
        day_utc TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        route_kind TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(day_utc, entry_id, route_kind)
      );
      INSERT INTO mcp_legacy_url_usage (day_utc, entry_id, route_kind, hit_count, updated_at)
      VALUES
        ('2026-12-01', 'entry-old', 'mcp', 7, '2026-12-01T12:00:00.000Z'),
        ('2026-12-01', 'entry-old', 'presigned_authorize', 2, '2026-12-01T13:00:00.000Z');
    `);
    raw.close();

    let clockMs = Date.parse('2026-12-02T12:00:00.000Z');
    const db1 = new DatabaseSync(dbPath);
    const store1 = new PersistentMcpStagingStore(db1, () => clockMs);
    const migrated = store1.listLegacyUrlUsage();
    assert.equal(migrated.length, 2);
    assert.deepEqual(
      migrated.map(r => [r.dayUtc, r.entryId, r.routeKind, r.trafficClass, r.count]),
      [
        ['2026-12-01', 'entry-old', 'mcp', 'real', 7],
        ['2026-12-01', 'entry-old', 'presigned_authorize', 'real', 2],
      ],
    );
    db1.close();

    // Reopening must be idempotent and preserve existing rows.
    const db2 = new DatabaseSync(dbPath);
    const store2 = new PersistentMcpStagingStore(db2, () => clockMs);
    store2.recordLegacyUrlUsage('entry-same', 'mcp', 'real');
    store2.recordLegacyUrlUsage('entry-same', 'mcp', 'synthetic');
    store2.recordLegacyUrlUsage('entry-same', 'mcp', 'synthetic');
    const rows = store2.listLegacyUrlUsage({ sinceDayUtc: '2026-12-02' });
    assert.equal(rows.length, 2);
    const realRow = rows.find(r => r.trafficClass === 'real')!;
    const synthRow = rows.find(r => r.trafficClass === 'synthetic')!;
    assert.equal(realRow.count, 1);
    assert.equal(synthRow.count, 2);

    // Pre-migration historical day has usage rows but NO mcp_legacy_telemetry_days coverage -> null (Unmeasured).
    clockMs = Date.parse('2026-12-03T01:00:00.000Z');
    const report = store2.getLegacyTelemetryReport({ days: 3, nowMs: clockMs });
    const dec01 = report.rows.filter(r => r.dayUtc === '2026-12-01');
    assert.deepEqual(dec01, [
      { dayUtc: '2026-12-01', routeCategory: 'legacy_connector_url', requests: null },
      { dayUtc: '2026-12-01', routeCategory: 'presigned_authorize', requests: null },
    ]);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR3b: all 5 legacy routes map into 2 categories; spoofed headers stay real; only authenticated allowlisted actor is synthetic', async () => {
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const realOwner = 'did:example:real-owner';
  const synthOwner = 'did:example:smoke-owner';
  const client = issuer.connectController.registerDcrClient({
    client_name: 'Smoke Client',
    redirect_uris: ['http://127.0.0.1:9999/cb'],
  });
  const synthClient = issuer.connectController.registerDcrClient({
    client_name: 'Synthetic Client',
    redirect_uris: ['http://127.0.0.1:9999/cb'],
  });

  const realEntry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: realOwner,
    clientId: client.clientId,
    // Deliberately spoof displayName to ensure it is never trusted.
    displayName: 'briand-synthetic-smoke',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read'],
  });
  const synthEntry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: synthOwner,
    clientId: synthClient.clientId,
    displayName: 'Synthetic Runner',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read'],
  });

  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['http://127.0.0.1:5173'],
      secure: false,
    }),
    oauthIssuer: issuer,
    syntheticSmokeActors: [synthOwner],
    telemetryHeartbeatMs: 0,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const resource = `${baseUrl}/mcp`;
    const realTok = await issuer.mintConnectorAccessToken({ entry: realEntry, resource, scope: 'memory:read' });
    const synthTok = await issuer.mintConnectorAccessToken({ entry: synthEntry, resource, scope: 'memory:read' });
    const realHeaders = {
      'User-Agent': 'briand-synthetic-smoke/1.0',
      'X-Briand-Synthetic': 'true',
      'X-Traffic-Class': 'synthetic',
    };

    // Hit all 5 legacy route kinds for the REAL actor with spoofed synthetic labels.
    await fetch(`${baseUrl}/mcp/c/${realTok.accessToken}`, {
      method: 'POST',
      headers: { ...realHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    await fetch(`${baseUrl}/mcp/c/${realTok.accessToken}/openapi.json`, { headers: realHeaders });
    await fetch(`${baseUrl}/mcp/c/${realTok.accessToken}/briand.mcpb`, { headers: realHeaders });
    await fetch(`${baseUrl}/mcp/c/${realTok.accessToken}/tools/memory_recall`, {
      method: 'POST',
      headers: { ...realHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'hi' }),
    });
    const verifier = randomBytes(32).toString('base64url');
    const realPreSignedResource = `${baseUrl}/mcp/c/${realTok.accessToken}`;
    await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/cb')}&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256&resource=${encodeURIComponent(realPreSignedResource)}&scope=memory:read`,
      { redirect: 'manual', headers: realHeaders },
    );

    // Hit all 5 legacy route kinds for the AUTHENTICATED ALLOWLISTED synthetic actor.
    await fetch(`${baseUrl}/mcp/c/${synthTok.accessToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    await fetch(`${baseUrl}/mcp/c/${synthTok.accessToken}/openapi.json`);
    await fetch(`${baseUrl}/mcp/c/${synthTok.accessToken}/briand.mcpb`);
    await fetch(`${baseUrl}/mcp/c/${synthTok.accessToken}/tools/memory_recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'hi' }),
    });
    const synthVerifier = randomBytes(32).toString('base64url');
    const synthPreSignedResource = `${baseUrl}/mcp/c/${synthTok.accessToken}`;
    await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(synthClient.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/cb')}&code_challenge=${pkceChallenge(synthVerifier)}&code_challenge_method=S256&resource=${encodeURIComponent(synthPreSignedResource)}&scope=memory:read`,
      { redirect: 'manual' },
    );

    const staging = app.locals.mcpRegistry.staging as PersistentMcpStagingStore;
    const rawRows = staging.listLegacyUrlUsage();
    const realRaw = rawRows.filter(r => r.trafficClass === 'real');
    const synthRaw = rawRows.filter(r => r.trafficClass === 'synthetic');
    assert.deepEqual(
      new Set(realRaw.map(r => r.routeKind)),
      new Set(['mcp', 'openapi', 'bundle', 'tool', 'presigned_authorize']),
    );
    assert.deepEqual(
      new Set(synthRaw.map(r => r.routeKind)),
      new Set(['mcp', 'openapi', 'bundle', 'tool', 'presigned_authorize']),
    );

    // Fill heartbeat coverage for today UTC so we can inspect the completed day report from tomorrow UTC.
    const todayUtc = new Date().toISOString().slice(0, 10);
    const todayStartMs = Date.parse(`${todayUtc}T00:00:00.000Z`);
    recordFullDay(staging, todayStartMs);

    const report = (
      app.locals.getLegacyMcpTelemetryReport as (opts: { days: number; nowMs: number }) => LegacyMcpTelemetryReport
    )({
      days: 1,
      nowMs: todayStartMs + DAY_MS + 60_000,
    });
    assert.deepEqual(report.rows, [
      { dayUtc: todayUtc, routeCategory: 'legacy_connector_url', requests: 4 },
      { dayUtc: todayUtc, routeCategory: 'presigned_authorize', requests: 1 },
    ]);
    assert.equal(report.qualifyingConsecutiveDays, 0);
    assert.equal(report.retirementRecommended, false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    app.locals.closeInference();
    issuer.close();
  }
});

test('PR3b: injected-clock coverage proves idle, synthetic-only, midnight rollover, midday gap, edge-only, restart, state reset, and current day exclusion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr3b-clock-'));
  const dbPath = join(dir, 'oauth.sqlite');
  let clockMs = Date.parse('2026-11-01T00:00:00.000Z');
  const dayStart = (dayOffset: number) => Date.parse('2026-11-01T00:00:00.000Z') + dayOffset * DAY_MS;

  try {
    let db = new DatabaseSync(dbPath);
    let store = new PersistentMcpStagingStore(db, () => clockMs);

    // Day 0 (2026-11-01): fully observed idle day -> qualifying zero
    recordFullDay(store, dayStart(0));

    // Day 1 (2026-11-02): fully observed synthetic-only day -> qualifying zero
    recordFullDay(store, dayStart(1));
    clockMs = dayStart(1) + 12 * 3_600_000;
    store.recordLegacyUrlUsage('synth-1', 'mcp', 'synthetic');
    store.recordLegacyUrlUsage('synth-1', 'presigned_authorize', 'synthetic');

    // Day 2 (2026-11-03): midnight rollover + restart within 60m gap -> qualifying zero
    store.recordTelemetryObservation(dayStart(2) + 5 * 60_000);
    db.close();
    db = new DatabaseSync(dbPath);
    store = new PersistentMcpStagingStore(db, () => clockMs);
    for (let offset = 30 * 60_000; offset < DAY_MS; offset += TEST_STEP_MS) {
      store.recordTelemetryObservation(dayStart(2) + offset);
    }

    // Day 3 (2026-11-04): two edge observations ONLY (00:05Z & 23:55Z) -> incomplete (null)
    store.recordTelemetryObservation(dayStart(3) + 5 * 60_000);
    store.recordTelemetryObservation(dayStart(3) + DAY_MS - 5 * 60_000);

    // Day 4 (2026-11-05): midday outage (>60m gap) even with full morning & evening observations -> incomplete (null)
    for (let offset = 0; offset <= 10 * 3_600_000; offset += TEST_STEP_MS) {
      store.recordTelemetryObservation(dayStart(4) + offset);
    }
    for (let offset = 12 * 3_600_000; offset < DAY_MS; offset += TEST_STEP_MS) {
      store.recordTelemetryObservation(dayStart(4) + offset);
    }

    // Day 5 (2026-11-06): fully observed, but state reset occurred -> incomplete (null)
    recordFullDay(store, dayStart(5));
    store.markLegacyTelemetryStateReset(dayStart(5) + 8 * 3_600_000);

    // Day 6 (2026-11-07): fully observed idle day -> qualifying zero
    recordFullDay(store, dayStart(6));

    // Day 7 (2026-11-08): current UTC day starting smoothly after midnight (excluded from rows & streak even with real hit)
    clockMs = dayStart(7) + 15 * 60_000;
    store.recordTelemetryObservation(clockMs);
    store.recordLegacyUrlUsage('real-today', 'mcp', 'real');

    const report = store.getLegacyTelemetryReport({ days: 7, nowMs: clockMs });
    assert.equal(
      report.rows.some(r => r.dayUtc === '2026-11-08'),
      false,
      'current UTC day excluded',
    );
    const byDay = (day: string) => report.rows.filter(r => r.dayUtc === day).map(r => [r.routeCategory, r.requests]);

    assert.deepEqual(byDay('2026-11-01'), [
      ['legacy_connector_url', 0],
      ['presigned_authorize', 0],
    ]);
    assert.deepEqual(byDay('2026-11-02'), [
      ['legacy_connector_url', 0],
      ['presigned_authorize', 0],
    ]);
    assert.deepEqual(byDay('2026-11-03'), [
      ['legacy_connector_url', 0],
      ['presigned_authorize', 0],
    ]);
    assert.deepEqual(byDay('2026-11-04'), [
      ['legacy_connector_url', null],
      ['presigned_authorize', null],
    ]);
    assert.deepEqual(byDay('2026-11-05'), [
      ['legacy_connector_url', null],
      ['presigned_authorize', null],
    ]);
    assert.deepEqual(byDay('2026-11-06'), [
      ['legacy_connector_url', null],
      ['presigned_authorize', null],
    ]);
    assert.deepEqual(byDay('2026-11-07'), [
      ['legacy_connector_url', 0],
      ['presigned_authorize', 0],
    ]);
    assert.equal(report.qualifyingConsecutiveDays, 1);
    assert.equal(report.retirementRecommended, false);
    assert.ok(LEGACY_TELEMETRY_MAX_GAP_MS > LEGACY_TELEMETRY_HEARTBEAT_MS);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR3b: telemetry coverage and counts survive encrypted R2 snapshot backup and restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr3b-bak-'));
  const restoreDir = mkdtempSync(join(tmpdir(), 'briand-pr3b-res-'));
  const blobs = new Map<string, { data: Buffer; etag: string }>();
  const mockStateServer = createServer((req, res) => {
    const key = req.url || '/';
    if (req.method === 'GET') {
      const hit = blobs.get(key);
      if (!hit) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { ETag: hit.etag });
      res.end(hit.data);
      return;
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const etag = `"etag-${Date.now()}"`;
        blobs.set(key, { data: Buffer.concat(chunks), etag });
        res.writeHead(200, { ETag: etag });
        res.end();
      });
      return;
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise<void>(r => mockStateServer.listen(0, '127.0.0.1', r));
  const stateUrl = `http://127.0.0.1:${(mockStateServer.address() as { port: number }).port}/state`;

  const dayStartMs = Date.parse('2026-12-10T00:00:00.000Z');
  const nextDayNow = dayStartMs + DAY_MS + 60_000;
  let dirtyCount = 0;

  try {
    const dbPath = join(dir, 'oauth.sqlite');
    const issuer = new OAuthIssuer({ dbPath, masterKey: TEST_MASTER_KEY });
    let clockMs = dayStartMs;
    const staging = new PersistentMcpStagingStore(issuer.db, () => clockMs, {
      onStateDirty: () => {
        dirtyCount += 1;
      },
    });
    recordFullDay(staging, dayStartMs);
    clockMs = dayStartMs + 6 * 3_600_000;
    staging.recordLegacyUrlUsage('entry-r2', 'openapi', 'real');
    staging.recordLegacyUrlUsage('entry-r2', 'tool', 'real');
    staging.recordLegacyUrlUsage('entry-r2', 'presigned_authorize', 'synthetic');
    assert.ok(dirtyCount > 0, 'telemetry writes mark state dirty');

    const before = staging.getLegacyTelemetryReport({ days: 1, nowMs: nextDayNow });
    await backupEncryptedStateDir({
      dir,
      url: stateUrl,
      secretKey: TEST_MASTER_KEY,
      context: 'briand-gateway-state-v1',
    });
    await restoreEncryptedStateDir({
      dir: restoreDir,
      url: stateUrl,
      secretKey: TEST_MASTER_KEY,
      context: 'briand-gateway-state-v1',
    });

    const restoredDb = new DatabaseSync(join(restoreDir, 'oauth.sqlite'));
    const restoredStaging = new PersistentMcpStagingStore(restoredDb, () => nextDayNow);
    const after = restoredStaging.getLegacyTelemetryReport({ days: 1, nowMs: nextDayNow });
    assert.deepEqual(after, before);
    assert.deepEqual(after.rows, [
      { dayUtc: '2026-12-10', routeCategory: 'legacy_connector_url', requests: 2 },
      { dayUtc: '2026-12-10', routeCategory: 'presigned_authorize', requests: 0 },
    ]);
    restoredDb.close();
    issuer.close();
  } finally {
    mockStateServer.closeAllConnections();
    await new Promise<void>(r => mockStateServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
    rmSync(restoreDir, { recursive: true, force: true });
  }
});
