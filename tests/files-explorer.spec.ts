import { expect, test, type Page } from '@playwright/test';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { expectNoHorizontalOverflow, TINY_MP4_BASE64, TINY_PNG_BASE64 } from './background-api-mock';
import { mockWorkspace } from './workspace-mock';

interface SeedFile {
  id: string;
  contentId?: string;
  name: string;
  mediaType: string;
  base64: string;
  byteLength?: number;
  sha256?: string;
  description?: string;
  notes?: string;
  labels?: string[];
  createdAt: string;
  updatedAt?: string;
  contentParentId?: string;
  contentContextId?: string;
}

async function setupFilesFixture(
  page: Page,
  options: {
    initialAccess?: Array<'read' | 'write' | 'delete'>;
    files?: SeedFile[];
    deleteMode?: 'normal' | 'conflict-then-503';
    unreadableFirstPage?: boolean;
  } = {},
) {
  await mockWorkspace(page, { granted: [] });
  const granted = new Set<string>(options.initialAccess ?? ['read', 'write']);
  const remote = new Map<
    string,
    {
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
      base64: string;
    }
  >();
  const connectCalls: Array<{ modules: string[]; access: string }> = [];
  const deleteCalls: Array<{ from?: string; recordId: string; prune?: boolean }> = [];
  let seq = 0;

  for (const seed of options.files ?? []) {
    const contentId = seed.contentId ?? `${seed.id}_content`;
    const rawBytes = Buffer.from(seed.base64, 'base64');
    const updatedAt = seed.updatedAt ?? seed.createdAt;
    const meta = {
      name: seed.name,
      mediaType: seed.mediaType,
      byteLength: seed.byteLength ?? rawBytes.byteLength,
      ...(seed.sha256 ? { sha256: seed.sha256 } : {}),
      createdAt: seed.createdAt,
      ...(seed.description ? { description: seed.description } : {}),
      ...(seed.notes ? { notes: seed.notes } : {}),
      ...(seed.labels ? { labels: seed.labels } : {}),
      currentContent: {
        recordId: contentId,
        moduleUri: FILES_PROTOCOL_URI,
        modulePath: 'file/content',
        contextId: `${seed.id}/${contentId}`,
      },
    };
    remote.set(seed.id, {
      id: seed.id,
      contextId: seed.id,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file',
      schema: 'https://enbox.id/modules/files/v1/schemas/file',
      dataFormat: 'application/json',
      dateCreated: seed.createdAt,
      timestamp: updatedAt,
      dataCid: `cid-${seed.id}`,
      base64: Buffer.from(JSON.stringify(meta), 'utf8').toString('base64'),
    });
    remote.set(contentId, {
      id: contentId,
      contextId: seed.contentContextId ?? `${seed.id}/${contentId}`,
      parentId: seed.contentParentId ?? seed.id,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file/content',
      dataFormat: 'application/octet-stream',
      dateCreated: seed.createdAt,
      timestamp: updatedAt,
      dataCid: `cid-${contentId}`,
      base64: seed.base64,
    });
  }
  let deleteMode = options.deleteMode ?? 'normal';
  const conflictVerify503Ids = new Set<string>();

  // Run the REAL `BrowserFilesStore` and all pure helpers against a controlled DWN records backend.
  await page.route('**/src/data/files-store.ts*', route => {
    if (new URL(route.request().url()).searchParams.has('filesFixtureActual')) return route.fallback();
    return route.fulfill({
      contentType: 'application/javascript',
      body: `
import * as actual from '/src/data/files-store.ts?filesFixtureActual=1';
import { browserData } from '/src/enbox/index.ts';
export * from '/src/data/files-store.ts?filesFixtureActual=1';

const b64ToBytes = b64 => {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const blobToB64 = async blob => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    s += String.fromCharCode(...bytes.slice(offset, offset + 8192));
  }
  return btoa(s);
};
async function dwnCall(path, body) {
  const res = await fetch('/__files-dwn' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return res.json();
}
const wrapRecord = rec => rec ? ({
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
    json: async () => JSON.parse(new TextDecoder().decode(b64ToBytes(rec.base64))),
    text: async () => new TextDecoder().decode(b64ToBytes(rec.base64)),
    blob: async () => new Blob([b64ToBytes(rec.base64)], { type: rec.dataFormat || 'application/octet-stream' }),
  },
}) : undefined;

const makeApi = owner => ({
  connectedDid: owner,
  delegateDid: 'did:jwk:browser-delegate',
  dwn: {
    records: {
      query: async req => {
        const res = await dwnCall('/query', req);
        return { status: res.status, records: (res.records || []).map(wrapRecord), ...(res.cursor ? { cursor: res.cursor } : {}) };
      },
      read: async req => {
        const res = await dwnCall('/read', req);
        return { status: res.status, record: wrapRecord(res.record) };
      },
      write: async req => {
        const dataB64 = req.data instanceof Blob ? await blobToB64(req.data) : btoa(JSON.stringify(req.data));
        const res = await dwnCall('/write', { ...req, data: undefined, dataB64 });
        return { status: res.status, record: wrapRecord(res.record) };
      },
      delete: async req => dwnCall('/delete', req),
    },
  },
});

const fixtureClient = {
  getSnapshot: () => browserData.getSnapshot(),
  isAuthorized: async (module, access = 'read') => (await dwnCall('/authorized', { module, access })).allowed,
  localAccess: async owner => {
    const base = await browserData.localAccess(owner);
    return makeApi(base.connectedDid);
  },
  access: async owner => {
    const base = await browserData.access(owner);
    return makeApi(base.connectedDid);
  },
  connect: async (bundles = [], _force = false, access = 'write') => {
    await dwnCall('/connect', { modules: bundles.map(b => b.definition.module), access });
    return browserData.getSnapshot();
  },
};

export const browserFiles = new actual.BrowserFilesStore(fixtureClient);
`,
    });
  });

  await page.route(
    url => url.pathname.startsWith('/__files-dwn/'),
    async route => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON() ?? {};
      const json = (data: unknown) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/__files-dwn/authorized') {
        const access = body.access ?? 'read';
        const allowed =
          body.module === FILES_PROTOCOL_URI &&
          (access === 'delete'
            ? granted.has('read') && granted.has('write') && granted.has('delete')
            : access === 'write'
              ? granted.has('read') && granted.has('write')
              : granted.has('read'));
        return json({ allowed });
      }
      if (path === '/__files-dwn/connect') {
        const modules: string[] = Array.isArray(body.modules) ? body.modules : [];
        const access: string = body.access ?? 'write';
        connectCalls.push({ modules, access });
        if (modules.includes(FILES_PROTOCOL_URI)) {
          granted.add('read');
          if (access === 'write' || access === 'delete') granted.add('write');
          if (access === 'delete') granted.add('delete');
        }
        return json({ ok: true });
      }
      if (path === '/__files-dwn/query') {
        if (!granted.has('read')) return json({ status: { code: 403, detail: 'Forbidden' }, records: [] });
        const filter = body.filter ?? {};
        if (options.unreadableFirstPage && filter.modulePath === 'file' && !body.pagination?.cursor) {
          return json({
            status: { code: 200, detail: 'OK' },
            records: [
              {
                id: 'unreadable_meta_1',
                contextId: 'unreadable_meta_1',
                module: FILES_PROTOCOL_URI,
                modulePath: 'file',
                dataFormat: 'application/json',
                dateCreated: '2027-01-04T00:00:00.000Z',
                timestamp: '2027-01-04T00:00:00.000Z',
                dataCid: 'cid-unreadable',
                base64: Buffer.from('{not valid json', 'utf8').toString('base64'),
              },
            ],
            cursor: { value: 'page-2-cursor' },
          });
        }
        const records = [...remote.values()]
          .filter(rec => {
            if (filter.module && rec.module !== filter.module) return false;
            if (filter.modulePath && rec.modulePath !== filter.modulePath) return false;
            if (filter.contextId && !rec.contextId.startsWith(filter.contextId)) return false;
            return true;
          })
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));
        return json({ status: { code: 200, detail: 'OK' }, records });
      }
      if (path === '/__files-dwn/read') {
        if (!granted.has('read')) return json({ status: { code: 403, detail: 'Forbidden' } });
        const recordId = body.filter?.recordId;
        if (body.from && recordId && conflictVerify503Ids.has(recordId)) {
          conflictVerify503Ids.delete(recordId);
          return json({ status: { code: 503, detail: 'Service Unavailable' } });
        }
        const rec = recordId ? remote.get(recordId) : undefined;
        if (!rec) return json({ status: { code: 404, detail: 'Not Found' } });
        if (body.filter?.module && rec.module !== body.filter.module) {
          return json({ status: { code: 404, detail: 'Not Found' } });
        }
        if (body.filter?.modulePath && rec.modulePath !== body.filter.modulePath) {
          return json({ status: { code: 404, detail: 'Not Found' } });
        }
        return json({ status: { code: 200, detail: 'OK' }, record: rec });
      }
      if (path === '/__files-dwn/write') {
        if (!granted.has('write')) return json({ status: { code: 403, detail: 'Forbidden' } });
        const id = body.recordId ?? `uploaded_${++seq}`;
        const now = new Date(Date.UTC(2027, 0, 5, 0, 0, seq)).toISOString();
        const contextId = body.parentContextId ? `${body.parentContextId}/${id}` : id;
        const stored = {
          id,
          contextId,
          ...(body.parentContextId ? { parentId: body.parentContextId } : {}),
          module: body.module,
          modulePath: body.modulePath,
          ...(body.schema ? { schema: body.schema } : {}),
          dataFormat: body.dataFormat ?? 'application/octet-stream',
          dateCreated: body.dateCreated ?? now,
          timestamp: now,
          dataCid: `cid-${id}-${seq}`,
          base64: body.dataB64 ?? '',
        };
        remote.set(id, stored);
        return json({ status: { code: 202, detail: 'Accepted' }, record: stored });
      }
      if (path === '/__files-dwn/delete') {
        deleteCalls.push({ from: body.from, recordId: body.recordId, prune: body.prune });
        if (!granted.has('delete')) return json({ status: { code: 403, detail: 'Forbidden' } });
        if (body.from && deleteMode === 'conflict-then-503') {
          conflictVerify503Ids.add(body.recordId);
          return json({ status: { code: 409, detail: 'Conflict' } });
        }
        if (!remote.has(body.recordId)) return json({ status: { code: 404, detail: 'Not Found' } });
        remote.delete(body.recordId);
        if (body.prune) {
          for (const [key, item] of remote.entries()) {
            if (item.contextId.startsWith(`${body.recordId}/`)) remote.delete(key);
          }
        }
        return json({ status: { code: 202, detail: 'Accepted' } });
      }
      return json({ status: { code: 404, detail: 'Unknown route' } });
    },
  );

  return {
    remote,
    granted,
    connectCalls,
    deleteCalls,
    setDeleteMode: (mode: 'normal' | 'conflict-then-503') => {
      deleteMode = mode;
    },
  };
}

