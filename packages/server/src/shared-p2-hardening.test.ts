import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import test from 'node:test';
import { validateAppVerificationChecks } from '@briand/shared/app-artifacts';
import {
  BACKGROUND_DATA_OPERATION_META,
  getBackgroundDataOperationMeta,
  isReadOnlyBackgroundOperation,
  type BackgroundDataOperationName,
} from '@briand/shared/background-data';
import { generateEd25519KeyPair, ownerDidHash } from '@briand/shared/capability-contract';
import {
  DefaultEnclaveAttestationVerifier,
  SoftwareEnclaveAttestationProvider,
} from '@briand/shared/enclave-attestation';
import { FILES_PROTOCOL_URI, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { computeMemoryRevisionFingerprint } from '@briand/shared/memory';
import { createJsonlUserLineScanner } from '@briand/shared/memory-extraction-rules';
import { findModule, matchesModuleSearch, PREFERENCES_PROTOCOL_URI } from '@briand/shared/module-directory';
import {
  CURATED_PUBLIC_SERVICE_HOSTS,
  CURATED_PUBLIC_SERVICE_SUFFIXES,
  describeServicePurpose,
  PUBLIC_KEYLESS_SERVICES,
} from '@briand/shared/public-services';
import { displayValue, recordTitle } from '@briand/shared/record-display';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import { extractRecordTimestampMs, localOffsetIso, parseTemporalBound } from '@briand/shared/record-temporal';
import { computeNextRoutineRunMs } from '@briand/shared/routines';
import { createTypedProtocol } from '@briand/shared/typed-module';
import { parseCookieHeader, readRawBody } from './internal-http.js';
import { readBoundedBody, readBoundedJson } from './openrouter-http.js';

test('BACKGROUND_DATA_OPERATION_META covers every operation with canonical readOnly, kind, and backup-session retry flags', () => {
  const expectedReadOnly: BackgroundDataOperationName[] = [
    'status',
    'check-access',
    'query',
    'exists',
    'read-record',
    'attachment',
    'read-file',
    'notebook-read',
    'session-snapshots',
  ];
  const expectedWrites: BackgroundDataOperationName[] = [
    'commit',
    'write-attachment',
    'write-file',
    'promote-attachment-to-file',
    'notebook-write',
  ];
  assert.equal(Object.keys(BACKGROUND_DATA_OPERATION_META).length, 15);
  for (const op of expectedReadOnly) {
    assert.equal(isReadOnlyBackgroundOperation(op), true, op);
    const meta = getBackgroundDataOperationMeta(op);
    assert.equal(meta.readOnly, true, op);
    assert.equal(meta.kind, op === 'status' || op === 'check-access' ? 'control' : 'read', op);
    assert.equal(meta.retryWithBackupSession, op !== 'status' && op !== 'check-access', op);
  }
  for (const op of expectedWrites) {
    assert.equal(isReadOnlyBackgroundOperation(op), false, op);
    assert.deepEqual(getBackgroundDataOperationMeta(op), {
      readOnly: false,
      kind: 'write',
      retryWithBackupSession: false,
    });
  }
  assert.deepEqual(getBackgroundDataOperationMeta('delete'), {
    readOnly: false,
    kind: 'delete',
    retryWithBackupSession: false,
  });
  assert.equal(isReadOnlyBackgroundOperation({ operation: 'read-record', module: 'm', recordId: 'r' }), true);
});

test('public-services exports canonical curated hosts/suffixes, literal sunrise-sunset probeUrl, and removes stale tile.openstreetmap.org fallback', () => {
  const sunrise = PUBLIC_KEYLESS_SERVICES.find(s => s.id === 'sunrise-sunset')!;
  assert.equal(sunrise.probeUrl, 'https://api.sunrise-sunset.org/json?lat=28.5383&lng=-81.3792&formatted=0');
  assert.ok(CURATED_PUBLIC_SERVICE_HOSTS.has('covers.openlibrary.org'));
  assert.ok(CURATED_PUBLIC_SERVICE_HOSTS.has('server.arcgisonline.com'));
  assert.deepEqual([...CURATED_PUBLIC_SERVICE_SUFFIXES], ['.tile.openstreetmap.fr', '.wikipedia.org']);
  assert.match(describeServicePurpose('https://covers.openlibrary.org/b/id/10-M.jpg'), /cover art/i);
  assert.match(describeServicePurpose('https://de.wikipedia.org/api/rest_v1/page/summary/Berlin'), /wikipedia/i);
  assert.match(describeServicePurpose('https://b.tile.openstreetmap.fr/hot/10/1/2.png'), /basemap tiles/i);
  assert.equal(describeServicePurpose('https://tile.openstreetmap.org/10/1/2.png'), 'Fetch external public data');
});

test('module-directory caches static lookups, keeps PREFERENCES_PROTOCOL_URI, and matches imported capture keywords', () => {
  assert.ok(PREFERENCES_PROTOCOL_URI.includes('preferences'));
  const byId = findModule('expenses');
  const byUri = findModule(byId!.bundle.definition.module);
  assert.strictEqual(byId, byUri, 'static catalog lookups return cached object reference in O(1)');

  const imported: ProtocolBundle = {
    id: 'imported_cellar',
    label: 'Cellar',
    description: 'Private bottles.',
    source: 'imported',
    definition: {
      module: 'https://example.org/modules/cellar/v1',
      published: false,
      types: { bottle: { schema: 'https://example.org/schemas/bottle', dataFormats: ['application/json'] } },
      structure: { bottle: {} },
    },
    schemas: { 'https://example.org/schemas/bottle': { type: 'object', properties: { name: { type: 'string' } } } },
    capture: { keywords: ['bordeaux', 'pinot noir'] },
  };
  assert.equal(findModule('imported_cellar', [imported])?.bundle.id, 'imported_cellar');
  assert.equal(
    matchesModuleSearch(
      { protocol: imported.definition.module, label: imported.label, capture: imported.capture },
      'pinot',
    ),
    true,
  );
  assert.equal(
    matchesModuleSearch(
      { protocol: imported.definition.module, label: imported.label, keywords: ['vintage'] },
      'vintage',
    ),
    true,
  );
  assert.equal(
    matchesModuleSearch({ protocol: imported.definition.module, label: imported.label }, 'bordeaux', [imported]),
    true,
  );
});

test('resolveSchema blocks prototype traversal and resolves bounded multi-hop and cyclic $ref safely', () => {
  const root: JsonSchema = {
    $defs: {
      A: { $ref: '#/$defs/B', title: 'MidTitle', description: 'MidDesc' },
      B: { type: 'string', minLength: 3, title: 'InnerTitle' },
      Cycle1: { $ref: '#/$defs/Cycle2', title: 'C1' },
      Cycle2: { $ref: '#/$defs/Cycle1', type: 'number' },
      Self: { $ref: '#/$defs/Self', type: 'boolean' },
    },
  };

  // Multi-hop resolution keeps outer > mid > inner precedence
  const resolved = resolveSchema({ $ref: '#/$defs/A', description: 'OuterDesc' }, root);
  assert.equal(typeof resolved, 'object');
  if (typeof resolved === 'object') {
    assert.equal(resolved.type, 'string');
    assert.equal(resolved.minLength, 3);
    assert.equal(resolved.title, 'MidTitle');
    assert.equal(resolved.description, 'OuterDesc');
    assert.equal(resolved.$ref, undefined);
  }

  // Cycles terminate without stack overflow
  const cyclic = resolveSchema({ $ref: '#/$defs/Cycle1' }, root);
  assert.equal(typeof cyclic, 'object');
  if (typeof cyclic === 'object') {
    assert.equal(cyclic.type, 'number');
    assert.equal(cyclic.title, 'C1');
    assert.equal(cyclic.$ref, undefined);
  }
  const selfCyclic = resolveSchema({ $ref: '#/$defs/Self' }, root);
  assert.equal(typeof selfCyclic, 'object');
  if (typeof selfCyclic === 'object') assert.equal(selfCyclic.type, 'boolean');

  // Prototype traversal pointers are blocked
  for (const badRef of ['#/__proto__/toString', '#/constructor/prototype', '#/prototype/valueOf']) {
    const input: JsonSchema = { $ref: badRef };
    assert.strictEqual(resolveSchema(input, root), input, `blocked ref ${badRef}`);
  }
});

test('computeMemoryRevisionFingerprint indexes mergedFromIds reverse edges and sorts slot rows deterministically', async () => {
  const baseMemories = [
    {
      id: 'mem-a',
      content: 'Lives in Seattle',
      status: 'confirmed' as const,
      slotKey: 'city',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'mem-b',
      content: 'Lives in Seattle WA',
      status: 'confirmed' as const,
      slotKey: 'city',
      updatedAt: '2026-01-02T00:00:00Z',
    },
    {
      id: 'mem-merged',
      content: 'Lives in Seattle, WA',
      status: 'confirmed' as const,
      mergedFromIds: ['mem-a', 'mem-b'],
      updatedAt: '2026-01-03T00:00:00Z',
    },
  ];
  const fp1 = await computeMemoryRevisionFingerprint('mem-a', baseMemories);
  assert.ok(fp1);
  // Changing the downstream merged record (which only links via mergedFromIds, without supersededById on mem-a) MUST alter mem-a's fingerprint!
  const modified = baseMemories.map(m =>
    m.id === 'mem-merged' ? { ...m, content: 'Lives in Seattle, Washington' } : m,
  );
  const fp2 = await computeMemoryRevisionFingerprint('mem-a', modified);
  assert.ok(fp2);
  assert.notEqual(fp1.fingerprint, fp2.fingerprint);
});

test('createJsonlUserLineScanner avoids UTF-8 mid-codepoint corruption and enforces rootType allowlist', () => {
  // 1. UTF-8 multi-byte clipping on direct text & multi-block content never produces U+FFFD or lone surrogate
  const runScan = (entry: unknown, maxBytes: number) => {
    const scanner = createJsonlUserLineScanner(maxBytes);
    scanner.feed(JSON.stringify(entry));
    return scanner.finish();
  };

  for (let cap = 1; cap <= 12; cap++) {
    const direct = runScan({ type: 'user', message: { role: 'user', content: 'ab😀東京z' } }, cap);
    assert.equal(direct.complete, true);
    if (direct.userText !== undefined) {
      assert.equal(direct.userText.includes('\uFFFD'), false, `direct cap=${cap} must not contain U+FFFD`);
      assert.equal(
        Buffer.from(direct.userText, 'utf8').toString('utf8'),
        direct.userText,
        `direct cap=${cap} must round-trip UTF-8 cleanly`,
      );
      assert.ok(Buffer.byteLength(direct.userText, 'utf8') <= cap, `direct cap=${cap} within byte budget`);
    }

    const blocked = runScan(
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b😀東京z' },
          ],
        },
      },
      cap,
    );
    assert.equal(blocked.complete, true);
    if (blocked.userText !== undefined) {
      assert.equal(blocked.userText.includes('\uFFFD'), false, `block cap=${cap} must not contain U+FFFD`);
      assert.equal(
        Buffer.from(blocked.userText, 'utf8').toString('utf8'),
        blocked.userText,
        `block cap=${cap} must round-trip UTF-8 cleanly`,
      );
    }
  }

  // 2. rootType allowlist rejects progress / file-history-snapshot / queue-operation even when role === 'user'
  for (const badType of ['progress', 'file-history-snapshot', 'queue-operation', 'custom-event']) {
    const res = runScan(
      { type: badType, role: 'user', message: { role: 'user', content: 'Decision: Never capture this.' } },
      1024,
    );
    assert.equal(res.complete, true);
    assert.equal(res.userText, undefined, `rootType "${badType}" must be rejected`);
  }

  // Known user envelope types work cleanly
  assert.equal(runScan({ type: 'human', content: 'I prefer tea.' }, 1024).userText, 'I prefer tea.');
  assert.equal(
    runScan({ type: 'message', role: 'user', content: 'I prefer dark mode.' }, 1024).userText,
    'I prefer dark mode.',
  );
  // type: 'message' WITHOUT a user role is rejected
  assert.equal(runScan({ type: 'message', content: 'Ambiguous message.' }, 1024).userText, undefined);
});

