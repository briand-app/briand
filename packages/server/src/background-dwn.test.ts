import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DwnInterface } from '@enbox/agent';
import { DwnResponseError } from '@enbox/api';
import { createYjs1Doc } from '@enbox/crdt/yjs1';
import { MAX_BACKGROUND_ATTACHMENT_BYTES, MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES } from '@briand/shared/attachments';
import {
  BriandPrivateProtocol,
  BRIAND_PRIVATE_PROTOCOL_URI,
  privateInternalWorkspaceBundle,
} from '@briand/shared/briand-private-protocol';
import { BriandProtocol, BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { sha256Hex } from '@briand/shared/capability-contract';
import { externalMediaOperationId, externalMediaUploadId } from '@briand/shared/external-media';
import {
  FILES_PROTOCOL_URI,
  MAX_BACKGROUND_FILE_BYTES,
  isSafeInlineImageMime,
  moduleUsesFileLinks,
} from '@briand/shared/files-protocol';
import { findModule } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI, planNotebookEdit } from '@briand/shared/notebook-crdt';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { findAttachmentByUploadId, readPortableFile } from './background-dwn/attachments-files.js';
import { readNotebookPage } from './background-dwn/notebook.js';
import { BackgroundDwnError, BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundSyncService } from './background-sync.js';
import { promoteKeepOriginalFiles, verifyAndPromoteFileRef } from './capture/files.js';
import { validateCaptureInput } from './capture/validation.js';
import { authorizeWorkspaceJob, disableWorkspace } from './workspace/sessions.js';
import { CANONICAL_STOCKS_PROTOCOL_URI, createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { TINY_PNG } from './test-support/background-workspace-harness.js';

const through = <T extends object>(target: T, swap: (key: PropertyKey, value: unknown) => unknown): T =>
  new Proxy(target, {
    get: (object, key) => {
      const value = Reflect.get(object, key);
      return swap(key, typeof value === 'function' ? value.bind(object) : value);
    },
  });

function queryOutboxRow<T>(outboxPath: string, sql: string, ...params: Array<string | number>): T | undefined {
  const db = new DatabaseSync(outboxPath);
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}

test('nothing is asked of the DWN before a request: a lost permission is learned from the DWN refusing it', async () => {
  const f = await createBackgroundDwnHarness();
  // What the store asks for each time: false leaves the answer to the request's own reply, true asks first.
  const asked: boolean[] = [];
  let refuse: 'read' | 'write' | undefined,
    standing = true;
  const acquire = async (_op?: unknown, verify = false) => {
    asked.push(verify);
    const session = await f.acquire();
    if (verify) {
      if (!standing)
        throw Object.assign(new Error('Allow access to this module in your wallet.'), {
          status: 403,
          code: 'BACKGROUND_PERMISSION_REQUIRED',
        });
      return session;
    }
    if (!refuse) return session;
    // A session whose permission the DWN no longer accepts: it answers the request itself with a refusal.
    const refusing = refuse;
    refuse = undefined;
    const enbox = through(session.enbox, (key, value) => {
      if (key === 'dwn' && refusing === 'read')
        return through(value as object, (name, records) =>
          name === 'records'
            ? through(records as object, (method, original) =>
                method === 'query' ? async () => ({ status: { code: 401, detail: 'grant revoked' } }) : original,
              )
            : records,
        );
      if (key === 'agent' && refusing === 'write')
        return through(value as object, (name, permissions) =>
          name === 'permissions'
            ? through(permissions as object, (method, original) =>
                method === 'getPermissionForRequest'
                  ? async () => {
                      throw Object.assign(new Error('No grant.'), { name: 'PermissionGrantNotFoundError' });
                    }
                  : original,
              )
            : permissions,
        );
      return value;
    });
    return { ...session, enbox };
  };
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'refusal-outbox.sqlite'),
    acquire,
    resolveBundle: async () => f.stockBundle,
  });
  const query = { operation: 'query' as const, module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' };
  const write = (name: string) => ({
    operation: 'commit' as const,
    module: CANONICAL_STOCKS_PROTOCOL_URI,
    path: 'watchlist',
    operationId: `refusal:${name}`,
    data: { name },
  });
  const names = async () => (await store.execute(query)).records!.map(record => record.data.name).sort();
  try {
    // Reads, writes and the status check go straight to the request.
    assert.equal((await store.execute(write('ONE'))).committed, true);
    assert.deepEqual(await names(), ['ONE']);
    assert.equal((await store.execute({ operation: 'status' })).ready, true);
    assert.deepEqual(asked, [false, false, false]);
    // The one operation whose purpose is to ask, asks.
    asked.length = 0;
    assert.equal(
      (await store.execute({ operation: 'check-access', module: CANONICAL_STOCKS_PROTOCOL_URI, access: 'read' })).ready,
      true,
    );
    assert.deepEqual(asked, [true]);

    // The DWN refuses a read. Only now is it asked which session still stands, and the read is made again.
    asked.length = 0;
    refuse = 'read';
    assert.deepEqual(await names(), ['ONE']);
    assert.deepEqual(asked, [false, true]);
    // When no session stands, the DWN's refusal is what the caller is told, and the owner is asked for access.
    asked.length = 0;
    refuse = 'read';
    standing = false;
    await assert.rejects(
      store.execute(query),
      (error: Error & { code?: string }) =>
        error.code === 'BACKGROUND_PERMISSION_REQUIRED' && /expired or was revoked/.test(error.message),
    );
    assert.deepEqual(asked, [false, true]);

    // A write refused before anything was sent is made on the session that stands, like a read.
    asked.length = 0;
    refuse = 'write';
    standing = true;
    assert.equal((await store.execute(write('TWO'))).committed, true);
    assert.deepEqual(asked, [false, true]);
    assert.deepEqual(await names(), ['ONE', 'TWO']);
    // With no session standing, the write is refused and nothing is written.
    asked.length = 0;
    refuse = 'write';
    standing = false;
    await assert.rejects(
      store.execute(write('THREE')),
      (error: Error & { code?: string }) =>
        error.code === 'BACKGROUND_PERMISSION_REQUIRED' && /expired or was revoked/.test(error.message),
    );
    assert.deepEqual(asked, [false, true]);
    standing = true;
    assert.deepEqual(await names(), ['ONE', 'TWO'], 'nothing was written');
  } finally {
    store.close();
    await f.close();
  }
});

test('background writes use real encrypted DWN records and reconcile a lost acknowledgement after reopening the outbox', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => f.stockBundle,
  };
  let store = new BackgroundDwnStore(options);
  try {
    const op = {
      operation: 'commit' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'capture:message-1:watchlist',
      data: { name: 'EXAMPLE' },
    };
    f.loseNextWriteAcknowledgement();
    await assert.rejects(store.execute(op));
    store.close();
    store = new BackgroundDwnStore(options);
    const receipt = await store.execute(op);
    assert.equal(receipt.committed, true);
    assert.ok(receipt.recordId);
    assert.equal(receipt.recordId?.startsWith('dwn-auto-'), false);
    const repeat = await store.execute(op);
    assert.equal(repeat.recordId, receipt.recordId);
    const query = await store.execute({ operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' });
    assert.equal(query.records?.length, 1);
    assert.deepEqual(query.records?.[0].data, op.data);
    const remote = await f.ownerEnbox.dwn.records.read({ filter: { recordId: receipt.recordId } });
    assert.ok(remote.record?.encryption, 'Actual remote record must be encrypted');
    await assert.rejects(store.execute({ ...op, data: { name: 'CHANGED' } }), /different data/);
    await assert.rejects(
      store.execute({ ...op, operationId: 'bad-schema', data: { description: 'Missing required name' } }),
      /module schema/,
    );
    await assert.rejects(
      store.execute({
        ...op,
        operationId: 'stale-update',
        recordId: receipt.recordId,
        expectedDataCid: 'wrong-version',
      }),
      /latest version/,
    );
    const update = await store.execute({
      ...op,
      operationId: 'update:message-2',
      recordId: receipt.recordId,
      expectedDataCid: receipt.dataCid,
      data: { name: 'EXAMPLE', notes: 'Follow earnings' },
    });
    assert.equal(update.recordId, receipt.recordId);
    const updated = await store.execute({
      operation: 'query',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
    });
    assert.equal(updated.records?.length, 1);
    assert.equal(updated.records?.[0].data.notes, 'Follow earnings');
    const { enbox } = await f.acquire();
    const { grant } = await enbox.agent.permissions.getPermissionForRequest({
      connectedDid: f.owner.did.uri,
      delegateDid: enbox.delegateDid!,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      modulePath: 'watchlist',
      delegate: true,
      messageType: DwnInterface.RecordsWrite,
    });
    await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant, store: true });
    await assert.rejects(
      store.execute({ ...op, operationId: 'after-revocation', data: { name: 'REVOKED' } }),
      /revoked|expired|grant|permission/i,
    );
  } finally {
    store.close();
    await f.close();
  }
});

test('a prepared encrypted write can reconcile after explicit grant renewal, while forgotten work cannot replay', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'renewal-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => f.stockBundle,
  };
  let store = new BackgroundDwnStore(options);
  try {
    const operation = {
      operation: 'commit' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'prepared-before-renewal',
      sourceJobId: 'job-renewal',
      data: { name: 'RENEWED' },
    };
    f.loseNextWriteBeforeAdmission();
    await assert.rejects(store.execute(operation), /before remote admission/);
    const { enbox } = await f.acquire();
    const { grant } = await enbox.agent.permissions.getPermissionForRequest({
      connectedDid: f.owner.did.uri,
      delegateDid: enbox.delegateDid!,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      modulePath: 'watchlist',
      delegate: true,
      messageType: DwnInterface.RecordsWrite,
    });
    await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant, store: true });
    await assert.rejects(store.execute(operation), /revoked|expired|grant|permission/i);
    await f.renew();
    store.close();
    store = new BackgroundDwnStore(options);
    const committed = await store.execute(operation);
    assert.equal(committed.committed, true);
    assert.equal(
      (await store.execute({ operation: 'query', module: CANONICAL_STOCKS_PROTOCOL_URI, path: 'watchlist' })).records
        ?.length,
      1,
    );
    store.forget([], ['job-renewal']);
    await assert.rejects(store.execute(operation), /forgotten/);
    await assert.rejects(store.execute({ ...operation, sourceJobId: 'different-job' }), /forgotten/);
  } finally {
    store.close();
    await f.close();
  }
});

