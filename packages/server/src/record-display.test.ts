import assert from 'node:assert/strict';
import module from 'node:module';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { findModule } from '@briand/shared/module-directory';
import {
  displayValue,
  formatFieldPath,
  getAtPath,
  recordFacts,
  resolvePathSchema,
  setAtPath,
} from '@briand/shared/record-display';
import type { CaptureReview } from '@briand/shared/workspace-protocol';
import { formatValidationIssue, type ReviewDraftState } from '@briand/web/review-wizard';
import { validateImportedSchema } from './schema-validation.js';

const { createElement } = React;
(globalThis as Record<string, unknown>).React = React;

if (typeof (module as { registerHooks?: unknown }).registerHooks === 'function') {
  (
    module as unknown as {
      registerHooks(hooks: {
        load(
          url: string,
          context: Record<string, unknown>,
          nextLoad: (url: string, context: Record<string, unknown>) => unknown,
        ): unknown;
      }): void;
    }
  ).registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
      return nextLoad(url, context);
    },
  });
}

const { isInlineEditableKind, RecordEditor, updateRecordField } = await import(
  '../../../apps/web/src/data/RecordEditor.tsx'
);
const { ReviewItemRow } = await import('../../../apps/web/src/inbox/ReviewItemRow.tsx');

const idDocBundle = findModule('identity-documents')!.bundle;
const docSchema = idDocBundle.schemas['https://enbox.id/modules/identity-documents/v1/schemas/document'];

const sampleLicense = {
  label: 'Florida Driver License',
  reviewState: 'unreviewed',
  documentType: 'drivers-licence',
  fields: {
    holder: {
      fullName: 'JANE MARIE DOE',
      givenNames: ['JANE', 'MARIE'],
      familyName: 'DOE',
      dateOfBirth: '1990-05-14',
      address: {
        formatted: '444 NE 34TH ST, MIAMI, FL 33137',
        street: '444 NE 34TH ST',
        locality: 'MIAMI',
        region: 'FL',
        postalCode: '33137',
        countryCode: 'US',
      },
    },
    issuer: {
      name: 'Florida DHSMV',
      country: 'US',
      region: 'FL',
    },
    documentNumber: 'D123-456-90-123-0',
    issueDate: '2022-05-14',
    expiryDate: '2030-05-14',
    drivingPrivileges: [{ category: 'E', restrictions: 'A' }],
  },
};

test('formatFieldPath humanizes dotted and slash paths and strips leading fields wrapper', () => {
  assert.equal(formatFieldPath('fields.holder.address'), 'Holder › Address');
  assert.equal(formatFieldPath('fields.documentNumber'), 'Document number');
  assert.equal(formatFieldPath('fields.holder.address.postalCode'), 'Holder › Address › Postal code');
  assert.equal(formatFieldPath('/startsAt'), 'Starts at');
  assert.equal(formatFieldPath('/fields/holder/dateOfBirth'), 'Holder › Date of birth');
  assert.equal(formatFieldPath('fields'), 'Fields');
  assert.equal(formatFieldPath(''), '');
  assert.equal(
    formatValidationIssue({ path: 'fields.holder.address.countryCode', message: 'must match pattern' }),
    'Holder › Address › Country code: must match pattern',
  );
});

