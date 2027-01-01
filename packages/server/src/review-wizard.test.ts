import assert from 'node:assert/strict';
import test from 'node:test';
import type { CaptureReview } from '@briand/shared/workspace-protocol';
import { findModule, moduleDirectory, SENSITIVE_CATALOG_MODULE_IDS } from '@briand/shared/module-directory';
import { formatExactMoney, normalizeDecimalAmount } from '@briand/shared/record-display';
import {
  COMPACT_DIFF_LIMIT,
  canOneClickSaveAll,
  formatValidationIssue,
  groupReviewsByCollection,
  reviewBadges,
  reviewFieldDiffs,
  reviewSubtitle,
  shouldUseReviewWizard,
} from '@briand/web/review-wizard';
import { chatModuleDirectory, combinedWait } from './chat/index.js';
import { JobWaitError } from './background-job-runner.js';

function makeReview(
  overrides: Partial<CaptureReview> & {
    module: string;
    path?: string;
    data?: Record<string, unknown>;
    operation?: 'save' | 'update' | 'delete';
    parentCandidateId?: string;
  },
): CaptureReview {
  const id = overrides.reviewId ?? `capture-${Math.random().toString(36).slice(2, 10)}`;
  const candidateId = overrides.candidate?.id ?? id.replace(/^capture-/, '');
  return {
    schemaVersion: 1,
    reviewId: id,
    jobId: overrides.jobId ?? 'job-1',
    candidate: overrides.candidate ?? {
      id: candidateId,
      module: overrides.module,
      path: overrides.path ?? 'item',
      ...(overrides.operation ? { operation: overrides.operation } : {}),
      ...(overrides.parentCandidateId ? { parentCandidateId: overrides.parentCandidateId } : {}),
      data: overrides.data ?? { title: 'Sample' },
      evidence: { source: 'site', sourceId: 'msg-1', excerpt: 'Sample' },
      confidence: 0.99,
    },
    reason: overrides.reason ?? 'Automatic saving is not enabled for this module version.',
    status: overrides.status ?? 'pending',
    createdAt: overrides.createdAt ?? '2026-12-01T12:00:00Z',
    updatedAt: overrides.updatedAt ?? '2026-12-01T12:00:00Z',
    ...(overrides.before ? { before: overrides.before } : {}),
    ...(overrides.validationIssues ? { validationIssues: overrides.validationIssues } : {}),
    ...(overrides.recordChoices ? { recordChoices: overrides.recordChoices } : {}),
  };
}