test('write-attachment stores encrypted binary images compatible with AttachmentProtocol and idempotent outbox replay', async () => {
  const f = await createBackgroundDwnHarness();
  const options = {
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'attachment-write-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async () => f.stockBundle,
  };
  const store = new BackgroundDwnStore(options);
  const samplePng = TINY_PNG;
  try {
    const first = await store.execute({
      operation: 'write-attachment',
      operationId: 'bg-attach-1',
      filename: 'id-portrait.png',
      mimeType: 'image/png',
      data: samplePng.toString('base64'),
    });
    assert.equal(first.committed, true);
    assert.ok(first.recordId);
    assert.equal(first.attachmentRef?.filename, 'id-portrait.png');
    assert.equal(first.attachmentRef?.mimeType, 'image/png');
    assert.equal(first.attachmentRef?.size, samplePng.byteLength);

    // Replaying the same operationId returns the exact existing recordId.
    const replay = await store.execute({
      operation: 'write-attachment',
      operationId: 'bg-attach-1',
      filename: 'id-portrait.png',
      mimeType: 'image/png',
      data: samplePng.toString('base64'),
    });
    assert.equal(replay.recordId, first.recordId);

    // Non-image data is refused cleanly.
    await assert.rejects(
      store.execute({
        operation: 'write-attachment',
        operationId: 'bg-attach-bad',
        filename: 'evil.png',
        mimeType: 'image/png',
        data: Buffer.from('<script>alert(1)</script>').toString('base64'),
      }),
      /valid PNG, JPEG, WebP, or GIF/i,
    );

    // Worker attachment read matches byte-for-byte.
    const readBack = await store.execute({ operation: 'attachment', recordId: first.recordId! });
    assert.equal(readBack.attachment?.filename, 'id-portrait.png');
    assert.equal(readBack.attachment?.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(readBack.attachment!.data!, 'base64'), samplePng);

    // Owner's BriandProtocol client can also decrypt & read it directly (matching browserAttachments.read).
    const ownerRecord = await f.ownerEnbox
      .using(BriandProtocol)
      .records.read('attachment', { from: f.owner.did.uri, filter: { recordId: first.recordId! } });
    assert.ok(ownerRecord);
    const decoded = await ownerRecord.value();
    assert.equal(decoded.filename, 'id-portrait.png');
    assert.equal(decoded.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(await decoded.blob.arrayBuffer()), samplePng);

    // UTF-8 CSV & JSON attachments write cleanly, refuse active HTML/SVG/NUL bytes, and rawTextMaxBytes reads past 20k chars.
    const bigCsvLines = [
      'symbol,shares,price',
      ...Array.from({ length: 1400 }, (_, idx) => `SYM${String(idx).padStart(4, '0')},${idx + 1},123.45`),
    ];
    const bigCsv = bigCsvLines.join('\n') + '\n';
    assert.ok(bigCsv.length > 25_000);

    const writtenCsv = await store.execute({
      operation: 'write-attachment',
      operationId: 'bg-attach-csv-1',
      filename: 'holdings-export.csv',
      mimeType: 'text/csv',
      data: Buffer.from(bigCsv, 'utf8').toString('base64'),
    });
    assert.equal(writtenCsv.committed, true);
    assert.equal(writtenCsv.attachmentRef?.mimeType, 'text/csv');

    const defaultRead = await store.execute({ operation: 'attachment', recordId: writtenCsv.recordId! });
    assert.equal(defaultRead.attachment?.text?.length, 20_000, 'default chat read remains capped at 20,000 chars');

    const fullRead = await store.execute({
      operation: 'attachment',
      recordId: writtenCsv.recordId!,
      rawTextMaxBytes: 512 * 1024,
    });
    assert.equal(fullRead.attachment?.text, bigCsv, 'rawTextMaxBytes returns full UTF-8 CSV for run_code');

    for (const bad of [
      { filename: 'page.html', mimeType: 'text/html', data: '<h1>hi</h1>' },
      { filename: 'chart.svg', mimeType: 'image/svg+xml', data: '<svg></svg>' },
      { filename: 'nul.csv', mimeType: 'text/csv', data: 'a,b\x00c' },
    ]) {
      await assert.rejects(
        store.execute({
          operation: 'write-attachment',
          operationId: `bg-attach-reject-${bad.filename}`,
          filename: bad.filename,
          mimeType: bad.mimeType,
          data: Buffer.from(bad.data, 'utf8').toString('base64'),
        }),
        /PNG|UTF-8/i,
      );
    }
  } finally {
    store.close();
    await f.close();
  }
});

test('Step 5 (Topic 5): portable files/v1 write-file, promote-attachment-to-file, read-file, idempotent replay, and XSS MIME guardrails', async () => {
  assert.equal(isSafeInlineImageMime('image/png'), true);
  assert.equal(isSafeInlineImageMime('image/jpeg'), true);
  assert.equal(isSafeInlineImageMime('image/webp'), true);
  assert.equal(isSafeInlineImageMime('image/gif'), true);
  assert.equal(isSafeInlineImageMime('image/svg+xml'), false);
  assert.equal(isSafeInlineImageMime('text/html'), false);
  assert.equal(isSafeInlineImageMime('application/pdf'), false);
  assert.equal(moduleUsesFileLinks(findModule('identity-documents')!.bundle), true);
  assert.equal(moduleUsesFileLinks(findModule('receipts')!.bundle), true);

  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const filesBundle = findModule(FILES_PROTOCOL_URI)!.bundle;
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'files-v1-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  try {
    await f.approveModule(filesBundle);
    const pdfBytes = Buffer.from('%PDF-1.4\n% portable receipt fixture\n', 'utf8');
    const written = await store.execute({
      operation: 'write-file',
      operationId: 'portable-pdf-1',
      name: 'receipt-2026.pdf',
      mediaType: 'application/pdf',
      data: pdfBytes.toString('base64'),
      description: 'Hardware store receipt.',
    });
    assert.equal(written.committed, true);
    assert.equal(written.fileRef?.moduleUri, FILES_PROTOCOL_URI);
    assert.equal(written.fileRef?.modulePath, 'file');
    assert.ok(written.fileRef?.recordId && written.fileRef?.contentRecordId);
    assert.equal(written.fileRef?.byteLength, pdfBytes.byteLength);

    // Idempotent replay with same operationId returns the exact same fileRef.
    const replay = await store.execute({
      operation: 'write-file',
      operationId: 'portable-pdf-1',
      name: 'receipt-2026.pdf',
      mediaType: 'application/pdf',
      data: pdfBytes.toString('base64'),
      description: 'Hardware store receipt.',
    });
    assert.equal(replay.fileRef?.recordId, written.fileRef?.recordId);
    assert.equal(replay.fileRef?.contentRecordId, written.fileRef?.contentRecordId);

    // O(1) exists check finds the portable file record cleanly!
    const existsRes = await store.execute({
      operation: 'exists',
      module: FILES_PROTOCOL_URI,
      recordId: written.fileRef!.recordId,
      path: 'file',
    });
    assert.equal(existsRes.exists, true);

    // Read-file returns decrypted metadata + exact byte-for-byte payload.
    const readBack = await store.execute({ operation: 'read-file', recordId: written.fileRef!.recordId });
    assert.equal(readBack.file?.name, 'receipt-2026.pdf');
    assert.equal(readBack.file?.mediaType, 'application/pdf');
    assert.deepEqual(Buffer.from(readBack.file!.data!, 'base64'), pdfBytes);

    // Promote an encrypted chat attachment directly to portable files/v1 inside the worker.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49,
      0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
      0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const att = await store.execute({
      operation: 'write-attachment',
      operationId: 'att-to-promote-1',
      filename: 'warranty-card.png',
      mimeType: 'image/png',
      data: pngBytes.toString('base64'),
    });
    const promoted = await store.execute({
      operation: 'promote-attachment-to-file',
      operationId: 'promote-att-1',
      attachmentRecordId: att.recordId!,
      description: 'Promoted warranty photo.',
    });
    assert.equal(promoted.fileRef?.moduleUri, FILES_PROTOCOL_URI);
    assert.equal(promoted.fileRef?.name, 'warranty-card.png');
    assert.equal(promoted.fileRef?.mediaType, 'image/png');
    const promotedRead = await store.execute({ operation: 'read-file', recordId: promoted.fileRef!.recordId });
    assert.deepEqual(Buffer.from(promotedRead.file!.data!, 'base64'), pngBytes);
  } finally {
    store.close();
    await f.close();
  }
});

