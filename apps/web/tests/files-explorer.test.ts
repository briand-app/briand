import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { createFileEnvelopeUrlStore } from '@enbox/browser';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';
import { BrowserAttachmentStore } from '../src/attachment-store';
import {
  BrowserFilesStore,
  buildSafeLoadedPortableFile,
  classifyFileCategory,
  createFilePreviewMetadataCache,
  extractFilePreviewMetadata,
  MAX_FILES_QUERY_PAGES,
  MAX_PORTABLE_FILE_UPLOAD_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  matchesFileSearch,
  sortFilesNewestFirst,
  type FilesDataClient,
  type PortableFileRecord,
} from '../src/data/files-store';

const OWNER = 'did:jwk:files-owner';
const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

// Valid minimal PNG, MP4 (`ftypisom`), WebM (EBML + DocType webm), and PDF headers.
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f,
  0x6d, 0x6d, 0x70, 0x34, 0x31,
]);
const WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

interface StoredDwnRecord {
  id: string;
  contextId: string;
  parentId?: string;
  module: string;
  modulePath: string;
  schema?: string;
  dataFormat: string;
  dateCreated: string;
  timestamp: string;
  dataCid: string;
  blob: Blob;
}

function makeFakeFilesEnv(
  options: { initialAccess?: ModuleAccess[]; remoteDown?: boolean; refuseVerifyDelete?: boolean } = {},
) {
  const granted = new Set<ModuleAccess>(options.initialAccess ?? ['read', 'write']);
  const remoteRecords = new Map<string, StoredDwnRecord>();
  const localRecords = new Map<string, StoredDwnRecord>();
  const connectCalls: Array<{ modules: string[]; access?: ModuleAccess }> = [];
  const deleteCalls: Array<{ from?: string; recordId: string; module?: string; modulePath?: string; prune?: boolean }> =
    [];
  let seq = 0;

  const toHandle = (rec: StoredDwnRecord) => ({
    id: rec.id,
    contextId: rec.contextId,
    dataCid: rec.dataCid,
    dateCreated: rec.dateCreated,
    timestamp: rec.timestamp,
    rawMessage: {
      recordId: rec.id,
      contextId: rec.contextId,
      descriptor: {
        method: 'Write',
        module: rec.module,
        modulePath: rec.modulePath,
        schema: rec.schema,
        dataFormat: rec.dataFormat,
        dateCreated: rec.dateCreated,
        ...(rec.parentId ? { parentId: rec.parentId } : {}),
      },
    },
    data: {
      json: async () => JSON.parse(await rec.blob.text()),
      text: async () => rec.blob.text(),
      blob: async () => rec.blob,
    },
  });

  const storeOf = (from?: string) => (from ? remoteRecords : localRecords);

  const seedFile = (
    target: Map<string, StoredDwnRecord>,
    input: {
      id: string;
      contentId?: string;
      name: string;
      mediaType: string;
      bytes: Uint8Array;
      sha256?: string;
      description?: string;
      notes?: string;
      labels?: string[];
      createdAt?: string;
      updatedAt?: string;
      omitCurrentContent?: boolean;
    },
  ) => {
    const createdAt = input.createdAt ?? '2027-01-01T00:00:00.000Z';
    const updatedAt = input.updatedAt ?? createdAt;
    const contentId = input.contentId ?? `${input.id}_content`;
    const meta = {
      name: input.name,
      mediaType: input.mediaType,
      byteLength: input.bytes.byteLength,
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      createdAt,
      ...(input.description ? { description: input.description } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(!input.omitCurrentContent
        ? {
            currentContent: {
              recordId: contentId,
              moduleUri: FILES_PROTOCOL_URI,
              modulePath: 'file/content',
              contextId: `${input.id}/${contentId}`,
            },
          }
        : {}),
    };
    target.set(input.id, {
      id: input.id,
      contextId: input.id,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file',
      schema: 'https://enbox.id/modules/files/v1/schemas/file',
      dataFormat: 'application/json',
      dateCreated: createdAt,
      timestamp: updatedAt,
      dataCid: `cid-${input.id}`,
      blob: new Blob([JSON.stringify(meta)], { type: 'application/json' }),
    });
    target.set(contentId, {
      id: contentId,
      contextId: `${input.id}/${contentId}`,
      parentId: input.id,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file/content',
      dataFormat: 'application/octet-stream',
      dateCreated: createdAt,
      timestamp: updatedAt,
      dataCid: `cid-${contentId}`,
      blob: new Blob([new Uint8Array(input.bytes)], { type: 'application/octet-stream' }),
    });
  };

  let failContentWriteOnce = false;
  const setFailContentWriteOnce = () => {
    failContentWriteOnce = true;
  };

  const api = {
    connectedDid: OWNER,
    delegateDid: 'did:jwk:delegate',
    dwn: {
      records: {
        query: async (req: {
          from?: string;
          filter?: { module?: string; modulePath?: string; contextId?: string };
          pagination?: { limit?: number; cursor?: string };
        }) => {
          if (req.from && options.remoteDown) throw new Error('Network unreachable');
          if (!granted.has('read')) return { status: { code: 403, detail: 'Forbidden' }, records: [] };
          const all = [...storeOf(req.from).values()].filter(rec => {
            if (req.filter?.module && rec.module !== req.filter.module) return false;
            if (req.filter?.modulePath && rec.modulePath !== req.filter.modulePath) return false;
            if (req.filter?.contextId && !rec.contextId.startsWith(req.filter.contextId)) return false;
            return true;
          });
          all.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));
          const offset = req.pagination?.cursor ? Number(req.pagination.cursor) : 0;
          const limit = req.pagination?.limit ?? 100;
          const slice = all.slice(offset, offset + limit);
          const nextCursor = offset + slice.length < all.length ? String(offset + slice.length) : undefined;
          return {
            status: { code: 200, detail: 'OK' },
            records: slice.map(toHandle),
            ...(nextCursor ? { cursor: nextCursor } : {}),
          };
        },
        read: async (req: { from?: string; filter?: { recordId?: string; module?: string; modulePath?: string } }) => {
          if (req.from && options.remoteDown) throw new Error('Network unreachable');
          if (!granted.has('read')) return { status: { code: 403, detail: 'Forbidden' }, record: undefined };
          const rec = req.filter?.recordId ? storeOf(req.from).get(req.filter.recordId) : undefined;
          if (!rec) return { status: { code: 404, detail: 'Not Found' }, record: undefined };
          if (req.filter?.module && rec.module !== req.filter.module) {
            return { status: { code: 404, detail: 'Not Found' }, record: undefined };
          }
          if (req.filter?.modulePath && rec.modulePath !== req.filter.modulePath) {
            return { status: { code: 404, detail: 'Not Found' }, record: undefined };
          }
          return { status: { code: 200, detail: 'OK' }, record: toHandle(rec) };
        },
        write: async (req: {
          from?: string;
          recordId?: string;
          module: string;
          modulePath: string;
          schema?: string;
          dataFormat?: string;
          parentContextId?: string;
          dateCreated?: string;
          data: Blob;
        }) => {
          if (!granted.has('write')) return { status: { code: 403, detail: 'Forbidden' }, record: undefined };
          if (req.modulePath === 'file/content' && failContentWriteOnce) {
            failContentWriteOnce = false;
            return { status: { code: 500, detail: 'Simulated content write failure' }, record: undefined };
          }
          const id = req.recordId ?? `rec_${++seq}`;
          const now = new Date(Date.UTC(2027, 0, 2, 0, 0, seq)).toISOString();
          const contextId = req.parentContextId ? `${req.parentContextId}/${id}` : id;
          const stored: StoredDwnRecord = {
            id,
            contextId,
            ...(req.parentContextId ? { parentId: req.parentContextId } : {}),
            module: req.module,
            modulePath: req.modulePath,
            ...(req.schema ? { schema: req.schema } : {}),
            dataFormat: req.dataFormat ?? 'application/octet-stream',
            dateCreated: req.dateCreated ?? now,
            timestamp: now,
            dataCid: `cid-${id}-${seq}`,
            blob: req.data instanceof Blob ? req.data : new Blob([JSON.stringify(req.data)]),
          };
          storeOf(req.from).set(id, stored);
          return { status: { code: 202, detail: 'Accepted' }, record: toHandle(stored) };
        },
        delete: async (req: {
          from?: string;
          recordId: string;
          module?: string;
          modulePath?: string;
          prune?: boolean;
        }) => {
          deleteCalls.push(req);
          if (!granted.has('delete')) return { status: { code: 403, detail: 'Forbidden' } };
          const target = storeOf(req.from);
          const existing = target.get(req.recordId);
          if (!existing) return { status: { code: 404, detail: 'Not Found' } };
          if (!(req.from && options.refuseVerifyDelete)) {
            target.delete(req.recordId);
            if (req.prune) {
              for (const [key, item] of target.entries()) {
                if (item.contextId.startsWith(`${req.recordId}/`)) target.delete(key);
              }
            }
          }
          return { status: { code: 202, detail: 'Accepted' } };
        },
      },
    },
  };

  const client: FilesDataClient = {
    getSnapshot: () => ({ did: OWNER, phase: 'connected', connection: 'active' }),
    isAuthorized: async (uri, access = 'read') => {
      if (uri !== FILES_PROTOCOL_URI) return false;
      if (access === 'delete') return granted.has('read') && granted.has('write') && granted.has('delete');
      if (access === 'write') return granted.has('read') && granted.has('write');
      return granted.has('read');
    },
    localAccess: async expected => {
      if (expected && expected !== OWNER) throw new Error('Wallet changed');
      return api as never;
    },
    access: async expected => {
      if (expected && expected !== OWNER) throw new Error('Wallet changed');
      return api as never;
    },
    connect: async (bundles: ProtocolBundle[] = [], _force = false, access: ModuleAccess = 'write') => {
      connectCalls.push({ modules: bundles.map(b => b.definition.module), access });
      if (bundles.some(b => b.definition.module === FILES_PROTOCOL_URI)) {
        granted.add('read');
        if (access === 'write' || access === 'delete') granted.add('write');
        if (access === 'delete') granted.add('delete');
      }
      return { phase: 'connected', did: OWNER, connection: 'active' };
    },
  };

  return {
    client,
    api,
    granted,
    remoteRecords,
    localRecords,
    connectCalls,
    deleteCalls,
    seedFile,
    setFailContentWriteOnce,
  };
}

