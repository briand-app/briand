import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserDataClient } from '@briand/web/enbox-client';
import { BrowserAttachmentStore, inspectAttachmentMimeType } from '@briand/web/attachment-store';
import { BriandPrivateProtocol, BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import {
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  sanitizeAssistantAttachmentRefs,
  sanitizeAttachmentRefs,
  validateAttachmentBatch,
} from '@briand/shared/attachments';
import {
  analyzeTurnAttachments,
  MAX_ASSISTANT_ATTACHMENTS as SERVER_MAX_ASSISTANT_ATTACHMENTS,
  sanitizeAssistantAttachmentRefs as serverSanitizeAssistantAttachmentRefs,
} from './chat/attachments.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Enbox } from '@enbox/api';
import { EnboxUserAgent } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';

const owner = 'did:example:attachment-owner';
const uploadId = 'attachment-upload-test-1';
function fixture() {
  const secrets = new Map<string, Uint8Array>();
  const local = new Map<string, any>(),
    remote = new Map<string, any>();
  let count = 0,
    clock = 0,
    offline = false,
    failAttachmentDelete = false;
  const protocols: string[] = [];
  const make = (protocol: string, type: string, data: any, tags?: unknown) => ({
    id: 'record-' + ++count,
    protocol,
    type,
    tags,
    encryption: { algorithm: 'test' },
    timestamp: String(++clock).padStart(8, '0'),
    dataCid: 'cid-' + clock,
    value: async () => data,
    update: async function (input: any) {
      data = input.data;
      this.timestamp = String(++clock).padStart(8, '0');
      this.dataCid = 'cid-' + clock;
    },
  });
  const api: any = {
    connectedDid: owner,
    agent: {
      secrets: {
        get: async (key: string) => secrets.get(key),
        put: async (key: string, value: Uint8Array) => {
          secrets.set(key, value);
        },
      },
      sync: {
        sync: async () => {
          if (offline) throw new Error('offline');
          for (const [id, row] of local) remote.set(id, row);
        },
      },
    },
    using: (protocol: any) => {
      const uri = protocol.definition.module;
      protocols.push(uri);
      return {
        records: {
          create: async (type: string, input: any) => {
            assert.equal(input.from, undefined);
            const row = make(uri, type, input.data, input.tags);
            local.set(row.id, row);
            return row;
          },
          read: async (type: string, input: any) => {
            if (typeof input === 'string') {
              const row = local.get(input);
              return row?.protocol === uri && row.type === type ? row : undefined;
            }
            if (offline) throw new Error('offline');
            assert.equal(input.from, owner);
            const row = remote.get(input.filter.recordId);
            return row?.protocol === uri && row.type === type ? row : undefined;
          },
          query: async (type: string, input: any = {}) => {
            if (input.from) {
              assert.equal(input.from, owner);
              if (offline) throw new Error('offline');
            }
            const table = input.from ? remote : local;
            return {
              records: [...table.values()].filter(
                row =>
                  row.protocol === uri &&
                  row.type === type &&
                  (!input.filter?.tags?.uploadId || row.tags?.uploadId === input.filter.tags.uploadId),
              ),
              next: async () => undefined,
            };
          },
          delete: async (type: string, input: any) => {
            if (input.from) {
              assert.equal(input.from, owner);
              if (offline) throw new Error('offline');
              if (type === 'attachment' && failAttachmentDelete) {
                failAttachmentDelete = false;
                throw new Error('Attachment deletion interrupted.');
              }
              const row = remote.get(input.recordId);
              if (row?.protocol === uri && row.type === type) remote.delete(input.recordId);
            } else {
              const row = local.get(input.recordId);
              if (row?.protocol === uri && row.type === type) local.delete(input.recordId);
            }
          },
        },
      };
    },
  };
  const data = new BrowserDataClient();
  const internal = data as any;
  internal.enbox = api;
  internal.snapshot = { phase: 'connected', did: owner, connection: 'active' };
  internal.initialized = Promise.resolve(internal.snapshot);
  internal.manager = Promise.resolve({
    session: { did: owner },
    getConnectionStatus: async () => ({ state: 'active' }),
  });
  return {
    data,
    store: new BrowserAttachmentStore(data),
    api,
    local,
    remote,
    secrets,
    protocols,
    get count() {
      return count;
    },
    set offline(value: boolean) {
      offline = value;
    },
    set failAttachmentDelete(value: boolean) {
      failAttachmentDelete = value;
    },
  };
}

test('attachment metadata stays private and encrypted inside BriandPrivateProtocol', () => {
  assert.equal(BriandPrivateProtocol.definition.published, false);
  assert.equal(BriandPrivateProtocol.definition.types.attachment.encryptionRequired, true);
  assert.deepEqual(BriandPrivateProtocol.definition.types.attachment.dataFormats, ['application/octet-stream']);
  assert.equal(BriandPrivateProtocol.definition.structure.attachment.$immutable, true);
  assert.ok(Object.keys(BriandPrivateProtocol.definition.types).includes('conversation'));
  assert.ok(BriandPrivateProtocol.definition.structure.attachment.$size.max > MAX_ATTACHMENT_BYTES);
  assert.deepEqual(Object.keys(BriandPrivateProtocol.definition.structure.attachment.$tags), [
    '$allowUndefinedTags',
    'uploadId',
  ]);
});

test('durable refs are bounded projections and blocked analyses never become ready text', () => {
  const refs = sanitizeAttachmentRefs([
    {
      recordId: 'record-1',
      filename: '../file.txt',
      mimeType: 'TEXT/PLAIN;charset=utf-8',
      size: 12,
      url: 'https://evil.example',
      data: 'secret',
      analysis: { status: 'blocked', text: 'unsafe' },
    },
    { recordId: 'record-1', filename: 'duplicate', mimeType: 'text/plain', size: 1 },
    { recordId: 'record-2', filename: 'large', mimeType: 'text/plain', size: MAX_ATTACHMENT_BYTES + 1 },
  ]);
  assert.deepEqual(refs, [
    { recordId: 'record-1', filename: 'file.txt', mimeType: 'text/plain', size: 12, analysis: { status: 'blocked' } },
  ]);
  const withUsage = sanitizeAttachmentRefs([
    {
      recordId: 'record-usage-1',
      filename: 'id.jpg',
      mimeType: 'image/jpeg',
      size: 1024,
      analysis: {
        status: 'ready',
        text: 'Visible text',
        coverage: 'Readable.',
        model: 'kimi-k3-1-pro',
        usage: {
          promptTokens: 3200,
          completionTokens: 640,
          totalTokens: 3840,
          cachedPromptTokens: 4000,
          cost: 0.025,
          extra: 'ignored',
        },
      },
    },
    {
      recordId: 'record-usage-bad',
      filename: 'bad.jpg',
      mimeType: 'image/jpeg',
      size: 1024,
      analysis: {
        status: 'ready',
        text: 'Visible text',
        usage: { promptTokens: -1, completionTokens: 10, totalTokens: 9 },
      },
    },
  ]);
  assert.deepEqual(withUsage[0]?.analysis?.usage, {
    promptTokens: 3200,
    completionTokens: 640,
    totalTokens: 3840,
    cachedPromptTokens: 3200,
  });
  assert.equal(withUsage[1]?.analysis?.usage, undefined);
  assert.throws(() => validateAttachmentBatch(Array.from({ length: 5 }, () => ({ size: 1 }))), /at most 4/);
  assert.throws(() => validateAttachmentBatch([{ size: MAX_ATTACHMENT_BYTES + 1 }]), /25 MiB/);
  assert.throws(
    () =>
      validateAttachmentBatch([
        { size: MAX_ATTACHMENTS_TOTAL_BYTES / 2 + 1 },
        { size: MAX_ATTACHMENTS_TOTAL_BYTES / 2 },
      ]),
    /30 MiB/,
  );
});

test('shared sanitizeAssistantAttachmentRefs preserves up to 16 assistant attachments and 30 MiB aggregate cap while keeping user uploads at 4', () => {
  assert.equal(MAX_ATTACHMENTS, 4);
  assert.equal(MAX_ASSISTANT_ATTACHMENTS, 16);
  assert.equal(SERVER_MAX_ASSISTANT_ATTACHMENTS, MAX_ASSISTANT_ATTACHMENTS);
  assert.equal(serverSanitizeAssistantAttachmentRefs, sanitizeAssistantAttachmentRefs);

  const makeRefs = (count: number, size = 128) =>
    Array.from({ length: count }, (_, i) => ({
      recordId: `rec_${i + 1}`,
      filename: `file-${i + 1}.json`,
      mimeType: 'application/json',
      size,
    }));

  // User sanitizer caps at 4; assistant sanitizer preserves 5 through 16 and caps at 16.
  assert.equal(sanitizeAttachmentRefs(makeRefs(5)).length, 4);
  assert.equal(sanitizeAssistantAttachmentRefs(makeRefs(3)).length, 3);
  assert.equal(sanitizeAssistantAttachmentRefs(makeRefs(4)).length, 4);
  assert.equal(sanitizeAssistantAttachmentRefs(makeRefs(5)).length, 5);
  assert.equal(sanitizeAssistantAttachmentRefs(makeRefs(16)).length, 16);
  assert.equal(sanitizeAssistantAttachmentRefs(makeRefs(20)).length, 16);

  // Deduplicates and skips malformed entries before hitting 16.
  const mixed = [
    ...makeRefs(4),
    { recordId: 'rec_1', filename: 'dup.json', mimeType: 'application/json', size: 64 },
    { recordId: 'bad id!', filename: 'invalid.json', mimeType: 'application/json', size: 64 },
    ...Array.from({ length: 12 }, (_, i) => ({
      recordId: `rec_${i + 5}`,
      filename: `file-${i + 5}.json`,
      mimeType: 'application/json',
      size: 128,
    })),
  ];
  const cleaned = sanitizeAssistantAttachmentRefs(mixed);
  assert.equal(cleaned.length, 16);
  assert.equal(cleaned[4]!.recordId, 'rec_5');
  assert.equal(cleaned[15]!.recordId, 'rec_16');

  // Aggregate 30 MiB cap still applies across assistant attachments.
  const heavy = Array.from({ length: 6 }, (_, i) => ({
    recordId: `heavy_${i + 1}`,
    filename: `chunk-${i + 1}.bin`,
    mimeType: 'application/octet-stream',
    size: 8 * 1024 * 1024, // 3 * 8 MiB = 24 MiB <= 30 MiB; 4th would be 32 MiB > 30 MiB
  }));
  assert.equal(sanitizeAssistantAttachmentRefs(heavy).length, 3);
});

test('signature inspection never renders HTML or SVG as a claimed raster image', async () => {
  assert.equal(
    await inspectAttachmentMimeType(new Blob(['<svg onload="evil()"/>'], { type: 'image/png' }), 'photo.png'),
    'application/octet-stream',
  );
  assert.equal(
    await inspectAttachmentMimeType(new Blob(['<html>unsafe</html>'], { type: 'image/jpeg' }), 'photo.jpg'),
    'application/octet-stream',
  );
  assert.equal(
    await inspectAttachmentMimeType(
      new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'application/octet-stream' }),
      'photo',
    ),
    'image/png',
  );
  assert.equal(await inspectAttachmentMimeType(new Blob(['hello'], { type: 'text/plain' }), 'hello.txt'), 'text/plain');
  assert.equal(
    await inspectAttachmentMimeType(new Blob(['<html>unsafe</html>'], { type: 'video/mp4' }), 'movie.mp4'),
    'application/octet-stream',
  );
  const mp4 = new Uint8Array(20);
  new DataView(mp4.buffer).setUint32(0, 20, false);
  mp4.set(new TextEncoder().encode('ftypisom'), 4);
  mp4.set(new TextEncoder().encode('mp42'), 16);
  assert.equal(
    await inspectAttachmentMimeType(new Blob([mp4], { type: 'application/octet-stream' }), 'movie'),
    'video/mp4',
  );
  assert.equal(
    await inspectAttachmentMimeType(
      new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'webm'], { type: 'application/octet-stream' }),
      'movie',
    ),
    'video/webm',
  );
});