test('review wizard adapts between compact card and stepped wizard, orders parents & attention first, and guards 1-click Save All', () => {
  const EVENTS = 'https://enbox.id/modules/events/v1';
  const PLACES = 'https://enbox.id/modules/places/v1';
  const ACCOUNTS = 'https://enbox.id/modules/financial-accounts/v1';
  const HOLDINGS = 'https://enbox.id/modules/investment-holdings/v1';

  // 1–3 clean items in 1 collection stay compact (non-wizard).
  const small = [
    makeReview({ reviewId: 'capture-e1', module: EVENTS, data: { title: 'Standup' } }),
    makeReview({ reviewId: 'capture-e2', module: EVENTS, data: { title: 'Lunch' } }),
  ];
  const smallGroups = groupReviewsByCollection(small);
  assert.equal(shouldUseReviewWizard(small, smallGroups), false);
  assert.equal(canOneClickSaveAll(small, {}), true);

  // 4+ items in 1 collection OR 2+ collections trigger the stepped wizard.
  const fourEvents = [1, 2, 3, 4].map(n =>
    makeReview({ reviewId: `capture-ev-${n}`, module: EVENTS, data: { title: `Event ${n}` } }),
  );
  assert.equal(shouldUseReviewWizard(fourEvents, groupReviewsByCollection(fourEvents)), true);

  // Attention items sort to the front and disable 1-click Save All.
  const mixed = [
    makeReview({ reviewId: 'capture-p1', module: PLACES, data: { name: 'Cafe' } }),
    makeReview({
      reviewId: 'capture-e-bad',
      module: EVENTS,
      data: { title: 'Offsite' },
      reason: 'Some fields do not match the module schema.',
      validationIssues: [{ path: '/startsAt', message: 'must match format "date-time"' }],
    }),
  ];
  const mixedGroups = groupReviewsByCollection(mixed);
  assert.equal(shouldUseReviewWizard(mixed, mixedGroups), true);
  assert.equal(mixedGroups[0].module, EVENTS, 'Collection with validation issues comes first');
  assert.equal(canOneClickSaveAll(mixed, {}), false, 'Schema errors disable 1-click Save All');
  assert.equal(
    formatValidationIssue({ path: 'startsAt', message: 'must match format "date-time"' }),
    'Starts at: must match format "date-time"',
  );

  // Parent collection stays ahead of child collection even if child has more items.
  const parent = makeReview({
    reviewId: 'capture-acct',
    module: ACCOUNTS,
    path: 'account',
    data: { name: 'Brokerage' },
  });
  const child1 = makeReview({
    reviewId: 'capture-pos1',
    module: HOLDINGS,
    path: 'account/position',
    parentCandidateId: parent.candidate.id,
    data: { symbol: 'AAPL' },
  });
  const child2 = makeReview({
    reviewId: 'capture-pos2',
    module: HOLDINGS,
    path: 'account/position',
    parentCandidateId: parent.candidate.id,
    data: { symbol: 'NVDA' },
  });
  const composedGroups = groupReviewsByCollection([child1, child2, parent]);
  assert.equal(composedGroups[0].module, ACCOUNTS);
  assert.equal(composedGroups[1].module, HOLDINGS);

  // Delete reviews disable 1-click Save All and emit a danger badge without Enbox Node jargon.
  const deletes = [
    makeReview({
      reviewId: 'capture-d1',
      module: EVENTS,
      operation: 'delete',
      reason: 'Confirm before removing this record from your Enbox Node.',
    }),
    makeReview({
      reviewId: 'capture-d2',
      module: EVENTS,
      operation: 'delete',
      reason: 'Confirm before removing this record from your Enbox Node.',
    }),
  ];
  assert.equal(canOneClickSaveAll(deletes, {}), false);
  assert.ok(reviewBadges(deletes).some(b => b.tone === 'danger'));
  const sub = reviewSubtitle(deletes, 'Events');
  assert.equal(/Enbox Node|module schema|module version/i.test(sub), false);
});

test('reviewFieldDiffs computes added, changed, and removed fields for update reviews', () => {
  const diffs = reviewFieldDiffs(
    { title: 'Renew passport', state: 'todo', notes: 'Bring photos', priority: 'low' },
    { title: 'Renew passport', state: 'done', dueOn: '2026-12-15', priority: 'low' },
  );
  assert.deepEqual(
    diffs.map(d => ({ key: d.key, kind: d.kind })),
    [
      { key: 'state', kind: 'changed' },
      { key: 'notes', kind: 'removed' },
      { key: 'dueOn', kind: 'added' },
    ],
  );
  assert.equal(diffs[0].before, 'todo');
  assert.equal(diffs[0].after, 'done');
});