test('Step 6 (Topic 6A): native @enbox/crdt/yjs1 Notebook read/create/append/replace interoperates cleanly with notesd CollabDoc', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const notebookBundle = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'notebook-crdt-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  try {
    await f.approveModule(notebookBundle);
    // 1. Create a notebook and page JSON container.
    const nb = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook',
      operationId: 'nb-create-1',
      data: { name: 'Field Notes' },
    });
    const page = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook/page',
      parentContextId: nb.recordId!,
      operationId: 'nb-page-1',
      data: { title: 'Architecture Ideas' },
    });
    const pageContextId = `${nb.recordId!}/${page.recordId!}`;

    // 2. Briand writes initial Markdown via notebook-write (create).
    const w1 = await store.execute({
      operation: 'notebook-write',
      operationId: 'nb-delta-1',
      pageContextId,
      mode: 'create',
      text: '# Architecture\n\nInitial outline.',
    });
    assert.equal(w1.committed, true);
    assert.equal(w1.notebookPage?.text, '# Architecture\n\nInitial outline.');
    assert.equal(w1.notebookPage?.deltaCount, 1);

    // 3. Simulate a concurrent edit made by `notesd` using `@enbox/crdt/yjs1` CollabDoc directly!
    const notesdDoc = createYjs1Doc();
    const rawDeltas1 = await f.ownerEnbox.dwn.records.query({
      from: f.owner.did.uri,
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
    });
    assert.equal(rawDeltas1.records.length, 1);
    notesdDoc.applyDurable(new Uint8Array(await (await rawDeltas1.records[0].data.blob()).arrayBuffer()), {
      recordId: rawDeltas1.records[0].id,
    });
    assert.equal(notesdDoc.getText(), '# Architecture\n\nInitial outline.', 'notesd hydrates Briand delta verbatim');

    notesdDoc.insertText(notesdDoc.getText().length, '\n- Added from notesd');
    const notesdPlan = notesdDoc.planFlush({ canSnapshot: false });
    assert.notEqual(notesdPlan.kind, 'noop');
    if (notesdPlan.kind !== 'noop') {
      const createdFromNotesd = await f.ownerEnbox.dwn.records.write({
        from: f.owner.did.uri,
        data: new Blob([new Uint8Array(notesdPlan.delta)], { type: 'application/octet-stream' }),
        dataFormat: 'application/octet-stream',
        module: NOTEBOOK_PROTOCOL_URI,
        modulePath: 'notebook/page/delta',
        parentContextId: pageContextId,
      });
      assert.equal(createdFromNotesd.status.code, 202);
    }
    notesdDoc.destroy();

    // 4. Briand reads the merged CRDT state including notesd's edit, then appends another line!
    const readMerged = await store.execute({ operation: 'notebook-read', pageContextId });
    assert.equal(readMerged.notebookPage?.text, '# Architecture\n\nInitial outline.\n- Added from notesd');
    assert.equal(readMerged.notebookPage?.deltaCount, 2);

    const w2 = await store.execute({
      operation: 'notebook-write',
      operationId: 'nb-delta-2',
      pageContextId,
      mode: 'append',
      text: '- Appended by Briand',
    });
    assert.equal(
      w2.notebookPage?.text,
      '# Architecture\n\nInitial outline.\n- Added from notesd\n\n- Appended by Briand',
    );
    assert.equal(w2.notebookPage?.deltaCount, 3);

    // 5. Verify a fresh notesd CollabDoc hydrates all 3 deltas cleanly with zero corruption!
    const verifyDoc = createYjs1Doc();
    const rawDeltasFinal = await f.ownerEnbox.dwn.records.query({
      from: f.owner.did.uri,
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
    });
    assert.equal(rawDeltasFinal.records.length, 3);
    for (const rec of rawDeltasFinal.records) {
      verifyDoc.applyDurable(new Uint8Array(await (await rec.data.blob()).arrayBuffer()), { recordId: rec.id });
    }
    assert.equal(
      verifyDoc.getText(),
      '# Architecture\n\nInitial outline.\n- Added from notesd\n\n- Appended by Briand',
    );
    verifyDoc.destroy();
  } finally {
    store.close();
    await f.close();
  }
});

test('notebook-write retries cleanly without 409 conflict and republishes after a squash backstop 409', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const notebookBundle = findModule(NOTEBOOK_PROTOCOL_URI)!.bundle;
  let failBeforeAdmissionOnce = false;
  let forceBackstopOnce = false;
  let concurrentWrite: (() => Promise<unknown>) | undefined;
  let capturedRepublishTimestamp: string | undefined;
  const backstopFloor = '2030-01-01T00:00:00.000000Z';

  const outboxPath = join(f.dir, 'notebook-retry-backstop.sqlite');
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: outboxPath,
    acquire: async () => {
      const session = await f.acquire();
      const enbox = through(session.enbox, (key, value) => {
        if (key !== 'agent') return value;
        return through(value as object, (name, method) => {
          if (name !== 'sendDwnRequest') return method;
          return async (req: any) => {
            if (req.rawMessage?.descriptor?.modulePath === 'notebook/page/delta') {
              if (failBeforeAdmissionOnce) {
                failBeforeAdmissionOnce = false;
                throw new Error('Simulated loss before remote admission.');
              }
              if (forceBackstopOnce) {
                forceBackstopOnce = false;
                await concurrentWrite?.();
                return {
                  reply: {
                    status: {
                      code: 409,
                      detail: 'ModuleAuthorizationSquashBackstop: older than squash floor',
                      errorCode: 'ModuleAuthorizationSquashBackstop',
                      info: { squashFloorTimestamp: backstopFloor },
                    },
                  },
                };
              }
              if (
                capturedRepublishTimestamp === undefined &&
                req.rawMessage?.descriptor?.messageTimestamp > backstopFloor
              ) {
                capturedRepublishTimestamp = req.rawMessage.descriptor.messageTimestamp;
              }
            }
            return (method as (...args: any[]) => Promise<any>)(req);
          };
        });
      });
      return { ...session, enbox };
    },
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });

  try {
    await f.approveModule(notebookBundle);
    const nb = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook',
      operationId: 'nb-retry-root',
      data: { name: 'Retry Notebook' },
    });
    const page = await store.execute({
      operation: 'commit',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook/page',
      parentContextId: nb.recordId!,
      operationId: 'nb-retry-page',
      data: { title: 'Daily Log' },
    });
    const pageContextId = `${nb.recordId!}/${page.recordId!}`;

    // 1. Lose the first write before admission, then retry with the SAME operationId and semantic edit.
    const firstWriteOp = {
      operation: 'notebook-write' as const,
      operationId: 'nb-retry-op-1',
      pageContextId,
      mode: 'create' as const,
      text: 'Entry one',
    };
    failBeforeAdmissionOnce = true;
    await assert.rejects(store.execute(firstWriteOp), /before remote admission/);

    const row = queryOutboxRow<{ state: string }>(
      outboxPath,
      'SELECT state FROM background_dwn_outbox WHERE operation_id = ?',
      'nb-retry-op-1',
    );
    assert.equal(row?.state, 'prepared', 'prepared outbox row must exist before retry');

    const retried = await store.execute(firstWriteOp);
    assert.equal(retried.committed, true);
    assert.equal(retried.notebookPage?.text, 'Entry one');
    assert.equal(retried.notebookPage?.deltaCount, 1);

    // 2. Replaying an already-committed append with the same operationId must NOT duplicate text or 409.
    const appendOp = {
      operation: 'notebook-write' as const,
      operationId: 'nb-retry-op-2',
      pageContextId,
      mode: 'append' as const,
      text: 'Entry two',
    };
    const appended = await store.execute(appendOp);
    assert.equal(appended.notebookPage?.text, 'Entry one\n\nEntry two');
    const replayedAppend = await store.execute(appendOp);
    assert.equal(replayedAppend.recordId, appended.recordId);
    assert.equal(replayedAppend.notebookPage?.text, 'Entry one\n\nEntry two');
    assert.equal(replayedAppend.notebookPage?.deltaCount, 2);

    // Reusing an operationId with DIFFERENT semantic data still fails with 409 BACKGROUND_OPERATION_CONFLICT.
    await assert.rejects(
      store.execute({ ...appendOp, text: 'Different content' }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_OPERATION_CONFLICT' && err.status === 409,
    );

    // 3. Simulate a DWN 409 squash backstop: outbox deletes the rejected prepared row, attaches dwnReply,
    // and notebook.ts republishes cleanly above squashFloorTimestamp!
    forceBackstopOnce = true;
    const backstopWrite = await store.execute({
      operation: 'notebook-write',
      operationId: 'nb-backstop-op-3',
      pageContextId,
      mode: 'append',
      text: 'After squash',
    });
    assert.equal(backstopWrite.committed, true);
    assert.ok(capturedRepublishTimestamp && capturedRepublishTimestamp > backstopFloor);
    assert.equal(backstopWrite.notebookPage?.text, 'Entry one\n\nEntry two\n\nAfter squash');

    const readAfter = await store.execute({ operation: 'notebook-read', pageContextId });
    assert.equal(readAfter.notebookPage?.text, 'Entry one\n\nEntry two\n\nAfter squash');

    // A prepared outbox replay skips buildBytes. Both retry paths must verify the new base.
    for (const replay of [false, true]) {
      const before = await store.execute({ operation: 'notebook-read', pageContextId });
      const change = {
        ...firstWriteOp,
        operationId: 'guarded-' + replay,
        mode: 'replace' as const,
        text: 'Stale replacement',
        expectedTextHash: await sha256Hex(before.notebookPage!.text),
      };
      if (replay) {
        failBeforeAdmissionOnce = true;
        await assert.rejects(store.execute(change), /before remote admission/);
      }
      concurrentWrite = () =>
        store.execute({ ...appendOp, operationId: 'other-device-' + replay, text: 'Keep this edit ' + replay });
      forceBackstopOnce = true;
      await assert.rejects(
        store.execute(change),
        (err: Error & { status?: number; code?: string }) =>
          err.status === 409 && err.code === 'BACKGROUND_RECORD_CONFLICT',
      );
      const after = await store.execute({ operation: 'notebook-read', pageContextId });
      assert.equal(after.notebookPage?.text, before.notebookPage!.text + '\n\nKeep this edit ' + replay);
    }
  } finally {
    store.close();
    await f.close();
  }
});