test('getAtPath, setAtPath empty-parent pruning, and resolvePathSchema preserve schema validity and guard prototypes', async () => {
  assert.equal(getAtPath(sampleLicense, 'fields.holder.address.street'), '444 NE 34TH ST');
  assert.equal(getAtPath(sampleLicense, 'fields.documentNumber'), 'D123-456-90-123-0');
  assert.equal(getAtPath(sampleLicense, 'fields.holder.missing'), undefined);
  assert.equal(getAtPath(sampleLicense, '__proto__.toString'), undefined);
  assert.equal(getAtPath(sampleLicense, ''), undefined);

  // Immutable nested update preserves siblings and leaves source untouched.
  const updated = setAtPath(sampleLicense, 'fields.holder.address.street', '121 NE 34TH ST');
  assert.equal(getAtPath(updated, 'fields.holder.address.street'), '121 NE 34TH ST');
  assert.equal(getAtPath(updated, 'fields.holder.address.locality'), 'MIAMI');
  assert.equal(getAtPath(sampleLicense, 'fields.holder.address.street'), '444 NE 34TH ST');

  // Deleting the sole leaf under address/holder/fields prunes empty parent objects so minProperties: 1 stays valid.
  const minimal = {
    label: 'Florida Driver License',
    documentType: 'drivers-licence',
    reviewState: 'unreviewed',
    fields: {
      holder: { address: { street: '444 NE 34TH ST' } },
      issuer: { region: 'FL' },
      documentNumber: 'D123',
    },
  };
  const prunedAddr = setAtPath(minimal, 'fields.holder.address.street', undefined);
  assert.equal(getAtPath(prunedAddr, 'fields.holder'), undefined);
  assert.equal(getAtPath(prunedAddr, 'fields.documentNumber'), 'D123');
  assert.equal((await validateImportedSchema(docSchema, idDocBundle.schemas, prunedAddr)).valid, true);

  const prunedIssuer = setAtPath(prunedAddr, 'fields.issuer.region', undefined);
  assert.equal(getAtPath(prunedIssuer, 'fields.issuer'), undefined);
  const prunedAllFields = setAtPath(prunedIssuer, 'fields.documentNumber', undefined);
  assert.equal('fields' in prunedAllFields, false);
  assert.equal((await validateImportedSchema(docSchema, idDocBundle.schemas, prunedAllFields)).valid, true);

  // Deleting a missing nested path never creates empty intermediate objects.
  const untouched = setAtPath({ label: 'ID' }, 'fields.holder.address.street', undefined);
  assert.deepEqual(untouched, { label: 'ID' });

  // Prototype-pollution attempts are ignored safely.
  const safe = setAtPath({ label: 'ID' }, '__proto__.polluted', 'bad');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(safe, { label: 'ID' });

  // resolvePathSchema follows $refs and rejects unknown/blocked paths.
  const addrSchema = resolvePathSchema(docSchema, 'fields.holder.address');
  assert.equal(typeof addrSchema, 'object');
  assert.ok(addrSchema && typeof addrSchema === 'object' && addrSchema.properties?.street);
  assert.equal(
    (resolvePathSchema(docSchema, 'fields.holder.address.postalCode') as { maxLength?: number })?.maxLength,
    32,
  );
  assert.equal((resolvePathSchema(docSchema, 'fields.documentNumber') as { type?: string })?.type, 'string');
  assert.equal(resolvePathSchema(docSchema, 'fields.nonexistent'), undefined);
  assert.equal(resolvePathSchema(docSchema, '__proto__.toString'), undefined);
});

test('displayValue and recordFacts flatten nested identity-documents, format addresses concisely, and render drivingPrivileges', () => {
  // Address objects format via formatted or joined parts; issuer with only region is NOT misclassified as an address.
  assert.equal(
    displayValue({
      formatted: ' 121 NE 34TH ST, MIAMI, FL 33137 ',
      street: '121 NE 34TH ST',
      locality: 'MIAMI',
      region: 'FL',
    }),
    '121 NE 34TH ST, MIAMI, FL 33137',
  );
  assert.equal(
    displayValue({ street: '121 NE 34TH ST', locality: 'MIAMI', region: 'FL', postalCode: '33137', countryCode: 'US' }),
    '121 NE 34TH ST, MIAMI, FL 33137, US',
  );
  assert.equal(displayValue({ region: 'FL' }), 'Region: FL');

  // Deep arrays-of-objects like drivingPrivileges render past depth 1 while deep/cyclic structures stay guarded.
  assert.equal(displayValue(sampleLicense.fields.drivingPrivileges), 'Category: E · Restrictions: A');
  assert.equal(
    displayValue({ fields: { drivingPrivileges: [{ category: 'E', restrictions: 'A' }] } }),
    'Fields: Driving privileges: Category: E · Restrictions: A',
  );

  // Full recordFacts flattens nested plain objects to dotted keys with humanized labels and atomic address.
  const full = recordFacts(sampleLicense, docSchema, { summary: false, limit: 24 });
  const byKey = new Map(full.map(f => [f.key, f]));
  assert.deepEqual(byKey.get('fields.holder.address'), {
    key: 'fields.holder.address',
    label: 'Holder › Address',
    value: '444 NE 34TH ST, MIAMI, FL 33137',
  });
  assert.deepEqual(byKey.get('fields.documentNumber'), {
    key: 'fields.documentNumber',
    label: 'Document number',
    value: 'D123-456-90-123-0',
  });
  assert.deepEqual(byKey.get('fields.drivingPrivileges'), {
    key: 'fields.drivingPrivileges',
    label: 'Driving privileges',
    value: 'Category: E · Restrictions: A',
  });
  assert.deepEqual(byKey.get('fields.issuer.region'), {
    key: 'fields.issuer.region',
    label: 'Issuer › Region',
    value: 'FL',
  });
  assert.equal(byKey.has('fields'), false);
  assert.equal(byKey.has('fields.holder'), false);

  // Summary mode respects limit, skips title/notes/long values, and flattens watchlist instruments cleanly.
  const summary = recordFacts(
    {
      ...sampleLicense,
      notes: 'Long private note that should stay out of summary',
    },
    docSchema,
    { summary: true, limit: 4 },
  );
  assert.equal(summary.length, 4);
  assert.equal(
    summary.some(f => f.key === 'label' || f.key === 'notes'),
    false,
  );
  const watchlistFacts = recordFacts(
    {
      instrument: { symbol: 'GOOGL', name: 'Alphabet', exchange: 'NASDAQ' },
      targetPrice: { amount: '200', currency: 'USD' },
    },
    undefined,
    { summary: true, limit: 4 },
  );
  assert.deepEqual(
    watchlistFacts.map(f => [f.key, f.label, f.value]),
    [
      ['instrument.name', 'Instrument › Name', 'Alphabet'],
      ['instrument.exchange', 'Instrument › Exchange', 'NASDAQ'],
      ['targetPrice', 'Target price', '$200.00'],
    ],
  );
});

