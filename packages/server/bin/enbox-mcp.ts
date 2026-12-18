#!/usr/bin/env node
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { assertValidConnectorClientId } from '@briand/shared/capability-contract';
import type { MemoryRecord } from '@briand/shared/memory';
import { PersistentMcpStagingStore } from '../src/mcp/delegated-dwn-store.js';
import {
  parseBoundedHookStdin,
  runLifecycleHook,
  type LifecycleHookEvent,
} from '../src/mcp/hook-adapter.js';
import {
  MemoryMcpServer,
  createDefaultLocalConnectorEntry,
  type MemoryMcpDataStore,
} from '../src/mcp/mcp-server.js';
import { openSecureSqliteDatabase } from '../src/wallet-oauth/wallet-transactions.js';

export interface LocalConnectorPairingRecord {
  schemaVersion: 1;
  clientId: string;
  ownerDid: string;
  pairingTokenHash: string;
  createdAt: string;
}

export function hashPairingToken(token: string): string {
  return createHash('sha256')
    .update(`enbox:local-mcp-pairing:v1\0${token}`, 'utf8')
    .digest('hex');
}

export async function pairLocalMcpClient(input: {
  stateDir: string;
  clientId: string;
  ownerDid: string;
}): Promise<{ pairingToken: string; credentialPath: string }> {
  const validClientId = assertValidConnectorClientId(input.clientId);
  if (!input.ownerDid.startsWith('did:')) {
    throw new Error('ownerDid must be a valid DID.');
  }
  await mkdir(input.stateDir, { recursive: true, mode: 0o700 });
  const pairingToken = randomBytes(32).toString('base64url');
  const credentialPath = join(input.stateDir, `connector-${validClientId}.json`);
  const record: LocalConnectorPairingRecord = {
    schemaVersion: 1,
    clientId: validClientId,
    ownerDid: input.ownerDid,
    pairingTokenHash: hashPairingToken(pairingToken),
    createdAt: new Date().toISOString(),
  };
  await writeFile(credentialPath, JSON.stringify(record, null, 2), { mode: 0o600 });
  await chmod(credentialPath, 0o600);
  return { pairingToken, credentialPath };
}

export async function verifyLocalMcpPairing(input: {
  stateDir: string;
  clientId: string;
  pairingToken: string;
}): Promise<LocalConnectorPairingRecord> {
  const validClientId = assertValidConnectorClientId(input.clientId);
  const credentialPath = join(input.stateDir, `connector-${validClientId}.json`);
  const info = await stat(credentialPath);
  if ((info.mode & 0o077) !== 0) {
    throw new Error(`Connector pairing file "${credentialPath}" must have 0600 permissions.`);
  }
  const raw = JSON.parse(await readFile(credentialPath, 'utf8')) as LocalConnectorPairingRecord;
  if (raw.schemaVersion !== 1 || raw.clientId !== validClientId) {
    throw new Error('Connector pairing record clientId mismatch.');
  }
  const expectedBytes = Buffer.from(String(raw.pairingTokenHash || ''), 'hex');
  const suppliedBytes = Buffer.from(hashPairingToken(input.pairingToken), 'hex');
  if (
    expectedBytes.length !== 32 ||
    expectedBytes.length !== suppliedBytes.length ||
    !timingSafeEqual(expectedBytes, suppliedBytes)
  ) {
    throw new Error('Invalid per-client pairing token for local MCP connector.');
  }
  return raw;
}

export function openLocalSqliteMcpStore(input: {
  stateDir: string;
  ownerDid: string;
  entryId: string;
  actorSpiffeId: string;
}): { store: MemoryMcpDataStore; close: () => void } {
  const dbPath = join(input.stateDir, 'local-mcp.sqlite');
  const db = openSecureSqliteDatabase(dbPath);
  const staging = new PersistentMcpStagingStore(db);

  const store: MemoryMcpDataStore = {
    // Local SQLite holds unreviewed drafts only; confirmed DWN memory recall requires remote OAuth.
    supportsConfirmedRecall: false,
    async listMemories(): Promise<MemoryRecord[]> {
      return staging.listProposalsForOwner(input.ownerDid).map(p => p.memory);
    },
    async createMemory(record, context) {
      const { proposal } = staging.stageMemoryProposal({
        ownerDid: input.ownerDid,
        entryId: input.entryId,
        actorSpiffeId: context?.actorSpiffeId ?? input.actorSpiffeId,
        idempotencyKey: context?.idempotencyKey ?? record.id ?? randomUUID(),
        grantGeneration: context?.grantGeneration,
        payloadDigest: context?.payloadDigest,
        record,
      });
      return proposal.memory;
    },
    findStagedMemoryByIdempotency(actorSpiffeId, idempotencyKey, expected) {
      return staging.findProposalByIdempotency(
        input.ownerDid,
        actorSpiffeId,
        idempotencyKey,
        expected,
      )?.memory;
    },
    checkIdempotencyBatch(batchInput) {
      return staging.checkIdempotencyKey({
        ownerDid: input.ownerDid,
        actorSpiffeId: batchInput.actorSpiffeId,
        grantGeneration: batchInput.grantGeneration,
        operation: batchInput.operation,
        idempotencyKey: batchInput.idempotencyKey,
        payloadDigest: batchInput.payloadDigest,
        result: batchInput.result,
      });
    },
    async stagePreparedRecord(draftInput) {
      const { draft } = staging.stagePreparedDraft({
        ownerDid: input.ownerDid,
        entryId: input.entryId,
        actorSpiffeId: draftInput.actorSpiffeId,
        idempotencyKey: draftInput.idempotencyKey,
        grantGeneration: draftInput.grantGeneration,
        payloadDigest: draftInput.payloadDigest,
        protocol: draftInput.protocol,
        path: draftInput.path,
        data: draftInput.data,
      });
      return { draftId: draft.draftId };
    },
  };

  return {
    store,
    close: () => db.close(),
  };
}