test('computeNextRoutineRunMs resolves spring-forward DST gaps forward instead of snapping backward', () => {
  // America/New_York spring forward: 2026-03-08 02:00 does not exist (01:59 EST -> 03:00 EDT = 07:00Z).
  // Starting at 01:30 EST (06:30Z), next daily run at hourLocal=2 must land on 2026-03-08T07:00:00Z (03:00 EDT),
  // NOT snap backward to 06:00Z (01:00 EST) and skip the whole day!
  const nyBeforeGap = Date.parse('2026-03-08T06:30:00.000Z');
  const nyNext = computeNextRoutineRunMs({
    cadence: 'daily',
    hourLocal: 2,
    timeZone: 'America/New_York',
    nowMs: nyBeforeGap,
  });
  assert.equal(new Date(nyNext).toISOString(), '2026-03-08T07:00:00.000Z');

  // Europe/London spring forward: 2026-03-29 01:00 jumps to 02:00 BST (= 01:00Z).
  const londonBeforeGap = Date.parse('2026-03-29T00:30:00.000Z');
  const londonNext = computeNextRoutineRunMs({
    cadence: 'daily',
    hourLocal: 1,
    timeZone: 'Europe/London',
    nowMs: londonBeforeGap,
  });
  assert.equal(new Date(londonNext).toISOString(), '2026-03-29T01:00:00.000Z');

  // Australia/Sydney spring forward: 2026-10-04 02:00 jumps to 03:00 AEDT (= 2026-10-03T16:00:00Z).
  const sydneyBeforeGap = Date.parse('2026-10-03T15:30:00.000Z');
  const sydneyNext = computeNextRoutineRunMs({
    cadence: 'daily',
    hourLocal: 2,
    timeZone: 'Australia/Sydney',
    nowMs: sydneyBeforeGap,
  });
  assert.equal(new Date(sydneyNext).toISOString(), '2026-10-03T16:00:00.000Z');
});