test('committed outbox writes zero encrypted_data and message_json while retaining metadata, and deletes track delegate_did with rotation + 401/403 failover', async () => {
  const f = await createBackgroundDwnHarness();
  const outboxPath = join(f.dir, 'zero-and-delete.sqlite');

  let deleteSendMode: 'ok' | 'fail-503' | 'refuse-403-once' = 'ok';
  const acquireCalls: boolean[] = [];

  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: outboxPath,
    acquire: async (_op, verify = false) => {
      acquireCalls.push(verify);
      const session = await f.acquire();
      if (verify || deleteSendMode === 'ok') return session;
      const mode = deleteSendMode;
      if (mode === 'refuse-403-once') deleteSendMode = 'ok';
      const enbox = through(session.enbox, (key, value) => {
        if (key !== 'agent') return value;
        return through(value as object, (name, method) => {
          if (name !== 'sendDwnRequest') return method;
          return async (req: any) => {
            if (req.messageType === DwnInterface.RecordsDelete) {
              if (mode === 'fail-503') {
                return { reply: { status: { code: 503, detail: 'transient outage' } } };
              }
              if (mode === 'refuse-403-once') {
                return { reply: { status: { code: 403, detail: 'revoked delegate' } } };
              }
            }
            return (method as (...args: any[]) => Promise<any>)(req);
          };
        });
      });
      return { ...session, enbox };
    },
    resolveBundle: async () => f.stockBundle,
  });

  try {
    // 1. Commit a record and verify committed outbox row retains metadata with 0-byte encrypted_data and empty message_json.
    const first = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'zero-blob-write-1',
      data: { name: 'ZERO-ME' },
    });
    assert.equal(first.committed, true);

    const row = queryOutboxRow<{
      operation_id: string;
      record_id: string;
      data_cid: string;
      state: string;
      message_json: string;
      encrypted_data: Uint8Array;
      committed_at: string | null;
    }>(
      outboxPath,
      'SELECT operation_id, record_id, data_cid, state, message_json, encrypted_data, committed_at FROM background_dwn_outbox WHERE operation_id = ?',
      'zero-blob-write-1',
    );
    assert.equal(row?.operation_id, 'zero-blob-write-1');
    assert.equal(row?.record_id, first.recordId);
    assert.equal(row?.data_cid, first.dataCid);
    assert.equal(row?.state, 'committed');
    assert.ok(row?.committed_at);
    assert.equal(row?.message_json, '');
    assert.equal(Buffer.from(row!.encrypted_data).byteLength, 0);

    // 2. Prepare a delete that fails with 503, verify delegate_did is persisted, rotate delegate, and retry.
    const oldDelegateDid = f.sessionPayload.delegatePortableDid.uri;
    deleteSendMode = 'fail-503';
    const deleteOp1 = {
      operation: 'delete' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'del-rotate-1',
      recordId: first.recordId!,
      expectedDataCid: first.dataCid!,
    };
    await assert.rejects(store.execute(deleteOp1), /reconciled/);

    const preparedDel = queryOutboxRow<{
      kind: string;
      state: string;
      delegate_did: string | null;
      message_json: string;
    }>(
      outboxPath,
      'SELECT kind, state, delegate_did, message_json FROM background_dwn_outbox WHERE operation_id = ?',
      'del-rotate-1',
    );
    assert.equal(preparedDel?.kind, 'delete');
    assert.equal(preparedDel?.state, 'prepared');
    assert.equal(preparedDel?.delegate_did, oldDelegateDid);
    assert.ok(preparedDel!.message_json.length > 0);

    // Rotate delegate and retry delete: must re-prepare with the new delegate, succeed, and clear message_json.
    await f.renew();
    assert.notEqual(f.sessionPayload.delegatePortableDid.uri, oldDelegateDid);
    deleteSendMode = 'ok';
    const deleted1 = await store.execute(deleteOp1);
    assert.equal(deleted1.deleted, true);

    const committedDel = queryOutboxRow<{
      kind: string;
      state: string;
      delegate_did: string | null;
      message_json: string;
    }>(
      outboxPath,
      'SELECT kind, state, delegate_did, message_json FROM background_dwn_outbox WHERE operation_id = ?',
      'del-rotate-1',
    );
    assert.equal(committedDel?.kind, 'delete');
    assert.equal(committedDel?.state, 'committed');
    assert.equal(committedDel?.delegate_did, f.sessionPayload.delegatePortableDid.uri);
    assert.equal(committedDel?.message_json, '');

    // 3. Delete encountering 403 refusal deletes uncommitted row and throws { unsent: true } for backup-session failover.
    const second = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'zero-blob-write-2',
      data: { name: 'FAILOVER-DEL' },
    });
    acquireCalls.length = 0;
    deleteSendMode = 'refuse-403-once';
    const deleted2 = await store.execute({
      operation: 'delete',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'del-failover-2',
      recordId: second.recordId!,
      expectedDataCid: second.dataCid!,
    });
    assert.equal(deleted2.deleted, true);
    assert.deepEqual(acquireCalls, [false, true], '403 delete refusal triggers backup-session retry via unsent: true');
  } finally {
    store.close();
    await f.close();
  }
});

test('revocation & error mapping: read-file status separation, DwnResponseError mapping, read-record failover, pre-send unsent, and mismatched definition rejection', async () => {
  const f = await createBackgroundDwnHarness();
  const filesBundle = findModule(FILES_PROTOCOL_URI)!.bundle;
  await f.approveModule(filesBundle);

  type FaultMode =
    | 'none'
    | 'file-503'
    | 'file-403'
    | 'content-503'
    | 'content-403'
    | 'attachment-dwn-error-403'
    | 'read-record-401'
    | 'modules-query-403'
    | 'modules-query-outdated'
    | 'write-413'
    | 'write-507';

  let fault: FaultMode = 'none';
  let backupStanding = true;
  const asked: boolean[] = [];

  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'revocation-hardening.sqlite'),
    acquire: async (_op, verify = false) => {
      asked.push(verify);
      const session = await f.acquire();
      if (verify) {
        if (!backupStanding) {
          throw Object.assign(new Error('No standing session'), {
            status: 403,
            code: 'BACKGROUND_PERMISSION_REQUIRED',
          });
        }
        return session;
      }
      if (fault === 'none') return session;
      const activeFault = fault;
      const enbox = through(session.enbox, (key, value) => {
        if (key === 'agent' && (activeFault === 'write-413' || activeFault === 'write-507')) {
          return through(value as object, (aKey, aVal) =>
            aKey === 'sendDwnRequest'
              ? async (req: any) => {
                  const mp = String(req.rawMessage?.descriptor?.modulePath ?? '');
                  if (req.messageType === DwnInterface.RecordsWrite && !mp.startsWith('$')) {
                    if (activeFault === 'write-507') {
                      throw Object.assign(new Error('DWN storage quota exceeded.'), { status: 507 });
                    }
                    return { reply: { status: { code: 413, detail: 'HTTP 413' } } };
                  }
                  return (aVal as (...args: any[]) => Promise<any>)(req);
                }
              : aVal,
          );
        }
        if (key === 'using' && activeFault === 'attachment-dwn-error-403') {
          return (protocol: any) => {
            const typed = (value as (p: any) => any)(protocol);
            return through(typed, (tKey, tVal) => {
              if (tKey !== 'records') return tVal;
              return through(tVal as object, (rKey, rVal) => {
                if (activeFault === 'attachment-dwn-error-403' && rKey === 'read') {
                  return async () => {
                    throw new DwnResponseError('TypedEnbox.records.read', { code: 403, detail: 'grant revoked' });
                  };
                }
                return rVal;
              });
            });
          };
        }
        if (key === 'dwn') {
          return through(value as object, (dKey, dVal) => {
            if (
              dKey === 'modules' &&
              (activeFault === 'modules-query-403' || activeFault === 'modules-query-outdated')
            ) {
              return through(dVal as object, (mKey, mVal) =>
                mKey === 'query'
                  ? async () =>
                      activeFault === 'modules-query-outdated'
                        ? {
                            status: { code: 200 },
                            modules: [{ definition: { ...BriandProtocol.definition, types: {} } }],
                          }
                        : { status: { code: 403, detail: 'revoked' }, modules: [] }
                  : mVal,
              );
            }
            if (dKey === 'records') {
              return through(dVal as object, (rKey, rVal) => {
                if (rKey !== 'read') return rVal;
                return async (params: any) => {
                  const mp = params?.filter?.modulePath;
                  if (activeFault === 'file-503' && mp === 'file') {
                    return { status: { code: 503, detail: 'unavailable' }, record: undefined };
                  }
                  if (activeFault === 'file-403' && mp === 'file') {
                    return { status: { code: 403, detail: 'revoked' }, record: undefined };
                  }
                  if (activeFault === 'content-503' && mp === 'file/content') {
                    return { status: { code: 503, detail: 'unavailable' }, record: undefined };
                  }
                  if (activeFault === 'content-403' && mp === 'file/content') {
                    return { status: { code: 403, detail: 'revoked' }, record: undefined };
                  }
                  if (activeFault === 'read-record-401') {
                    return { status: { code: 401, detail: 'revoked' }, record: undefined };
                  }
                  return (rVal as (...args: any[]) => Promise<any>)(params);
                };
              });
            }
            return dVal;
          });
        }
        return value;
      });
      return { ...session, enbox };
    },
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });

  try {
    // Seed a portable file, a watchlist record, and a text attachment.
    const filePayload = Buffer.from('portable file contents', 'utf8');
    const writtenFile = await store.execute({
      operation: 'write-file',
      operationId: 'rev-file-1',
      name: 'notes.txt',
      mediaType: 'text/plain',
      data: filePayload.toString('base64'),
    });
    const writtenRec = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'rev-rec-1',
      data: { name: 'STOCK-1' },
    });
    const writtenAtt = await store.execute({
      operation: 'write-attachment',
      operationId: 'rev-att-1',
      filename: 'memo.txt',
      mimeType: 'text/plain',
      data: Buffer.from('hello attachment', 'utf8').toString('base64'),
    });

    // 1. readPortableFile: 503 on `file` throws 503 DWN_UNAVAILABLE (NEVER 404 FILE_NOT_FOUND!).
    fault = 'file-503';
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) => err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );

    // 2. readPortableFile: 403 on `file` throws 403 when no backup stands, and succeeds via backup failover when standing.
    fault = 'file-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredFile = await store.execute({ operation: 'read-file', recordId: writtenFile.recordId! });
    assert.deepEqual(Buffer.from(recoveredFile.file!.data!, 'base64'), filePayload);
    assert.deepEqual(asked, [false, true]);

    // 3. readPortableFile: 503 / 403 on `file/content` propagates error instead of returning 200 { data: undefined }.
    fault = 'content-503';
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) => err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );
    fault = 'content-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'read-file', recordId: writtenFile.recordId! }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredContent = await store.execute({ operation: 'read-file', recordId: writtenFile.recordId! });
    assert.deepEqual(Buffer.from(recoveredContent.file!.data!, 'base64'), filePayload);
    assert.deepEqual(asked, [false, true]);

    // 4. DwnResponseError(403) in readAttachment maps to remoteError(403) and retries on backup session.
    fault = 'attachment-dwn-error-403';
    backupStanding = false;
    await assert.rejects(
      store.execute({ operation: 'attachment', recordId: writtenAtt.recordId! }),
      (err: Error & { code?: string; status?: number }) =>
        err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );
    backupStanding = true;
    asked.length = 0;
    const recoveredAtt = await store.execute({ operation: 'attachment', recordId: writtenAtt.recordId! });
    assert.equal(recoveredAtt.attachment?.text, 'hello attachment');
    assert.deepEqual(asked, [false, true]);

    // 5. read-record is included in backup-session retry set.
    fault = 'read-record-401';
    asked.length = 0;
    const recoveredRecord = await store.execute({
      operation: 'read-record',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      recordId: writtenRec.recordId!,
    });
    assert.equal(recoveredRecord.record?.data.name, 'STOCK-1');
    assert.deepEqual(asked, [false, true]);

    // 6. Pre-send 403 in importOwnerDefinitions sets { unsent: true } so commit fails over to standing backup session.
    fault = 'modules-query-403';
    asked.length = 0;
    const failoverCommit = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'pre-send-failover-commit',
      data: { name: 'PRE-SEND-RECOVERED' },
    });
    assert.equal(failoverCommit.committed, true);
    assert.deepEqual(asked, [false, true]);

    // 7. Mismatched remote module definition throws BACKGROUND_MODULE_OUTDATED.
    fault = 'modules-query-outdated';
    await assert.rejects(
      store.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'mismatch-conv-1',
        data: { title: 'Should fail' },
      }),
      (err: Error & { code?: string }) => err.code === 'BACKGROUND_MODULE_OUTDATED',
    );

    // 8. 413 / 507 write failures map to DWN_PAYLOAD_TOO_LARGE (413) and DWN_STORAGE_FULL (507).
    for (const [mode, opId, name, code, status] of [
      ['write-413', 'err-413', 'BIG', 'DWN_PAYLOAD_TOO_LARGE', 413],
      ['write-507', 'err-507', 'FULL', 'DWN_STORAGE_FULL', 507],
    ] as const) {
      fault = mode;
      await assert.rejects(
        store.execute({
          operation: 'commit',
          module: CANONICAL_STOCKS_PROTOCOL_URI,
          path: 'watchlist',
          operationId: opId,
          data: { name },
        }),
        (err: unknown) => err instanceof BackgroundDwnError && err.code === code && err.status === status,
      );
    }
  } finally {
    store.close();
    await f.close();
  }
});