const SAMPLE_FILES: SeedFile[] = [
  {
    id: 'vid_ocean',
    name: 'ocean-sunset.mp4',
    mediaType: 'video/mp4',
    base64: TINY_MP4_BASE64,
    byteLength: 18 * 1024 * 1024,
    description: 'Generated Veo clip of sunset waves',
    labels: ['generated', 'travel'],
    createdAt: '2027-01-03T12:00:00.000Z',
  },
  {
    id: 'img_receipt',
    name: 'cafe-receipt.png',
    mediaType: 'image/png',
    base64: TINY_PNG_BASE64,
    description: 'Morning espresso receipt',
    labels: ['expenses'],
    createdAt: '2027-01-02T10:00:00.000Z',
  },
  {
    id: 'doc_notes',
    name: 'trip-checklist.md',
    mediaType: 'text/markdown',
    base64: Buffer.from('# Packing list\n- Passport\n- Charger\n', 'utf8').toString('base64'),
    description: 'Kyoto trip checklist',
    createdAt: '2027-01-01T15:00:00.000Z',
  },
  {
    id: 'doc_pdf',
    name: 'apartment-lease.pdf',
    mediaType: 'application/pdf',
    base64: Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'utf8').toString('base64'),
    description: 'Signed 2027 lease PDF',
    createdAt: '2027-01-01T08:00:00.000Z',
  },
];