test('enclave attestation verifies deterministically with reordered mixed-case PCR keys', async () => {
  const ownerHash = await ownerDidHash('did:dht:pcr-order-owner');
  const enclavePair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
  ])) as CryptoKeyPair;
  const enclavePubJwk = await crypto.subtle.exportKey('jwk', enclavePair.publicKey);
  const coordKeys = await generateEd25519KeyPair();
  const nowMs = Date.parse('2026-12-01T00:00:00Z');

  const provider = new SoftwareEnclaveAttestationProvider({
    machineId: 'vm-pcr-1',
    ownerDidHash: ownerHash,
    enclavePublicKeyJwk: enclavePubJwk,
    coordinatorPublicKeyJwk: coordKeys.publicKeyJwk,
    coordinatorPrivateKey: coordKeys.privateKey,
    pcrs: { pcr0: '11', PCR_1: '22', PCR0: '33' },
    now: () => nowMs,
  });
  const doc = await provider.issueAttestation();
  const reorderedDoc = { ...doc, pcrs: { PCR0: '33', pcr0: '11', PCR_1: '22' } };
  const verifier = new DefaultEnclaveAttestationVerifier();
  const verified = await verifier.verifyAttestation(reorderedDoc, {
    expectedMachineId: 'vm-pcr-1',
    expectedOwnerDidHash: ownerHash,
    now: nowMs + 1_000,
  });
  assert.equal(verified.valid, true);
});

