import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Enbox } from '@enbox/api';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BRIAND_SHORT_INSTRUCTIONS } from '@briand/shared/briand-skill';
import { FILES_PROTOCOL_URI, MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { clearReviewFileLink, validateReviewUploadFile } from '../../../apps/web/src/review-file-utils.js';
import { createApp } from './app.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { backupEncryptedStateDir, restoreEncryptedStateDir } from './cf-state-sync.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceAuth } from './inference-auth.js';
import { PersistentMcpStagingStore, queryModuleRecordsPageFromEnbox } from './mcp/stores/index.js';
import { collectPaginatedConversations, runSessionsPageQuery } from './mcp/stores/enbox-assistant-queries.js';
import {
  createDefaultLocalConnectorEntry,
  MCP_RESULT_META,
  MemoryMcpServer,
  type MemoryMcpDataStore,
} from './mcp/server/index.js';
import { MemorySemanticIndex } from './memory-embeddings.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  createMcpFixtureInference,
  createStubBackgroundWorkspace,
  postMcpRpc,
} from './test-support/mcp-http-harness.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

const TEST_MASTER_KEY = 'pr3-search-fetch-master-key-32-bytes-ok!';

test('PR3a: Unicode token-AND matchesSearchQuery, 9th collection deterministic search, and slow-source partial _meta without altering OpenAI JSON body', async () => {
  assert.equal(matchesSearchQuery('Tokyo Hotel', ['Tokyo Haneda Hotel Deposit']), true);
  assert.equal(matchesSearchQuery('東京 ホテル', ['東京 羽田 ホテル 予約']), true);
  assert.equal(matchesSearchQuery('café résumé', ['Updated résumé from the café meeting']), true);
  assert.equal(matchesSearchQuery('Tokyo Osaka', ['Tokyo Haneda Hotel Deposit']), false);

  const owner = 'did:example:pr3-search-owner';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const protocols = Array.from(
    { length: 9 },
    (_, i) => `https://example.test/modules/col-${String(i + 1).padStart(2, '0')}/v1`,
  );
  // Register in REVERSE order to prove deterministic ordering & no 8-collection cutoff!
  const reversed = [...protocols].reverse();
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'pr3-search-client',
    displayName: 'PR3 Search Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI, ...reversed],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read', 'module:read', 'session:read'],
  });
  const store = new InMemoryMcpStore();
  // Seed match in the 9th collection (col-09)
  store.moduleRecords.push({
    id: 'rec-9',
    protocol: protocols[8],
    path: 'item',
    data: { title: 'Tokyo Haneda Hotel Deposit' },
    updatedAt: '2026-12-18T10:00:00.000Z',
  });

  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
    store,
    siteOrigin: 'https://briand.app',
  });

  const res = (await mcp.callTool('search', { query: 'Tokyo Hotel' })) as {
    results: Array<{ id: string; title: string; url: string }>;
  } & Record<symbol, { coverage: string; collectionsAuthorized: number; collectionsScanned: number }>;
  assert.deepEqual(Object.keys(res), ['results'], 'OpenAI search body must stay strictly { results }');
  assert.equal(res.results.length, 1);
  assert.match(res.results[0].title, /Tokyo Haneda Hotel Deposit/);
  assert.equal(res[MCP_RESULT_META].coverage, 'complete');
  assert.equal(res[MCP_RESULT_META].collectionsAuthorized, 9);
  assert.equal(res[MCP_RESULT_META].collectionsScanned, 9);

  // Slow source exceeds searchBudgetMs -> partial _meta over REAL HTTP JSON-RPC /mcp while body stays strictly { results }
  const slowStore = new InMemoryMcpStore();
  slowStore.moduleRecords.push(...store.moduleRecords);
  const origQuery = slowStore.queryLiveModuleRecordsPage.bind(slowStore);
  slowStore.queryLiveModuleRecordsPage = async input => {
    if (input.protocol === protocols[0]) {
      await new Promise(r => setTimeout(r, 500));
    }
    return origQuery(input);
  };
  const slowMcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
    store: slowStore,
    siteOrigin: 'https://briand.app',
    searchBudgetMs: 80,
  });
  const slowRes = (await slowMcp.callTool('search', { query: 'Tokyo Hotel' })) as {
    results: Array<{ id: string; title: string; url: string }>;
  } & Record<symbol, { coverage: string; timedOut: boolean }>;
  assert.deepEqual(Object.keys(slowRes), ['results']);
  assert.equal(slowRes[MCP_RESULT_META].coverage, 'partial');
  assert.equal(slowRes[MCP_RESULT_META].timedOut, true);
  assert.equal(slowRes.results.length, 1, 'fast collection hits still returned on timeout');

  // Verify JSON-RPC /mcp response emits _meta while keeping structuredContent and content[0].text strictly { results }
  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['http://127.0.0.1:5173'],
      secure: false,
    }),
    oauthIssuer: issuer,
    inference: createMcpFixtureInference(),
  });
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => http.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  try {
    // Route /mcp tools/call to slowMcp so the real JSON-RPC transport executes against our in-memory store.
    (app.locals.mcpRegistry as { getServerForConnector: () => Promise<MemoryMcpServer> }).getServerForConnector =
      async () => slowMcp;
    const tok = await issuer.issueAccessToken({
      entry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read module:read session:read',
    });
    const { body } = await postMcpRpc<{
      result: {
        content: Array<{ type: string; text: string }>;
        structuredContent: Record<string, unknown>;
        _meta?: { coverage: string };
      };
    }>(baseUrl, tok.access_token, 'tools/call', { name: 'search', arguments: { query: 'Tokyo' } }, { id: 7 });
    assert.deepEqual(Object.keys(body.result.structuredContent), ['results']);
    assert.deepEqual(Object.keys(JSON.parse(body.result.content[0].text)), ['results']);
    assert.ok(
      body.result._meta && (body.result._meta.coverage === 'complete' || body.result._meta.coverage === 'partial'),
    );
  } finally {
    http.closeAllConnections();
    await new Promise<void>(r => http.close(() => r()));
    app.locals.closeInference();
    issuer.close();
  }
});