test('local attachment retries recover their record IDs and share the versioned sync journal', async () => {
  const f = fixture();
  const file = new File(['private file bytes'], 'notes.txt', { type: 'text/plain' });
  const first = await f.store.saveDraft(owner, uploadId, file);
  assert.equal(first.pendingSync, true);
  assert.equal(f.data.getSnapshot().pendingSync, 1);
  assert.equal(f.local.get(first.recordId).protocol, BRIAND_PRIVATE_PROTOCOL_URI);
  assert.deepEqual(f.local.get(first.recordId).tags, { uploadId });
  assert.equal((await f.store.read(owner, first.recordId)).filename, 'notes.txt');
  assert.equal(await (await f.store.read(owner, first.recordId)).blob.text(), 'private file bytes');
  const retry = await f.store.saveDraft(owner, uploadId, file);
  assert.equal(retry.recordId, first.recordId);
  assert.equal(f.count, 1);
  const receipt: any = await f.data.readLocalState(owner, 'attachment-upload:' + uploadId);
  delete receipt.recordId;
  receipt.state = 'saving';
  await f.data.writeLocalState(owner, 'attachment-upload:' + uploadId, receipt);
  assert.equal((await f.store.saveDraft(owner, uploadId, file)).recordId, first.recordId);
  assert.equal(f.count, 1);
  assert.equal((await f.data.flushPending(owner)).remaining, 0);
  assert.equal(f.remote.get(first.recordId).protocol, BRIAND_PRIVATE_PROTOCOL_URI);
  assert.equal((await f.store.saveDraft(owner, uploadId, file)).pendingSync, false);
  assert.equal(f.count, 1);
});

