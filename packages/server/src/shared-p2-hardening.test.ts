import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { validateAppVerificationChecks as checkVerif } from '@briand/shared/app-artifacts';
import * as bgData from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { findModule, matchesModuleSearch, PREFERENCES_PROTOCOL_URI } from '@briand/shared/module-directory';
import * as pubSvc from '@briand/shared/public-services';
import { displayValue, recordTitle } from '@briand/shared/record-display';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import { extractRecordTimestampMs, localOffsetIso, parseTemporalBound } from '@briand/shared/record-temporal';
import { computeNextRoutineRunMs } from '@briand/shared/routines';
import { createTypedProtocol } from '@briand/shared/typed-module';
import { parseCookieHeader, readRawBody } from './internal-http.js';
import { readBoundedBody, readBoundedJson } from './openrouter-http.js';

const mkBundle = (id: string, uses?: Record<string, string>, keywords?: string[]): ProtocolBundle => {
  const s = `https://ex.test/${id}`;
  const def: any = { module: `https://ex.test/m/${id}`, published: false, structure: { item: {} } };
  def.types = { item: { schema: s, dataFormats: ['application/json'] } };
  if (uses) def.uses = uses;
  const schemas = { [s]: { type: 'object', properties: { name: { type: 'string' } } } };
  const b: any = { id, label: id, description: '', source: 'imported', definition: def, schemas };
  return keywords ? { ...b, capture: { keywords } } : b;
};