test('readNotebookPage pagination/stalled cursor, BackgroundSyncService revert/purge, and authorizeWorkspaceJob', async () => {
  const mk = (text: string) => {
    const p = planNotebookEdit([], { mode: 'create', text });
    const b = new Uint8Array(p.delta!);
    return (p.destroy(), b);
  };
  const [p12, empty] = [mk('line-from-page-12'), mk('')];
  const rec = (id: string, b: BlobPart, ts?: string) => {
    const d = ts ? { messageTimestamp: ts } : {};
    return { id, rawMessage: { descriptor: d }, data: { blob: async () => new Blob([b]) } };
  };
  const nbOp = { operation: 'notebook-read' as const, pageContextId: 'nb1/page1' };
  const runNb = (query: any) =>
    readNotebookPage({ connectedDid: 'did:ex:nb', dwn: { records: { query } } } as any, nbOp, [NOTEBOOK_PROTOCOL_URI]);
  let pages = 0;
  const h = await runNb(async (req: any) => {
    const p = Number(req.pagination?.cursor?.page ?? 0);
    const records = [rec(`d-${++pages}`, p === 11 ? p12 : empty, `2026-12-01T00:00:${String(p).padStart(2, '0')}Z`)];
    return { status: { code: 200 }, records, ...(p < 11 ? { cursor: { page: p + 1 } } : {}) };
  });
  assert.deepEqual([pages, h.notebookPage?.deltaCount, h.notebookPage?.text], [12, 12, 'line-from-page-12']);
  const stalled = async () => ({ status: { code: 200 }, records: [rec('l', empty)], cursor: { page: 'stuck' } });
  await assert.rejects(runNb(stalled), (e: any) => e.code === 'NOTEBOOK_PAGINATION_STALLED');

  const f = await createBackgroundDwnHarness();
  const resolveBundle = async (module: string) =>
    module === CANONICAL_STOCKS_PROTOCOL_URI ? f.stockBundle : internalWorkspaceBundle(module);
  const { dir, acquire } = f;
  const outbox = new BackgroundDwnStore({ ownerDid: f.owner.did.uri, path: join(dir, 's.db'), acquire, resolveBundle });
  const jobs = new BackgroundJobLedger({ path: join(dir, 'j.db'), secret: 'sync-secret-at-least-32-bytes-long!' });
  const q = (path: string) =>
    outbox.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path }).then(r => r.records ?? []);
  const capture = { records: (_: string, _m: string, p: string) => q(p) };
  const dataFn = (_: string, o: any) => outbox.execute(o);
  const ws = { coordinator: { jobs }, connectorHasScope: () => true, data: dataFn, capture };
  const sync = new BackgroundSyncService(ws as any);
  const ctx = (id: string, sec: number) => {
    const job = { id, createdAt: `2026-12-01T00:00:0${sec}.000Z`, origin: { channel: 'mcp', actorId: 'a1' } };
    const lease: any = { ownerDid: f.owner.did.uri, job };
    return { lease, checkpoint: (_: string, v: unknown) => (lease.checkpoint = v) } as any;
  };
  const send = (sec: number, id: string, content: string) => {
    const session = { source: 'claude', externalId: 't-rev', title: 'Rev', messages: [{ id, role: 'user', content }] };
    return sync.conversation({ session }, ctx(`j-${sec}`, sec));
  };
  try {
    for (const [i, c] of ['v1', 'v2', 'v1'].entries())
      assert.equal(((await send(i + 1, 'm1', c)).result as any).acceptedCount, 1);
    const [msgs, convs] = await Promise.all([q('message'), q('conversation')]);
    assert.deepEqual([msgs.length, msgs[0].data.content], [1, 'v1']);
    await f.ownerEnbox.dwn.records.delete({ recordId: convs[0].id });
    const r4 = (await send(4, 'm2', 'new')).result as any;
    assert.ok(r4.status === 'conversation-synced' && r4.conversationId !== convs[0].id);
    const delId = 'conv-deleted-remote';
    const targetDigest = await purgeTargetDigest('conversation', delId);
    const base = { schemaVersion: 1, purgeId: 'p1', targetType: 'conversation', targetDigest };
    const data = { ...base, cascadedDigests: [], createdAt: '2026-12-01T00:00:05.000Z' };
    const pOp = { operation: 'commit' as const, module: BRIAND_PROTOCOL_URI, path: 'purge', operationId: 'p-rem' };
    await outbox.execute({ ...pOp, tags: { key: 'p-rem' }, data });
    const mem = { content: 'Purged.', category: 'fact', evidence: [{ conversationId: delId }] };
    assert.deepEqual((await sync.memory({ memory: mem }, ctx('j-m', 6))).result, { status: 'source-forgotten' });
  } finally {
    jobs.close();
    outbox.close();
    await f.close();
  }

  const [mR, mW, own] = ['https://enbox.id/modules/goals/v1', 'https://enbox.id/modules/tasks/v1', 'did:dht:mix'];
  const modAccess = { [mR]: 'read' as const, [mW]: 'write' as const };
  const [approved, checked, evicted] = [[] as unknown[], [] as unknown[], [] as string[]];
  const pr = { modules: [mR, mW], access: 'write', moduleAccess: modAccess };
  const origin = { channel: 'mcp' as const, actorId: 'c1', grantGeneration: 1 };
  const job = { id: 'j1', kind: 'apps.build', status: 'waiting_permission', origin, result: { permissionRequest: pr } };
  const noop = () => {};
  const conn = () => ({ name: 'C', read: true, write: true });
  const jApi = { get: () => job, resume: () => ({ ...job, status: 'queued' }), disableSchedules: noop, list: () => [] };
  const jr = { tick: noop, cancel: noop };
  const coord = { jobs: jApi, jobRunner: jr };
  const data = async (_: string, op: any) => (checked.push(op.module, op.access), { ready: true });
  const [cap, semanticIndex] = [{ invalidateListing: noop }, { evictOwner: (o: string) => evicted.push(o) }];
  const approve = (_o: any, _a: any, _g: any, ms: readonly string[], ax: string) => void approved.push([...ms], ax);
  const authApi = { connectorModuleAccess: conn, approveConnectorModules: approve };
  const host = {
    coordinator: coord,
    capture: cap,
    semanticIndex,
    data,
    connector: conn,
    connectorAccess: authApi,
  } as any;
  await authorizeWorkspaceJob(host, own, 'j1', [mR, mW], 'write', modAccess);
  assert.deepEqual(checked, [mR, 'read', mW, 'write']);
  assert.deepEqual(approved, [[mR], 'read', [mW], 'write']);
  await disableWorkspace(host, own);
  assert.deepEqual(evicted, [own]);
});