test('cancelled local commit remains recoverable and explicit unsent removal clears its original ID', async () => {
  const f = fixture();
  const abort = new AbortController();
  const original = f.data.rememberPendingAttachment.bind(f.data);
  f.data.rememberPendingAttachment = async (...args) => {
    await original(...args);
    abort.abort();
  };
  await assert.rejects(
    f.store.saveDraft(owner, uploadId, new File(['bytes'], 'file.txt', { type: 'text/plain' }), {
      signal: abort.signal,
    }),
  );
  assert.equal(f.local.size, 1);
  assert.equal(f.data.getSnapshot().pendingSync, 1);
  await f.store.removeDraft(owner, uploadId);
  assert.equal(f.local.size, 0);
  assert.equal(f.data.getSnapshot().pendingSync, 0);
  await assert.rejects(
    f.store.saveDraft(owner, uploadId, new File(['bytes'], 'file.txt', { type: 'text/plain' })),
    /removed/,
  );
});

test('removal preserves referenced and unconfirmed files, and owner changes cannot redirect reads or writes', async () => {
  const f = fixture();
  const ref = await f.store.saveDraft(owner, uploadId, new File(['bytes'], 'file.txt', { type: 'text/plain' }));
  const message = await f.data.createDurable<any>('message', { conversationId: 'chat', attachments: [ref] }, owner);
  await f.data.flushPending(owner);
  await assert.rejects(f.store.remove(owner, ref.recordId), /still referenced/);
  assert.ok(f.local.has(ref.recordId));
  await f.data.remove('message', message.id, owner);
  f.offline = true;
  await assert.rejects(f.store.remove(owner, ref.recordId), /offline|verify/);
  assert.ok(f.local.has(ref.recordId));
  f.offline = false;
  await f.store.remove(owner, ref.recordId);
  assert.equal(f.local.has(ref.recordId), false);
  assert.equal(f.remote.has(ref.recordId), false);
  (f.data as any).enbox = { connectedDid: 'did:example:other' };
  await assert.rejects(
    f.store.saveDraft(owner, 'another-upload-id-123', new File(['data'], 'file.txt', { type: 'text/plain' })),
    /wallet changed/,
  );
  await assert.rejects(f.store.read(owner, ref.recordId), /wallet changed/);
});