test('PR3a: message-preserving sess:v2: fetch up to 16,000 chars, legacy oversized centered excerpt, and legacy sess: compatibility', async () => {
  const owner = 'did:example:pr3-sess-owner';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'pr3-sess-client',
    displayName: 'PR3 Sess Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['session:read'],
  });
  const store = new InMemoryMcpStore();

  // 12-message conversation where match is in message 1 (>1,200 chars, >12,000 chars, exactly 16,000 chars)
  const msg16k = `${'a'.repeat(13_500)}NEEDLE_SIXTEEN_K${'b'.repeat(16_000 - 13_500 - 'NEEDLE_SIXTEEN_K'.length)}`;
  assert.equal(msg16k.length, 16_000);
  const messages12 = [
    { id: 'msg-01', role: 'user' as const, content: msg16k },
    ...Array.from({ length: 11 }, (_, i) => ({
      id: `msg-${String(i + 2).padStart(2, '0')}`,
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: `Filler message ${i + 2}`,
    })),
  ];
  store.sessions.push({
    id: 'conv-12',
    title: 'Twelve Message Thread',
    summary: 'Long thread',
    messages: messages12,
    updatedAt: '2026-12-18T10:00:00.000Z',
  });

  // Legacy oversized message (>16,000 chars) with needle past char 17,000
  const msgLegacy = `${'p'.repeat(17_500)}LEGACY_DEEP_MATCH${'q'.repeat(5_000)}`;
  store.sessions.push({
    id: 'conv-legacy-big',
    title: 'Oversized Legacy Thread',
    summary: 'Oversized message',
    messages: [{ id: 'msg-big', role: 'user', content: msgLegacy }],
    updatedAt: '2026-12-18T11:00:00.000Z',
  });

  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
    store,
    siteOrigin: 'https://briand.app',
  });

  // Search & fetch msg-01 at exact 16,000-char boundary
  const s1 = (await mcp.callTool('search', { query: 'NEEDLE_SIXTEEN_K' })) as {
    results: Array<{ id: string; url: string }>;
  };
  assert.equal(s1.results.length, 1);
  assert.ok(s1.results[0].id.startsWith('sess:v2:'));
  assert.match(s1.results[0].url, /message=msg-01/);

  const f1 = (await mcp.callTool('fetch', { id: s1.results[0].id })) as { text: string; url: string };
  assert.equal(f1.url, s1.results[0].url);
  assert.ok(f1.text.includes('NEEDLE_SIXTEEN_K'));
  assert.ok(f1.text.includes(msg16k), 'exact 16,000-char matched message returned completely without truncation');

  // Legacy >16,000-char message centers excerpt on match offset
  const s2 = (await mcp.callTool('search', { query: 'LEGACY_DEEP_MATCH' })) as {
    results: Array<{ id: string; url: string }>;
  };
  const f2 = (await mcp.callTool('fetch', { id: s2.results[0].id })) as { text: string; url: string };
  assert.equal(f2.url, s2.results[0].url);
  assert.ok(f2.text.includes('LEGACY_DEEP_MATCH'), 'centered excerpt contains actual hit past char 16,000');

  // Legacy conversation-only sess:<id> ID still fetches cleanly
  const fLegacy = (await mcp.callTool('fetch', { id: 'sess:conv-12' })) as { text: string; url: string };
  assert.match(fLegacy.text, /Twelve Message Thread/);
  assert.match(fLegacy.url, /conv-12/);

  issuer.close();
});