test('reviewFieldDiffs recurses into nested objects, ignores reordered sibling keys, preserves atomic values, and bounds depth', () => {
  const idDocBundle = findModule('identity-documents')!.bundle;
  const docSchema = idDocBundle.schemas['https://enbox.id/modules/identity-documents/v1/schemas/document'];

  const beforeDoc = {
    label: 'Texas Driver License',
    documentType: 'drivers-licence',
    reviewState: 'reviewed',
    fields: {
      holder: {
        fullName: 'Jordan Rivera',
        dateOfBirth: '1991-06-15',
        address: {
          formatted: '123 Main St, Austin, TX 78701',
          street: '123 Main St',
          locality: 'Austin',
          region: 'TX',
          postalCode: '78701',
        },
      },
      documentNumber: 'DL-99887766',
      issueDate: '2022-01-10',
      expiryDate: '2030-01-10',
      drivingPrivileges: [{ category: 'C', restrictions: 'None' }],
    },
  };

  // Identical nested record with heavily reordered sibling keys at every depth (including inside arrays) -> [].
  const reorderedSameDoc = {
    reviewState: 'reviewed',
    documentType: 'drivers-licence',
    label: 'Texas Driver License',
    fields: {
      drivingPrivileges: [{ restrictions: 'None', category: 'C' }],
      expiryDate: '2030-01-10',
      documentNumber: 'DL-99887766',
      issueDate: '2022-01-10',
      holder: {
        address: {
          postalCode: '78701',
          region: 'TX',
          locality: 'Austin',
          street: '123 Main St',
          formatted: '123 Main St, Austin, TX 78701',
        },
        dateOfBirth: '1991-06-15',
        fullName: 'Jordan Rivera',
      },
    },
  };
  assert.deepEqual(reviewFieldDiffs(beforeDoc, reorderedSameDoc, docSchema), []);

  // Single nested address change with reordered sibling keys emits ONLY the exact leaf address diff.
  const updatedAddressDoc = {
    ...reorderedSameDoc,
    fields: {
      ...reorderedSameDoc.fields,
      holder: {
        ...reorderedSameDoc.fields.holder,
        address: {
          ...reorderedSameDoc.fields.holder.address,
          formatted: '456 N Oak Ave, Austin, TX 78702',
        },
      },
    },
  };
  const addressDiffs = reviewFieldDiffs(beforeDoc, updatedAddressDoc, docSchema);
  assert.deepEqual(addressDiffs, [
    {
      key: 'fields.holder.address.formatted',
      label: 'Holder › Address › Formatted',
      kind: 'changed',
      before: '123 Main St, Austin, TX 78701',
      after: '456 N Oak Ave, Austin, TX 78702',
    },
  ]);

  // Multi-field update combining nested changes, removals, additions, and atomic objects (money, recurrence, recordId).
  const multiDiffs = reviewFieldDiffs(
    {
      amount: { amount: '125.00', currency: 'USD' },
      recurrence: { frequency: 'monthly', interval: 1 },
      linkedDoc: { recordId: 'rec-1', modulePath: 'file' },
      fields: {
        documentNumber: 'OLD-123',
        holder: {
          fullName: 'Jordan Rivera',
          address: { street: '123 Main St', postalCode: '78701' },
        },
      },
    },
    {
      amount: { currency: 'USD', amount: '150.00' },
      recurrence: { interval: 2, frequency: 'weekly' },
      linkedDoc: { modulePath: 'file', recordId: 'rec-1' },
      fields: {
        documentNumber: 'NEW-456',
        holder: {
          fullName: 'Jordan Rivera',
          address: { street: '456 N Oak Ave', region: 'TX' },
        },
      },
    },
    undefined,
    10,
  );
  assert.deepEqual(multiDiffs, [
    { key: 'amount', label: 'Amount', kind: 'changed', before: '$125.00', after: '$150.00' },
    { key: 'recurrence', label: 'Recurrence', kind: 'changed', before: 'Monthly', after: 'Every 2 weeks' },
    { key: 'fields.documentNumber', label: 'Document number', kind: 'changed', before: 'OLD-123', after: 'NEW-456' },
    {
      key: 'fields.holder.address.street',
      label: 'Holder › Address › Street',
      kind: 'changed',
      before: '123 Main St',
      after: '456 N Oak Ave',
    },
    {
      key: 'fields.holder.address.postalCode',
      label: 'Holder › Address › Postal code',
      kind: 'removed',
      before: '78701',
    },
    {
      key: 'fields.holder.address.region',
      label: 'Holder › Address › Region',
      kind: 'added',
      after: 'TX',
    },
  ]);

  // Bounded depth stops recursing cleanly beyond max depth (6) without crashing or losing the diff.
  const deepBefore = { l1: { l2: { l3: { l4: { l5: { l6: { l7: { val: 'old' } } } } } } } };
  const deepAfter = { l1: { l2: { l3: { l4: { l5: { l6: { l7: { val: 'new' } } } } } } } };
  const deepDiffs = reviewFieldDiffs(deepBefore, deepAfter);
  assert.equal(deepDiffs.length, 1);
  assert.equal(deepDiffs[0].key, 'l1.l2.l3.l4.l5.l6.l7');
  assert.equal(deepDiffs[0].before, 'Val: old');
  assert.equal(deepDiffs[0].after, 'Val: new');
});