test('grant extension flushes an active delegate first but expired grants can renew to recover pending work', async () => {
  const f = fixture();
  let connected = 0,
    allowed = false;
  f.data.attachmentsAuthorized = async () => allowed;
  f.data.flushPending = async () => ({ remaining: 1 });
  f.data.connect = async () => {
    connected++;
    allowed = true;
    (f.data as any).snapshot = { ...f.data.getSnapshot(), connection: 'active' };
    return f.data.getSnapshot();
  };
  await assert.rejects(f.store.ensureAccess(owner), /Sync the changes/);
  assert.equal(connected, 0);
  (f.data as any).snapshot = { ...f.data.getSnapshot(), connection: 'expired' };
  await f.store.ensureAccess(owner);
  assert.equal(connected, 1);
});

test('conversation deletion retains files referenced by another message and retries failed attachment cleanup', async () => {
  const f = fixture();
  const shared = await f.store.saveDraft(owner, uploadId, new File(['shared'], 'shared.txt', { type: 'text/plain' }));
  const solo = await f.store.saveDraft(
    owner,
    'attachment-upload-test-2',
    new File(['solo'], 'solo.txt', { type: 'text/plain' }),
  );
  const conversation = await f.data.createDurable<any>('conversation', { title: 'Delete me' }, owner);
  await f.data.createDurable('message', { conversationId: conversation.id, attachments: [shared, solo] }, owner);
  await f.data.createDurable(
    'message',
    { conversationId: 'keep-chat', attachments: [{ recordId: shared.recordId }] },
    owner,
  );
  await f.data.flushPending(owner);
  f.failAttachmentDelete = true;
  await assert.rejects(f.data.deleteConversation(conversation.id), /interrupted/);
  assert.ok(f.local.has(conversation.id));
  assert.ok(f.local.has(solo.recordId));
  assert.deepEqual(await f.data.readLocalState(owner, 'attachment-cleanup:' + conversation.id), [solo.recordId]);
  await f.data.deleteConversation(conversation.id);
  assert.ok(f.local.has(shared.recordId));
  assert.ok(f.remote.has(shared.recordId));
  assert.equal(f.local.has(solo.recordId), false);
  assert.equal(f.remote.has(solo.recordId), false);
  assert.equal(f.local.has(conversation.id), false);
  assert.equal(f.remote.has(conversation.id), false);
});