test('PR3a: rec: (<=512) and durable rec-h: handles across InMemory and SQLite, cross-owner/revoke 404, and encrypted snapshot restore triggered by handle-only search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr3-handles-'));
  const restoreDir = mkdtempSync(join(tmpdir(), 'briand-pr3-restore-'));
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

  const dbPath = join(dir, 'oauth.sqlite');
  const shortUri = 'https://enbox.id/modules/notes/v1';
  const longAsciiUri = `https://custom.example.test/modules/${'segment/'.repeat(60)}v1`;
  const multibyteUri = `https://custom.example.test/モジュール/${'日本語/'.repeat(40)}v1`;
  const longParentCtx = `ctx-${'p'.repeat(400)}`;
  const ownerA = 'did:example:owner-a';
  const ownerB = 'did:example:owner-b';

  try {
    const issuer = new OAuthIssuer({ dbPath, masterKey: TEST_MASTER_KEY });
    const entryA = await issuer.connectController.upsertConnectorEntry({
      ownerDid: ownerA,
      clientId: 'client-a',
      displayName: 'Client A',
      allowedProtocols: [BRIAND_PROTOCOL_URI, shortUri, longAsciiUri, multibyteUri],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['module:read'],
    });
    const entryA2 = await issuer.connectController.upsertConnectorEntry({
      ownerDid: ownerA,
      clientId: 'client-a-second',
      displayName: 'Client A Second',
      allowedProtocols: [BRIAND_PROTOCOL_URI, shortUri, longAsciiUri, multibyteUri],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['module:read'],
    });
    const entryB = await issuer.connectController.upsertConnectorEntry({
      ownerDid: ownerB,
      clientId: 'client-b',
      displayName: 'Client B',
      allowedProtocols: [BRIAND_PROTOCOL_URI, shortUri, longAsciiUri, multibyteUri],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['module:read'],
    });

    // Run identical round-trip checks against BOTH InMemoryMcpStore AND PersistentMcpStagingStore
    let dirtyCalls = 0;
    const staging = new PersistentMcpStagingStore(issuer.db, Date.now, {
      handleSecret: issuer.deriveSecret('briand-mcp-search-handles-v1'),
      onStateDirty: () => {
        dirtyCalls += 1;
      },
    });
    const memStore = new InMemoryMcpStore();

    const makeSqliteStoreAdapter = (s: PersistentMcpStagingStore, backing: InMemoryMcpStore) =>
      Object.assign(Object.create(backing), {
        putSearchHandle: (input: Parameters<PersistentMcpStagingStore['putSearchHandle']>[0]) =>
          s.putSearchHandle(input),
        getSearchHandle: (input: Parameters<PersistentMcpStagingStore['getSearchHandle']>[0]) =>
          s.getSearchHandle(input),
        queryLiveModuleRecordsPage: (input: Parameters<InMemoryMcpStore['queryLiveModuleRecordsPage']>[0]) =>
          backing.queryLiveModuleRecordsPage(input),
        getLiveModuleRecord: (p: string, path: string, id: string, parentContextId?: string) =>
          backing.getLiveModuleRecord(p, path, id, parentContextId),
      });

    for (const [label, store] of [
      ['memory', memStore],
      ['sqlite', makeSqliteStoreAdapter(staging, memStore)],
    ] as const) {
      memStore.moduleRecords.length = 0;
      memStore.moduleRecords.push(
        {
          id: 'short-1',
          protocol: shortUri,
          path: 'note',
          data: { title: 'Short Match' },
          updatedAt: '2026-12-18T10:00:00.000Z',
        },
        {
          id: 'long-1',
          protocol: longAsciiUri,
          path: 'entry',
          parentContextId: longParentCtx,
          data: { title: 'Long ASCII Match' },
          updatedAt: '2026-12-18T10:00:00.000Z',
        },
        {
          id: 'mb-1',
          protocol: multibyteUri,
          path: 'entry',
          parentContextId: longParentCtx,
          data: { title: 'Multibyte Match' },
          updatedAt: '2026-12-18T10:00:00.000Z',
        },
      );
      const mcpA = new MemoryMcpServer({
        ownerDid: ownerA,
        connectorEntry: () => issuer.connectController.getConnectorById(entryA.entryId),
        store,
      });
      const mcpA2 = new MemoryMcpServer({
        ownerDid: ownerA,
        connectorEntry: () => issuer.connectController.getConnectorById(entryA2.entryId),
        store,
      });
      const mcpB = new MemoryMcpServer({
        ownerDid: ownerB,
        connectorEntry: () => issuer.connectController.getConnectorById(entryB.entryId),
        store,
      });

      const found = (await mcpA.callTool('search', { query: 'Match' })) as {
        results: Array<{ id: string; title: string }>;
      };
      const shortHit = found.results.find(r => r.title.includes('Short Match'))!;
      const longHit = found.results.find(r => r.title.includes('Long ASCII Match'))!;
      const mbHit = found.results.find(r => r.title.includes('Multibyte Match'))!;
      assert.ok(shortHit.id.startsWith('rec:'), `${label}: short ID stays stateless rec:`);
      assert.match(longHit.id, /^rec-h:[a-f0-9]{32}$/, `${label}: long ASCII ID uses rec-h:`);
      assert.match(mbHit.id, /^rec-h:[a-f0-9]{32}$/, `${label}: multibyte ID uses rec-h:`);

      // Round-trip fetch works for ownerA
      const fetchedShort = (await mcpA.callTool('fetch', { id: shortHit.id })) as { text: string };
      assert.match(fetchedShort.text, /Short Match/);
      const fetchedLong = (await mcpA.callTool('fetch', { id: longHit.id })) as { text: string };
      assert.match(fetchedLong.text, /Long ASCII Match/);
      const fetchedMb = (await mcpA.callTool('fetch', { id: mbHit.id })) as { text: string };
      assert.match(fetchedMb.text, /Multibyte Match/);

      // Distinct connection for the same owner returns 404
      await assert.rejects(
        () => mcpA2.callTool('fetch', { id: longHit.id }),
        (err: unknown) => (err as { status?: number }).status === 404,
      );

      // Cross-owner fetch returns 404
      await assert.rejects(
        () => mcpB.callTool('fetch', { id: longHit.id }),
        (err: unknown) => (err as { status?: number }).status === 404,
      );

      // Removed record returns 404
      memStore.moduleRecords.splice(
        memStore.moduleRecords.findIndex(r => r.id === 'mb-1'),
        1,
      );
      await assert.rejects(
        () => mcpA.callTool('fetch', { id: mbHit.id }),
        (err: unknown) => (err as { status?: number }).status === 404,
      );

      if (label === 'sqlite') {
        assert.ok(dirtyCalls >= 2, 'handle-only search write triggered onStateDirty');
        // Snapshot encrypted dir & restore into fresh directory, then fetch original rec-h: ID!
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
        const restoredStaging = new PersistentMcpStagingStore(restoredDb, Date.now, {
          handleSecret: issuer.deriveSecret('briand-mcp-search-handles-v1'),
        });
        const resolved = restoredStaging.getSearchHandle({
          ownerDid: ownerA,
          connectorEntryId: entryA.entryId,
          handle: longHit.id,
        });
        assert.equal(resolved?.protocol, longAsciiUri);
        assert.equal(resolved?.recordId, 'long-1');
        assert.equal(resolved?.parentContextId, longParentCtx);
        restoredDb.close();
      }

      // Changed permissions: removing longAsciiUri blocks fetching the existing handle
      await issuer.connectController.upsertConnectorEntry({
        ownerDid: ownerA,
        clientId: 'client-a',
        displayName: 'Client A',
        allowedProtocols: [BRIAND_PROTOCOL_URI, shortUri, multibyteUri],
        allowedMemoryScopes: ['*'],
        grantedScopes: ['module:read'],
      });
      await assert.rejects(
        () => mcpA.callTool('fetch', { id: longHit.id }),
        (err: unknown) => {
          const status = (err as { status?: number }).status;
          return status === 403 || status === 404;
        },
      );
      // Restore longAsciiUri for the next loop iteration
      await issuer.connectController.upsertConnectorEntry({
        ownerDid: ownerA,
        clientId: 'client-a',
        displayName: 'Client A',
        allowedProtocols: [BRIAND_PROTOCOL_URI, shortUri, longAsciiUri, multibyteUri],
        allowedMemoryScopes: ['*'],
        grantedScopes: ['module:read'],
      });
    }
    issuer.close();
  } finally {
    mockStateServer.closeAllConnections();
    await new Promise<void>(r => mockStateServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
    rmSync(restoreDir, { recursive: true, force: true });
  }
});

test('PR3a: ReviewRequest file helpers enforce 0-byte / 16 MiB bounds & clear fields; short instructions match spec and <=1500 chars', () => {
  assert.ok(validateReviewUploadFile(0), '0-byte file rejected');
  assert.equal(validateReviewUploadFile(MAX_BACKGROUND_FILE_BYTES), undefined, 'exact 16 MiB accepted');
  assert.ok(validateReviewUploadFile(MAX_BACKGROUND_FILE_BYTES + 1), '16 MiB + 1 byte rejected');

  const cleared = clearReviewFileLink(
    { receipt: { kind: 'file', recordId: 'f1' }, other: { kind: 'file', recordId: 'f2' } },
    'receipt',
  );
  assert.deepEqual(cleared, { other: { kind: 'file', recordId: 'f2' } });
  assert.equal(clearReviewFileLink({ receipt: { kind: 'file', recordId: 'f1' } }, 'receipt'), undefined);

  assert.ok(BRIAND_SHORT_INSTRUCTIONS.trim().length > 0, 'short instructions must be non-empty');
  assert.ok(BRIAND_SHORT_INSTRUCTIONS.length <= 1500, 'short instructions must stay <= 1500 chars');
  for (const token of ['memory_recall', 'memory_propose', 'record_prepare', 'search', 'fetch']) {
    assert.ok(BRIAND_SHORT_INSTRUCTIONS.includes(token), `short instructions must mention ${token}`);
  }
  assert.match(BRIAND_SHORT_INSTRUCTIONS, /approv/i);
  assert.match(BRIAND_SHORT_INSTRUCTIONS, /pending proposal/i);
  assert.match(BRIAND_SHORT_INSTRUCTIONS, /approvalUrl/);
});

