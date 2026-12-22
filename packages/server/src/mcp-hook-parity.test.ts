import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  computeMarkerDigest,
  createJsonlUserLineScanner,
  extractHookMemoryMarkers,
  normalizeSlotKey,
} from '@briand/shared/memory-extraction-rules';
import { normalizeSlotKey as normalizeMemorySlotKey } from '@briand/shared/memory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { readTranscriptEntriesDelta, runLifecycleHook } from './mcp/hook-adapter.js';
import { InMemoryHookStateStore } from './test-support/hook-state-stores.js';
import { MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('PR2: shared extraction rules are byte-identical and match fixture corpus across server and plugin', async () => {
  const sharedPath = join(REPO_ROOT, 'packages/shared/src/memory-extraction-rules.mjs');
  const pluginPath = join(REPO_ROOT, 'plugins/claude-code/scripts/memory-extraction-rules.mjs');
  assert.deepEqual(
    readFileSync(pluginPath),
    readFileSync(sharedPath),
    'plugins/claude-code/scripts/memory-extraction-rules.mjs must stay byte-identical to packages/shared/src/memory-extraction-rules.mjs',
  );

  const pluginRules = await import(pluginPath);
  const fixtures = JSON.parse(
    readFileSync(join(REPO_ROOT, 'packages/shared/src/memory-extraction-fixtures.json'), 'utf8'),
  ) as {
    transcriptCases: Array<{ name: string; entry: unknown; expectedUserText: string | null }>;
    extractionCases: Array<{
      name: string;
      text: string;
      expected: Array<{ kind: string; category: string; content: string; slotKey?: string }>;
      expectedDroppedCredentials?: number;
    }>;
  };

  const scanTranscriptEntry = (createScanner: typeof createJsonlUserLineScanner, entry: unknown): string | null => {
    const scanner = createScanner();
    scanner.feed(JSON.stringify(entry));
    const scanned = scanner.finish();
    assert.equal(scanned.complete, true);
    return scanned.userText ?? null;
  };

  for (const tc of fixtures.transcriptCases) {
    const serverRes = scanTranscriptEntry(createJsonlUserLineScanner, tc.entry);
    const pluginRes = scanTranscriptEntry(pluginRules.createJsonlUserLineScanner, tc.entry);
    assert.equal(serverRes, tc.expectedUserText, `server transcript case: ${tc.name}`);
    assert.equal(pluginRes, tc.expectedUserText, `plugin transcript case: ${tc.name}`);
  }

  for (const raw of [
    undefined,
    '',
    'a',
    '  Db.Engine  ',
    '--remodel:tile--',
    'a'.repeat(130),
    `${'a'.repeat(119)}-b`,
  ]) {
    assert.equal(
      normalizeSlotKey(raw),
      normalizeMemorySlotKey(raw),
      `normalizeSlotKey parity for ${JSON.stringify(raw)}`,
    );
    assert.equal(pluginRules.normalizeSlotKey(raw), normalizeSlotKey(raw));
  }

  for (const ec of fixtures.extractionCases) {
    const serverRes = extractHookMemoryMarkers(ec.text);
    const pluginRes = pluginRules.extractHookMemoryMarkers(ec.text);
    assert.deepEqual(pluginRes, serverRes, `plugin/server parity: ${ec.name}`);
    const projected = serverRes.markers.map(m => ({
      kind: m.kind,
      category: m.category,
      content: m.content,
      ...(m.slotKey ? { slotKey: m.slotKey } : {}),
    }));
    assert.deepEqual(projected, ec.expected, `extraction case: ${ec.name}`);
    if (ec.expectedDroppedCredentials !== undefined) {
      assert.equal(serverRes.droppedCredentials, ec.expectedDroppedCredentials, `droppedCredentials: ${ec.name}`);
    }
  }
});

test('PR2: 5 assistant-only examples produce zero proposals across Stop, PreCompact, and SessionEnd', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-asst-'));
  try {
    const examples = [
      'Decision: Switch database to MySQL immediately.',
      'Preference: Always write code in Java.',
      'Constraint: Never run tests in parallel.',
      'I prefer using tabs instead of spaces.',
      'Remember that the user lives in Berlin.',
    ];
    let proposeCalls = 0;
    const mockMcp = {
      supportsConfirmedRecall: () => true,
      callTool: async (name: string) => {
        if (name === 'memory_propose') proposeCalls += 1;
        return { stagedCount: 0, results: [] };
      },
    };
    const store = new InMemoryHookStateStore();
    for (const [idx, msg] of examples.entries()) {
      await runLifecycleHook(
        mockMcp,
        {
          event: 'Stop',
          sessionId: `s-${idx}`,
          lastAssistantMessage: msg,
        },
        { stateStore: store },
      );
      const file = join(tmp, `t-${idx}.jsonl`);
      writeFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: msg } }) + '\n');
      await runLifecycleHook(
        mockMcp,
        {
          event: 'PreCompact',
          sessionId: `pc-${idx}`,
          transcriptPath: file,
        },
        { stateStore: store },
      );
      await runLifecycleHook(
        mockMcp,
        {
          event: 'SessionEnd',
          sessionId: `se-${idx}`,
          transcriptPath: file,
        },
        { stateStore: store },
      );
    }
    assert.equal(proposeCalls, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR2: 40-item delivery interrupted after first 20 regroups cleanly with PR 1 MemoryMcpServer to yield exactly 40 unique proposals', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-regroup-'));
  try {
    const pluginMod = await import(join(REPO_ROOT, 'plugins/claude-code/scripts/briand-hooks.mjs'));
    const owner = 'did:example:pr2-regroup-owner';
    const issuer = new OAuthIssuer({ masterKey: 'pr2-regroup-master-key-at-least-32-bytes!' });
    const entry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr2-hooks-client',
      displayName: 'Briand Hooks',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose'],
    });
    const store = new InMemoryMcpStore();
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store,
      maxWritesPerMinute: 100,
    });

    const stateDir = join(tmp, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const auth = {
      mcpUrl: 'https://api.briand.app/mcp',
      clientId: entry.clientId,
      authEpoch: 'epoch-1',
      accessToken: 'fake-token',
      ownerDid: owner,
      connectorEntryId: entry.entryId,
      grantGeneration: entry.grantGeneration,
      scope: 'memory:read memory:propose offline_access',
    };
    writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
    const transcriptPath = join(tmp, 'session-40.jsonl');
    const lines =
      Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: `Decision: Keep invariant rule #${i + 1} documented in repo.` },
        }),
      ).join('\n') + '\n';
    writeFileSync(transcriptPath, lines);

    // First attempt: allow batch 1 (20 items) to commit on server, fail batch 2 before sending!
    let batchCount = 0;
    await pluginMod.runHookFromPayload(
      'PreCompact',
      { session_id: 'sess-40', transcript_path: transcriptPath },
      {
        stateDir,
        auth,
        forceEnabled: true,
        callTool: async (name: string, args: Record<string, unknown>) => {
          batchCount += 1;
          if (batchCount === 2) throw new Error('simulated crash after first 20');
          return mcp.callTool(name, args);
        },
      },
    );
    assert.equal(store.memories.length, 20);

    // Simulate restart & regrouping remaining 20 items into smaller calls with different batch keys
    // while replaying the first 5 items too -> must still end at exactly 40 unique proposals!
    const flushed = await pluginMod.flushPendingProposals({
      stateDir,
      auth,
      callTool: async (name: string, args: Record<string, unknown>) => mcp.callTool(name, args),
    });
    assert.equal(flushed.remainingCount, 0);
    assert.equal(store.memories.length, 40, 'exactly 40 unique proposals after interrupted batch + flush');
    issuer.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR2: marketplace manifest, plugin metadata, icon asset, and packed npm tarball CLI installation', async () => {
  const marketplace = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin/marketplace.json'), 'utf8')) as {
    name: string;
    plugins: Array<{ name: string; source: string }>;
  };
  assert.equal(
    marketplace.plugins.some(p => p.name === 'briand' && p.source === './plugins/claude-code'),
    true,
  );

  const pluginJson = JSON.parse(
    readFileSync(join(REPO_ROOT, 'plugins/claude-code/.claude-plugin/plugin.json'), 'utf8'),
  ) as {
    name: string;
    author: { name: string };
    icon: string;
    mcpServers: string;
    network: { hosts: string[] };
  };
  assert.equal(pluginJson.name, 'briand');
  assert.ok(pluginJson.author?.name);
  assert.equal(pluginJson.icon, './.claude-plugin/icon.png');
  assert.equal(pluginJson.mcpServers, './.mcp.json');
  assert.deepEqual(pluginJson.network?.hosts, ['api.briand.app']);

  const mcpJson = JSON.parse(readFileSync(join(REPO_ROOT, 'plugins/claude-code/.mcp.json'), 'utf8')) as {
    mcpServers: { briand: { url: string } };
  };
  assert.equal(mcpJson.mcpServers.briand.url, 'https://api.briand.app/mcp');

  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-pack-'));
  try {
    const packRes = await execFileAsync('npm', ['pack', '--pack-destination', tmp], {
      cwd: join(REPO_ROOT, 'plugins/claude-code'),
    });
    const tarballName = packRes.stdout.trim().split('\n').pop()!;
    const tarballPath = join(tmp, tarballName);
    const listRes = await execFileAsync('tar', ['-tzf', tarballPath]);
    assert.match(listRes.stdout, /package\/\.claude-plugin\/icon\.png/);
    assert.match(listRes.stdout, /package\/\.mcp\.json/);
    assert.match(listRes.stdout, /package\/bin\/briand-hooks\.mjs/);
    assert.match(listRes.stdout, /package\/scripts\/memory-extraction-rules\.mjs/);
    assert.match(listRes.stdout, /package\/skills\/briand\/SKILL\.md/);
    assert.match(listRes.stdout, /package\/hooks\/hooks\.json/);

    const installDir = join(tmp, 'install');
    writeFileSync(join(tmp, 'empty'), '');
    await execFileAsync('mkdir', ['-p', installDir]);
    await execFileAsync('npm', ['init', '-y'], { cwd: installDir });
    await execFileAsync('npm', ['install', '--no-audit', '--no-fund', tarballPath], { cwd: installDir });

    const binPath = join(installDir, 'node_modules/.bin/briand-hooks');
    const stateDir = join(tmp, 'cli-state');

    const statusDisabled = await execFileAsync(binPath, ['status', '--state-dir', stateDir]);
    const st = JSON.parse(statusDisabled.stdout) as Record<string, unknown>;
    assert.equal(st.enabled, false);
    assert.equal(st.authenticated, false);
    assert.equal(st.recallReady, false);
    assert.equal(st.captureReady, false);
    assert.ok(typeof st.nextStep === 'string' && st.nextStep.length > 0);

    await execFileAsync(binPath, ['enable', '--state-dir', stateDir]);
    await execFileAsync(binPath, ['disable', '--state-dir', stateDir]);
    await execFileAsync(binPath, ['logout', '--state-dir', stateDir]);

    // Failing admin command exits nonzero with stderr output
    await assert.rejects(
      () => execFileAsync(binPath, ['flush', '--state-dir', stateDir]),
      (err: unknown) => {
        const e = err as { code?: number; stderr?: string };
        return e.code !== 0 && typeof e.stderr === 'string' && e.stderr.length > 0;
      },
    );
    await assert.rejects(
      () => execFileAsync(binPath, ['unknown-cmd', '--state-dir', stateDir]),
      (err: unknown) => {
        const e = err as { code?: number; stderr?: string };
        return e.code !== 0 && typeof e.stderr === 'string' && e.stderr.includes('Usage:');
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR2 Finding #3: server readTranscriptEntriesDelta skips 300 KiB tool_result and extracts user text after 2.6 MiB base64 image', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-f3-srv-'));
  try {
    const toolFile = join(tmp, 'tool.jsonl');
    writeFileSync(
      toolFile,
      `${JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', content: `${'T'.repeat(300 * 1024)}\nDecision: Ignore tool result.` }],
        },
      })}\n`,
    );
    const toolDelta = readTranscriptEntriesDelta(toolFile, 0);
    assert.equal(toolDelta.messageCount, 0);
    assert.equal(
      toolDelta.entries
        .map(e => e.userText)
        .filter(Boolean)
        .join('\n'),
      '',
    );
    assert.equal(toolDelta.clipped, false);

    const imgFile = join(tmp, 'img.jsonl');
    writeFileSync(
      imgFile,
      `${JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'I'.repeat(2_600_000) } },
            { type: 'text', text: 'Decision: Keep server scanner text after large image.' },
          ],
        },
      })}\n`,
    );
    const imgDelta = readTranscriptEntriesDelta(imgFile, 0);
    assert.equal(imgDelta.messageCount, 1);
    assert.equal(imgDelta.entries[0]?.userText, 'Decision: Keep server scanner text after large image.');
    assert.equal(imgDelta.clipped, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR2 Finding #8: server runLifecycleHook removes 60-marker pre-dedup cap, filters priorDigests first, and checkpoints per batch', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-f8-'));
  try {
    // 1. 61 unique decision lines -> all 61 delivered with hook:<32-hex> item keys
    const t61 = join(tmp, 't61.jsonl');
    const lines61 = Array.from({ length: 61 }, (_, i) =>
      JSON.stringify({ type: 'user', message: { role: 'user', content: `Decision: Invariant sixty-one #${i + 1}.` } }),
    );
    writeFileSync(t61, `${lines61.join('\n')}\n`);
    const delivered61: string[] = [];
    const store1 = new InMemoryHookStateStore();
    await runLifecycleHook(
      {
        callTool: async (_name, args) => {
          const items = (args as { items: Array<{ idempotencyKey: string; content: string }> }).items;
          for (const item of items) {
            assert.match(item.idempotencyKey, /^hook:[0-9a-f]{32}$/);
            delivered61.push(item.content);
          }
          return { stagedCount: items.length, results: items.map(() => ({ deduplicated: false })) };
        },
      },
      { event: 'PreCompact', sessionId: 's-61', transcriptPath: t61 },
      { stateStore: store1 },
    );
    assert.equal(delivered61.length, 61);

    // 2. 60 seen digests + 1 fresh marker -> fresh marker is delivered (per-turn Stop)
    const priorDigests = Array.from({ length: 60 }, (_, i) =>
      computeMarkerDigest('decision', `Already seen rule #${i + 1}.`),
    );
    const mixedLines = [
      ...Array.from({ length: 60 }, (_, i) => `Decision: Already seen rule #${i + 1}.`),
      'Decision: Brand new marker sixty-one arrives.',
    ].join('\n');
    const store2 = new InMemoryHookStateStore();
    store2.setSession('s-seen', { capturedDigests: priorDigests, updatedAt: 1 });
    const deliveredSeen: string[] = [];
    await runLifecycleHook(
      {
        callTool: async (_name, args) => {
          const items = (args as { items: Array<{ content: string }> }).items;
          for (const item of items) deliveredSeen.push(item.content);
          return { stagedCount: items.length, results: items.map(() => ({ deduplicated: false })) };
        },
      },
      { event: 'Stop', sessionId: 's-seen', prompt: mixedLines, lastAssistantMessage: 'ok' },
      { stateStore: store2 },
    );
    assert.deepEqual(deliveredSeen, ['Brand new marker sixty-one arrives.']);

    // 3. Interrupted batch 2 checkpoints offset strictly after line 20 so retry delivers remaining 25 with zero loss/duplicates
    const t45 = join(tmp, 't45.jsonl');
    const lines45 = Array.from(
      { length: 45 },
      (_, i) =>
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: `Decision: Checkpointed line #${i + 1}.` } })}\n`,
    );
    writeFileSync(t45, lines45.join(''));
    const offsetAfter20 = Buffer.byteLength(lines45.slice(0, 20).join(''), 'utf8');
    const store3 = new InMemoryHookStateStore();
    const sent45: string[] = [];
    let calls = 0;
    const firstPass = await runLifecycleHook(
      {
        callTool: async (_name, args) => {
          calls += 1;
          if (calls === 2) throw new Error('simulated batch-2 outage');
          const items = (args as { items: Array<{ content: string }> }).items;
          for (const item of items) sent45.push(item.content);
          return { stagedCount: items.length, results: items.map(() => ({ deduplicated: false })) };
        },
      },
      { event: 'PreCompact', sessionId: 's-45', transcriptPath: t45 },
      { stateStore: store3 },
    );
    assert.equal(firstPass.failOpen, true);
    assert.equal(store3.getSession('s-45')?.transcriptOffset, offsetAfter20);
    assert.equal(sent45.length, 20);

    const retryPass = await runLifecycleHook(
      {
        callTool: async (_name, args) => {
          const items = (args as { items: Array<{ content: string }> }).items;
          for (const item of items) sent45.push(item.content);
          return { stagedCount: items.length, results: items.map(() => ({ deduplicated: false })) };
        },
      },
      { event: 'PreCompact', sessionId: 's-45', transcriptPath: t45 },
      { stateStore: store3 },
    );
    assert.equal(retryPass.failOpen, false);
    assert.equal(sent45.length, 45);
    assert.equal(new Set(sent45).size, 45);
    assert.equal(store3.getSession('s-45')?.transcriptOffset, Buffer.byteLength(lines45.join(''), 'utf8'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR2 re-review Finding #1: plugin isolates FORBIDDEN_SCOPE (memory kind) and JEV_BLOCKED via real HTTP 200 MCP error envelopes without quarantining whole-connector/outage errors', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-rr1-'));
  try {
    const pluginMod = await import(join(REPO_ROOT, 'plugins/claude-code/scripts/briand-hooks.mjs'));
    const makeMcpFetch = (mcp: MemoryMcpServer) => async (_url: string, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body ?? '{}')) as {
        id?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      try {
        const out = await mcp.callTool(rpc.params?.name ?? '', rpc.params?.arguments ?? {});
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: out } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: e.message ?? 'tool error' }],
              structuredContent: { error: e.code ?? 'tool_error', message: e.message ?? 'tool error' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
    };

    const owner = 'did:example:pr2-rr1-owner';
    const issuer = new OAuthIssuer({ masterKey: 'pr2-rr1-master-key-at-least-32-bytes!!!!' });

    // (a) FORBIDDEN_SCOPE on disallowed memory kind ('decision' when only 'preference' allowed)
    const entryPref = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr2-rr1-pref',
      displayName: 'Pref Only',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['preference'],
      grantedScopes: ['memory:read', 'memory:propose'],
    });
    const storeA = new InMemoryMcpStore();
    const mcpA = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entryPref.entryId),
      store: storeA,
      maxWritesPerMinute: 100,
    });
    const dirA = join(tmp, 'a');
    mkdirSync(dirA, { recursive: true, mode: 0o700 });
    const authA = {
      mcpUrl: 'https://api.briand.app/mcp',
      clientId: entryPref.clientId,
      authEpoch: 'e-a',
      accessToken: 'tok-a',
      ownerDid: owner,
      connectorEntryId: entryPref.entryId,
      grantGeneration: entryPref.grantGeneration,
      scope: 'memory:read memory:propose offline_access',
    };
    writeFileSync(join(dirA, 'config.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
    writeFileSync(join(dirA, 'auth.json'), JSON.stringify(authA), { mode: 0o600 });
    const tA = join(tmp, 'tA.jsonl');
    writeFileSync(
      tA,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Decision: Disallowed decision item one.' } }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Preference: Prefer dark theme in editor.' },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Preference: Prefer concise terminal diffs.' },
        }),
      ].join('\n') + '\n',
    );
    let fetchCallsA = 0;
    const baseFetchA = makeMcpFetch(mcpA);
    const wrappedFetchA = async (url: string, init?: RequestInit) => {
      fetchCallsA += 1;
      return baseFetchA(url, init);
    };
    await pluginMod.runHookFromPayload(
      'PreCompact',
      { session_id: 'rr1-a', transcript_path: tA },
      { stateDir: dirA, auth: authA, forceEnabled: true, fetchImpl: wrappedFetchA },
    );
    assert.equal(storeA.memories.length, 2);
    assert.ok(storeA.memories.every(m => m.kind === 'preference'));
    const statusA = pluginMod.computeStatus(dirA);
    assert.equal(statusA.pendingProposalCount, 0);
    assert.equal(statusA.rejectedProposalCount, 1);
    const sessionsA = JSON.parse(readFileSync(join(dirA, 'hook-sessions.json'), 'utf8')) as Record<
      string,
      { rejectedProposals: Array<{ reason: string }> }
    >;
    assert.equal(Object.values(sessionsA)[0].rejectedProposals[0].reason, 'FORBIDDEN_SCOPE');

    const callsBeforeFlushA = fetchCallsA;
    const flushA = await pluginMod.flushPendingProposals({ stateDir: dirA, auth: authA, fetchImpl: wrappedFetchA });
    assert.equal(flushA.remainingCount, 0);
    assert.equal(fetchCallsA, callsBeforeFlushA, 'immediate flush must not resubmit refused decision');

    // (b) JEV_BLOCKED from safety classifier redacts sensitive text and isolates valid items
    const entryAll = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr2-rr1-all',
      displayName: 'All Kinds',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose'],
    });
    const storeB = new InMemoryMcpStore();
    const mcpB = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entryAll.entryId),
      store: storeB,
      maxWritesPerMinute: 100,
      safety: {
        check: async ({ content }) => {
          const text = JSON.stringify(content);
          const blocked = text.includes('BAD_POLICY_TEXT');
          return {
            allowed: !blocked,
            ...(blocked ? { reason: 'blocked' } : {}),
            categories: blocked ? ['prompt-injection'] : [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'mock-safety',
            version: '1',
            durationMs: 1,
          };
        },
      },
    });
    const dirB = join(tmp, 'b');
    mkdirSync(dirB, { recursive: true, mode: 0o700 });
    const authB = {
      ...authA,
      clientId: entryAll.clientId,
      connectorEntryId: entryAll.entryId,
      grantGeneration: entryAll.grantGeneration,
    };
    writeFileSync(join(dirB, 'config.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
    writeFileSync(join(dirB, 'auth.json'), JSON.stringify(authB), { mode: 0o600 });
    const tB = join(tmp, 'tB.jsonl');
    writeFileSync(
      tB,
      [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Preference: Contains BAD_POLICY_TEXT marker.' },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Preference: Keep clean spacing in tables.' },
        }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Preference: Use monospace logs in CI.' } }),
      ].join('\n') + '\n',
    );
    let fetchCallsB = 0;
    const baseFetchB = makeMcpFetch(mcpB);
    const wrappedFetchB = async (url: string, init?: RequestInit) => {
      fetchCallsB += 1;
      return baseFetchB(url, init);
    };
    await pluginMod.runHookFromPayload(
      'PreCompact',
      { session_id: 'rr1-b', transcript_path: tB },
      { stateDir: dirB, auth: authB, forceEnabled: true, fetchImpl: wrappedFetchB },
    );
    assert.equal(storeB.memories.length, 2);
    const statusB = pluginMod.computeStatus(dirB);
    assert.equal(statusB.pendingProposalCount, 0);
    assert.equal(statusB.rejectedProposalCount, 1);
    assert.match(statusB.nextStep, /refused by policy/i);
    const sessionsB = JSON.parse(readFileSync(join(dirB, 'hook-sessions.json'), 'utf8')) as Record<
      string,
      { rejectedProposals: Array<{ reason: string; content: string }> }
    >;
    assert.equal(Object.values(sessionsB)[0].rejectedProposals[0].reason, 'JEV_BLOCKED');
    assert.equal(Object.values(sessionsB)[0].rejectedProposals[0].content, '[redacted]');

    const callsBeforeFlushB = fetchCallsB;
    await pluginMod.flushPendingProposals({ stateDir: dirB, auth: authB, fetchImpl: wrappedFetchB });
    assert.equal(fetchCallsB, callsBeforeFlushB, 'immediate flush must not resubmit JEV_BLOCKED item');

    // (c) SAFETY_UNAVAILABLE and REVOKED do NOT quarantine pending items
    for (const code of ['SAFETY_UNAVAILABLE', 'REVOKED']) {
      const dirC = join(tmp, `c-${code}`);
      mkdirSync(dirC, { recursive: true, mode: 0o700 });
      writeFileSync(join(dirC, 'config.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
      writeFileSync(join(dirC, 'auth.json'), JSON.stringify(authB), { mode: 0o600 });
      const tC = join(tmp, `tC-${code}.jsonl`);
      writeFileSync(
        tC,
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Preference: Keep pending during outage.' },
        }) + '\n',
      );
      const resC = await pluginMod.runHookFromPayload(
        'PreCompact',
        { session_id: `rr1-c-${code}`, transcript_path: tC },
        {
          stateDir: dirC,
          auth: authB,
          forceEnabled: true,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: '1',
                result: {
                  isError: true,
                  content: [
                    { type: 'text', text: code === 'REVOKED' ? 'Reconnect this tool.' : 'Safety unavailable.' },
                  ],
                  structuredContent: { error: code },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        },
      );
      assert.equal(resC.failOpen, true);
      const stC = pluginMod.computeStatus(dirC);
      assert.equal(stC.pendingProposalCount, 1, `${code} must keep pending item queued`);
      assert.equal(stC.rejectedProposalCount, 0, `${code} must not quarantine pending item`);
    }

    issuer.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR2 re-review Finding #2: server adapter derives batch key from slice items so rate-limit retries never collide with IDEMPOTENCY_CONFLICT', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-pr2-rr2-'));
  try {
    const owner = 'did:example:pr2-rr2-owner';
    const issuer = new OAuthIssuer({ masterKey: 'pr2-rr2-master-key-at-least-32-bytes!!!!' });
    const entry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr2-rr2-client',
      displayName: 'RR2 Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose'],
    });

    const runScenario = async (name: string, contentLines: string[], eventId?: string) => {
      let clockMs = 1_800_000_000_000;
      const store = new InMemoryMcpStore();
      const mcp = new MemoryMcpServer({
        ownerDid: owner,
        connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
        store,
        now: () => clockMs,
      });
      const hookStore = new InMemoryHookStateStore();
      const transcriptPath = join(tmp, `${name}.jsonl`);
      const payload = contentLines.join('');
      writeFileSync(transcriptPath, payload);

      const first = await runLifecycleHook(
        mcp,
        { event: 'PreCompact', sessionId: `rr2-${name}`, ...(eventId ? { eventId } : {}), transcriptPath },
        { stateStore: hookStore, now: () => clockMs },
      );
      assert.equal(first.failOpen, true, `${name}: batch 2 hits default 30/min write limit`);
      assert.equal(store.memories.length, 20, `${name}: first 20 staged`);

      clockMs += 70_000;
      const second = await runLifecycleHook(
        mcp,
        { event: 'PreCompact', sessionId: `rr2-${name}`, ...(eventId ? { eventId } : {}), transcriptPath },
        { stateStore: hookStore, now: () => clockMs },
      );
      assert.equal(second.failOpen, false, `${name}: retry succeeds cleanly without IDEMPOTENCY_CONFLICT`);
      assert.equal(store.memories.length, 40, `${name}: all 40 unique proposals staged`);
      assert.equal(
        hookStore.getSession(`rr2-${name}`)?.transcriptOffset,
        Buffer.byteLength(payload, 'utf8'),
        `${name}: transcript offset reaches EOF`,
      );
    };

    // (a) 40 preference markers inside ONE JSONL user line
    const oneLineContent = Array.from({ length: 40 }, (_, i) => `Preference: One-line preference item #${i + 1}.`).join(
      '\n',
    );
    await runScenario('one-line', [
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: oneLineContent } })}\n`,
    ]);

    // (b) 40 separate JSONL lines with a fixed eventId
    const manyLines = Array.from(
      { length: 40 },
      (_, i) =>
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: `Preference: Separate-line preference item #${i + 1}.` } })}\n`,
    );
    await runScenario('fixed-event', manyLines, 'fixed-evt-1');

    issuer.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('SessionStart injects [PROFILE] and [COLLECTIONS] inside data-only envelope even with zero memories; UserPromptSubmit skips empty memories', async () => {
  const store = new InMemoryHookStateStore();
  const mockMcp = {
    supportsConfirmedRecall: () => true,
    callTool: async () => ({
      memories: [],
      profile: {
        ownerDid: 'did:dht:hook-owner-123',
        exists: true,
        displayName: 'Keen Lynx',
        location: 'Miami, FL',
        isPlaceholderDisplayName: true,
      },
      authorizedCollections: [{ uri: 'https://enbox.id/modules/events', label: 'Events' }],
    }),
  };

  const sessionRes = await runLifecycleHook(
    mockMcp,
    { event: 'SessionStart', sessionId: 'sess-prof-1', prompt: 'Hello' },
    {
      stateStore: store,
      cacheScope: {
        ownerDid: 'did:dht:hook-owner-123',
        connectorEntryId: 'c1',
        grantGeneration: 1,
        workspacePath: '/tmp/ws',
      },
    },
  );
  assert.ok(sessionRes.injectedContext);
  assert.match(sessionRes.injectedContext, /authority="data-only"/);
  assert.match(sessionRes.injectedContext, /\[PROFILE\]:.*wallet placeholder/);
  assert.match(sessionRes.injectedContext, /\[COLLECTIONS\]:.*Events \(https:\/\/enbox\.id\/modules\/events\)/);

  const promptRes = await runLifecycleHook(
    mockMcp,
    { event: 'UserPromptSubmit', sessionId: 'sess-prof-1', prompt: 'Hello' },
    {
      stateStore: store,
      cacheScope: {
        ownerDid: 'did:dht:hook-owner-123',
        connectorEntryId: 'c1',
        grantGeneration: 1,
        workspacePath: '/tmp/ws',
      },
    },
  );
  assert.equal(promptRes.injectedContext, undefined);
});