test('reviewFieldDiffs surfaces recurrence weekday, until, and count edits with and without simultaneous title edits', () => {
  const sample = (day: string, end: string) => ({
    recurrence: { frequency: 'weekly', weekdays: [day], until: end },
  });

  // Recurrence-only edit (weekday MO -> FR and extended until) must never collapse to [].
  const recurrenceOnly = reviewFieldDiffs(sample('MO', '2027-01-31'), sample('FR', '2027-02-28'));
  assert.equal(recurrenceOnly.length, 1);
  assert.equal(recurrenceOnly[0].key, 'recurrence');
  assert.equal(recurrenceOnly[0].kind, 'changed');
  assert.match(recurrenceOnly[0].before ?? '', /Weekly on Mon/i);
  assert.match(recurrenceOnly[0].before ?? '', /2027/);
  assert.match(recurrenceOnly[0].after ?? '', /Weekly on Fri/i);
  assert.match(recurrenceOnly[0].after ?? '', /2027/);
  assert.notEqual(recurrenceOnly[0].before, recurrenceOnly[0].after);

  // Simultaneous title + recurrence edit must display BOTH diffs, not just the title.
  const withTitle = reviewFieldDiffs(
    { ...sample('MO', '2027-01-31'), title: 'Club' },
    { ...sample('FR', '2027-02-28'), title: 'Reading Club' },
  );
  assert.deepEqual(
    withTitle.map(d => d.key),
    ['recurrence', 'title'],
  );
  assert.match(withTitle[0].before ?? '', /Mon/);
  assert.match(withTitle[0].after ?? '', /Fri/);
  assert.equal(withTitle[1].before, 'Club');
  assert.equal(withTitle[1].after, 'Reading Club');

  // Count-only edit and byDay edit both appear explicitly.
  const countEdit = reviewFieldDiffs(
    { recurrence: { frequency: 'weekly', count: 4 } },
    { recurrence: { frequency: 'weekly', count: 10 } },
  );
  assert.deepEqual(countEdit, [
    {
      key: 'recurrence',
      label: 'Recurrence',
      kind: 'changed',
      before: 'Weekly · 4 times',
      after: 'Weekly · 10 times',
    },
  ]);

  const byDayEdit = reviewFieldDiffs(
    { recurrence: { frequency: 'weekly', byDay: ['MO', 'WE'], count: 1 } },
    { recurrence: { frequency: 'weekly', byDay: ['TU', 'TH'], count: 2 } },
  );
  assert.deepEqual(byDayEdit, [
    {
      key: 'recurrence',
      label: 'Recurrence',
      kind: 'changed',
      before: 'Weekly on Mon, Wed · 1 time',
      after: 'Weekly on Tue, Thu · 2 times',
    },
  ]);

  // Semantically identical recurrences (reordered keys or implicit interval: 1) produce no spurious diff.
  assert.deepEqual(
    reviewFieldDiffs(
      { recurrence: { frequency: 'weekly', interval: 1, weekdays: ['MO'], until: '2027-01-31' } },
      { recurrence: { until: '2027-01-31', weekdays: ['MO'], frequency: 'weekly' } },
    ),
    [],
  );
});