test('re-checks assertActive after onBeforeSend checkpoint hook for both create and delete', async () => {
  const f = await createBackgroundDwnHarness();
  const resolveBundle = async (module: string) =>
    module === CANONICAL_STOCKS_PROTOCOL_URI ? f.stockBundle : internalWorkspaceBundle(module);
  const outboxPath = join(f.dir, 'cancel-after-cp.db');
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: outboxPath,
    acquire: f.acquire,
    resolveBundle,
  });
  try {
    // 1. Create cancelled/forgotten during onBeforeSend must never send RecordsWrite.
    await assert.rejects(
      () =>
        store.execute(
          {
            operation: 'commit',
            module: BRIAND_PROTOCOL_URI,
            path: 'conversation',
            operationId: 'op-cancel-create-1',
            sourceJobId: 'job-cancel-create-1',
            data: { title: 'Should not land', createdAt: '2026-12-27T00:00:00.000Z' },
          },
          () => {},
          undefined,
          {
            onBeforeSend: async () => {
              store.forget([], ['job-cancel-create-1']);
            },
          },
        ),
      (err: unknown) =>
        err instanceof BackgroundDwnError &&
        err.code === 'SOURCE_FORGOTTEN' &&
        (err as { unsent?: boolean }).unsent === true,
    );
    const afterCreate = await store.execute({
      operation: 'query',
      module: BRIAND_PROTOCOL_URI,
      path: 'conversation',
    });
    assert.equal((afterCreate.records ?? []).length, 0);

    // 2. Seed a real watchlist record (delegate has delete grant on watchlist), then cancel delete during onBeforeSend.
    const seeded = await store.execute({
      operation: 'commit',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'op-seed-del-1',
      data: { name: 'KEEP-ME' },
    });
    assert.equal(seeded.committed, true);
    let cancelledDelete = false;
    await assert.rejects(
      () =>
        store.execute(
          {
            operation: 'delete',
            module: CANONICAL_STOCKS_PROTOCOL_URI,
            path: 'watchlist',
            operationId: 'op-cancel-del-1',
            recordId: seeded.recordId!,
            expectedDataCid: seeded.dataCid!,
          },
          () => {
            if (cancelledDelete) {
              throw new BackgroundDwnError('Cancelled.', 'JOB_CANCELLED', 409);
            }
          },
          undefined,
          {
            onBeforeSend: async () => {
              cancelledDelete = true;
            },
          },
        ),
      (err: unknown) =>
        err instanceof BackgroundDwnError &&
        err.code === 'JOB_CANCELLED' &&
        (err as { unsent?: boolean }).unsent === true,
    );
    const afterDel = await store.execute({
      operation: 'query',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
    });
    assert.equal((afterDel.records ?? []).length, 1);
    assert.equal(afterDel.records?.[0]?.id, seeded.recordId);
    const row = queryOutboxRow<{ state: string }>(
      outboxPath,
      'SELECT state FROM background_dwn_outbox WHERE operation_id=?',
      'op-cancel-del-1',
    );
    assert.equal(row, undefined);
  } finally {
    store.close();
    await f.close();
  }
});

function makeMp4Buffer(byteLength: number, fillByte = 0x2a): Buffer {
  const buf = Buffer.alloc(byteLength, fillByte);
  const header = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f,
    0x6d, 0x6d, 0x70, 0x34, 0x31,
  ]);
  header.copy(buf, 0);
  return buf;
}

function makeWebmBuffer(byteLength: number, fillByte = 0x3b): Buffer {
  const buf = Buffer.alloc(byteLength, fillByte);
  const header = Buffer.from([
    0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
  ]);
  header.copy(buf, 0);
  return buf;
}

test('scoped 25 MiB video write + promote + read works while non-video, write-file, and capture/review stay capped at 12/16 MiB', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const filesBundle = findModule(FILES_PROTOCOL_URI)!.bundle;
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'video-caps-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  try {
    await f.approveModule(filesBundle);

    // 1. Valid 18 MiB MP4 accepted by write-attachment (up to 25 MiB), promoted to files/v1, and read via read-file.
    const mp4Bytes = makeMp4Buffer(18 * 1024 * 1024, 0x41);
    const mp4Sha = createHash('sha256').update(mp4Bytes).digest('hex');
    const writtenMp4 = await store.execute({
      operation: 'write-attachment',
      operationId: 'video-mp4-18m',
      filename: 'kyoto-alley.mp4',
      mimeType: 'video/mp4',
      data: mp4Bytes.toString('base64'),
    });
    assert.equal(writtenMp4.committed, true);
    assert.equal(writtenMp4.attachmentRef?.mimeType, 'video/mp4');
    assert.equal(writtenMp4.attachmentRef?.size, mp4Bytes.byteLength);
    assert.equal(writtenMp4.attachmentRef?.sha256, mp4Sha);

    const promotedMp4 = await store.execute({
      operation: 'promote-attachment-to-file',
      operationId: 'promote-video-mp4-18m',
      attachmentRecordId: writtenMp4.recordId!,
      description: 'Generated Kyoto video.',
    });
    assert.equal(promotedMp4.committed, true);
    assert.equal(promotedMp4.fileRef?.mediaType, 'video/mp4');
    assert.equal(promotedMp4.fileRef?.byteLength, mp4Bytes.byteLength);
    assert.equal(promotedMp4.fileRef?.sha256, mp4Sha);

    // Default read-file for validated video returns full bytes up to 25 MiB.
    const readVideo = await store.execute({ operation: 'read-file', recordId: promotedMp4.fileRef!.recordId });
    assert.equal(readVideo.file?.mediaType, 'video/mp4');
    assert.equal(readVideo.file?.byteLength, mp4Bytes.byteLength);
    assert.ok(readVideo.file?.data);
    assert.equal(createHash('sha256').update(Buffer.from(readVideo.file!.data!, 'base64')).digest('hex'), mp4Sha);

    // 2. Capture & review still strictly enforce 16 MiB (MAX_BACKGROUND_FILE_BYTES) with ZERO orphaned files/v1 writes.
    const countFilesRecords = async () =>
      (
        await store.execute({
          operation: 'query',
          module: FILES_PROTOCOL_URI,
          path: 'file',
          limit: 50,
        })
      ).records?.length ?? 0;
    const filesCountBeforeCapture = await countFilesRecords();

    const readWithCaptureCap = await store.execute({
      operation: 'read-file',
      recordId: promotedMp4.fileRef!.recordId,
      maxBytes: MAX_BACKGROUND_FILE_BYTES,
    });
    assert.equal(readWithCaptureCap.file?.byteLength, mp4Bytes.byteLength);
    assert.equal(readWithCaptureCap.file?.data, undefined, 'explicit 16 MiB maxBytes must omit >16 MiB video payload');

    await assert.rejects(
      () =>
        verifyAndPromoteFileRef(async (_owner, op) => store.execute(op), f.owner.did.uri, {
          kind: 'file',
          recordId: promotedMp4.fileRef!.recordId,
        }),
      (err: unknown) => err instanceof Error && /16 MiB/i.test(err.message),
    );
    await assert.rejects(
      () =>
        verifyAndPromoteFileRef(async (_owner, op) => store.execute(op), f.owner.did.uri, {
          kind: 'attachment',
          recordId: writtenMp4.recordId!,
          promote: true,
          operationId: 'capture-promote-link-18m-mp4',
        }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'FILE_TOO_LARGE' && /16 MiB/i.test(err.message),
    );
    assert.equal(
      await countFilesRecords(),
      filesCountBeforeCapture,
      'capture verifyAndPromoteFileRef must not create an orphaned files/v1 record for >16 MiB video',
    );

    const keepOrigExec = {
      owner: f.owner.did.uri,
      host: { options: { data: async (_owner: string, op: any) => store.execute(op) } },
      context: { checkpoint: () => {} },
      checkpoint: {},
      addPermissionWait: () => {},
    } as any;
    await assert.rejects(
      () =>
        promoteKeepOriginalFiles(
          keepOrigExec,
          {
            id: 'cand-keep-18m',
            module: 'https://enbox.id/modules/receipts/v1',
            path: 'receipt',
            data: {},
            keepOriginalFiles: true,
            sourceAttachments: [{ recordId: writtenMp4.recordId!, filename: 'kyoto-alley.mp4', mimeType: 'video/mp4' }],
          } as any,
          { status: 'approved' } as any,
          { modules: [BRIAND_PROTOCOL_URI, FILES_PROTOCOL_URI] },
          undefined,
          [],
        ),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'FILE_TOO_LARGE' && /16 MiB/i.test(err.message),
    );
    assert.equal(
      await countFilesRecords(),
      filesCountBeforeCapture,
      'capture promoteKeepOriginalFiles must not promote >16 MiB video into files/v1',
    );

    // 2b. Attachments carrying MIME parameters (e.g. `video/mp4; codecs=avc1`) still promote cleanly.
    const codecMp4Bytes = makeMp4Buffer(2048, 0x62);
    const paramRecord = await f.ownerEnbox.using(BriandProtocol).records.create('attachment', {
      data: {
        filename: 'codecs.mp4',
        mimeType: 'video/mp4; codecs=avc1.42E01E',
        blob: new Blob([new Uint8Array(codecMp4Bytes)], { type: 'video/mp4' }),
      },
      tags: { uploadId: 'bg-paramtest0123456789abcdef0123' },
    });
    const promotedWithParams = await store.execute({
      operation: 'promote-attachment-to-file',
      operationId: 'promote-video-with-mime-params',
      attachmentRecordId: paramRecord.id,
    });
    assert.equal(promotedWithParams.committed, true);
    assert.equal(promotedWithParams.fileRef?.mediaType, 'video/mp4');
    assert.equal(promotedWithParams.fileRef?.byteLength, codecMp4Bytes.byteLength);
    assert.throws(
      () =>
        validateCaptureInput({
          source: 'site',
          sourceId: 'conv-1',
          text: 'save video',
          candidates: [
            {
              module: 'https://enbox.id/modules/receipts/v1',
              path: 'receipt',
              data: { merchant: 'Studio' },
              fileLinks: [
                {
                  field: 'receiptFile',
                  kind: 'file',
                  targetRecordId: promotedMp4.fileRef!.recordId,
                  byteLength: mp4Bytes.byteLength,
                },
              ],
            },
          ],
        }),
      /Invalid file link specification/i,
    );

    // 3. Valid WebM write + promote + read also succeeds.
    const webmBytes = makeWebmBuffer(17 * 1024 * 1024, 0x52);
    const writtenWebm = await store.execute({
      operation: 'write-attachment',
      operationId: 'video-webm-17m',
      filename: 'loop.webm',
      mimeType: 'video/webm',
      data: webmBytes.toString('base64'),
    });
    assert.equal(writtenWebm.attachmentRef?.mimeType, 'video/webm');
    const promotedWebm = await store.execute({
      operation: 'promote-attachment-to-file',
      operationId: 'promote-video-webm-17m',
      attachmentRecordId: writtenWebm.recordId!,
    });
    assert.equal(promotedWebm.fileRef?.mediaType, 'video/webm');
    assert.equal(promotedWebm.fileRef?.byteLength, webmBytes.byteLength);

    // 4. Images stay strictly capped at 12 MiB; spoofed MP4 >12 MiB rejected; >25 MiB MP4 rejected; write-file >16 MiB rejected.
    const oversizedPng = Buffer.alloc(MAX_BACKGROUND_ATTACHMENT_BYTES + 1, 0x00);
    TINY_PNG.copy(oversizedPng, 0);
    await assert.rejects(
      () =>
        store.execute({
          operation: 'write-attachment',
          operationId: 'oversized-png-13m',
          filename: 'huge.png',
          mimeType: 'image/png',
          data: oversizedPng.toString('base64'),
        }),
      (err: unknown) =>
        err instanceof BackgroundDwnError && err.code === 'INVALID_ATTACHMENT_DATA' && err.status === 422,
    );

    const spoofedVideo = Buffer.alloc(MAX_BACKGROUND_ATTACHMENT_BYTES + 1, 0x61);
    await assert.rejects(
      () =>
        store.execute({
          operation: 'write-attachment',
          operationId: 'spoofed-video-13m',
          filename: 'fake.mp4',
          mimeType: 'video/mp4',
          data: spoofedVideo.toString('base64'),
        }),
      (err: unknown) =>
        err instanceof BackgroundDwnError && err.code === 'INVALID_ATTACHMENT_DATA' && err.status === 422,
    );

    const oversizedMp4 = makeMp4Buffer(MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES + 1, 0x22);
    await assert.rejects(
      () =>
        store.execute({
          operation: 'write-attachment',
          operationId: 'oversized-mp4-26m',
          filename: 'too-big.mp4',
          mimeType: 'video/mp4',
          data: oversizedMp4.toString('base64'),
        }),
      (err: unknown) =>
        err instanceof BackgroundDwnError && err.code === 'INVALID_ATTACHMENT_DATA' && err.status === 422,
    );

    const directFileMp4 = makeMp4Buffer(MAX_BACKGROUND_FILE_BYTES + 1, 0x33);
    await assert.rejects(
      () =>
        store.execute({
          operation: 'write-file',
          operationId: 'direct-write-file-17m',
          name: 'direct.mp4',
          mediaType: 'video/mp4',
          data: directFileMp4.toString('base64'),
        }),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'INVALID_FILE_DATA' && err.status === 422,
    );

    // 5. Spoofed >16 MiB file claiming video/mp4 with non-video bytes must never return payload bytes via read-file.
    const spoofedFileBytes = Buffer.alloc(MAX_BACKGROUND_FILE_BYTES + 64, 0x41);
    const spoofedReadEnbox = {
      connectedDid: f.owner.did.uri,
      dwn: {
        records: {
          read: async ({ filter }: { filter: { modulePath: string } }) =>
            filter.modulePath === 'file'
              ? {
                  status: { code: 200 },
                  record: {
                    contextId: 'ctx-spoof-1',
                    data: {
                      json: async () => ({
                        name: 'spoof.mp4',
                        mediaType: 'video/mp4',
                        byteLength: spoofedFileBytes.byteLength,
                        currentContent: { recordId: 'content-spoof-1' },
                      }),
                    },
                  },
                }
              : {
                  status: { code: 200 },
                  record: {
                    data: {
                      blob: async () =>
                        new Blob([new Uint8Array(spoofedFileBytes)], { type: 'application/octet-stream' }),
                    },
                  },
                },
        },
      },
    } as unknown as typeof f.ownerEnbox;
    const spoofedRead = await readPortableFile(spoofedReadEnbox, { operation: 'read-file', recordId: 'file-spoof-1' }, [
      FILES_PROTOCOL_URI,
    ]);
    assert.equal(spoofedRead.file?.byteLength, spoofedFileBytes.byteLength);
    assert.equal(spoofedRead.file?.data, undefined, 'spoofed >16 MiB non-video file claiming video/mp4 must omit data');
  } finally {
    store.close();
    await f.close();
  }
});