test('createTypedProtocol guards cyclic uses dependencies while allowing diamond DAGs', () => {
  const makeBundle = (id: string, uses?: Record<string, string>): ProtocolBundle => ({
    id,
    label: id,
    description: '',
    source: 'imported',
    definition: {
      module: `https://example.test/modules/${id}/v1`,
      published: false,
      ...(uses ? { uses } : {}),
      types: { item: { schema: `https://example.test/${id}/item`, dataFormats: ['application/json'] } },
      structure: { item: {} },
    },
    schemas: { [`https://example.test/${id}/item`]: { type: 'object', properties: { name: { type: 'string' } } } },
  });

  const a = makeBundle('cyc-a', { b: 'https://example.test/modules/cyc-b/v1' });
  const b = makeBundle('cyc-b', { a: 'https://example.test/modules/cyc-a/v1' });
  // Cyclic uses throws a clean circular dependency error instead of overflowing the call stack
  assert.throws(() => createTypedProtocol(a, { extraBundles: [a, b], strictDependencies: false }), /Circular/i);
  assert.throws(() => createTypedProtocol(a, { extraBundles: [a, b], strictDependencies: true }), /Circular/i);

  // Diamond DAG (top -> left & right, both -> leaf) resolves cleanly even in strict mode
  const leaf = makeBundle('dag-leaf');
  const left = makeBundle('dag-left', { leaf: leaf.definition.module });
  const right = makeBundle('dag-right', { leaf: leaf.definition.module });
  const top = makeBundle('dag-top', { left: left.definition.module, right: right.definition.module });
  const built = createTypedProtocol(top, { extraBundles: [leaf, left, right, top], strictDependencies: true });
  assert.equal(built.definition.module, top.definition.module);
});