test('reviewFieldDiffs surfaces changed record link targets without leaking raw internal IDs', () => {
  const SECRET_IDS = ['rec-secret-old-991', 'rec-secret-new-992', 'ctx-hidden-1', 'ctx-hidden-2', 'did:dht:owner123'];

  // Bare record link change (no labels, no modulePath) surfaces changed target without raw recordId.
  const bareDiff = reviewFieldDiffs(
    { linked: { recordId: 'rec-secret-old-991' } },
    { linked: { recordId: 'rec-secret-new-992' } },
  );
  assert.deepEqual(bareDiff, [
    {
      key: 'linked',
      label: 'Linked',
      kind: 'changed',
      before: 'Previous linked record',
      after: 'Different linked record',
    },
  ]);

  // Same modulePath + changed internal target IDs -> disambiguated without leaking recordId/contextId/tenantDid.
  const samePathDiff = reviewFieldDiffs(
    {
      document: {
        recordId: 'rec-secret-old-991',
        modulePath: 'file',
        contextId: 'ctx-hidden-1',
        tenantDid: 'did:dht:owner123',
      },
    },
    {
      document: {
        recordId: 'rec-secret-new-992',
        modulePath: 'file',
        contextId: 'ctx-hidden-2',
        tenantDid: 'did:dht:owner123',
      },
    },
  );
  assert.deepEqual(samePathDiff, [
    {
      key: 'document',
      label: 'Document',
      kind: 'changed',
      before: 'Previous linked file',
      after: 'Different linked file',
    },
  ]);

  // Distinct target labels provided via linkLabels map surface cleanly without exposing raw IDs.
  const labeledDiff = reviewFieldDiffs(
    { document: { recordId: 'rec-secret-old-991', modulePath: 'file' } },
    { document: { recordId: 'rec-secret-new-992', modulePath: 'file' } },
    undefined,
    {
      linkLabels: new Map([
        ['rec-secret-old-991', 'Lease-2026.pdf'],
        ['rec-secret-new-992', 'Lease-2027.pdf'],
      ]),
    },
  );
  assert.deepEqual(labeledDiff, [
    {
      key: 'document',
      label: 'Document',
      kind: 'changed',
      before: 'Lease-2026.pdf',
      after: 'Lease-2027.pdf',
    },
  ]);

  // Distinct recordIds that share the exact same display name still show a target change without raw IDs.
  const sameNameDiff = reviewFieldDiffs(
    { document: { recordId: 'rec-secret-old-991', modulePath: 'file', name: 'Receipt.pdf' } },
    { document: { recordId: 'rec-secret-new-992', modulePath: 'file', name: 'Receipt.pdf' } },
  );
  assert.deepEqual(sameNameDiff, [
    {
      key: 'document',
      label: 'Document',
      kind: 'changed',
      before: 'Receipt.pdf (previous target)',
      after: 'Receipt.pdf (different target)',
    },
  ]);

  // Array of record links where one element switches target is never silently dropped.
  const arrayLinkDiff = reviewFieldDiffs(
    {
      attachments: [
        { recordId: 'rec-secret-old-991', modulePath: 'file' },
        { recordId: 'rec-keep-1', modulePath: 'file' },
      ],
    },
    {
      attachments: [
        { recordId: 'rec-secret-new-992', modulePath: 'file' },
        { recordId: 'rec-keep-1', modulePath: 'file' },
      ],
    },
  );
  assert.deepEqual(arrayLinkDiff, [
    {
      key: 'attachments',
      label: 'Attachments',
      kind: 'changed',
      before: '2 linked files (previous)',
      after: '2 linked files (different target)',
    },
  ]);

  const serialized = JSON.stringify([bareDiff, samePathDiff, labeledDiff, sameNameDiff, arrayLinkDiff]);
  for (const secret of SECRET_IDS) {
    assert.equal(serialized.includes(secret), false, `Diff output must never expose internal ID ${secret}`);
  }
});