test('shared hardening: registries, cycles/depth/prototypes, DST, embeddings, temporal, checks, HTTP helpers', async () => {
  assert.equal(Object.keys(bgData.BACKGROUND_DATA_OPERATION_META).length, 15);
  const groups = [
    ['status check-access', true, 'control', false],
    ['query exists read-record attachment read-file notebook-read session-snapshots', true, 'read', true],
    ['commit write-attachment write-file promote-attachment-to-file notebook-write', false, 'write', false],
    ['delete', false, 'delete', false],
  ] as const;
  for (const [list, readOnly, kind, retryWithBackupSession] of groups)
    for (const op of list.split(' ') as bgData.BackgroundDataOperationName[]) {
      assert.equal(bgData.isReadOnlyBackgroundOperation(op), readOnly, op);
      assert.deepEqual(bgData.getBackgroundDataOperationMeta(op), { readOnly, kind, retryWithBackupSession });
    }
  assert.equal(bgData.isReadOnlyBackgroundOperation({ operation: 'read-record', module: 'm', recordId: 'r' }), true);

  const sun = pubSvc.PUBLIC_KEYLESS_SERVICES.find(s => s.id === 'sunrise-sunset');
  assert.equal(sun?.probeUrl, 'https://api.sunrise-sunset.org/json?lat=28.5383&lng=-81.3792&formatted=0');
  const h = pubSvc.CURATED_PUBLIC_SERVICE_HOSTS;
  assert.ok(h.has('covers.openlibrary.org') && h.has('server.arcgisonline.com'));
  assert.deepEqual([...pubSvc.CURATED_PUBLIC_SERVICE_SUFFIXES], ['.tile.openstreetmap.fr', '.wikipedia.org']);
  for (const [u, re] of [
    ['https://covers.openlibrary.org/b/id/10-M.jpg', /cover art/i],
    ['https://de.wikipedia.org/api/rest_v1/page/summary/Berlin', /wikipedia/i],
    ['https://b.tile.openstreetmap.fr/hot/10/1/2.png', /basemap tiles/i],
    ['https://tile.openstreetmap.org/10/1/2.png', /^Fetch external public data$/],
  ] as const)
    assert.match(pubSvc.describeServicePurpose(u), re);
  const exp = findModule('expenses')!;
  const imp = mkBundle('imported_cellar', undefined, ['bordeaux', 'pinot noir']);
  assert.ok(PREFERENCES_PROTOCOL_URI.includes('preferences') && exp === findModule(exp.bundle.definition.module));
  assert.equal(findModule('imported_cellar', [imp])?.bundle.id, 'imported_cellar');
  const mod = { protocol: imp.definition.module, label: imp.label };
  assert.ok(
    matchesModuleSearch({ ...mod, capture: imp.capture }, 'pinot') && matchesModuleSearch(mod, 'bordeaux', [imp]),
  );
  assert.ok(matchesModuleSearch({ ...mod, keywords: ['vintage'] }, 'vintage'));
  const $defs: Record<string, JsonSchema> = {
    A: { $ref: '#/$defs/B', title: 'Mid', description: 'MidDesc' },
    B: { type: 'string', minLength: 3, title: 'Inner' },
    C1: { $ref: '#/$defs/C2', title: 'C1' },
    C2: { $ref: '#/$defs/C1', type: 'number' },
    Self: { $ref: '#/$defs/Self', type: 'boolean' },
  };
  const root: JsonSchema = { $defs };
  const expA = { type: 'string', minLength: 3, title: 'Mid', description: 'Out', $ref: undefined };
  assert.deepEqual(resolveSchema({ $ref: '#/$defs/A', description: 'Out' }, root), expA);
  assert.deepEqual(resolveSchema({ $ref: '#/$defs/C1' }, root), { type: 'number', title: 'C1', $ref: undefined });
  assert.deepEqual(resolveSchema({ $ref: '#/$defs/Self' }, root), { type: 'boolean', $ref: undefined });
  for (const $ref of ['#/__proto__/toString', '#/constructor/prototype', '#/prototype/valueOf']) {
    const input: JsonSchema = { $ref };
    assert.strictEqual(resolveSchema(input, root), input);
  }
  const [a, b] = [mkBundle('ca', { b: 'https://ex.test/m/cb' }), mkBundle('cb', { a: 'https://ex.test/m/ca' })];
  for (const strictDependencies of [false, true])
    assert.throws(() => createTypedProtocol(a, { extraBundles: [a, b], strictDependencies }), /Circular/i);
  const leaf = mkBundle('leaf');
  const [l, r] = [mkBundle('l', { x: leaf.definition.module }), mkBundle('r', { x: leaf.definition.module })];
  const top = mkBundle('top', { l: l.definition.module, r: r.definition.module });
  const built = createTypedProtocol(top, { extraBundles: [leaf, l, r, top], strictDependencies: true });
  assert.equal(built.definition.module, top.definition.module);
  const [cycS, cycA, cycO]: [any, any[], any] = [{ anyOf: [] }, [], {}];
  [cycS.anyOf[0], cycA[0], cycO.self] = [cycS, cycA, cycO];
  let [deepA, deepO]: [any, any] = ['leaf', { title: 'TooDeep' }];
  for (let i = 0; i < 15; i++) [deepA, deepO] = [[deepA], { child: deepO }];
  const fRef = schemaAllowsFileReference({ properties: { file: cycS } }, 'file');
  assert.deepEqual(fRef, { allowed: false, isArray: false });
  const undefs = [displayValue(cycA), displayValue(deepA), recordTitle(cycO), recordTitle(deepO)];
  assert.deepEqual(undefs, [undefined, undefined, undefined, undefined]);
  for (const [timeZone, hourLocal, nowIso, expIso] of [
    ['America/New_York', 2, '2026-03-08T06:30:00.000Z', '2026-03-08T07:00:00.000Z'],
    ['Europe/London', 1, '2026-03-29T00:30:00.000Z', '2026-03-29T01:00:00.000Z'],
    ['Australia/Sydney', 2, '2026-10-03T15:30:00.000Z', '2026-10-03T16:00:00.000Z'],
  ] as const) {
    const ms = computeNextRoutineRunMs({ cadence: 'daily', hourLocal, timeZone, nowMs: Date.parse(nowIso) });
    assert.equal(new Date(ms).toISOString(), expIso);
  }
  const sData = { secretVault: { title: 'LEAK1' }, password: { name: 'LEAK2' }, category: 'banking' };
  const sec = summarizeRecordForEmbedding({ path: 'a', data: sData });
  assert.ok(!/LEAK1|LEAK2/.test(sec) && /banking/.test(sec));
  const fData = { name: 'r.pdf', mediaType: 'application/pdf', description: 'Receipt' };
  const fSum = summarizeRecordForEmbedding({ protocol: FILES_PROTOCOL_URI, path: 'file', data: fData }, 'Files');
  const [m1, m2] = [fSum.match(/mediaType: application\/pdf/g)?.length, fSum.match(/description: Receipt/g)?.length];
  assert.deepEqual([m1, m2], [1, 1]);
  for (const bad of '2026-02-31T10:00:00 2026-02-15T25:00:00 2026-02-15T10:61:00'.split(' '))
    assert.equal(localOffsetIso(bad), bad);
  assert.match(localOffsetIso('2026-02-15T10:30:00'), /^2026-02-15T10:30:00[+-]\d{2}:\d{2}$/);
  for (const x of '2026-06-01T10:00:00 2026-02-31T10:00:00Z 2026-06-01T25:00:00Z 2026-06-01T10:00:00+25:00'.split(' '))
    assert.equal(parseTemporalBound(x, 'start').ok, false, x);
  for (const g of '2026-06-01T10:00:00Z 2026-06-01T10:00:00-05:00 2026-06-01'.split(' '))
    assert.equal(parseTemporalBound(g, 'end').ok, true, g);
  const ts = (startsAt: string) => extractRecordTimestampMs({ startsAt });
  assert.deepEqual([ts('2026-02-31T10:00:00Z'), ts('2026-06-01T24:30:00Z')], [undefined, undefined]);
  assert.equal(ts('2026-06-01T10:30:00Z'), Date.parse('2026-06-01T10:30:00Z'));
  const longId = 'a'.repeat(48);
  const noErr = { kind: 'no_alert_error' };
  const chk = (id: string, expectedOperation: string, steps: unknown[], expect: unknown[]) =>
    Object.assign({ id, description: id, expectedOperation, steps, expect });
  const dedup = checkVerif(['1', '2', '3'].map(t => chk(longId, 'read', [], [{ kind: 'text_visible', text: t }])));
  const ids = dedup.checks.map(c => c.id);
  assert.deepEqual([dedup.issues, ids], [[], [longId, `${'a'.repeat(46)}-2`, `${'a'.repeat(46)}-3`]]);
  const delStep = [{ action: 'click', target: 'Delete' }];
  const weak = checkVerif([chk('d', 'delete', delStep, [{ kind: 'dom_changed' }, noErr])]);
  assert.ok(weak.checks.length === 0 && /text_visible or text_absent/i.test(weak.issues[0] ?? ''));
  const good = checkVerif([chk('d', 'delete', delStep, [{ kind: 'text_absent', text: 'Old' }, noErr])]);
  assert.ok(good.issues.length === 0 && good.checks[0]?.expectedOperation === 'delete');
  assert.match(checkVerif([chk('b', 'upsert', [], [noErr])]).issues[0] ?? '', /"delete"/);
  const ck = 'a=1; b=hello%20world; a=2; bad=%E0%A4%A; __proto__=evil; constructor=evil; prototype=evil';
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(parseCookieHeader(ck), { a: '1', b: 'hello world', bad: '%E0%A4%A' });
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  const emit = (evs: string[]) => {
    const req: any = new EventEmitter();
    const pr = readRawBody(req, 1024);
    req.emit('data', Buffer.from('hello'));
    for (const e of evs) req.emit(e);
    return pr;
  };
  await assert.rejects(emit(['aborted']), /aborted/i);
  await assert.rejects(emit(['close']), /closed/i);
  assert.equal(Buffer.from(await emit(['end', 'close'])).toString('utf8'), 'hello');
  const [lim, ac] = [{ maxBytes: 64 }, new AbortController()];
  ac.abort(new Error('cancelled'));
  assert.equal(await readBoundedBody(new Response('hi'), lim), 'hi');
  assert.equal(await readBoundedBody(new Response('u'), undefined, lim), 'u');
  assert.deepEqual(await readBoundedJson(Response.json({ ok: true }), lim), { ok: true });
  assert.deepEqual(await readBoundedJson(Response.json({ n: 7 }), undefined, lim), { n: 7 });
  await assert.rejects(readBoundedBody(new Response('x'), ac.signal, lim), /cancelled/);
  await assert.rejects(readBoundedBody(new Response('1234567890'), { maxBytes: 4 }), /exceeded size limit/i);
});