describe('files-store pure MIME sniffing, XSS guardrails & filtering', () => {
  it('allows inline preview only for magic-byte-verified raster images and MP4/WebM videos', async () => {
    const png = await buildSafeLoadedPortableFile(new Blob([PNG_BYTES]), 'shot.png', 'image/png');
    assert.equal(png.previewKind, 'image');
    assert.equal(png.mimeType, 'image/png');
    assert.equal(png.blob.type, 'image/png');

    const mp4 = await buildSafeLoadedPortableFile(new Blob([MP4_BYTES]), 'clip.mp4', 'video/mp4');
    assert.equal(mp4.previewKind, 'video');
    assert.equal(mp4.mimeType, 'video/mp4');
    assert.equal(mp4.blob.type, 'video/mp4');

    const webm = await buildSafeLoadedPortableFile(new Blob([WEBM_BYTES]), 'clip.webm', 'application/octet-stream');
    assert.equal(webm.previewKind, 'video');
    assert.equal(webm.mimeType, 'video/webm');
    assert.equal(webm.blob.type, 'video/webm');
  });

  it('forces PDF, SVG, HTML, and spoofed media to download-only octet-stream (XSS hardening)', async () => {
    const pdf = await buildSafeLoadedPortableFile(new Blob([PDF_BYTES]), 'lease.pdf', 'application/pdf');
    assert.equal(pdf.previewKind, 'download');
    assert.equal(pdf.mimeType, 'application/octet-stream');
    assert.equal(pdf.blob.type, 'application/octet-stream');

    const svg = await buildSafeLoadedPortableFile(
      new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>']),
      'icon.svg',
      'image/svg+xml',
    );
    assert.equal(svg.previewKind, 'download');
    assert.equal(svg.mimeType, 'application/octet-stream');
    assert.equal(svg.blob.type, 'application/octet-stream');

    const html = await buildSafeLoadedPortableFile(
      new Blob(['<html><body><script>alert(1)</script></body></html>']),
      'report.html',
      'text/html',
    );
    assert.equal(html.previewKind, 'download');
    assert.equal(html.mimeType, 'application/octet-stream');
    assert.equal(html.blob.type, 'application/octet-stream');

    const spoofedPng = await buildSafeLoadedPortableFile(
      new Blob(['<script>alert(1)</script>']),
      'fake.png',
      'image/png',
    );
    assert.equal(spoofedPng.previewKind, 'download');
    assert.equal(spoofedPng.mimeType, 'application/octet-stream');
    assert.equal(spoofedPng.blob.type, 'application/octet-stream');

    const spoofedMp4 = await buildSafeLoadedPortableFile(new Blob(['not a video at all']), 'fake.mp4', 'video/mp4');
    assert.equal(spoofedMp4.previewKind, 'download');
    assert.equal(spoofedMp4.mimeType, 'application/octet-stream');
  });

  it('previews valid UTF-8 text safely in escaped text mode capped at 256 KiB while keeping download blob octet-stream', async () => {
    const bigText = 'hello world\n'.repeat(30_000); // > 256 KiB
    const loaded = await buildSafeLoadedPortableFile(new Blob([bigText]), 'notes.md', 'text/markdown');
    assert.equal(loaded.previewKind, 'text');
    assert.equal(loaded.blob.type, 'application/octet-stream');
    assert.equal(loaded.textTruncated, true);
    assert.ok((loaded.textPreview?.length ?? 0) <= MAX_TEXT_PREVIEW_BYTES);

    // Extensionless file with declared text/plain still decodes when valid UTF-8.
    const plain = await buildSafeLoadedPortableFile(new Blob(['Plain text note']), 'README', 'text/plain');
    assert.equal(plain.previewKind, 'text');
    assert.equal(plain.textPreview, 'Plain text note');
    assert.equal(plain.textTruncated, false);

    // NUL bytes force binary download-only even when claiming text/plain.
    const binaryWithNul = await buildSafeLoadedPortableFile(
      new Blob([new Uint8Array([65, 66, 0, 67])]),
      'fake.txt',
      'text/plain',
    );
    assert.equal(binaryWithNul.previewKind, 'download');
  });

  it('classifies file categories, filters tokenized queries, and sorts newest-first', () => {
    assert.equal(classifyFileCategory('video/mp4'), 'videos');
    assert.equal(classifyFileCategory('video/webm'), 'videos');
    assert.equal(classifyFileCategory('image/png'), 'images');
    assert.equal(classifyFileCategory('image/svg+xml'), 'images');
    assert.equal(classifyFileCategory('application/pdf'), 'documents');
    assert.equal(classifyFileCategory('text/markdown'), 'documents');

    const older: PortableFileRecord = {
      id: 'f-1',
      contextId: 'f-1',
      name: 'receipt-coffee.png',
      mediaType: 'image/png',
      description: 'Blue Bottle morning espresso',
      labels: ['expenses', 'work'],
      createdAt: '2027-01-01T01:00:00.000Z',
      updatedAt: '2027-01-01T01:00:00.000Z',
    };
    const newer: PortableFileRecord = {
      id: 'f-2',
      contextId: 'f-2',
      name: 'aurora-timelapse.mp4',
      mediaType: 'video/mp4',
      notes: 'Generated Veo clip',
      labels: ['video'],
      createdAt: '2027-01-01T02:00:00.000Z',
      updatedAt: '2027-01-01T03:00:00.000Z',
    };

    const sorted = sortFilesNewestFirst([older, newer]);
    assert.deepEqual(
      sorted.map(f => f.id),
      ['f-2', 'f-1'],
    );
    assert.equal(matchesFileSearch(older, 'espresso work'), true);
    assert.equal(matchesFileSearch(older, 'veo'), false);
    assert.equal(matchesFileSearch(newer, 'veo mp4'), true);
  });
});