test('summarizeRecordForEmbedding filters secret keys before recordTitle and avoids duplicating files/v1 metadata', () => {
  const secretNested = summarizeRecordForEmbedding({
    path: 'account',
    data: {
      secretVault: { title: 'LEAKED_SECRET_TITLE' },
      password: { name: 'LEAKED_PASSWORD_NAME' },
      category: 'banking',
    },
  });
  assert.doesNotMatch(secretNested, /LEAKED_SECRET_TITLE/);
  assert.doesNotMatch(secretNested, /LEAKED_PASSWORD_NAME/);
  assert.match(secretNested, /banking/);

  const fileSummary = summarizeRecordForEmbedding(
    {
      protocol: FILES_PROTOCOL_URI,
      path: 'file',
      data: {
        name: 'receipt.pdf',
        mediaType: 'application/pdf',
        description: 'Hardware store receipt',
      },
    },
    'Files',
  );
  assert.equal(fileSummary.match(/mediaType: application\/pdf/g)?.length, 1);
  assert.equal(fileSummary.match(/description: Hardware store receipt/g)?.length, 1);
});

test('record-temporal rejects calendar rollover, invalid clock times, and offset-less T-timestamps in parseTemporalBound', () => {
  // localOffsetIso rejects rollover and invalid clock bounds (returns raw input untouched)
  assert.equal(localOffsetIso('2026-02-31T10:00:00'), '2026-02-31T10:00:00');
  assert.equal(localOffsetIso('2026-02-15T25:00:00'), '2026-02-15T25:00:00');
  assert.equal(localOffsetIso('2026-02-15T10:61:00'), '2026-02-15T10:61:00');
  assert.match(localOffsetIso('2026-02-15T10:30:00'), /^2026-02-15T10:30:00[+-]\d{2}:\d{2}$/);

  // parseTemporalBound rejects offset-less T-timestamps, invalid dates, and out-of-range clock/offset
  assert.equal(parseTemporalBound('2026-06-01T10:00:00', 'start').ok, false);
  assert.equal(parseTemporalBound('2026-02-31T10:00:00Z', 'start').ok, false);
  assert.equal(parseTemporalBound('2026-06-01T25:00:00Z', 'start').ok, false);
  assert.equal(parseTemporalBound('2026-06-01T10:00:00+25:00', 'start').ok, false);
  assert.equal(parseTemporalBound('2026-06-01T10:00:00Z', 'start').ok, true);
  assert.equal(parseTemporalBound('2026-06-01T10:00:00-05:00', 'start').ok, true);
  assert.equal(parseTemporalBound('2026-06-01', 'end').ok, true);

  // parseValueToMs (via extractRecordTimestampMs) rejects invalid date/clock rollover
  assert.equal(extractRecordTimestampMs({ startsAt: '2026-02-31T10:00:00Z' }), undefined);
  assert.equal(extractRecordTimestampMs({ startsAt: '2026-06-01T24:30:00Z' }), undefined);
  assert.equal(extractRecordTimestampMs({ startsAt: '2026-06-01T10:30:00Z' }), Date.parse('2026-06-01T10:30:00Z'));
});

test('validateAppVerificationChecks truncates 48-char duplicate check IDs before suffixing and enforces write proof for delete', () => {
  const longId = 'a'.repeat(48);
  const dedup = validateAppVerificationChecks([
    {
      id: longId,
      description: 'First long check',
      expectedOperation: 'read',
      steps: [],
      expect: [{ kind: 'text_visible', text: 'One' }],
    },
    {
      id: longId,
      description: 'Second long check',
      expectedOperation: 'read',
      steps: [],
      expect: [{ kind: 'text_visible', text: 'Two' }],
    },
    {
      id: longId,
      description: 'Third long check',
      expectedOperation: 'read',
      steps: [],
      expect: [{ kind: 'text_visible', text: 'Three' }],
    },
  ]);
  assert.deepEqual(dedup.issues, []);
  assert.equal(dedup.checks.length, 3);
  assert.equal(new Set(dedup.checks.map(c => c.id)).size, 3);
  for (const check of dedup.checks) {
    assert.ok(check.id.length <= 48, `check id "${check.id}" exceeds 48 chars`);
  }
  assert.equal(dedup.checks[1].id, `${'a'.repeat(46)}-2`);
  assert.equal(dedup.checks[2].id, `${'a'.repeat(46)}-3`);

  // expectedOperation: 'delete' requires write proof (e.g. text_absent), rejects dom_changed/no_alert_error only
  const weakDelete = validateAppVerificationChecks([
    {
      id: 'delete-item',
      description: 'Delete an item',
      expectedOperation: 'delete',
      steps: [{ action: 'click', target: 'Delete' }],
      expect: [{ kind: 'dom_changed' }, { kind: 'no_alert_error' }],
    },
  ]);
  assert.equal(weakDelete.checks.length, 0);
  assert.match(weakDelete.issues[0] ?? '', /text_visible or text_absent/i);

  const goodDelete = validateAppVerificationChecks([
    {
      id: 'delete-item',
      description: 'Delete an item',
      expectedOperation: 'delete',
      steps: [{ action: 'click', target: 'Delete' }],
      expect: [{ kind: 'text_absent', text: 'Old Item' }, { kind: 'no_alert_error' }],
    },
  ]);
  assert.deepEqual(goodDelete.issues, []);
  assert.equal(goodDelete.checks[0]?.expectedOperation, 'delete');

  const badOp = validateAppVerificationChecks([
    {
      id: 'bad-op',
      description: 'Invalid operation',
      expectedOperation: 'upsert',
      steps: [],
      expect: [{ kind: 'no_alert_error' }],
    },
  ]);
  assert.match(badOp.issues[0] ?? '', /"delete"/);
});