test('reviewFieldDiffs returns all diffs past the 6-row compact limit, including 7th address field and removals after row 6', () => {
  assert.equal(COMPACT_DIFF_LIMIT, 6);

  const addressKeys = ['formatted', 'street', 'city', 'county', 'postalCode', 'region', 'country'] as const;
  const makeAddress = (suffix: number) => ({
    fields: {
      holder: {
        address: Object.fromEntries(addressKeys.map(key => [key, `${key}${suffix}`])),
      },
    },
  });

  // 7-field address update returns all 7 diffs (compact default of 6 is applied by the UI, not silently dropped).
  const sevenDiffs = reviewFieldDiffs(makeAddress(1), makeAddress(2));
  assert.deepEqual(
    sevenDiffs.map(d => d.key),
    addressKeys.map(key => `fields.holder.address.${key}`),
  );
  assert.deepEqual(sevenDiffs[6], {
    key: 'fields.holder.address.country',
    label: 'Holder › Address › Country',
    kind: 'changed',
    before: 'country1',
    after: 'country2',
  });

  // Explicit numeric limit still caps when requested by a caller.
  assert.equal(reviewFieldDiffs(makeAddress(1), makeAddress(2), undefined, COMPACT_DIFF_LIMIT).length, 6);

  // A field removal occurring after the 6th row is preserved in full (both as 7th and 8th row).
  const beforeWithRemovable = {
    fields: {
      holder: {
        address: {
          formatted: '123 Main St',
          street: '123 Main St',
          city: 'Austin',
          county: 'Travis',
          postalCode: '78701',
          region: 'TX',
          country: 'USA',
        },
      },
      issuingAuthority: 'Texas DPS',
    },
  };
  const afterWithRemoval = {
    fields: {
      holder: {
        address: {
          formatted: '456 Oak Ave',
          street: '456 Oak Ave',
          city: 'Dallas',
          county: 'Dallas',
          postalCode: '75201',
          region: 'Texas',
          country: 'United States',
        },
      },
    },
  };
  const diffsWithRemoval = reviewFieldDiffs(beforeWithRemovable, afterWithRemoval);
  assert.equal(diffsWithRemoval.length, 8);
  assert.deepEqual(diffsWithRemoval[6], {
    key: 'fields.holder.address.country',
    label: 'Holder › Address › Country',
    kind: 'changed',
    before: 'USA',
    after: 'United States',
  });
  assert.deepEqual(diffsWithRemoval[7], {
    key: 'fields.issuingAuthority',
    label: 'Issuing authority',
    kind: 'removed',
    before: 'Texas DPS',
  });
});

test('reviewFieldDiffs compares exact decimal money amounts without float precision loss and keeps distinct displays', () => {
  const money = (amount: string | number, currency = 'USD') => ({ amount: { amount, currency } });

  // Beyond IEEE-754 double precision: Number('90071992547409.90') === Number('90071992547409.91').
  const largeDiff = reviewFieldDiffs(money('90071992547409.90'), money('90071992547409.91'));
  assert.equal(largeDiff.length, 1);
  assert.equal(largeDiff[0].key, 'amount');
  assert.equal(largeDiff[0].kind, 'changed');
  assert.notEqual(largeDiff[0].before, largeDiff[0].after);
  assert.match(largeDiff[0].before ?? '', /90,071,992,547,409\.90|90071992547409\.90/);
  assert.match(largeDiff[0].after ?? '', /90,071,992,547,409\.91|90071992547409\.91/);

  // Tiny fractional delta beyond float precision and currency default 2 fraction digits.
  const tinyDiff = reviewFieldDiffs(money('1.000000000000000001'), money('1.000000000000000002'));
  assert.equal(tinyDiff.length, 1);
  assert.equal(tinyDiff[0].key, 'amount');
  assert.equal(tinyDiff[0].kind, 'changed');
  assert.notEqual(tinyDiff[0].before, tinyDiff[0].after);
  assert.ok(tinyDiff[0].before?.includes('1.000000000000000001'));
  assert.ok(tinyDiff[0].after?.includes('1.000000000000000002'));

  // 80-character decimal strings (beyond Intl.NumberFormat 20-fraction-digit limit) stay distinct and unrounded.
  const ultraPrev = `0.${'0'.repeat(77)}1`;
  const ultraNext = `0.${'0'.repeat(77)}2`;
  const ultraDiff = reviewFieldDiffs(money(ultraPrev), money(ultraNext));
  assert.equal(ultraDiff.length, 1);
  assert.equal(ultraDiff[0].kind, 'changed');
  assert.equal(ultraDiff[0].before, `USD ${ultraPrev}`);
  assert.equal(ultraDiff[0].after, `USD ${ultraNext}`);

  // Equivalent numeric representations compare equal without spurious diffs.
  assert.deepEqual(reviewFieldDiffs(money(10), money('10.00')), []);
  assert.deepEqual(reviewFieldDiffs(money('10.0'), money('10.00')), []);
  assert.deepEqual(reviewFieldDiffs(money('10.00'), money('010.000')), []);
  assert.deepEqual(reviewFieldDiffs(money('+010.00', 'usd'), money('10', ' USD ')), []);

  // Signed and unsigned zeros compare equal.
  assert.deepEqual(reviewFieldDiffs(money('-0.00'), money('0')), []);
  assert.deepEqual(reviewFieldDiffs(money('-0.00'), money(0)), []);
  assert.deepEqual(reviewFieldDiffs(money(-0), money('+0.000')), []);

  // Normal currency change continues to render nicely.
  const normalDiff = reviewFieldDiffs(money('1.00'), money('1.01'));
  assert.deepEqual(normalDiff, [
    {
      key: 'amount',
      label: 'Amount',
      kind: 'changed',
      before: '$1.00',
      after: '$1.01',
    },
  ]);

  // Direct pure-string normalization and exact money formatting checks.
  assert.equal(normalizeDecimalAmount('90071992547409.90'), '90071992547409.9');
  assert.equal(normalizeDecimalAmount('90071992547409.91'), '90071992547409.91');
  assert.equal(normalizeDecimalAmount('010.000'), '10');
  assert.equal(normalizeDecimalAmount('-0.00'), '0');
  assert.equal(normalizeDecimalAmount('+.500'), '0.5');
  assert.equal(normalizeDecimalAmount('-.500'), '-0.5');
  assert.equal(formatExactMoney({ amount: '1.000000000000000001', currency: 'usd' }), 'USD 1.000000000000000001');
  assert.equal(formatExactMoney({ amount: '90071992547409.90', currency: 'USD' }), 'USD 90071992547409.90');
});

