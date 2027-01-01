import assert from 'node:assert/strict';
import test from 'node:test';
import type { CaptureReview } from '@briand/shared/workspace-protocol';
import { findModule, moduleDirectory, SENSITIVE_CATALOG_MODULE_IDS } from '@briand/shared/module-directory';
import {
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