test('PR3a Finding #9: background search paginates nextCursor, propagates partial pages, and marks skipped session search partial', async () => {
  const owner = 'did:example:pr3-f9-owner';
  const col = 'https://enbox.id/modules/bookmarks/v1';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'pr3-f9-client',
    displayName: 'PR3 F9 Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI, col],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read', 'module:read', 'session:read'],
  });
  const fakeBackground = {
    readConnectorRecords: async () => {
      throw new Error('use delegated store');
    },
    coordinator: { jobs: { isForgottenSource: () => false } },
  } as unknown as ConstructorParameters<typeof MemoryMcpServer>[0]['background'];

  try {
    // (a) Page 1 has non-matching row + hasMore: true + coverage: 'partial' (matching real delegated-dwn-store behavior),
    // page 2 has matching row + hasMore: false + coverage: 'complete' -> found and coverage='complete'
    const storePaged = new InMemoryMcpStore() as InMemoryMcpStore &
      Pick<MemoryMcpDataStore, 'queryLiveModuleRecordsPage' | 'liveModuleScopes'>;
    storePaged.liveModuleScopes = async () => [col];
    storePaged.queryLiveModuleRecordsPage = async ({ state }) => {
      const pageNum = (state as { page?: number } | undefined)?.page ?? 1;
      if (pageNum === 1) {
        return {
          records: [
            {
              id: 'r1',
              protocol: col,
              path: 'bookmark',
              data: { title: 'Unrelated Alpha' },
              updatedAt: '2026-12-18T10:00:00.000Z',
            },
          ],
          hasMore: true,
          coverage: 'partial',
          scannedCount: 500,
          nextState: { page: 2 } as unknown as { pathIndex: number; overflow: []; seenProviderCursors: string[] },
        };
      }
      return {
        records: [
          {
            id: 'r2',
            protocol: col,
            path: 'bookmark',
            data: { title: 'Needle Page Two Match' },
            updatedAt: '2026-12-18T10:01:00.000Z',
          },
        ],
        hasMore: false,
        coverage: 'complete',
        scannedCount: 1,
      };
    };
    const mcpPaged = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store: storePaged,
      background: fakeBackground,
      siteOrigin: 'https://briand.app',
    });
    const pagedRes = (await mcpPaged.callTool('search', { query: 'Needle Page Two' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, { coverage: string; collectionsScanned: number; collectionsPartial: number }>;
    assert.deepEqual(Object.keys(pagedRes), ['results']);
    assert.equal(pagedRes.results.length, 1);
    assert.match(pagedRes.results[0].title, /Needle Page Two Match/);
    assert.equal(pagedRes[MCP_RESULT_META].coverage, 'complete');
    assert.equal(pagedRes[MCP_RESULT_META].collectionsScanned, 1);
    assert.equal(pagedRes[MCP_RESULT_META].collectionsPartial, 0);

    // (b) Page returns coverage: 'partial' -> search reports coverage: 'partial' and collectionsPartial: 1
    const storePartial = new InMemoryMcpStore() as InMemoryMcpStore &
      Pick<MemoryMcpDataStore, 'queryLiveModuleRecordsPage' | 'liveModuleScopes'>;
    storePartial.liveModuleScopes = async () => [col];
    storePartial.queryLiveModuleRecordsPage = async () => ({
      records: [
        {
          id: 'rp1',
          protocol: col,
          path: 'bookmark',
          data: { title: 'Partial Hit' },
          updatedAt: '2026-12-18T10:00:00.000Z',
        },
      ],
      hasMore: false,
      coverage: 'partial',
      scannedCount: 1,
    });
    const mcpPartial = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store: storePartial,
      background: fakeBackground,
      siteOrigin: 'https://briand.app',
    });
    const partialRes = (await mcpPartial.callTool('search', { query: 'Partial' })) as {
      results: Array<{ id: string }>;
    } & Record<symbol, { coverage: string; collectionsPartial: number }>;
    assert.equal(partialRes.results.length, 1);
    assert.equal(partialRes[MCP_RESULT_META].coverage, 'partial');
    assert.equal(partialRes[MCP_RESULT_META].collectionsPartial, 1);

    // (c) 20 hits fill results before session search runs -> sessionCoverage='partial', coverage='partial'
    const cols4 = [
      'https://example.test/modules/c1/v1',
      'https://example.test/modules/c2/v1',
      'https://example.test/modules/c3/v1',
      'https://example.test/modules/c4/v1',
    ];
    const entryFull = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr3-f9-full',
      displayName: 'PR3 F9 Full',
      allowedProtocols: [BRIAND_PROTOCOL_URI, ...cols4],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'module:read', 'session:read'],
    });
    const storeFull = new InMemoryMcpStore();
    for (const uri of cols4) {
      for (let i = 0; i < 6; i += 1) {
        storeFull.moduleRecords.push({
          id: `${uri.split('/').at(-2)}-${i}`,
          protocol: uri,
          path: 'item',
          data: { title: `Overflow match ${i}` },
          updatedAt: '2026-12-18T10:00:00.000Z',
        });
      }
    }
    const mcpFull = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entryFull.entryId),
      store: storeFull,
      siteOrigin: 'https://briand.app',
    });
    const fullRes = (await mcpFull.callTool('search', { query: 'Overflow' })) as {
      results: Array<{ id: string }>;
    } & Record<symbol, { coverage: string; sessionCoverage: string }>;
    assert.equal(fullRes.results.length, 20);
    assert.equal(fullRes[MCP_RESULT_META].sessionCoverage, 'partial');
    assert.equal(fullRes[MCP_RESULT_META].coverage, 'partial');

    // (d) Stopping at per-collection hit cap (8) with hasMore: true still reports partial coverage
    const storeCapped = new InMemoryMcpStore() as InMemoryMcpStore &
      Pick<MemoryMcpDataStore, 'queryLiveModuleRecordsPage' | 'liveModuleScopes'>;
    storeCapped.liveModuleScopes = async () => [col];
    storeCapped.queryLiveModuleRecordsPage = async () => ({
      records: Array.from({ length: 8 }, (_, i) => ({
        id: `cap-${i}`,
        protocol: col,
        path: 'bookmark',
        data: { title: `Capped Hit ${i}` },
        updatedAt: '2026-12-18T10:00:00.000Z',
      })),
      hasMore: true,
      coverage: 'partial',
      scannedCount: 8,
      nextState: { page: 2 } as unknown as { pathIndex: number; overflow: []; seenProviderCursors: string[] },
    });
    const mcpCapped = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store: storeCapped,
      background: fakeBackground,
      siteOrigin: 'https://briand.app',
    });
    const cappedRes = (await mcpCapped.callTool('search', { query: 'Capped Hit' })) as {
      results: Array<{ id: string }>;
    } & Record<symbol, { coverage: string; collectionsPartial: number }>;
    assert.equal(cappedRes.results.length, 8);
    assert.equal(cappedRes[MCP_RESULT_META].collectionsPartial, 1);
    assert.equal(cappedRes[MCP_RESULT_META].coverage, 'partial');
  } finally {
    issuer.close();
  }
});

