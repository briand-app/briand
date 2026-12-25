import { DwnInterface } from '@enbox/agent';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { sha256Hex } from '@briand/shared/capability-contract';
import { findModule } from '@briand/shared/module-directory';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { registerLibraryRoutes } from './library-routes.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import type { BackgroundWorkspace } from './background-workspace.js';

async function start(workspace: Pick<BackgroundWorkspace, 'data'>, owner: () => string) {
  const app = express();
  app.use(express.json());
  registerLibraryRoutes(app, workspace, owner);
  app.use(((err, _req, res, _next) =>
    res.status(err.status || 500).json({ error: err.message })) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    close: () => server.close(),
    request: (path: string, body?: unknown) =>
      fetch(
        'http://127.0.0.1:' + address.port + path,
        body === undefined
          ? {}
          : {
              method: path === '/library/task' ? 'PATCH' : 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            },
      ),
  };
}

test('Library continuation survives a page boundary and is scoped to owner, collection, path and parent', async () => {
  let owner = 'one';
  const api = await start(
    {
      data: async (_id, op) => {
        assert.equal(op.operation, 'query');
        if (op.operation === 'query' && op.cursor) {
          assert.deepEqual(op.cursor, { after: 'internal' });
          return { records: [] };
        }
        return { records: [], cursor: { after: 'internal' } };
      },
    },
    () => owner,
  );
  try {
    const base = '/records?module=https://example.org/tasks&path=task&parentContextId=a';
    const page = await (await api.request(base)).json();
    assert.ok(page.nextCursor && !JSON.stringify(page).includes('internal'));
    const next = base + '&cursor=' + page.nextCursor;
    for (const url of [
      next.replace('/tasks', '/other'),
      next.replace('path=task', 'path=other'),
      next.replace('Id=a', 'Id=b'),
    ]) {
      assert.equal((await api.request(url)).status, 410);
    }
    owner = 'two';
    assert.equal((await api.request(next)).status, 410);
    const sibling = await (await api.request(base)).json();
    owner = 'one';
    assert.deepEqual(await (await api.request(next)).json(), { records: [] });
    assert.equal((await api.request(next)).status, 410);
    const first = await (await api.request(base)).json();
    for (let i = 0; i < 128; i++) await (await api.request(base)).json();
    assert.equal((await api.request(base + '&cursor=' + first.nextCursor)).status, 410);
    owner = 'two';
    assert.equal((await api.request(base + '&cursor=' + sibling.nextCursor)).status, 200);
  } finally {
    api.close();
  }
});