test('sensitive catalog policy narrows review enforcement to genuinely sensitive collections', () => {
  const dir = moduleDirectory();
  const isSensitive = (id: string) => dir.find(m => m.bundle.id === id)?.capture.sensitive;

  // Everyday collections save directly on explicit requests with inline Undo.
  for (const everyday of [
    'events',
    'trips',
    'workouts',
    'goals',
    'subscriptions',
    'bookmarks',
    'budgets',
    'reservations',
    'tasks',
    'places',
  ]) {
    assert.equal(isSensitive(everyday), false, `Expected ${everyday} to be non-sensitive`);
    assert.equal(SENSITIVE_CATALOG_MODULE_IDS.has(everyday), false);
  }
  // Genuinely sensitive collections always stay sensitive.
  for (const sensitive of [
    'identity-documents',
    'documents',
    'income',
    'medical-records',
    'medications',
    'symptoms',
    'cycle-tracking',
    'financial-accounts',
    'transactions',
    'insurance',
    'debts-loans',
    'bills',
    'online-accounts',
    'contacts',
    'housing',
  ]) {
    assert.equal(isSensitive(sensitive), true, `Expected ${sensitive} to stay sensitive`);
  }
});

test('chatModuleDirectory inlines schemas for 1-2 writable path modules and combinedWait preserves per-module access levels', () => {
  const dir = moduleDirectory();
  const expensesUri = dir.find(m => m.bundle.id === 'expenses')!.bundle.definition.module;
  const eventsUri = dir.find(m => m.bundle.id === 'events')!.bundle.definition.module;
  const tasksUri = dir.find(m => m.bundle.id === 'tasks')!.bundle.definition.module;
  const expensesDetail = chatModuleDirectory(dir, [], { module: expensesUri }) as {
    paths: Array<{ path: string; schema?: unknown }>;
  };
  assert.ok(
    expensesDetail.paths.some(p => p.path === 'expense' && p.schema),
    'Single-path module inlines schema in module_directory({ module })',
  );

  // Mixed delete + write wait emits per-module moduleAccess instead of over-escalating Events to delete.
  const mixedWait = combinedWait(
    [
      new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Tasks delete.', {
        permissionRequest: { modules: [tasksUri], access: 'delete' },
      }),
      new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', 'Allow Events write.', {
        permissionRequest: { modules: [eventsUri], access: 'write' },
      }),
    ],
    dir,
  );
  assert.equal(mixedWait.status, 'waiting_permission');
  assert.deepEqual(mixedWait.result, {
    permissionRequest: {
      modules: [tasksUri, eventsUri],
      access: 'delete',
      moduleAccess: {
        [tasksUri]: 'delete',
        [eventsUri]: 'write',
      },
    },
  });
});
