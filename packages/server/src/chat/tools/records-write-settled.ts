import type { DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { CaptureInput } from '../../capture/index.js';
import type { ChatTurnContext } from '../types.js';

export type ParentSaveInput = {
  module: string;
  path: string;
  data: Record<string, unknown>;
  parentContextId?: string;
};

const GENERIC_NON_IDENTITY_FIELDS = new Set([
  'status',
  'state',
  'currency',
  'unit',
  'units',
  'type',
  'kind',
  'category',
  'priority',
  'timeZone',
  'timezone',
  'visibility',
  'source',
  'locale',
  'language',
  'format',
  'frequency',
  'cadence',
  'enabled',
  'active',
  'completed',
  'done',
  'archived',
  'allDay',
  'recurring',
]);

const STRONG_IDENTITY_FIELDS = new Set([
  'title',
  'name',
  'symbol',
  'ticker',
  'url',
  'uri',
  'email',
  'phone',
  'address',
  'isbn',
  'sku',
  'slug',
  'id',
  'externalId',
  'code',
  'merchant',
  'vendor',
  'payee',
  'company',
  'institution',
  'accountNumber',
  'documentNumber',
  'subject',
  'summary',
  'label',
  'handle',
  'username',
  'startsAt',
  'startsOn',
  'date',
]);

function nonGenericFieldCount(record: Record<string, unknown>): number {
  return Object.entries(record).filter(
    ([field, val]) =>
      !GENERIC_NON_IDENTITY_FIELDS.has(field) &&
      val !== null &&
      val !== undefined &&
      val !== '' &&
      typeof val !== 'boolean',
  ).length;
}

/**
 * Returns true when two records represent the same settled item (exact match, matching
 * module identityFields, or agreement on all shared fields INCLUDING at least one
 * distinguishing/identity field — never generic shared metadata like `currency` or `status`).
 */
export function matchesSettledRecordData(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  identityFields?: readonly string[],
): boolean {
  if (canonicalJson(a) === canonicalJson(b)) return true;
  const shared = Object.keys(a).filter(field => field in b);
  if (!shared.length || !shared.every(field => canonicalJson(a[field]) === canonicalJson(b[field]))) {
    return false;
  }
  if (
    identityFields?.length &&
    identityFields.every(
      field => field in a && field in b && a[field] !== undefined && a[field] !== null && a[field] !== '',
    )
  ) {
    return true;
  }
  const meaningfulShared = shared.filter(
    field =>
      !GENERIC_NON_IDENTITY_FIELDS.has(field) &&
      a[field] !== null &&
      a[field] !== undefined &&
      a[field] !== '' &&
      typeof a[field] !== 'boolean',
  );
  if (!meaningfulShared.length) return false;
  if (meaningfulShared.some(field => STRONG_IDENTITY_FIELDS.has(field))) return true;
  if (meaningfulShared.length >= 2) return true;
  const minNonGeneric = Math.min(nonGenericFieldCount(a), nonGenericFieldCount(b));
  return minNonGeneric > 0 && meaningfulShared.length >= minNonGeneric;
}

export function remapUncertainFieldsAfterFilter(
  rawEntries: unknown,
  survivingOriginalIndices: readonly number[],
): unknown {
  if (!Array.isArray(rawEntries)) return rawEntries;
  const indexMap = new Map<number, number>();
  survivingOriginalIndices.forEach((origIdx, newIdx) => indexMap.set(origIdx, newIdx));
  const remapped: unknown[] = [];
  for (const entry of rawEntries) {
    if (!isRecord(entry)) continue;
    const origIdx =
      typeof entry.recordIndex === 'number' && Number.isInteger(entry.recordIndex) ? entry.recordIndex : 0;
    const mappedIdx = indexMap.get(origIdx);
    if (mappedIdx === undefined) continue;
    remapped.push({ ...entry, recordIndex: mappedIdx });
  }
  return remapped;
}

export function settledCandidates(
  state: ChatTurnContext['state'],
  excludeParentSetupRequired = false,
): NonNullable<CaptureInput['candidates']> {
  return Object.values(state.saves ?? {})
    .filter(
      save =>
        save.outcome &&
        (!excludeParentSetupRequired ||
          (save.outcome.result as { status?: string } | undefined)?.status !== 'parent_setup_required'),
    )
    .flatMap(save => save.input.candidates ?? []);
}

export function alreadySettledResult(state: ChatTurnContext['state'], message: string) {
  return {
    result: {
      status: 'already_settled',
      message,
      records: Object.values(state.saves ?? {})
        .flatMap(save => (save.outcome?.result as { records?: unknown[] } | undefined)?.records ?? [])
        .slice(0, 100),
    },
  };
}

export function filterSettledSaveRecords(params: {
  state: ChatTurnContext['state'];
  directoryList: readonly DirectoryModule[];
  collection: DirectoryModule | undefined;
  moduleUri: string;
  pathName: string;
  records: Record<string, unknown>[];
  rawUncertainFields: unknown;
  parentContextId: string | undefined;
  parentInput: ParentSaveInput | undefined;
}) {
  const { state, directoryList, collection, moduleUri, pathName, rawUncertainFields } = params;
  let effectiveParentContextId = params.parentContextId;
  let parentInput = params.parentInput;
  let survivingEntries = params.records.map((data, originalIndex) => ({ data, originalIndex }));
  const childIdentityFields = collection?.capture.identityFields?.[pathName];

  if (!parentInput) {
    const settled = settledCandidates(state, true).filter(
      candidate =>
        candidate.operation !== 'delete' &&
        candidate.module === moduleUri &&
        candidate.path === pathName &&
        (candidate.parentContextId ?? undefined) === (effectiveParentContextId ?? undefined),
    );
    if (settled.length) {
      survivingEntries = survivingEntries.filter(
        entry => !settled.some(candidate => matchesSettledRecordData(entry.data, candidate.data, childIdentityFields)),
      );
      if (!survivingEntries.length) {
        return {
          settled: true as const,
          response: alreadySettledResult(
            state,
            'These records were already settled earlier in this turn (saved, already present, or declined by the user). Do not save them again; tell the user the outcome.',
          ),
        };
      }
    }
  } else {
    const currentParent = parentInput;
    const parentCollection = directoryList.find(entry => entry.bundle.definition.module === currentParent.module);
    const parentIdentityFields = parentCollection?.capture.identityFields?.[currentParent.path];
    const settledParentChildren: NonNullable<CaptureInput['candidates']> = [];
    let committedParentCtxId: string | undefined;
    for (const save of Object.values(state.saves ?? {})) {
      if (
        !save.outcome ||
        (save.outcome.result as { status?: string } | undefined)?.status === 'parent_setup_required'
      ) {
        continue;
      }
      const cands = save.input.candidates ?? [];
      const outcomeRecords =
        isRecord(save.outcome.result) && Array.isArray(save.outcome.result.records)
          ? (save.outcome.result.records as Array<Record<string, unknown>>)
          : [];
      for (const pCand of cands) {
        if (
          pCand.operation === 'delete' ||
          pCand.module !== currentParent.module ||
          pCand.path !== currentParent.path ||
          (pCand.parentContextId ?? undefined) !== (currentParent.parentContextId ?? undefined)
        ) {
          continue;
        }
        if (!matchesSettledRecordData(currentParent.data, pCand.data, parentIdentityFields)) continue;
        const matchedOutcome = outcomeRecords.find(
          rec =>
            rec.module === pCand.module &&
            rec.path === pCand.path &&
            (rec.status === 'saved' || rec.status === 'duplicate') &&
            typeof (rec.contextId ?? rec.recordId) === 'string',
        );
        const resolvedCtxId = matchedOutcome ? String(matchedOutcome.contextId ?? matchedOutcome.recordId) : undefined;
        if (resolvedCtxId && !committedParentCtxId) committedParentCtxId = resolvedCtxId;
        for (const c of cands) {
          if (
            c.operation !== 'delete' &&
            c.module === moduleUri &&
            c.path === pathName &&
            ((pCand.key && c.parentKey === pCand.key) || (resolvedCtxId && c.parentContextId === resolvedCtxId))
          ) {
            settledParentChildren.push(c);
          }
        }
      }
    }
    if (committedParentCtxId) {
      for (const c of settledCandidates(state, true)) {
        if (
          c.operation !== 'delete' &&
          c.module === moduleUri &&
          c.path === pathName &&
          c.parentContextId === committedParentCtxId
        ) {
          settledParentChildren.push(c);
        }
      }
    }
    if (settledParentChildren.length) {
      survivingEntries = survivingEntries.filter(
        entry =>
          !settledParentChildren.some(candidate =>
            matchesSettledRecordData(entry.data, candidate.data, childIdentityFields),
          ),
      );
      if (!survivingEntries.length) {
        return {
          settled: true as const,
          response: alreadySettledResult(
            state,
            'These records were already settled earlier in this turn (saved, already present, or declined by the user). Do not save them again; tell the user the outcome.',
          ),
        };
      }
    }
    if (committedParentCtxId) {
      effectiveParentContextId = committedParentCtxId;
      parentInput = undefined;
    }
  }

  return {
    settled: false as const,
    records: survivingEntries.map(entry => entry.data),
    remappedUncertainFields: remapUncertainFieldsAfterFilter(
      rawUncertainFields,
      survivingEntries.map(entry => entry.originalIndex),
    ),
    effectiveParentContextId,
    parentInput,
  };
}
