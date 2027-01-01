import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';
import { BrowserAttachmentStore } from '../src/attachment-store';
import {
  BrowserFilesStore,
  buildSafeLoadedPortableFile,
  classifyFileCategory,
  MAX_PORTABLE_FILE_UPLOAD_BYTES,
  MAX_TEXT_PREVIEW_BYTES,
  matchesFileSearch,
  sortFilesNewestFirst,
  type FilesDataClient,
  type PortableFileRecord,
} from '../src/data/files-store';

const OWNER = 'did:jwk:files-owner';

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
    const rows = await offlineStore.list(OWNER);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.name, 'offline-clip.mp4');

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
});

describe('BrowserAttachmentStore.readPortableFile XSS hardening', () => {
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
});