describe('BrowserFilesStore DWN list, read, upload, delete & grant upgrades', () => {
  it('lists newest-first, supports offline local fallback, and rejects unauthorized wallets with 403', async () => {
    const unauthEnv = makeFakeFilesEnv({ initialAccess: [] });
    const unauthStore = new BrowserFilesStore(unauthEnv.client);
    await assert.rejects(() => unauthStore.list(OWNER), { status: 403 });

    const offlineEnv = makeFakeFilesEnv({ initialAccess: ['read'], remoteDown: true });
    offlineEnv.seedFile(offlineEnv.localRecords, {
      id: 'local_clip',
      name: 'offline-clip.mp4',
      mediaType: 'video/mp4',
      bytes: MP4_BYTES,
      updatedAt: '2027-01-02T00:00:00.000Z',
    });
    const offlineStore = new BrowserFilesStore(offlineEnv.client);
    const listed = await offlineStore.list(OWNER);
    assert.equal(listed.files.length, 1);
    assert.equal(listed.files[0]!.name, 'offline-clip.mp4');
    assert.equal(listed.skippedCount, 0);
    assert.equal(listed.truncated, false);

    const loaded = await offlineStore.read(OWNER, 'local_clip');
    assert.equal(loaded.previewKind, 'video');
    assert.equal(loaded.mimeType, 'video/mp4');
  });

  it('reads file/content via child query fallback when currentContent is omitted', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read'] });
    env.seedFile(env.remoteRecords, {
      id: 'legacy_file',
      name: 'scan.png',
      mediaType: 'image/png',
      bytes: PNG_BYTES,
      omitCurrentContent: true,
    });
    const store = new BrowserFilesStore(env.client);
    const loaded = await store.read(OWNER, 'legacy_file');
    assert.equal(loaded.previewKind, 'image');
    assert.equal(loaded.filename, 'scan.png');
    assert.equal(loaded.mimeType, 'image/png');
  });

  it('uploads encrypted file -> file/content -> linked currentContent, enforces 25 MiB cap, and upgrades write grant on demand', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read'] });
    const store = new BrowserFilesStore(env.client);

    await assert.rejects(() => store.upload(OWNER, new File([], 'empty.txt')), /non-empty/i);
    const tooLarge = { size: MAX_PORTABLE_FILE_UPLOAD_BYTES + 1, name: 'huge.mp4' } as unknown as File;
    Object.setPrototypeOf(tooLarge, Blob.prototype);
    await assert.rejects(() => store.upload(OWNER, tooLarge), /25 MiB/);

    const file = new File([MP4_BYTES], 'sunrise.mp4', { type: 'video/mp4' });
    const created = await store.upload(OWNER, file, { description: 'Morning skyline' });
    assert.equal(env.connectCalls.length, 1);
    assert.deepEqual(env.connectCalls[0], { modules: [FILES_PROTOCOL_URI], access: 'write' });
    assert.equal(created.name, 'sunrise.mp4');
    assert.equal(created.mediaType, 'video/mp4');
    assert.equal(created.byteLength, MP4_BYTES.byteLength);
    assert.ok(created.currentContentId);
    assert.ok(created.sha256 && /^[a-f0-9]{64}$/.test(created.sha256));

    const storedMeta = await env.remoteRecords.get(created.id)!.blob.text();
    const parsedMeta = JSON.parse(storedMeta) as { currentContent?: { recordId?: string; modulePath?: string } };
    assert.equal(parsedMeta.currentContent?.recordId, created.currentContentId);
    assert.equal(parsedMeta.currentContent?.modulePath, 'file/content');

    const roundTrip = await store.read(OWNER, created.id);
    assert.equal(roundTrip.previewKind, 'video');
    assert.equal(roundTrip.mimeType, 'video/mp4');
  });

  it('cleans up orphaned file metadata if file/content write fails', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read', 'write', 'delete'] });
    env.setFailContentWriteOnce();
    const store = new BrowserFilesStore(env.client);
    await assert.rejects(() => store.upload(OWNER, new File([PNG_BYTES], 'broken.png', { type: 'image/png' })));
    assert.equal(env.remoteRecords.size, 0);
    assert.equal(
      env.deleteCalls.some(call => call.prune === true),
      true,
    );
  });

  it('upgrades to delete grant on demand and cascades prune: true on remote and local DWN', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read', 'write'] });
    env.seedFile(env.remoteRecords, {
      id: 'vid_1',
      name: 'ocean.mp4',
      mediaType: 'video/mp4',
      bytes: MP4_BYTES,
    });
    env.seedFile(env.localRecords, {
      id: 'vid_1',
      name: 'ocean.mp4',
      mediaType: 'video/mp4',
      bytes: MP4_BYTES,
    });
    const store = new BrowserFilesStore(env.client);

    await store.remove(OWNER, 'vid_1');

    // Triggered incremental `delete` grant upgrade because wallet only held read+write.
    assert.deepEqual(env.connectCalls, [{ modules: [FILES_PROTOCOL_URI], access: 'delete' }]);
    assert.equal(env.remoteRecords.size, 0, 'remote file and immutable file/content must both be pruned');
    assert.equal(env.localRecords.size, 0, 'local replica must also be pruned');
    assert.equal(
      env.deleteCalls.some(c => c.from === OWNER && c.recordId === 'vid_1' && c.prune === true),
      true,
    );
    assert.equal(
      env.deleteCalls.some(c => c.from === undefined && c.recordId === 'vid_1' && c.prune === true),
      true,
    );
  });

  it('throws 503 if remote deletion cannot be confirmed', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read', 'write', 'delete'], refuseVerifyDelete: true });
    env.seedFile(env.remoteRecords, {
      id: 'stubborn_1',
      name: 'doc.pdf',
      mediaType: 'application/pdf',
      bytes: PDF_BYTES,
    });
    const store = new BrowserFilesStore(env.client);
    await assert.rejects(() => store.remove(OWNER, 'stubborn_1'), { status: 503 });
  });

  it('requires definitive missing-record proof after 409 delete before pruning locally', async () => {
    const runDeleteScenario = async (
      verifyImpl: () => Promise<unknown>,
    ): Promise<{ error?: unknown; localDeleteCount: number }> => {
      let localDeleteCount = 0;
      const api = {
        connectedDid: OWNER,
        dwn: {
          records: {
            delete: async (req: { from?: string; recordId: string; prune?: boolean }) => {
              if (!req.from) localDeleteCount += 1;
              return { status: { code: req.from ? 409 : 202 } };
            },
            read: async () => verifyImpl(),
          },
        },
      };
      const store = new BrowserFilesStore({
        getSnapshot: () => ({ did: OWNER, phase: 'connected', connection: 'active' }),
        isAuthorized: async () => true,
        localAccess: async () => api as never,
        access: async () => api as never,
        connect: async () => ({ phase: 'connected', did: OWNER, connection: 'active' }),
      });
      try {
        await store.remove(OWNER, 'file_conflict_1');
        return { localDeleteCount };
      } catch (error) {
        return { error, localDeleteCount };
      }
    };

    // 409 + 503 -> retryable error, zero local prunes
    const on503 = await runDeleteScenario(async () => ({ status: { code: 503, detail: 'Service Unavailable' } }));
    assert.ok(on503.error instanceof Error);
    assert.equal((on503.error as { status?: number }).status, 503);
    assert.match(on503.error.message, /retry/i);
    assert.equal(on503.localDeleteCount, 0);

    // 409 + 403 -> permission/retryable error, zero local prunes
    const on403 = await runDeleteScenario(async () => ({ status: { code: 403, detail: 'Forbidden' } }));
    assert.ok(on403.error instanceof Error);
    assert.equal((on403.error as { status?: number }).status, 403);
    assert.match(on403.error.message, /retry/i);
    assert.equal(on403.localDeleteCount, 0);

    // 409 + network error during verify -> retryable error, zero local prunes
    const onNetwork = await runDeleteScenario(async () => {
      throw new TypeError('Failed to fetch');
    });
    assert.ok(onNetwork.error instanceof Error);
    assert.equal((onNetwork.error as { status?: number }).status, 503);
    assert.match(onNetwork.error.message, /retry/i);
    assert.equal(onNetwork.localDeleteCount, 0);

    // 409 + 200 still-present record -> retryable error, zero local prunes
    const on200Present = await runDeleteScenario(async () => ({
      status: { code: 200, detail: 'OK' },
      record: {
        id: 'file_conflict_1',
        deleted: false,
        rawMessage: { descriptor: { method: 'Write' } },
      },
    }));
    assert.ok(on200Present.error instanceof Error);
    assert.equal((on200Present.error as { status?: number }).status, 503);
    assert.match(on200Present.error.message, /retry/i);
    assert.equal(on200Present.localDeleteCount, 0);

    // 409 + confirmed 404 -> succeeds & prunes locally
    const on404 = await runDeleteScenario(async () => ({ status: { code: 404, detail: 'Not Found' } }));
    assert.equal(on404.error, undefined);
    assert.equal(on404.localDeleteCount, 1);

    // 409 + confirmed 410 -> succeeds & prunes locally
    const on410 = await runDeleteScenario(async () => ({ status: { code: 410, detail: 'Gone' } }));
    assert.equal(on410.error, undefined);
    assert.equal(on410.localDeleteCount, 1);

    // 409 + explicit deleted tombstone record -> succeeds & prunes locally
    const onExplicitDeleted = await runDeleteScenario(async () => ({
      status: { code: 200, detail: 'OK' },
      record: {
        id: 'file_conflict_1',
        deleted: true,
        rawMessage: { descriptor: { method: 'Delete' } },
      },
    }));
    assert.equal(onExplicitDeleted.error, undefined);
    assert.equal(onExplicitDeleted.localDeleteCount, 1);
  });

  it('verifies file/content parentId, contextId, and sha256 with single metadata refresh on mismatch for preview and download', async () => {
    // 1. Stale caller pointer to file B's content -> single metadata refresh resolves file A's true content.
    const env = makeFakeFilesEnv({ initialAccess: ['read'] });
    const bytesA = new TextEncoder().encode('contents A');
    const bytesB = new TextEncoder().encode('contents B');
    env.seedFile(env.remoteRecords, {
      id: 'file_A',
      contentId: 'content_A',
      name: 'file-A.txt',
      mediaType: 'text/plain',
      bytes: bytesA,
      sha256: sha256Hex(bytesA),
    });
    env.seedFile(env.remoteRecords, {
      id: 'file_B',
      contentId: 'content_B',
      name: 'file-B.txt',
      mediaType: 'text/plain',
      bytes: bytesB,
      sha256: sha256Hex(bytesB),
    });

    let metaReads = 0;
    const origRead = env.api.dwn.records.read;
    env.api.dwn.records.read = async req => {
      if (req.filter?.modulePath === 'file' && req.filter?.recordId === 'file_A') metaReads += 1;
      return origRead(req);
    };

    const store = new BrowserFilesStore(env.client);
    const recovered = await store.read(OWNER, 'file_A', {
      name: 'file-A.txt',
      mediaType: 'text/plain',
      contextId: 'file_A',
      contentRecordId: 'content_B', // stale pointer to file B!
      sha256: sha256Hex(bytesB),
    });
    assert.equal(metaReads, 1, 'mismatch must trigger exactly one metadata refresh');
    assert.equal(recovered.filename, 'file-A.txt');
    assert.equal(recovered.textPreview, 'contents A');
    assert.equal(await recovered.blob.text(), 'contents A');

    // 2. Persistent parentId mismatch (metadata itself points to file B's content) -> refreshes once, then fails cleanly.
    const poisonedMeta = {
      name: 'file-A.txt',
      mediaType: 'text/plain',
      byteLength: bytesB.byteLength,
      createdAt: '2027-01-01T00:00:00.000Z',
      currentContent: {
        recordId: 'content_B',
        moduleUri: FILES_PROTOCOL_URI,
        modulePath: 'file/content',
        contextId: 'file_B/content_B',
      },
    };
    env.remoteRecords.get('file_A')!.blob = new Blob([JSON.stringify(poisonedMeta)], { type: 'application/json' });
    metaReads = 0;
    await assert.rejects(
      () =>
        store.read(OWNER, 'file_A', {
          name: 'file-A.txt',
          mediaType: 'text/plain',
          contextId: 'file_A',
          contentRecordId: 'content_B',
        }),
      error =>
        error instanceof Error && (error as { status?: number }).status === 409 && /identity/i.test(error.message),
    );
    assert.equal(metaReads, 1, 'persistent mismatch must refresh metadata at most once');

    // 3. Verify BOTH preview and download URL-store paths reject mismatched parentId/contextId and never return B's bytes.
    const urlStore = createFileEnvelopeUrlStore<{
      owner: string;
      recordId: string;
      contentRecordId?: string;
      contextId?: string;
      name: string;
      mediaType: string;
      sha256?: string;
    }>({
      key: req =>
        JSON.stringify([req.owner, req.recordId, req.contentRecordId ?? '', req.contextId ?? '', req.sha256 ?? '']),
      read: async (req, signal) => {
        const loaded = await store.read(req.owner, req.recordId, {
          contentRecordId: req.contentRecordId,
          contextId: req.contextId,
          name: req.name,
          mediaType: req.mediaType,
          sha256: req.sha256,
          signal,
        });
        return { filename: loaded.filename, mimeType: loaded.mimeType, blob: loaded.blob };
      },
      blobForUrl: value => value.blob,
    });
    const poisonedReq = {
      owner: OWNER,
      recordId: 'file_A',
      contentRecordId: 'content_B',
      contextId: 'file_A',
      name: 'file-A.txt',
      mediaType: 'text/plain',
    };
    // Preview acquisition fails
    await assert.rejects(() => urlStore.acquire(poisonedReq), { status: 409 });
    // Download acquisition also fails (errors are not bypassed or cached)
    await assert.rejects(() => urlStore.acquire(poisonedReq), { status: 409 });
    urlStore.dispose();

    // 4. Matching parentId but mismatched contextId fails cleanly after single refresh.
    const ctxEnv = makeFakeFilesEnv({ initialAccess: ['read'] });
    ctxEnv.seedFile(ctxEnv.remoteRecords, {
      id: 'file_ctx',
      contentId: 'content_ctx',
      name: 'ctx.txt',
      mediaType: 'text/plain',
      bytes: bytesA,
    });
    ctxEnv.remoteRecords.get('content_ctx')!.contextId = 'other_file/content_ctx';
    const ctxStore = new BrowserFilesStore(ctxEnv.client);
    await assert.rejects(() => ctxStore.read(OWNER, 'file_ctx'), { status: 409 });

    // 5. Digest (sha256) mismatch fails cleanly on BOTH direct read (preview) and download path.
    const digestEnv = makeFakeFilesEnv({ initialAccess: ['read'] });
    digestEnv.seedFile(digestEnv.remoteRecords, {
      id: 'file_bad_hash',
      contentId: 'content_bad_hash',
      name: 'tampered.txt',
      mediaType: 'text/plain',
      bytes: new TextEncoder().encode('tampered bytes'),
      sha256: sha256Hex('original expected bytes'),
    });
    const digestStore = new BrowserFilesStore(digestEnv.client);
    await assert.rejects(
      () => digestStore.read(OWNER, 'file_bad_hash'),
      error =>
        error instanceof Error &&
        (error as { status?: number }).status === 422 &&
        /digest|integrity/i.test(error.message),
    );
    await assert.rejects(
      () =>
        digestStore.read(OWNER, 'file_bad_hash', {
          name: 'tampered.txt',
          mediaType: 'text/plain',
          contextId: 'file_bad_hash',
          contentRecordId: 'content_bad_hash',
          sha256: sha256Hex('original expected bytes'),
        }),
      { status: 422 },
    );
  });

  it('continues pagination past unreadable pages, reports skippedCount & truncated, and guards repeated cursors', async () => {
    const makeListStore = (
      queryImpl: (req: { pagination?: { cursor?: unknown; limit?: number } }) => Promise<unknown>,
    ) => {
      const api = {
        connectedDid: OWNER,
        dwn: { records: { query: queryImpl } },
      };
      return new BrowserFilesStore({
        getSnapshot: () => ({ did: OWNER, phase: 'connected', connection: 'active' }),
        isAuthorized: async () => true,
        localAccess: async () => api as never,
        access: async () => api as never,
        connect: async () => ({ phase: 'connected', did: OWNER, connection: 'active' }),
      });
    };

    // 1. Unreadable page 1 (0 decoded) + fresh cursor -> fetches page 2 and reports skippedCount > 0.
    const partialStore = makeListStore(async req => {
      if (!req.pagination?.cursor) {
        return {
          status: { code: 200 },
          records: [
            {
              id: 'unreadable_1',
              data: {
                json: async () => {
                  throw new Error('decryption error');
                },
              },
            },
            {
              id: 'invalid_shape_2',
              data: { json: async () => ({ broken: true }) },
            },
          ],
          cursor: { value: 'cursor1' },
        };
      }
      return {
        status: { code: 200 },
        records: [
          {
            id: 'meta_B',
            contextId: 'meta_B',
            dateCreated: '2027-01-02T00:00:00.000Z',
            timestamp: '2027-01-02T00:00:00.000Z',
            data: { json: async () => ({ name: 'fileB.txt', mediaType: 'text/plain' }) },
          },
        ],
      };
    });
    const partialResult = await partialStore.list(OWNER);
    assert.deepEqual(
      partialResult.files.map(f => f.id),
      ['meta_B'],
    );
    assert.equal(partialResult.skippedCount, 2);
    assert.equal(partialResult.truncated, false);

    // 2. Page limit reached while fresh cursors remain -> sets truncated: true and caps queries at MAX_FILES_QUERY_PAGES.
    let pageCalls = 0;
    const cappedStore = makeListStore(async () => {
      pageCalls += 1;
      return {
        status: { code: 200 },
        records: [
          {
            id: `file_p_${pageCalls}`,
            contextId: `file_p_${pageCalls}`,
            timestamp: `2027-01-01T00:${String(Math.floor(pageCalls / 60)).padStart(2, '0')}:${String(pageCalls % 60).padStart(2, '0')}.000Z`,
            data: { json: async () => ({ name: `p-${pageCalls}.txt`, mediaType: 'text/plain' }) },
          },
        ],
        cursor: { value: `cursor_${pageCalls}` },
      };
    });
    const cappedResult = await cappedStore.list(OWNER);
    assert.equal(pageCalls, MAX_FILES_QUERY_PAGES);
    assert.equal(cappedResult.files.length, MAX_FILES_QUERY_PAGES);
    assert.equal(cappedResult.skippedCount, 0);
    assert.equal(cappedResult.truncated, true);

    // 3. Repeated cursor guard terminates cleanly without infinite looping.
    let loopCalls = 0;
    const loopingStore = makeListStore(async () => {
      loopCalls += 1;
      return {
        status: { code: 200 },
        records: [
          {
            id: 'file_repeat',
            contextId: 'file_repeat',
            data: { json: async () => ({ name: 'repeat.txt', mediaType: 'text/plain' }) },
          },
        ],
        cursor: { value: 'stuck-cursor' },
      };
    });
    const loopResult = await loopingStore.list(OWNER);
    assert.equal(loopCalls, 2);
    assert.equal(loopResult.files.length, 1);
    assert.equal(loopResult.truncated, true);
  });

  it('keeps only lightweight preview metadata in cache without retaining raw Blob references', async () => {
    const cache = createFilePreviewMetadataCache(2);
    const pngLoaded = await buildSafeLoadedPortableFile(new Blob([PNG_BYTES]), 'photo.png', 'image/png');
    const mp4Loaded = await buildSafeLoadedPortableFile(new Blob([MP4_BYTES]), 'clip.mp4', 'video/mp4');
    const txtLoaded = await buildSafeLoadedPortableFile(new Blob(['hello preview']), 'note.txt', 'text/plain');
    const pdfLoaded = await buildSafeLoadedPortableFile(new Blob([PDF_BYTES]), 'doc.pdf', 'application/pdf');

    const extracted = extractFilePreviewMetadata(mp4Loaded);
    assert.equal('blob' in extracted, false);
    assert.equal(
      Object.values(extracted).some(value => value instanceof Blob),
      false,
    );
    assert.equal(extracted.previewKind, 'video');
    assert.equal(extracted.mimeType, 'video/mp4');
    assert.equal(extracted.byteLength, MP4_BYTES.byteLength);
    assert.equal(extracted.downloadOnly, false);

    const storedPng = cache.set('k1', pngLoaded);
    const storedTxt = cache.set('k2', txtLoaded);
    assert.equal('blob' in storedPng, false);
    assert.equal('blob' in storedTxt, false);
    assert.equal(storedTxt.previewKind, 'text');
    assert.equal(storedTxt.textPreview, 'hello preview');
    assert.equal(storedTxt.downloadOnly, false);

    // LRU cap of 2 evicts k1 after touching k2 and inserting k3.
    assert.ok(cache.get('k2'));
    const storedPdf = cache.set('k3', pdfLoaded);
    assert.equal(cache.size, 2);
    assert.equal(cache.get('k1'), undefined);
    assert.equal(storedPdf.downloadOnly, true);
    assert.equal(storedPdf.previewKind, 'download');
    assert.equal(
      Object.values(storedPdf).some(value => value instanceof Blob),
      false,
    );
  });
});

