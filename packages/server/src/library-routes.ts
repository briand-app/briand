import type { Request, Router } from 'express';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { canonicalJson } from '@briand/shared/record-schema';
import { requireExactFields } from './app/types.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import type { ChangeFeed } from './change-feed.js';
import { TurnError } from './http-error.js';
import { cursorBindingDigest, OpaqueCursorStore } from './mcp/record-cursor.js';

const tasks = 'https://enbox.id/modules/tasks/v1';
function field(value: unknown, name: string, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TurnError(400, `Invalid ${name}.`);
  return value.trim();
}

function changeId(value: unknown) {
  const id = field(value, 'request ID', 64);
  if (!/^[a-z0-9_-]{8,64}$/i.test(id)) throw new TurnError(400, 'Invalid request ID.');
  return 'library:' + id;
}

/** Mounted after the management check. Only task fields and page text are editable. */
export function registerLibraryRoutes(
  router: Router,
  workspace: Pick<BackgroundWorkspace, 'data'>,
  owner: (req: Request) => string,
  changes?: ChangeFeed,
) {
  const cursors = new OpaqueCursorStore<unknown>({ prefix: 'rc_', maxPerOwner: 128 });
  router.get('/records', async (req, res) => {
    const id = owner(req);
    const module = field(req.query.module, 'module URI', 2048);
    const path = field(req.query.path, 'record path');
    const parentContextId =
      req.query.parentContextId === undefined ? undefined : field(req.query.parentContextId, 'parent context', 600);
    const binding = cursorBindingDigest({ owner: id, module, path, parentContextId: parentContextId ?? null });
    const token = req.query.cursor === undefined ? undefined : field(req.query.cursor, 'cursor', 64);
    const cursor = token ? cursors.resolve(token, binding) : undefined;
    if (token && !cursor) throw new TurnError(410, 'This page expired. Reload the collection.');
    const result = await workspace.data(id, {
      operation: 'query',
      module,
      path,
      parentContextId,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    if (result.cursor && cursor && canonicalJson(result.cursor) === canonicalJson(cursor))
      throw new TurnError(502, 'Loading stopped before the last page. Please retry.');
    if (token) cursors.discard(token);
    res.json({
      records: result.records ?? [],
      ...(result.cursor ? { nextCursor: cursors.issue(binding, result.cursor, id) } : {}),
    });
  });

  router.patch('/library/task', async (req, res) => {
    const id = owner(req);
    requireExactFields(req.body, ['recordId', 'expectedDataCid', 'changes', 'requestId']);
    const recordId = field(req.body.recordId, 'task ID');
    const operationId = changeId(req.body.requestId);
    const expectedDataCid = field(req.body.expectedDataCid, 'task version');
    const patch = req.body.changes;
    requireExactFields(patch, ['title', 'state', 'priority', 'dueAt', 'dueOn', 'description']);
    const target = { module: tasks, path: 'task', recordId };
    const { record } = await workspace.data(id, { operation: 'read-record', ...target });
    if (!record) throw new TurnError(404, 'This task is no longer available.');
    if (record.dataCid !== expectedDataCid)
      throw new TurnError(409, 'This task changed. Reopen it to see the latest version.');
    const data = { ...record.data };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null && ['priority', 'dueAt', 'dueOn', 'description'].includes(key)) delete data[key];
      else if (key === 'description') {
        field(value, key, 32768);
        data.description = value;
      } else data[key] = field(value, key);
    }
    if (data.state !== record.data.state) {
      if (data.state === 'done') data.completedAt = new Date().toISOString();
      else delete data.completedAt;
    }
    if (canonicalJson(data) !== canonicalJson(record.data)) {
      const saved = await workspace.data(id, { operation: 'commit', ...target, operationId, expectedDataCid, data });
      if (!saved.committed) throw new TurnError(502, 'Could not confirm the task update.');
      changes?.notify(id, 'records');
      changes?.notify(id, 'directory');
    }
    res.json({ saved: true });
  });

  async function pageTarget(id: string, value: unknown) {
    const pageContextId = field(value, 'page', 600);
    if (!/^[a-zA-Z0-9]+\/[a-zA-Z0-9]+$/.test(pageContextId)) throw new TurnError(400, 'Invalid notebook page.');
    const [parentContextId, recordId] = pageContextId.split('/');
    const { record } = await workspace.data(id, {
      operation: 'read-record',
      module: NOTEBOOK_PROTOCOL_URI,
      path: 'notebook/page',
      parentContextId,
      recordId,
    });
    if (!record || record.contextId !== pageContextId || record.data.trashedAt)
      throw new TurnError(404, 'This page is no longer available.');
    return pageContextId;
  }
  router.get('/library/notebook', async (req, res) => {
    const id = owner(req);
    const pageContextId = await pageTarget(id, req.query.page);
    const { notebookPage } = await workspace.data(id, { operation: 'notebook-read', pageContextId });
    if (!notebookPage) throw new TurnError(502, 'Could not read this page.');
    res.set('Cache-Control', 'no-store').json({ text: notebookPage.text });
  });
  router.put('/library/notebook', async (req, res) => {
    const id = owner(req);
    requireExactFields(req.body, ['page', 'requestId', 'expectedTextHash', 'text']);
    const operationId = changeId(req.body.requestId);
    const { text, expectedTextHash } = req.body;
    if (typeof text !== 'string' || typeof expectedTextHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedTextHash))
      throw new TurnError(400, 'Invalid notebook edit.');
    if (Buffer.byteLength(text, 'utf8') > 1_048_576) throw new TurnError(413, 'This notebook page exceeds 1 MiB.');
    const pageContextId = await pageTarget(id, req.body.page);
    const saved = await workspace.data(id, {
      operation: 'notebook-write',
      pageContextId,
      operationId,
      mode: 'replace',
      text,
      expectedTextHash,
    });
    if (!saved.committed) throw new TurnError(502, 'Could not confirm the page update.');
    changes?.notify(id, 'records');
    changes?.notify(id, 'directory');
    res.json({ saved: true });
  });
}