test('analyzeTurnAttachments records sanitized vision token usage on attachment analysis without leaking cost or raw bytes', async () => {
  const analyzed = await analyzeTurnAttachments({
    workspace: {
      data: async () => ({
        attachment: {
          filename: 'license.jpg',
          mimeType: 'image/jpeg',
          data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64'),
        },
      }),
    } as any,
    attachmentAnalyzer: {
      analyze: async () => ({
        status: 'ready',
        text: 'HEIGHT 5-10',
        coverage: 'Readable text.',
        model: 'kimi-k3-1-pro',
        usage: {
          promptTokens: 4120,
          completionTokens: 890,
          totalTokens: 5010,
          cachedPromptTokens: 512,
          cost: 0.034,
        },
      }),
    },
    input: {
      conversationKey: 'conv-ocr-usage',
      text: '',
      quickCapture: true,
      attachments: [{ recordId: 'att-ocr-1', filename: 'license.jpg', mimeType: 'image/jpeg', size: 6 }],
    },
    context: {
      lease: { ownerDid: owner, job: { id: 'job-ocr-1' } },
      signal: new AbortController().signal,
    } as any,
  });
  assert.equal(analyzed.length, 1);
  assert.deepEqual(analyzed[0]?.analysis, {
    status: 'ready',
    text: 'HEIGHT 5-10',
    coverage: 'Readable text.',
    model: 'kimi-k3-1-pro',
    usage: {
      promptTokens: 4120,
      completionTokens: 890,
      totalTokens: 5010,
      cachedPromptTokens: 512,
    },
  });
  assert.equal('cost' in (analyzed[0]?.analysis?.usage ?? {}), false);
});

test('the real SDK encrypts original file bytes and metadata and reopens the immutable envelope', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'enbox-attachment-sdk-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: directory,
  });
  try {
    await harness.createAgentDid({ publish: false });
    const identity = await harness.createIdentity({ name: 'Attachment owner', publish: false, testDwnUrls: [] });
    const api = new Enbox({ agent: harness.agent, connectedDid: identity.did.uri });
    const configured = await api.dwn.modules.configure({ definition: BriandPrivateProtocol.definition });
    assert.equal(configured.status.code, 202);
    const data = new BrowserDataClient();
    const internal = data as any;
    internal.enbox = api;
    internal.snapshot = { phase: 'connected', did: identity.did.uri, connection: 'active' };
    internal.initialized = Promise.resolve(internal.snapshot);
    internal.manager = Promise.resolve({
      session: { did: identity.did.uri },
      getConnectionStatus: async () => ({ state: 'active' }),
    });
    const store = new BrowserAttachmentStore(data);
    const file = new File(['Private original file bytes'], 'private-filename.txt', { type: 'text/plain' });
    const first = await store.saveDraft(identity.did.uri, uploadId, file);
    const again = await store.saveDraft(identity.did.uri, uploadId, file);
    assert.equal(again.recordId, first.recordId);
    const reopened = new Enbox({ agent: harness.agent, connectedDid: identity.did.uri });
    const record = await reopened.using(BriandPrivateProtocol).records.read('attachment', first.recordId);
    assert.ok(record?.encryption);
    assert.equal(record.dataFormat, 'application/octet-stream');
    assert.deepEqual(Object.keys(record.tags ?? {}), ['uploadId']);
    assert.ok(!JSON.stringify(record.toJSON()).includes('private-filename'));
    assert.ok(!JSON.stringify(record.toJSON()).includes('Private original file bytes'));
    const original = await record.value();
    assert.equal(original.filename, 'private-filename.txt');
    assert.equal(original.mimeType, 'text/plain');
    assert.equal(await original.blob.text(), 'Private original file bytes');
    assert.equal((await reopened.using(BriandPrivateProtocol).records.query('attachment')).records.length, 1);
    api.close();
    reopened.close();
  } finally {
    await harness.closeStorage();
    await rm(directory, { recursive: true, force: true });
  }
});