test('find-attachment-by-upload-id handles 0, 1 (with empty fresh outbox), identical duplicates, conflicting digests, failed reads, and private protocol', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const storeA = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: join(f.dir, 'upload-lookup-store-a.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? privateInternalWorkspaceBundle(module),
  });
  let storeB: BackgroundDwnStore | undefined;
  try {
    // 1. 0 records -> returns empty result (no attachmentRef).
    const missingUploadId = await externalMediaUploadId('mp_00000000000000000000000000000000');
    const zeroResult = await storeA.execute({
      operation: 'find-attachment-by-upload-id',
      uploadId: missingUploadId,
    });
    assert.equal(zeroResult.attachmentRef, undefined);
    assert.equal(zeroResult.recordId, undefined);

    // 2. 1 record > 30 KiB (above DWN inline query threshold, forcing RecordsRead!) written by Store A,
    //    then recovered by fresh Store B with EMPTY local outbox SQLite.
    const purchaseId = 'mp_11112222333344445555666677778888';
    const opId = externalMediaOperationId(purchaseId);
    const uploadId = await externalMediaUploadId(purchaseId);
    const videoBytes = makeMp4Buffer(200 * 1024, 0x67);
    const written = await storeA.execute({
      operation: 'write-attachment',
      operationId: opId,
      filename: 'generated-clip.mp4',
      mimeType: 'video/mp4',
      data: videoBytes.toString('base64'),
    });
    assert.equal(written.committed, true);
    storeA.close();

    storeB = new BackgroundDwnStore({
      ownerDid: f.owner.did.uri,
      path: join(f.dir, 'upload-lookup-store-b-fresh-empty.sqlite'),
      acquire: f.acquire,
      resolveBundle: async module => internalWorkspaceBundle(module) ?? privateInternalWorkspaceBundle(module),
    });
    const recovered = await storeB.execute({
      operation: 'find-attachment-by-upload-id',
      uploadId,
    });
    assert.equal(recovered.recordId, written.recordId);
    assert.equal(recovered.dataCid, written.dataCid);
    assert.deepEqual(recovered.attachmentRef, written.attachmentRef);

    // 3. >1 records with IDENTICAL sha256 -> deterministic match (oldest dateCreated, then lowest recordId).
    const dupUploadId = await externalMediaUploadId('mp_aaaaaabbbbbbccccccddddddeeeeeeff');
    const firstDup = await storeB.execute({
      operation: 'write-attachment',
      operationId: 'dup-identical-op-1',
      uploadId: dupUploadId,
      filename: 'same.png',
      mimeType: 'image/png',
      data: TINY_PNG.toString('base64'),
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    const secondDup = await storeB.execute({
      operation: 'write-attachment',
      operationId: 'dup-identical-op-2',
      uploadId: dupUploadId,
      filename: 'same.png',
      mimeType: 'image/png',
      data: TINY_PNG.toString('base64'),
    });
    assert.notEqual(firstDup.recordId, secondDup.recordId);

    const matchedDup = await storeB.execute({
      operation: 'find-attachment-by-upload-id',
      uploadId: dupUploadId,
    });
    const expectedOldestId = firstDup.recordId!;
    assert.equal(matchedDup.recordId, expectedOldestId);
    assert.equal(matchedDup.attachmentRef?.sha256, firstDup.attachmentRef?.sha256);

    // 4. >1 records with CONFLICTING sha256 -> fail-closed 409 ATTACHMENT_UPLOAD_ID_CONFLICT.
    const conflictUploadId = await externalMediaUploadId('mp_99999999888888887777777766666666');
    await storeB.execute({
      operation: 'write-attachment',
      operationId: 'dup-conflict-op-1',
      uploadId: conflictUploadId,
      filename: 'clip-a.mp4',
      mimeType: 'video/mp4',
      data: makeMp4Buffer(256, 0x11).toString('base64'),
    });
    await storeB.execute({
      operation: 'write-attachment',
      operationId: 'dup-conflict-op-2',
      uploadId: conflictUploadId,
      filename: 'clip-b.mp4',
      mimeType: 'video/mp4',
      data: makeMp4Buffer(256, 0x22).toString('base64'),
    });
    await assert.rejects(
      () => storeB!.execute({ operation: 'find-attachment-by-upload-id', uploadId: conflictUploadId }),
      (err: unknown) =>
        err instanceof BackgroundDwnError && err.code === 'ATTACHMENT_UPLOAD_ID_CONFLICT' && err.status === 409,
    );

    // 5. Invalid uploadId rejected (400); unauthorized modules rejected (403).
    await assert.rejects(
      () => storeB!.execute({ operation: 'find-attachment-by-upload-id', uploadId: 'short' }),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'INVALID_UPLOAD_ID' && err.status === 400,
    );
    await assert.rejects(
      () => findAttachmentByUploadId(f.ownerEnbox, { operation: 'find-attachment-by-upload-id', uploadId }, []),
      (err: unknown) =>
        err instanceof BackgroundDwnError && err.code === 'BACKGROUND_PERMISSION_REQUIRED' && err.status === 403,
    );

    // 6. Failed / incomplete DWN reads throw retryable 503 DWN_UNAVAILABLE (never infer absence!).
    const failingQueryEnbox = {
      connectedDid: f.owner.did.uri,
      using: () => ({
        records: {
          query: async () => {
            throw new DwnResponseError('RecordsQuery', { code: 503, detail: 'upstream timeout' });
          },
        },
      }),
    } as unknown as typeof f.ownerEnbox;
    await assert.rejects(
      () =>
        findAttachmentByUploadId(failingQueryEnbox, { operation: 'find-attachment-by-upload-id', uploadId }, [
          BRIAND_PROTOCOL_URI,
        ]),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );

    const incompleteRecord = {
      id: 'rec-incomplete-1',
      deleted: false,
      rawMessage: { descriptor: { method: 'Write' } },
      tags: { uploadId },
      value: async () => {
        throw new Error('stream aborted mid-download');
      },
    };
    const incompleteReadEnbox = {
      connectedDid: f.owner.did.uri,
      using: () => ({
        records: {
          query: async () => ({
            records: [incompleteRecord],
            next: async () => undefined,
          }),
          read: async () => incompleteRecord,
        },
      }),
    } as unknown as typeof f.ownerEnbox;
    await assert.rejects(
      () =>
        findAttachmentByUploadId(incompleteReadEnbox, { operation: 'find-attachment-by-upload-id', uploadId }, [
          BRIAND_PROTOCOL_URI,
        ]),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );

    const vanishedAfterQueryEnbox = {
      connectedDid: f.owner.did.uri,
      using: () => ({
        records: {
          query: async () => ({
            records: [incompleteRecord],
            next: async () => undefined,
          }),
          read: async () => undefined,
        },
      }),
    } as unknown as typeof f.ownerEnbox;
    await assert.rejects(
      () =>
        findAttachmentByUploadId(vanishedAfterQueryEnbox, { operation: 'find-attachment-by-upload-id', uploadId }, [
          BRIAND_PROTOCOL_URI,
        ]),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );

    const emptyRecord = {
      id: 'rec-empty-1',
      deleted: false,
      rawMessage: { descriptor: { method: 'Write' } },
      tags: { uploadId },
      value: async () => ({ filename: 'empty.mp4', mimeType: 'video/mp4', blob: new Blob([]) }),
    };
    const zeroByteReadEnbox = {
      connectedDid: f.owner.did.uri,
      using: () => ({
        records: {
          query: async () => ({
            records: [emptyRecord],
            next: async () => undefined,
          }),
          read: async () => emptyRecord,
        },
      }),
    } as unknown as typeof f.ownerEnbox;
    await assert.rejects(
      () =>
        findAttachmentByUploadId(zeroByteReadEnbox, { operation: 'find-attachment-by-upload-id', uploadId }, [
          BRIAND_PROTOCOL_URI,
        ]),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'DWN_UNAVAILABLE' && err.status === 503,
    );

    // 7. Identical-timestamp duplicates tie-break deterministically on lexicographic recordId.
    const sameTsUploadId = await externalMediaUploadId('mp_55555555444444443333333322222222');
    const sameTsPayload = makeMp4Buffer(128, 0x55);
    const sameTsRecords = [
      {
        id: 'rec-zzz',
        dataCid: 'cid-zzz',
        dateCreated: '2026-12-31T10:00:00.000Z',
        deleted: false,
        rawMessage: { descriptor: { method: 'Write' } },
        tags: { uploadId: sameTsUploadId },
        value: async () => ({
          filename: 'clip.mp4',
          mimeType: 'video/mp4',
          blob: new Blob([new Uint8Array(sameTsPayload)], { type: 'video/mp4' }),
        }),
      },
      {
        id: 'rec-aaa',
        dataCid: 'cid-aaa',
        dateCreated: '2026-12-31T10:00:00.000Z',
        deleted: false,
        rawMessage: { descriptor: { method: 'Write' } },
        tags: { uploadId: sameTsUploadId },
        value: async () => ({
          filename: 'clip.mp4',
          mimeType: 'video/mp4',
          blob: new Blob([new Uint8Array(sameTsPayload)], { type: 'video/mp4' }),
        }),
      },
    ];
    const sameTsEnbox = {
      connectedDid: f.owner.did.uri,
      using: () => ({
        records: {
          query: async () => ({
            records: sameTsRecords,
            next: async () => undefined,
          }),
          read: async (_path: string, req: { filter: { recordId: string } }) =>
            sameTsRecords.find(r => r.id === req.filter.recordId),
        },
      }),
    } as unknown as typeof f.ownerEnbox;
    const tiedWinner = await findAttachmentByUploadId(
      sameTsEnbox,
      { operation: 'find-attachment-by-upload-id', uploadId: sameTsUploadId },
      [BRIAND_PROTOCOL_URI],
    );
    assert.equal(tiedWinner.recordId, 'rec-aaa');
    assert.equal(tiedWinner.dataCid, 'cid-aaa');

    // 8. Real 401 refusal on DWN RecordsRead (after RecordsQuery succeeds on the 200 KiB >30 KiB attachment!)
    //    classifies as refused 403 BACKGROUND_PERMISSION_REQUIRED AND fails over to a backup session.
    const originalRpcSend = f.rpc.sendDwnRequest.bind(f.rpc);
    let failNextRecordsReads = 0;
    let recordsReadRefusals = 0;
    f.rpc.sendDwnRequest = async req => {
      const descriptor = (req.message as { descriptor?: { interface?: string; method?: string } })?.descriptor;
      if (descriptor?.interface === 'Records' && descriptor?.method === 'Read' && failNextRecordsReads > 0) {
        failNextRecordsReads -= 1;
        recordsReadRefusals += 1;
        return { status: { code: 401, detail: 'RecordsRead grant revoked' } };
      }
      return originalRpcSend(req);
    };
    try {
      const staleReadSession = await f.acquire();
      failNextRecordsReads = 1;
      await assert.rejects(
        () =>
          findAttachmentByUploadId(staleReadSession.enbox, { operation: 'find-attachment-by-upload-id', uploadId }, [
            BRIAND_PROTOCOL_URI,
          ]),
        (err: unknown) =>
          err instanceof BackgroundDwnError &&
          err.code === 'BACKGROUND_PERMISSION_REQUIRED' &&
          err.status === 403 &&
          (err as { refused?: boolean }).refused === true,
      );
      assert.equal(recordsReadRefusals, 1, 'real DWN RecordsRead must have been hit and refused with 401');

      const verifyFlags: boolean[] = [];
      failNextRecordsReads = 1;
      const failoverStore = new BackgroundDwnStore({
        ownerDid: f.owner.did.uri,
        path: join(f.dir, 'upload-lookup-failover.sqlite'),
        acquire: async (_op, verify = false) => {
          verifyFlags.push(verify);
          return f.acquire();
        },
        resolveBundle: async module => internalWorkspaceBundle(module),
      });
      try {
        const recoveredAfterFailover = await failoverStore.execute({
          operation: 'find-attachment-by-upload-id',
          uploadId,
        });
        assert.equal(recordsReadRefusals, 2);
        assert.deepEqual(verifyFlags, [false, true], '401 RecordsRead refusal must trigger backup-session failover');
        assert.equal(recoveredAfterFailover.recordId, written.recordId);
        assert.deepEqual(recoveredAfterFailover.attachmentRef, written.attachmentRef);
      } finally {
        failoverStore.close();
      }
    } finally {
      f.rpc.sendDwnRequest = originalRpcSend;
    }

    // 9. Confidential BriandPrivateProtocol path works cleanly when only BRIAND_PRIVATE_PROTOCOL_URI is authorized.
    const privateBundle = privateInternalWorkspaceBundle(BRIAND_PRIVATE_PROTOCOL_URI)!;
    await f.approveModule(privateBundle);
    const privUploadId = await externalMediaUploadId('mp_fedcba9876543210fedcba9876543210');
    const privStore = new BackgroundDwnStore({
      ownerDid: f.owner.did.uri,
      path: join(f.dir, 'upload-lookup-private.sqlite'),
      acquire: async () => {
        const session = await f.acquire();
        return { ...session, allowedModules: [BRIAND_PRIVATE_PROTOCOL_URI] };
      },
      resolveBundle: async module => privateInternalWorkspaceBundle(module),
    });
    try {
      const privWritten = await privStore.execute({
        operation: 'write-attachment',
        operationId: 'generated-media:mp_fedcba9876543210fedcba9876543210',
        filename: 'private-clip.webm',
        mimeType: 'video/webm',
        data: makeWebmBuffer(1024, 0x77).toString('base64'),
      });
      const privFound = await privStore.execute({
        operation: 'find-attachment-by-upload-id',
        uploadId: privUploadId,
      });
      assert.equal(privFound.recordId, privWritten.recordId);
      assert.deepEqual(privFound.attachmentRef, privWritten.attachmentRef);
      const privOwnerCheck = await f.ownerEnbox
        .using(BriandPrivateProtocol)
        .records.read('attachment', { from: f.owner.did.uri, filter: { recordId: privWritten.recordId! } });
      assert.ok(privOwnerCheck);
    } finally {
      privStore.close();
    }
  } finally {
    storeB?.close();
    await f.close();
  }
});