async function readBoundedStdin(maxBytes = 65_536, timeoutMs = 50): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise<string>(resolveStdin => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
      process.stdin.pause();
      resolveStdin(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        finish();
        return;
      }
      chunks.push(buf);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

async function main(argv = process.argv.slice(2)) {
  const subcommand = argv[0] || 'serve';
  const flag = (name: string): string | undefined => {
    const idx = argv.indexOf(name);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };
  const stateDir = resolve(flag('--state-dir') || process.env.ENBOX_MCP_STATE_DIR || '.enbox/mcp');
  const clientId = flag('--client-id') || process.env.ENBOX_MCP_CLIENT_ID || 'claude-code';

  if (subcommand === 'pair') {
    const ownerDid = flag('--owner-did') || process.env.ENBOX_OWNER_DID || 'did:jwk:local-owner';
    const paired = await pairLocalMcpClient({ stateDir, clientId, ownerDid });
    console.log(
      JSON.stringify({
        status: 'paired',
        clientId,
        credentialPath: paired.credentialPath,
        pairingToken: paired.pairingToken,
      }),
    );
    return;
  }

  const pairingToken = flag('--pairing-token') || process.env.ENBOX_MCP_PAIRING_TOKEN || '';

  if (subcommand === 'hook') {
    const rawStdin = await readBoundedStdin();
    const fromStdin = parseBoundedHookStdin(rawStdin);
    const event = (flag('--event') || fromStdin.event || 'SessionStart') as LifecycleHookEvent;
    const sessionId = flag('--session-id') || fromStdin.sessionId || 'local-session';
    const eventId = flag('--event-id') || fromStdin.eventId;
    const prompt = flag('--prompt') ?? fromStdin.prompt ?? '';
    const transcriptText = flag('--transcript') ?? fromStdin.transcriptText;
    const lastMemoryContextDigest = flag('--last-digest') ?? fromStdin.lastMemoryContextDigest;
    const hookInput = {
      event,
      sessionId,
      ...(eventId ? { eventId } : {}),
      prompt,
      ...(transcriptText !== undefined ? { transcriptText } : {}),
      ...(lastMemoryContextDigest ? { lastMemoryContextDigest } : {}),
    };
    if (!pairingToken) {
      const out = await runLifecycleHook(undefined, hookInput);
      if (out.injectedContext) process.stdout.write(out.injectedContext + '\n');
      process.exit(0);
    }
    let closeDb: (() => void) | undefined;
    try {
      const verified = await verifyLocalMcpPairing({ stateDir, clientId, pairingToken });
      const entry = await createDefaultLocalConnectorEntry({
        ownerDid: verified.ownerDid,
        clientId: verified.clientId,
      });
      const opened = openLocalSqliteMcpStore({
        stateDir,
        ownerDid: verified.ownerDid,
        entryId: entry.entryId,
        actorSpiffeId: entry.spiffeId,
      });
      closeDb = opened.close;
      const mcpServer = new MemoryMcpServer({
        ownerDid: verified.ownerDid,
        connectorEntry: entry,
        store: opened.store,
        localMode: true,
        localReviewAvailable: false,
      });
      const out = await runLifecycleHook(mcpServer, hookInput);
      if (out.injectedContext) process.stdout.write(out.injectedContext + '\n');
    } catch {
      // Hooks always fail open so editor workflows never hang or crash
    } finally {
      closeDb?.();
    }
    process.exit(0);
  }

  const verified = await verifyLocalMcpPairing({ stateDir, clientId, pairingToken });
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid: verified.ownerDid,
    clientId: verified.clientId,
  });
  const opened = openLocalSqliteMcpStore({
    stateDir,
    ownerDid: verified.ownerDid,
    entryId: entry.entryId,
    actorSpiffeId: entry.spiffeId,
  });
  const mcpServer = new MemoryMcpServer({
    ownerDid: verified.ownerDid,
    connectorEntry: entry,
    store: opened.store,
    localMode: true,
    localReviewAvailable: false,
  });
  const sdk = mcpServer.createSdkServer();
  const transport = new StdioServerTransport();
  await sdk.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