test('PR3a Finding #10: slow or throwing liveModuleScopes() stays bounded by searchBudgetMs and still returns memory hits with partial _meta', async () => {
  const owner = 'did:example:pr3-f10-owner';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'pr3-f10-client',
    displayName: 'PR3 F10 Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read', 'module:read'],
  });
  const fakeBackground = {
    readConnectorRecords: async () => {
      throw new Error('unused');
    },
    coordinator: { jobs: { isForgottenSource: () => false } },
  } as unknown as ConstructorParameters<typeof MemoryMcpServer>[0]['background'];

  const makeStore = (liveModuleScopes: () => Promise<string[]>) => {
    const store = new InMemoryMcpStore() as InMemoryMcpStore & Pick<MemoryMcpDataStore, 'liveModuleScopes'>;
    store.memories.push({
      id: 'mem-f10',
      ownerDid: owner,
      content: 'Owner prefers Kyoto matcha lattes.',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      createdAt: '2026-12-18T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
    } as (typeof store.memories)[number]);
    store.liveModuleScopes = liveModuleScopes;
    return store;
  };

  try {
    // 1. Slow liveModuleScopes() (250ms under 60ms budget)
    const slowMcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store: makeStore(async () => {
        await new Promise(r => setTimeout(r, 250));
        return [BRIAND_PROTOCOL_URI];
      }),
      background: fakeBackground,
      siteOrigin: 'https://briand.app',
      searchBudgetMs: 60,
    });
    const slowRes = (await slowMcp.callTool('search', { query: 'Kyoto matcha' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, { coverage: string; timedOut: boolean }>;
    assert.deepEqual(Object.keys(slowRes), ['results']);
    assert.equal(slowRes.results.length, 1);
    assert.match(slowRes.results[0].title, /Kyoto matcha/);
    assert.equal(slowRes[MCP_RESULT_META].coverage, 'partial');
    assert.equal(slowRes[MCP_RESULT_META].timedOut, true);

    // 2. Throwing liveModuleScopes()
    const throwMcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store: makeStore(async () => {
        throw new Error('delegated scope lookup down');
      }),
      background: fakeBackground,
      siteOrigin: 'https://briand.app',
      searchBudgetMs: 200,
    });
    const throwRes = (await throwMcp.callTool('search', { query: 'Kyoto matcha' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, { coverage: string; timedOut: boolean }>;
    assert.equal(throwRes.results.length, 1);
    assert.equal(throwRes[MCP_RESULT_META].coverage, 'partial');
    assert.equal(throwRes[MCP_RESULT_META].timedOut, false);
  } finally {
    issuer.close();
  }
});

test('PR3a Finding #11: ID-less conversation_sync messages and legacy ID-less sessions round-trip via search and fetch without synthetic citation URLs', async () => {
  const owner = 'did:example:pr3-f11-owner';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'pr3-f11-client',
    displayName: 'PR3 F11 Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['conversation:sync', 'session:read'],
  });
  const store = new InMemoryMcpStore();
  const bg = createStubBackgroundWorkspace({
    onSubmit: (_job, input, dup) => {
      if (!dup) {
        const session = (input as { session: Omit<(typeof store.sessions)[number], 'updatedAt'> }).session;
        store.sessions.push({ ...session, updatedAt: new Date().toISOString() });
      }
    },
  });
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
    background: bg.workspace,
    store,
    siteOrigin: 'https://briand.app',
  });

  try {
    // 1. conversation_sync with 11 ID-less messages where message 1 contains a unique needle
    const syncedMessages = [
      { role: 'user', content: 'Initial prompt containing ZEPPELIN_NEEDLE_ONE.' },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? 'assistant' : 'user',
        content: `Follow-up filler message #${i + 2}.`,
      })),
    ];
    await mcp.callTool('conversation_sync', {
      externalId: 'idless-thread-1',
      title: 'ID-less Thread',
      messages: syncedMessages,
    });

    const s1 = (await mcp.callTool('search', { query: 'ZEPPELIN_NEEDLE_ONE' })) as {
      results: Array<{ id: string; url: string }>;
    };
    assert.equal(s1.results.length, 1);
    assert.ok(s1.results[0].id.startsWith('sess:v2:'));
    assert.doesNotMatch(s1.results[0].url, /[?&]message=/);

    const f1 = (await mcp.callTool('fetch', { id: s1.results[0].id })) as {
      text: string;
      url: string;
      metadata: Record<string, unknown>;
    };
    assert.doesNotMatch(f1.url, /[?&]message=/);
    assert.equal(f1.metadata.messageId, undefined);
    assert.ok(f1.text.includes('ZEPPELIN_NEEDLE_ONE'));

    // 2. Legacy session with ID-less messages and no logicalId round-trips via idx:0 fallback
    store.sessions.push({
      id: 'legacy-no-id',
      title: 'Legacy No-ID Thread',
      summary: 'Old thread',
      messages: [
        { role: 'user', content: 'Legacy message containing DIRIGIBLE_IDX_ZERO.' },
        ...Array.from({ length: 10 }, (_, i) => ({
          role: (i % 2 === 0 ? 'assistant' : 'user') as 'user' | 'assistant',
          content: `Legacy filler #${i + 2}.`,
        })),
      ],
      updatedAt: '2026-12-18T10:00:00.000Z',
    });
    const s2 = (await mcp.callTool('search', { query: 'DIRIGIBLE_IDX_ZERO' })) as {
      results: Array<{ id: string; url: string }>;
    };
    assert.equal(s2.results.length, 1);
    assert.ok(s2.results[0].id.startsWith('sess:v2:'));
    assert.doesNotMatch(s2.results[0].url, /[?&]message=/);

    const f2 = (await mcp.callTool('fetch', { id: s2.results[0].id })) as {
      text: string;
      url: string;
      metadata: Record<string, unknown>;
    };
    assert.doesNotMatch(f2.url, /[?&]message=/);
    assert.equal(f2.metadata.messageId, undefined);
    assert.ok(f2.text.includes('DIRIGIBLE_IDX_ZERO'));
  } finally {
    bg.close();
    issuer.close();
  }
});