describe('BrowserAttachmentStore.readPortableFile XSS hardening & identity checks', () => {
  it('sniffs magic bytes instead of trusting declared file metadata MIME type', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read'] });
    env.seedFile(env.remoteRecords, {
      id: 'spoofed_img',
      name: 'evil.svg',
      mediaType: 'image/png',
      bytes: new TextEncoder().encode('<svg onload="alert(1)"></svg>'),
    });
    const store = new BrowserAttachmentStore(env.client as never);
    const loaded = await store.readPortableFile(OWNER, 'spoofed_img');
    assert.equal(loaded.mimeType, 'application/octet-stream');
    assert.equal(loaded.blob.type, 'application/octet-stream');
  });

  it('rejects mismatched parentId/contextId and sha256 digest mismatches in readPortableFile', async () => {
    const env = makeFakeFilesEnv({ initialAccess: ['read'] });
    const bytesA = new TextEncoder().encode('file A bytes');
    const bytesB = new TextEncoder().encode('file B bytes');
    env.seedFile(env.remoteRecords, {
      id: 'att_A',
      contentId: 'att_A_content',
      name: 'a.txt',
      mediaType: 'text/plain',
      bytes: bytesA,
      sha256: sha256Hex(bytesA),
    });
    env.seedFile(env.remoteRecords, {
      id: 'att_B',
      contentId: 'att_B_content',
      name: 'b.txt',
      mediaType: 'text/plain',
      bytes: bytesB,
      sha256: sha256Hex(bytesB),
    });
    // Point att_A's currentContent to att_B's content record.
    env.remoteRecords.get('att_A')!.blob = new Blob(
      [
        JSON.stringify({
          name: 'a.txt',
          mediaType: 'text/plain',
          currentContent: { recordId: 'att_B_content', moduleUri: FILES_PROTOCOL_URI, modulePath: 'file/content' },
        }),
      ],
      { type: 'application/json' },
    );
    const store = new BrowserAttachmentStore(env.client as never);
    await assert.rejects(() => store.readPortableFile(OWNER, 'att_A'), { status: 409 });

    // Point att_A back to att_A_content, but with a mismatched sha256 digest.
    env.remoteRecords.get('att_A')!.blob = new Blob(
      [
        JSON.stringify({
          name: 'a.txt',
          mediaType: 'text/plain',
          sha256: sha256Hex('completely different bytes'),
          currentContent: { recordId: 'att_A_content', moduleUri: FILES_PROTOCOL_URI, modulePath: 'file/content' },
        }),
      ],
      { type: 'application/json' },
    );
    await assert.rejects(() => store.readPortableFile(OWNER, 'att_A'), { status: 422 });
  });
});