test('RecordEditor and ReviewItemRow render nested editable fields, prefix-highlighted Verify tags, and inline address editing', () => {
  assert.equal(isInlineEditableKind(resolvePathSchema(docSchema, 'fields.documentNumber'), docSchema), true);
  assert.equal(isInlineEditableKind(resolvePathSchema(docSchema, 'fields.holder.address'), docSchema), true);
  assert.equal(isInlineEditableKind(resolvePathSchema(docSchema, 'fields.drivingPrivileges'), docSchema), false);

  // RecordEditor recursively renders nested leaves, hides redundant Formatted when structured parts exist,
  // and prefix-highlights all address subfields with Verify tags.
  const editorHtml = renderToStaticMarkup(
    createElement(RecordEditor, {
      schema: docSchema,
      value: sampleLicense,
      everyField: false,
      highlightedFields: new Set(['fields.holder.address']),
      onChange: () => {},
    }),
  );
  assert.match(editorHtml, /Holder › Full name/);
  assert.match(editorHtml, /Document number/);
  assert.doesNotMatch(editorHtml, /Holder › Address › Formatted/);
  assert.match(editorHtml, /Holder › Address › Street[\s\S]*?editor-verify-tag">Verify/);
  assert.match(editorHtml, /Holder › Address › Postal code[\s\S]*?editor-verify-tag">Verify/);
  assert.match(editorHtml, /Holder › Address › Country code[\s\S]*?editor-verify-tag">Verify/);
  assert.doesNotMatch(editorHtml, /Driving privileges/);

  // Formatted IS shown when an address has no structured parts.
  const formattedOnlyHtml = renderToStaticMarkup(
    createElement(RecordEditor, {
      schema: docSchema,
      value: {
        ...sampleLicense,
        fields: { holder: { address: { formatted: '444 NE 34TH ST, MIAMI, FL 33137' } } },
      },
      everyField: false,
      highlightedFields: new Set(['fields.holder.address']),
      onChange: () => {},
    }),
  );
  assert.match(formattedOnlyHtml, /Holder › Address › Formatted[\s\S]*?editor-verify-tag">Verify/);

  // Missing required nested object still renders its required leaves when everyField is false.
  const nestedRequiredSchema = {
    type: 'object',
    required: ['jurisdiction'],
    properties: {
      jurisdiction: {
        type: 'object',
        required: ['country'],
        properties: { country: { type: 'string' }, region: { type: 'string' } },
      },
    },
  };
  const missingReqHtml = renderToStaticMarkup(
    createElement(RecordEditor, {
      schema: nestedRequiredSchema,
      value: {},
      everyField: false,
      onChange: () => {},
    }),
  );
  assert.match(missingReqHtml, /Jurisdiction › Country[\s\S]*?aria-label="required"/);
  assert.doesNotMatch(missingReqHtml, /Jurisdiction › Region/);

  // updateRecordField keeps formatted <-> structured address parts in sync and prunes empty addresses cleanly.
  const syncedFull = updateRecordField(
    docSchema,
    docSchema,
    sampleLicense,
    'fields.holder.address.street',
    '121 NE 34TH ST',
  );
  assert.equal(getAtPath(syncedFull, 'fields.holder.address.street'), '121 NE 34TH ST');
  assert.equal(getAtPath(syncedFull, 'fields.holder.address.formatted'), '121 NE 34TH ST, MIAMI, FL 33137, US');

  const addrSchema = resolvePathSchema(docSchema, 'fields.holder.address')!;
  const syncedScoped = updateRecordField(
    addrSchema,
    docSchema,
    sampleLicense.fields.holder.address,
    'street',
    '121 NE 34TH ST',
  );
  assert.equal(syncedScoped.street, '121 NE 34TH ST');
  assert.equal(syncedScoped.formatted, '121 NE 34TH ST, MIAMI, FL 33137, US');

  const clearedSoleStreet = updateRecordField(
    docSchema,
    docSchema,
    { label: 'ID', fields: { documentNumber: 'D1', holder: { address: { formatted: '444 ST', street: '444 ST' } } } },
    'fields.holder.address.street',
    undefined,
  );
  assert.equal(getAtPath(clearedSoleStreet, 'fields.holder'), undefined);

  const formattedDirect = updateRecordField(
    addrSchema,
    docSchema,
    { formatted: '444 ST', street: '444 ST', locality: 'MIAMI' },
    'formatted',
    '121 NE 34TH ST, MIAMI, FL 33137',
  );
  assert.deepEqual(formattedDirect, { formatted: '121 NE 34TH ST, MIAMI, FL 33137' });

  const review: CaptureReview & { id: string } = {
    id: 'rec-dl-1',
    schemaVersion: 1,
    reviewId: 'rev-dl-1',
    jobId: 'job-dl-1',
    candidate: {
      id: 'cand-dl-1',
      module: 'https://enbox.id/modules/identity-documents/v1',
      path: 'document',
      data: sampleLicense,
      uncertainFields: [
        { field: 'fields.holder.address', reason: 'Glare over house number' },
        { field: 'fields.documentNumber', reason: 'Verify last digit' },
      ],
      evidence: { source: 'site', sourceId: 'msg-1', excerpt: 'Florida Driver License' },
      confidence: 0.9,
    },
    reason: 'This change contains sensitive data.',
    status: 'pending',
    createdAt: '2026-12-01T12:00:00Z',
    updatedAt: '2026-12-01T12:00:00Z',
  };
  const draft: ReviewDraftState = {
    selected: true,
    data: structuredClone(sampleLicense),
    allFields: false,
    showAllSummary: false,
    showAllDiffs: false,
  };
  const baseRowProps = {
    review,
    draft,
    schema: docSchema,
    showCheckbox: false,
    showModulePill: false,
    moduleLabel: 'Identity Documents',
    mixedOps: false,
    busy: false,
    approveBusyLabel: 'Saving…',
    isEditing: false,
    walletFiles: [],
    uploadingFileKey: null,
    onUpdateDraft: () => {},
    onSetEditing: () => {},
    onSetInlineEdit: () => {},
    onClearFileUploadError: () => {},
    onUploadRequestedFile: () => {},
  };

  // Collapsed row surfaces both uncertain chips (amber + clickable) and formats Verify banner without raw paths.
  const collapsedHtml = renderToStaticMarkup(createElement(ReviewItemRow, { ...baseRowProps, inlineEdit: null }));
  assert.match(
    collapsedHtml,
    /Verify: Holder › Address \(Glare over house number\), Document number \(Verify last digit\)/,
  );
  assert.doesNotMatch(collapsedHtml, /fields\.holder\.address/);
  assert.match(collapsedHtml, /class="review-fact-chip is-uncertain"[^>]*>444 NE 34TH ST, MIAMI, FL 33137<\/button>/);
  assert.match(collapsedHtml, /class="review-fact-chip is-uncertain"[^>]*>D123-456-90-123-0<\/button>/);

  // Active inline popover on fields.holder.address renders scoped RecordEditor with structured amber Verify inputs (no redundant Formatted).
  const addrPopoverHtml = renderToStaticMarkup(
    createElement(ReviewItemRow, {
      ...baseRowProps,
      inlineEdit: {
        reviewId: review.reviewId,
        field: 'fields.holder.address',
        originalValue: structuredClone(sampleLicense.fields.holder.address),
      },
    }),
  );
  assert.match(addrPopoverHtml, /review-inline-group-label">Holder › Address<\/div>/);
  assert.doesNotMatch(addrPopoverHtml, /Formatted<span class="editor-verify-tag">Verify<\/span>/);
  assert.match(addrPopoverHtml, /<textarea[^>]*>444 NE 34TH ST<\/textarea>/);
  assert.match(addrPopoverHtml, /value="MIAMI"/);
  assert.match(addrPopoverHtml, /Street<span class="editor-verify-tag">Verify<\/span>/);
  assert.match(addrPopoverHtml, /Postal code<span class="editor-verify-tag">Verify<\/span>/);

  // Active inline popover on fields.documentNumber renders single-field Document number control.
  const docNumPopoverHtml = renderToStaticMarkup(
    createElement(ReviewItemRow, {
      ...baseRowProps,
      inlineEdit: {
        reviewId: review.reviewId,
        field: 'fields.documentNumber',
        originalValue: sampleLicense.fields.documentNumber,
      },
    }),
  );
  assert.match(docNumPopoverHtml, /Document number<span class="editor-verify-tag">Verify<\/span>/);
  assert.match(docNumPopoverHtml, /value="D123-456-90-123-0"/);
});