test('files-protocol and record-display guard against cyclic and deeply nested graphs', () => {
  // Cyclic schema in schemaAllowsFileReference
  const cyclicSchema: Record<string, unknown> = { anyOf: [] };
  (cyclicSchema.anyOf as unknown[]).push(cyclicSchema);
  assert.deepEqual(schemaAllowsFileReference({ properties: { file: cyclicSchema } }, 'file'), {
    allowed: false,
    isArray: false,
  });

  // Deeply nested & cyclic arrays in displayValue
  const cyclicArr: unknown[] = [];
  cyclicArr.push(cyclicArr);
  assert.equal(displayValue(cyclicArr), undefined);
  let deepArr: unknown = 'leaf';
  for (let i = 0; i < 15; i++) deepArr = [deepArr];
  assert.equal(displayValue(deepArr), undefined);

  // Deeply nested & cyclic objects in recordTitle
  const cyclicObj: Record<string, unknown> = {};
  cyclicObj.self = cyclicObj;
  assert.equal(recordTitle(cyclicObj), undefined);
  let deepObj: Record<string, unknown> = { title: 'TooDeep' };
  for (let i = 0; i < 12; i++) deepObj = { child: deepObj };
  assert.equal(recordTitle(deepObj), undefined);
});

test('internal-http readRawBody rejects aborted/closed streams and parseCookieHeader decodes safely', async () => {
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(
    parseCookieHeader('a=1; b=hello%20world; a=2; bad=%E0%A4%A; __proto__=evil; constructor=evil; prototype=evil'),
    { a: '1', b: 'hello world', bad: '%E0%A4%A' },
  );
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);

  const abortedReq = new EventEmitter() as unknown as IncomingMessage;
  const abortedPromise = readRawBody(abortedReq, 1024);
  abortedReq.emit('data', Buffer.from('partial'));
  abortedReq.emit('aborted');
  await assert.rejects(abortedPromise, /aborted/i);

  const closedReq = new EventEmitter() as unknown as IncomingMessage;
  const closedPromise = readRawBody(closedReq, 1024);
  closedReq.emit('data', Buffer.from('partial'));
  closedReq.emit('close');
  await assert.rejects(closedPromise, /closed/i);

  const okReq = new EventEmitter() as unknown as IncomingMessage;
  const okPromise = readRawBody(okReq, 1024);
  okReq.emit('data', Buffer.from('hello'));
  okReq.emit('end');
  okReq.emit('close');
  assert.equal(Buffer.from(await okPromise).toString('utf8'), 'hello');
});

test('openrouter-http readBoundedBody and readBoundedJson accept optional or omitted AbortSignal', async () => {
  const text1 = await readBoundedBody(new Response('hello world'), { maxBytes: 64 });
  assert.equal(text1, 'hello world');

  const text2 = await readBoundedBody(new Response('with undef'), undefined, { maxBytes: 64 });
  assert.equal(text2, 'with undef');

  const json1 = await readBoundedJson<{ ok: boolean }>(Response.json({ ok: true }), { maxBytes: 64 });
  assert.deepEqual(json1, { ok: true });

  const json2 = await readBoundedJson<{ n: number }>(Response.json({ n: 7 }), undefined, { maxBytes: 64 });
  assert.deepEqual(json2, { n: 7 });

  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  await assert.rejects(readBoundedBody(new Response('never'), ac.signal, { maxBytes: 64 }), /cancelled/);
  await assert.rejects(readBoundedBody(new Response('1234567890'), { maxBytes: 4 }), /exceeded size limit/i);
});