test('Library Files Explorer browses MP4/PNG/documents, filters, searches, previews video & text safely, downloads, uploads, and deletes with prune', async ({
  page,
}) => {
  const fixture = await setupFilesFixture(page, {
    initialAccess: ['read', 'write'],
    files: SAMPLE_FILES,
  });

  await page.goto('/?view=data');
  await expect(page.getByRole('tab', { name: 'Collections', selected: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('tab', { name: 'Files' }).click();
  await expect(page.getByRole('tab', { name: 'Files', selected: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('tab')).toBe('files');

  // Newest-first order: ocean-sunset.mp4 is first.
  const cards = page.locator('.file-card');
  await expect(cards).toHaveCount(4);
  await expect(cards.first()).toContainText('ocean-sunset.mp4');
  await expect(cards.first()).toContainText('18 MiB');
  await expectNoHorizontalOverflow(page);

  // Filter pills show accurate counts and narrow the list.
  await page.getByRole('button', { name: /Videos\s*1/ }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('ocean-sunset.mp4');

  await page.getByRole('button', { name: /Images\s*1/ }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('cafe-receipt.png');

  await page.getByRole('button', { name: /Documents\s*2/ }).click();
  await expect(cards).toHaveCount(2);

  await page.getByRole('button', { name: /All\s*4/ }).click();
  await expect(cards).toHaveCount(4);

  // Search by description & label.
  const search = page.getByRole('searchbox', { name: 'Search files' });
  await search.fill('espresso');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('cafe-receipt.png');
  await page.getByRole('button', { name: 'Clear file search' }).click();
  await expect(cards).toHaveCount(4);

  // Open <video controls> preview for the MP4 clip.
  await page.getByRole('button', { name: 'Preview ocean-sunset.mp4' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const videoEl = dialog.locator('video.file-preview-video');
  await expect(videoEl).toBeVisible();
  await expect(videoEl).toHaveAttribute('controls', '');
  await expect(videoEl).toHaveAttribute('src', /^blob:/);

  // Download from the preview modal triggers a real download with the filename.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('ocean-sunset.mp4');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // Open Markdown text preview safely in <pre> and PDF download-only preview (zero <iframe>).
  await page.getByRole('button', { name: 'Preview trip-checklist.md' }).first().click();
  await expect(page.getByRole('dialog').locator('pre.file-preview-text')).toContainText('# Packing list');
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('button', { name: 'Preview apartment-lease.pdf' }).first().click();
  const pdfDialog = page.getByRole('dialog');
  await expect(pdfDialog).toContainText('Preview isn’t shown inline for this file type.');
  await expect(pdfDialog.locator('iframe')).toHaveCount(0);
  await pdfDialog.getByRole('button', { name: 'Close', exact: true }).click();

  // Upload a new PNG file directly to DWN.
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload file' }).click(),
  ]);
  await fileChooser.setFiles({
    name: 'new-photo.png',
    mimeType: 'image/png',
    buffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
  });
  await expect(page.getByRole('status')).toContainText('Uploaded new-photo.png.');
  await expect(cards).toHaveCount(5);

  // Confirm-delete a file: upgrades wallet grant to `delete` and cascades `prune: true`.
  await page.getByRole('button', { name: 'Delete ocean-sunset.mp4' }).click();
  const deleteDialog = page.getByRole('dialog');
  await expect(deleteDialog).toContainText('Delete this file?');
  await deleteDialog.getByRole('button', { name: 'Delete file' }).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Deleted ocean-sunset.mp4.');
  await expect(cards.filter({ hasText: 'ocean-sunset.mp4' })).toHaveCount(0);
  await expect(cards).toHaveCount(4);
  expect(fixture.connectCalls).toEqual([{ modules: [FILES_PROTOCOL_URI], access: 'delete' }]);
  expect(fixture.deleteCalls.some(c => c.recordId === 'vid_ocean' && c.prune === true)).toBe(true);
  expect(fixture.remote.has('vid_ocean')).toBe(false);
  expect(fixture.remote.has('vid_ocean_content')).toBe(false);
});

test('Files Explorer handles deep links (?view=data&module=...files/v1&record=<id>) and unauthorized unlock cleanly', async ({
  page,
}) => {
  const fixture = await setupFilesFixture(page, {
    initialAccess: [],
    files: [SAMPLE_FILES[0]!],
  });

  // 1. Deep-link while locked shows clean unlock state without crashing or leaking generic DataRecords.
  await page.goto(`/?view=data&module=${encodeURIComponent(FILES_PROTOCOL_URI)}&record=vid_ocean`);
  await expect(page.getByRole('tab', { name: 'Files', selected: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'Allow access to Files' })).toBeVisible();

  // 2. Click Allow access -> requests read access -> auto-opens the deep-linked MP4 video preview!
  await page.getByRole('button', { name: 'Allow access' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  expect(fixture.connectCalls).toEqual([{ modules: [FILES_PROTOCOL_URI], access: 'read' }]);
  await expect(dialog.getByRole('heading', { name: 'ocean-sunset.mp4' })).toBeVisible();
  await expect(dialog.locator('video.file-preview-video')).toHaveAttribute('controls', '');

  // 3. Closing preview cleans URL to ?view=data&tab=files and stays closed.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get('tab')).toBe('files');
  expect(new URL(page.url()).searchParams.get('record')).toBeNull();

  // 4. Deep-linking to a deleted/missing record shows a clean unavailable notice.
  await page.goto(`/?view=data&module=${encodeURIComponent(FILES_PROTOCOL_URI)}&record=missing_file_id`);
  await expect(page.getByTestId('file-unavailable')).toContainText('This linked file is no longer available.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Files Explorer handles unreadable page 1, keeps row on inconclusive 409/503 delete, and blocks mismatched file content on preview and download', async ({
  page,
}) => {
  const fixture = await setupFilesFixture(page, {
    initialAccess: ['read', 'write', 'delete'],
    deleteMode: 'conflict-then-503',
    unreadableFirstPage: true,
    files: [
      {
        id: 'doc_valid',
        name: 'valid-page2.md',
        mediaType: 'text/markdown',
        base64: Buffer.from('# Page 2 survived\n', 'utf8').toString('base64'),
        createdAt: '2027-01-03T12:00:00.000Z',
      },
      {
        id: 'doc_mismatched',
        name: 'wrong-parent.txt',
        mediaType: 'text/plain',
        base64: Buffer.from('secret from file B', 'utf8').toString('base64'),
        contentParentId: 'some_other_file',
        contentContextId: 'some_other_file/doc_mismatched_content',
        createdAt: '2027-01-02T12:00:00.000Z',
      },
    ],
  });

  await page.goto('/?view=data&tab=files');
  const cards = page.locator('.file-card');
  await expect(cards).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId('files-partial-notice')).toContainText('1 file couldn’t be read and was skipped.');

  // 1. Delete with 409 + 503 verification fails cleanly, keeps row, shows retryable error, and does not prune locally.
  await page.getByRole('button', { name: 'Delete valid-page2.md' }).click();
  const deleteDialog = page.getByRole('dialog');
  await deleteDialog.getByRole('button', { name: 'Delete file' }).click();
  await expect(deleteDialog.getByRole('alert')).toContainText(/retry/i);
  await expect(deleteDialog.getByRole('button', { name: 'Retry delete' })).toBeVisible();
  expect(fixture.deleteCalls.some(c => c.from === undefined && c.recordId === 'doc_valid')).toBe(false);
  await deleteDialog.getByRole('button', { name: 'Keep file' }).click();
  await expect(cards.filter({ hasText: 'valid-page2.md' })).toHaveCount(1);

  // 2. Retry delete once remote confirms deletion -> removes row cleanly.
  fixture.setDeleteMode('normal');
  await page.getByRole('button', { name: 'Delete valid-page2.md' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete file' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(cards.filter({ hasText: 'valid-page2.md' })).toHaveCount(0);

  // 3. Mismatched parent/context blocks BOTH preview AND download (never exposes 'secret from file B').
  await page.getByRole('button', { name: 'Preview wrong-parent.txt' }).first().click();
  const previewDialog = page.getByRole('dialog');
  await expect(previewDialog.getByRole('alert')).toContainText(/identity/i);
  await expect(previewDialog).not.toContainText('secret from file B');
  await previewDialog.getByRole('button', { name: 'Close', exact: true }).click();

  let downloadTriggered = false;
  page.once('download', () => {
    downloadTriggered = true;
  });
  await page.getByRole('button', { name: 'Download wrong-parent.txt' }).click();
  await expect(page.getByRole('alert')).toContainText(/identity/i);
  expect(downloadTriggered).toBe(false);
});