test('Library reads the seven encrypted Enbox modules and persists versioned task and notebook edits', async () => {
  const h = await createBackgroundDwnHarness({ startWithoutStock: true });
  const store = new BackgroundDwnStore({
    ownerDid: h.owner.did.uri,
    path: join(h.dir, 'library.sqlite'),
    acquire: h.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? findModule(uri)?.bundle,
  });
  const api = await start(
    {
      data: (id, op) => {
        assert.equal(id, h.owner.did.uri);
        return store.execute(op);
      },
    },
    () => h.owner.did.uri,
  );
  try {
    const examples: [string, string, Record<string, unknown>][] = [
      ['tasks', 'task', { title: 'Pack', state: 'todo', priority: 'high', dueOn: '2026-06-16' }],
      [
        'events',
        'event',
        { title: 'Weekly lunch', startsAt: '2026-06-15T12:00:00Z', recurrence: { frequency: 'weekly' } },
      ],
      [
        'expenses',
        'expense',
        { description: 'Lunch', amount: { amount: '12.50', currency: 'USD' }, spentOn: '2026-06-15' },
      ],
      ['recipes', 'recipe', { name: 'Soup', ingredients: [{ name: 'Lentils' }], steps: [{ instruction: 'Simmer.' }] }],
      ['places', 'place', { name: 'Park', coordinates: { latitude: 12, longitude: 34 } }],
      ['media-library', 'work', { name: 'Night Train', '@type': 'Book' }],
      ['notebook', 'notebook', { name: 'Field notes' }],
    ];
    const { enbox: before } = await h.acquire();
    const locked = new BrowserProtocolService({ getEnbox: async () => before });
    await assert.rejects(locked.records('tasks', { path: 'task' }), /approve/i);
    for (const [id] of examples) await h.approveModule(findModule(id)!.bundle);
    const { enbox } = await h.acquire();
    const browser = new BrowserProtocolService({ getEnbox: async () => enbox });
    const ownerBrowser = new BrowserProtocolService({ getEnbox: async () => h.ownerEnbox });
    for (const [id, path, data] of examples) {
      const detail = await browser.describe(id);
      assert.equal(detail.authorized, true);
      const module = detail.protocol;
      const saved = await store.execute({ operation: 'commit', operationId: 'seed-' + id, module, path, data });
      const [row] = (await browser.records(id, { path })).records;
      assert.equal(row.id, saved.recordId);
      assert.equal(row.encrypted, true);
      assert.deepEqual(row.data, data);
      const response = await api.request('/records?' + new URLSearchParams({ module, path }));
      assert.deepEqual((await response.json()).records[0].data, data);
      if (id === 'tasks') {
        const patch = {
          recordId: row.id,
          expectedDataCid: row.dataCid,
          requestId: crypto.randomUUID(),
          changes: { title: 'Pack bags', state: 'done', description: '  keep indentation  ' },
        };
        assert.equal((await api.request('/library/task', patch)).status, 200);
        const [updated] = (await browser.records(id, { path })).records;
        assert.ok(updated.dataCid !== row.dataCid);
        assert.equal((updated.data as Record<string, unknown>).description, '  keep indentation  ');
        assert.ok((updated.data as Record<string, unknown>).completedAt);
        assert.equal((updated.data as Record<string, unknown>).priority, 'high');
        assert.equal((updated.data as Record<string, unknown>).title, 'Pack bags');
        const ownerTask = (await ownerBrowser.records(id, { path })).records[0];
        assert.deepEqual(ownerTask.data, updated.data);
        assert.equal((await api.request('/library/task', { ...patch, requestId: crypto.randomUUID() })).status, 409);
        assert.equal((await api.request('/library/task', { ...patch, changes: { source: {} } })).status, 400);
        assert.equal(
          (
            await api.request('/library/task', {
              ...patch,
              expectedDataCid: updated.dataCid,
              requestId: crypto.randomUUID(),
              changes: { state: 'todo' },
            })
          ).status,
          200,
        );
        const [reopened] = (await browser.records(id, { path })).records;
        assert.equal((reopened.data as Record<string, unknown>).completedAt, undefined);
        const { grant } = await enbox.agent.permissions.getPermissionForRequest({
          connectedDid: h.owner.did.uri,
          delegateDid: enbox.delegateDid!,
          delegate: true,
          module,
          modulePath: path,
          messageType: DwnInterface.RecordsWrite,
        });
        await h.harness.agent.permissions.createRevocation({ author: h.owner.did.uri, grant, store: true });
        const denied = await api.request('/library/task', {
          ...patch,
          expectedDataCid: reopened.dataCid,
          requestId: crypto.randomUUID(),
        });
        assert.equal(denied.status, 403);
        assert.equal((await browser.records(id, { path })).records[0].dataCid, reopened.dataCid);
      }
      if (id === 'notebook') {
        const child = await store.execute({
          operation: 'commit',
          operationId: 'seed-page',
          module,
          path: 'notebook/page',
          parentContextId: row.id,
          data: { title: 'A walk' },
        });
        const page = row.id + '/' + child.recordId;
        const edit = {
          page,
          text: '# Notes\nA walk.',
          requestId: crypto.randomUUID(),
          expectedTextHash: await sha256Hex(''),
        };
        assert.equal((await api.request('/library/notebook', edit)).status, 200);
        const read = async () => (await (await api.request('/library/notebook?page=' + page)).json()).text;
        assert.equal(await read(), edit.text);
        await store.execute({
          operation: 'notebook-write',
          pageContextId: page,
          mode: 'append',
          operationId: 'other-device',
          text: 'Bring water.',
        });
        assert.equal(
          (
            await api.request('/library/notebook', {
              ...edit,
              requestId: crypto.randomUUID(),
              expectedTextHash: await sha256Hex(edit.text),
              text: 'Overwrite',
            })
          ).status,
          409,
        );
        const merged = await read();
        assert.match(merged, /Bring water/);
        for (const reader of [browser, ownerBrowser]) {
          assert.equal((await reader.notebookPage(h.owner.did.uri, page, new AbortController().signal)).text, merged);
        }
        const { grant } = await enbox.agent.permissions.getPermissionForRequest({
          connectedDid: h.owner.did.uri,
          delegateDid: enbox.delegateDid!,
          delegate: true,
          module,
          modulePath: path,
          messageType: DwnInterface.RecordsQuery,
        });
        await h.harness.agent.permissions.createRevocation({ author: h.owner.did.uri, grant, store: true });
        await assert.rejects(
          browser.notebookPage(h.owner.did.uri, page, new AbortController().signal),
          /approve|access/i,
        );
        assert.equal(
          (await ownerBrowser.notebookPage(h.owner.did.uri, page, new AbortController().signal)).text,
          merged,
        );
      }
    }
  } finally {
    api.close();
    store.close();
    await h.close();
  }
});