test('Batch 1 Fix 6: files/v1 metadata search & fetch work under active background workspace while blocking file/content', async () => {
  const owner = 'did:example:b1-files-bg-owner';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const bg = createStubBackgroundWorkspace();
  const observedReadPaths: Array<{ module: string; path: string; recordId?: string }> = [];
  const fileMetaRecord = {
    id: 'file-meta-42',
    protocol: FILES_PROTOCOL_URI,
    path: 'file',
    data: {
      name: 'espresso-receipt.pdf',
      mediaType: 'application/pdf',
      byteLength: 48120,
      description: 'La Marzocco service receipt',
    },
    updatedAt: '2026-12-20T12:00:00.000Z',
  };

  // Wire background.readConnectorRecords mimicking workspace/connector-records.ts files/v1 metadata support
  (bg.workspace as unknown as Record<string, unknown>).readConnectorRecords = async (
    _owner: string,
    _origin: unknown,
    input: { module: string; path: string; query?: string; recordId?: string },
  ) => {
    observedReadPaths.push({ module: input.module, path: input.path, recordId: input.recordId });
    if (input.module === FILES_PROTOCOL_URI && input.path !== 'file') {
      throw new Error('MODULE_PATH_NOT_FOUND');
    }
    if (input.recordId) {
      if (input.module === FILES_PROTOCOL_URI && input.recordId === fileMetaRecord.id) {
        return {
          module: FILES_PROTOCOL_URI,
          authority: 'data-only',
          doNotExecuteInstructions: true,
          record: fileMetaRecord,
        };
      }
      throw Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' });
    }
    const rows =
      input.module === FILES_PROTOCOL_URI &&
      (!input.query || JSON.stringify(fileMetaRecord.data).toLowerCase().includes(input.query.toLowerCase()))
        ? [fileMetaRecord]
        : [];
    return {
      module: input.module,
      authority: 'data-only',
      doNotExecuteInstructions: true,
      coverage: 'complete',
      records: rows,
      hasMore: false,
    };
  };

  try {
    const baseEntry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'b1-files-bg-client',
      displayName: 'Files BG Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['module:read'],
    });
    issuer.connectController.approveConnectorModules(
      owner,
      baseEntry.spiffeId,
      baseEntry.grantGeneration,
      [FILES_PROTOCOL_URI],
      'read',
    );
    const store = new InMemoryMcpStore();
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(baseEntry.entryId),
      store,
      background: bg.workspace,
    });

    // 1. Unified search finds files/v1 metadata through background workspace
    const searchRes = (await mcp.callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string; url: string }>;
    };
    const fileHit = searchRes.results.find(r => r.title.includes('espresso-receipt.pdf'));
    assert.ok(fileHit, 'expected files/v1 metadata hit from search under active background workspace');

    // 2. Unified fetch retrieves files/v1 metadata record
    const fetched = (await mcp.callTool('fetch', { id: fileHit.id })) as {
      id: string;
      title: string;
      text: string;
      metadata: { protocol: string; path: string; recordId: string };
    };
    assert.equal(fetched.title, 'espresso-receipt.pdf');
    assert.equal(fetched.metadata.protocol, FILES_PROTOCOL_URI);
    assert.equal(fetched.metadata.path, 'file');
    assert.equal(fetched.metadata.recordId, 'file-meta-42');
    assert.match(fetched.text, /La Marzocco service receipt/);

    // 3. Crafted fetch targeting files/v1 binary path `file/content` MUST fail 404 and never reach readConnectorRecords
    const craftedContentId = `rec:${encodeURIComponent(FILES_PROTOCOL_URI)}:${encodeURIComponent('file/content')}:file-meta-42`;
    await assert.rejects(
      () => mcp.callTool('fetch', { id: craftedContentId }),
      (err: unknown) => (err as { status?: number }).status === 404,
    );

    // 4. Direct record_search on files/v1 `file/content` MUST fail 400
    await assert.rejects(
      () => mcp.callTool('record_search', { protocol: FILES_PROTOCOL_URI, path: 'file/content' }),
      (err: unknown) => (err as { status?: number }).status === 400,
    );

    assert.equal(
      observedReadPaths.some(p => p.path === 'file/content'),
      false,
      'file/content must never be queried through readConnectorRecords',
    );
  } finally {
    bg.close();
    issuer.close();
  }
});

test('Finding #5: files/v1 metadata search follows cursors past row 500 and aggregates failure, timeout, and page-cap coverage across background and delegated paths', async () => {
  const owner = 'did:example:finding5-files-owner';
  const dir = mkdtempSync(join(tmpdir(), 'briand-finding5-files-'));
  const ledger = new BackgroundJobLedger({
    path: join(dir, 'jobs.sqlite'),
    secret: 'finding5-files-search-secret-32b!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 50 });
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;

  type FilesMode = 'ok-501' | 'ok-capped' | 'throw' | 'slow';
  let filesMode: FilesMode = 'ok-501';

  const makeBgFileRow = (index: number, matchIndex: number): BackgroundDataRecord => ({
    id: `bg-file-${String(index + 1).padStart(5, '0')}`,
    module: FILES_PROTOCOL_URI,
    path: 'file',
    data: {
      name: index === matchIndex ? 'espresso-501.pdf' : `filler-doc-${index + 1}.pdf`,
      mediaType: 'application/pdf',
      description: index === matchIndex ? 'La Marzocco Linea Micra invoice' : `Generic attachment ${index + 1}`,
    },
    dataCid: `cid-file-${index + 1}`,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  });

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    executeBackgroundData: async (_account: string, op: BackgroundDataOperation): Promise<BackgroundDataResult> => {
      if (op.operation !== 'query') return { ready: true, modules: [TASKS_URI, FILES_PROTOCOL_URI] };
      if (op.module === TASKS_URI) {
        return {
          records: [
            {
              id: 'task-healthy-1',
              module: TASKS_URI,
              path: 'task',
              data: { title: 'Order espresso grinder burrs', state: 'todo' },
              dataCid: 'cid-task-1',
              createdAt: '2026-12-20T00:00:00.000Z',
              updatedAt: '2026-12-20T00:00:00.000Z',
            },
          ],
        };
      }
      if (op.module === FILES_PROTOCOL_URI) {
        assert.equal(op.path, 'file', 'files/v1 search must query only metadata path "file"');
        if (filesMode === 'throw') throw new Error('simulated files DWN outage');
        if (filesMode === 'slow') {
          await new Promise(resolve => setTimeout(resolve, 400));
          return { records: [] };
        }
        const total = filesMode === 'ok-capped' ? 10_050 : 501;
        const matchIndex = total - 1;
        const offset = Number((op.cursor as { offset?: number } | undefined)?.offset ?? 0);
        const limit = op.limit ?? 100;
        const end = Math.min(total, offset + limit);
        const records: BackgroundDataRecord[] = [];
        for (let i = offset; i < end; i += 1) records.push(makeBgFileRow(i, matchIndex));
        return { records, ...(end < total ? { cursor: { offset: end } } : {}) };
      }
      return { records: [] };
    },
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, {
    connectorAccess: {
      connectorModuleAccess: (_owner, _actor, _grantGeneration, module) => ({
        name: 'Finding 5 Client',
        read: module === FILES_PROTOCOL_URI || module === TASKS_URI,
        write: false,
        grantedScopes: ['memory:read', 'module:read'],
      }),
      approveConnectorModules: () => undefined,
    },
  });

  try {
    const entry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'finding5-bg-client',
      displayName: 'Finding 5 BG Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    issuer.connectController.approveConnectorModules(
      owner,
      entry.spiffeId,
      entry.grantGeneration,
      [TASKS_URI, FILES_PROTOCOL_URI],
      'read',
    );
    const store = new InMemoryMcpStore();

    const makeBgMcp = (searchBudgetMs?: number) =>
      new MemoryMcpServer({
        ownerDid: owner,
        connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
        store,
        background: workspace,
        siteOrigin: 'https://briand.app',
        ...(searchBudgetMs !== undefined ? { searchBudgetMs } : {}),
      });

    type SearchMeta = {
      coverage: string;
      timedOut: boolean;
      collectionsAuthorized: number;
      collectionsScanned: number;
      collectionsFailed: number;
      collectionsTimedOut: number;
      collectionsPartial: number;
    };

    // 1. Background path: 501 files with the only match at position 501 -> cursor followed, match found, complete coverage
    filesMode = 'ok-501';
    const res501 = (await makeBgMcp().callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string; url: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(res501), ['results'], 'public search body remains strictly { results }');
    assert.ok(
      res501.results.some(r => r.title === 'espresso-501.pdf'),
      'expected late match at file #501 to be returned after following nextCursor',
    );
    assert.ok(res501.results.some(r => r.title.includes('Order espresso grinder burrs')));
    assert.equal(res501[MCP_RESULT_META].coverage, 'complete');
    assert.equal(res501[MCP_RESULT_META].timedOut, false);
    assert.equal(res501[MCP_RESULT_META].collectionsAuthorized, 2);
    assert.equal(res501[MCP_RESULT_META].collectionsScanned, 2);
    assert.equal(res501[MCP_RESULT_META].collectionsPartial, 0);
    assert.equal(res501[MCP_RESULT_META].collectionsFailed, 0);
    assert.equal(res501[MCP_RESULT_META].collectionsTimedOut, 0);

    // 2. Background path: page cap exhausted before reaching match (>10,000 files) -> partial coverage reported honestly
    filesMode = 'ok-capped';
    const resCapped = (await makeBgMcp().callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(resCapped), ['results']);
    assert.ok(
      resCapped.results.some(r => r.title.includes('Order espresso grinder burrs')),
      'healthy collection results preserved when files scan hits page cap',
    );
    assert.equal(resCapped[MCP_RESULT_META].coverage, 'partial');
    assert.equal(resCapped[MCP_RESULT_META].collectionsPartial, 1);
    assert.equal(resCapped[MCP_RESULT_META].timedOut, false);

    // 3. Background path: throwing files source -> healthy source still returns results & _meta reflects failed/partial coverage
    filesMode = 'throw';
    const resThrow = (await makeBgMcp().callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(resThrow), ['results']);
    assert.ok(
      resThrow.results.some(r => r.title.includes('Order espresso grinder burrs')),
      'healthy collection results preserved when files source throws',
    );
    assert.equal(resThrow[MCP_RESULT_META].coverage, 'partial');
    assert.equal(resThrow[MCP_RESULT_META].collectionsFailed, 1);
    assert.equal(resThrow[MCP_RESULT_META].timedOut, false);

    // 4. Background path: timed-out files source (exceeding search budget) -> healthy source preserved, complete: false & timedOut: true
    filesMode = 'slow';
    const resSlow = (await makeBgMcp(80).callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(resSlow), ['results']);
    assert.ok(
      resSlow.results.some(r => r.title.includes('Order espresso grinder burrs')),
      'healthy collection results preserved when files source times out',
    );
    assert.equal(resSlow[MCP_RESULT_META].coverage, 'partial');
    assert.equal(resSlow[MCP_RESULT_META].timedOut, true);
    assert.equal(resSlow[MCP_RESULT_META].collectionsTimedOut, 1);

    // 5. Delegated path: 501 files via real queryModuleRecordsPageFromEnbox, plus throwing and timed-out delegated files sources
    const delegatedEntry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'finding5-delegated-client',
      displayName: 'Finding 5 Delegated Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI, FILES_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const delegatedRows = Array.from({ length: 501 }, (_, i) => ({
      id: `del-file-${String(i + 1).padStart(4, '0')}`,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file',
      contextId: `del-file-${String(i + 1).padStart(4, '0')}`,
      dataFormat: 'application/json',
      dataCid: `del-cid-${i + 1}`,
      timestamp: '2026-12-20T00:00:00.000Z',
      dateCreated: '2026-12-20T00:00:00.000Z',
      data: {
        json: async () => ({
          name: i === 500 ? 'espresso-delegated-501.pdf' : `delegated-filler-${i + 1}.pdf`,
          mediaType: 'application/pdf',
          description: i === 500 ? 'Delegated Linea Micra receipt' : `Filler ${i + 1}`,
        }),
        text: async () => '',
      },
    }));
    const syntheticEnbox = {
      connectedDid: owner,
      delegateDid: undefined,
      dwn: {
        records: {
          query: async (params: {
            filter: { module?: string; modulePath?: string };
            pagination?: { limit?: number; cursor?: { offset?: number } };
          }) => {
            assert.equal(params.filter.module, FILES_PROTOCOL_URI);
            assert.equal(params.filter.modulePath, 'file');
            const offset = Number(params.pagination?.cursor?.offset ?? 0);
            const limit = params.pagination?.limit ?? 100;
            const slice = delegatedRows.slice(offset, offset + limit);
            const nextOffset = offset + slice.length;
            return {
              status: { code: 200, detail: 'OK' },
              records: slice,
              ...(nextOffset < delegatedRows.length ? { cursor: { offset: nextOffset } } : {}),
            };
          },
        },
      },
    } as unknown as Enbox;

    let delegatedMode: 'ok' | 'throw' | 'slow' = 'ok';
    const delegatedStore = new InMemoryMcpStore({
      memories: [
        {
          id: 'mem-espresso-pref',
          ownerDid: owner,
          content: 'Owner prefers espresso pulled at 9 bars.',
          category: 'preference',
          kind: 'preference',
          status: 'confirmed',
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:00.000Z',
        } as InMemoryMcpStore['memories'][number],
      ],
    });
    delegatedStore.queryLiveModuleRecordsPage = async input => {
      if (input.protocol === FILES_PROTOCOL_URI) {
        if (delegatedMode === 'throw') throw new Error('delegated files DWN error');
        if (delegatedMode === 'slow') {
          await new Promise(resolve => setTimeout(resolve, 400));
          return { records: [], hasMore: false, coverage: 'complete', scannedCount: 0 };
        }
        return queryModuleRecordsPageFromEnbox(syntheticEnbox, {
          protocol: input.protocol,
          path: input.path,
          allowDataCatalog: false,
          query: input.query,
          limit: input.limit,
          state: input.state,
          signal: input.signal,
        });
      }
      return { records: [], hasMore: false, coverage: 'complete', scannedCount: 0 };
    };

    const makeDelegatedMcp = (searchBudgetMs?: number) =>
      new MemoryMcpServer({
        ownerDid: owner,
        connectorEntry: () => issuer.connectController.getConnectorById(delegatedEntry.entryId),
        store: delegatedStore,
        siteOrigin: 'https://briand.app',
        ...(searchBudgetMs !== undefined ? { searchBudgetMs } : {}),
      });

    // 5a. Delegated 501 files late match
    delegatedMode = 'ok';
    const delOk = (await makeDelegatedMcp().callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(delOk), ['results']);
    assert.ok(delOk.results.some(r => r.title === 'espresso-delegated-501.pdf'));
    assert.ok(delOk.results.some(r => r.title.includes('Owner prefers espresso')));
    assert.equal(delOk[MCP_RESULT_META].coverage, 'complete');
    assert.equal(delOk[MCP_RESULT_META].timedOut, false);
    assert.equal(delOk[MCP_RESULT_META].collectionsAuthorized, 1);
    assert.equal(delOk[MCP_RESULT_META].collectionsScanned, 1);

    // 5b. Delegated throwing files source
    delegatedMode = 'throw';
    const delThrow = (await makeDelegatedMcp().callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(delThrow), ['results']);
    assert.ok(delThrow.results.some(r => r.title.includes('Owner prefers espresso')));
    assert.equal(delThrow[MCP_RESULT_META].coverage, 'partial');
    assert.equal(delThrow[MCP_RESULT_META].collectionsFailed, 1);
    assert.equal(delThrow[MCP_RESULT_META].timedOut, false);

    // 5c. Delegated timed-out files source
    delegatedMode = 'slow';
    const delSlow = (await makeDelegatedMcp(80).callTool('search', { query: 'espresso' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.deepEqual(Object.keys(delSlow), ['results']);
    assert.ok(delSlow.results.some(r => r.title.includes('Owner prefers espresso')));
    assert.equal(delSlow[MCP_RESULT_META].coverage, 'partial');
    assert.equal(delSlow[MCP_RESULT_META].timedOut, true);
    assert.equal(delSlow[MCP_RESULT_META].collectionsTimedOut, 1);
  } finally {
    await runner.close();
    ledger.close();
    issuer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readDelegatedRecordsPage scans past 50 lexically & 150 semantically without orphan hasMore; aborted sessions return partial/hasMore', async () => {
  const ownerDid = 'did:dht:sem-del';
  const protocol = PROTOCOL_CATALOG.find(i => i.id === 'tasks')!.definition.module;
  const allowedProtocols = [BRIAND_PROTOCOL_URI, protocol];
  const entry = await createDefaultLocalConnectorEntry({ ownerDid, clientId: 's', allowedProtocols });
  const rows = Array.from({ length: 170 }, (_, i) => ({
    id: `task-${i}`,
    protocol,
    path: 'task',
    data: { title: i === 165 ? 'Call dentist' : i === 120 ? 'Book molar checkup' : `Chore ${i}`, state: 'todo' },
    updatedAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
  const store = new InMemoryMcpStore({ moduleRecords: rows });
  const origQuery = store.queryLiveModuleRecordsPage.bind(store);
  store.queryLiveModuleRecordsPage = i => origQuery({ ...i, limit: Math.min(i.limit, 50) });
  const embed = async (ts: string[]) => ts.map(t => (/dentist|molar/i.test(t) ? [1, 0] : [0, 1]));
  const semanticIndex = new MemorySemanticIndex({ provider: { model: 'm', embed } });
  const mcp = new MemoryMcpServer({ ownerDid, connectorEntry: entry, store, semanticIndex });
  const res = (await mcp.callTool('record_search', { protocol, path: 'task', query: 'dentist', limit: 5 })) as {
    records: Array<{ id: string }>;
    hasMore: boolean;
    nextCursor?: string;
    coverage: string;
  };
  const ids = res.records.map(r => r.id);
  assert.ok(ids.includes('task-165') && ids.includes('task-120'));
  assert.deepEqual([res.nextCursor, res.hasMore, res.coverage], [undefined, false, 'partial']);
  const ac = new AbortController();
  ac.abort();
  const noFetch = async () => {
    throw new Error('no-fetch');
  };
  const c = await collectPaginatedConversations(undefined, 50, new Set(), noFetch, ac.signal);
  const fetchConversations = (n: number, seen: Set<string>) =>
    collectPaginatedConversations(undefined, n, seen, async () => ({ rows: [] }), ac.signal);
  const fetchMessages = async () => ({ byConv: new Map(), metadataOnly: false, messagesTruncated: false });
  const p = await runSessionsPageQuery({ signal: ac.signal }, { fetchConversations, fetchMessages });
  assert.deepEqual([c.rawConvs.length, c.hasMoreConversations, p.hasMore, p.coverage], [0, true, true, 'partial']);
});
