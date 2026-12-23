import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, validRecordParent } from '@briand/shared/record-schema';
import type { CaptureCandidate } from '@briand/shared/workspace-protocol';
import type { JobExecutionContext } from '../background-job-runner.js';
import { parentLabelOf, resolveParentChain, type ParentChainCache } from './links.js';
import type { CaptureService } from './service.js';
import type { CaptureCheckpoint, CaptureInput } from './types.js';

function wordMatches(label: string, haystack: string): boolean {
  if (label.length < 2 || !haystack) return false;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(haystack);
}

function dataStringsOf(data: Record<string, unknown>): string {
  const parts: string[] = [];
  const collect = (value: unknown, depth: number) => {
    if (depth > 3 || value === null || value === undefined) return;
    if (typeof value === 'string' && value.trim()) parts.push(value.trim());
    else if (Array.isArray(value)) for (const item of value) collect(item, depth + 1);
    else if (isRecord(value)) for (const item of Object.values(value)) collect(item, depth + 1);
  };
  collect(data, 0);
  return parts.join(' ');
}

type PlacementDecision =
  | { kind: 'attach-existing'; contextId: string }
  | { kind: 'attach-batch'; candidateId: string }
  | { kind: 'needs-placement' }
  | { kind: 'drop' };

function matchParentPool(
  clean: CaptureCandidate,
  resolvedParent: { module: string; path: string },
  parentRows: Array<{ record: BackgroundDataRecord; trail: string[] }>,
  truncated: boolean,
  allCandidates: CaptureCandidate[],
  fullRequestText: string,
  interactive: boolean,
): PlacementDecision {
  const existingPool = parentRows
    .filter(entry => validRecordParent(clean.path, entry.record.contextId))
    .map(entry => ({
      kind: 'existing' as const,
      contextId: entry.record.contextId!,
      labels: [...new Set([parentLabelOf(entry.record.data), ...entry.trail].filter(label => label.length >= 2))],
    }));
  const batchPool = allCandidates
    .filter(
      other => other.id !== clean.id && other.module === resolvedParent.module && other.path === resolvedParent.path,
    )
    .map(other => ({
      kind: 'batch' as const,
      candidateId: other.id,
      excerpt: other.evidence.excerpt?.trim() ?? '',
      labels: [parentLabelOf(other.data)].filter(label => label.length >= 2),
    }));
  type PoolEntry = (typeof existingPool)[number] | (typeof batchPool)[number];
  const combinedPool: PoolEntry[] = [...existingPool, ...batchPool];
  const matchPool = (haystack: string, pool: PoolEntry[] = combinedPool): PoolEntry[] =>
    haystack ? pool.filter(entry => entry.labels.some(label => wordMatches(label, haystack))) : [];
  const toAttach = (entry: PoolEntry): PlacementDecision =>
    entry.kind === 'existing'
      ? { kind: 'attach-existing', contextId: entry.contextId }
      : { kind: 'attach-batch', candidateId: entry.candidateId };

  const dataMatches = matchPool(dataStringsOf(clean.data));
  if (dataMatches.length === 1 && !truncated) return toAttach(dataMatches[0]);
  if (dataMatches.length >= 1) return interactive ? { kind: 'needs-placement' } : { kind: 'drop' };

  // Shared excerpt or whole-request text NEVER establishes a parent-child link to an unlinked
  // batch parent (even in an empty wallet!). Only distinct child-specific excerpts can match a batch parent.
  const excerptText = clean.evidence.excerpt?.trim() ?? '';
  const isSharedBatchExcerpt = (entry: PoolEntry) =>
    entry.kind === 'batch' && (!excerptText || entry.excerpt === excerptText || excerptText === fullRequestText);
  const excerptMatches = matchPool(excerptText);
  if (excerptMatches.length === 1 && !isSharedBatchExcerpt(excerptMatches[0]) && !truncated) {
    return toAttach(excerptMatches[0]);
  }
  if (excerptMatches.length >= 1) return interactive ? { kind: 'needs-placement' } : { kind: 'drop' };

  if (fullRequestText && fullRequestText !== excerptText) {
    const textMatches = matchPool(fullRequestText);
    if (textMatches.length === 1 && textMatches[0].kind === 'existing' && !truncated) {
      return toAttach(textMatches[0]);
    }
    if (textMatches.length >= 1) return interactive ? { kind: 'needs-placement' } : { kind: 'drop' };
  }

  // No child-specific match: only auto-attach when traversal was complete, there is a single
  // existing parent, and there is no competing batch parent.
  if (!truncated && existingPool.length === 1 && batchPool.length === 0) return toAttach(existingPool[0]);
  return interactive ? { kind: 'needs-placement' } : { kind: 'drop' };
}

/**
 * Resolves parent records for nested paths across both same-module and composed cross-module
 * parents using `appPathParent`. Never infers a parent relationship from batch membership or
 * shared request text (even in an empty wallet), and never infers a unique parent from a
 * truncated traversal. Automatic capture abstains on missing access, zero, or ambiguous parents.
 */
export async function placeNested(
  host: CaptureService,
  owner: string,
  input: CaptureInput,
  checkpoint: CaptureCheckpoint,
  directory: DirectoryModule[],
  context: JobExecutionContext,
  interactive = false,
): Promise<void> {
  const access = await host.options.data(owner, { operation: 'status' }, context);
  const chainCache: ParentChainCache = new Map();
  const kept: CaptureCandidate[] = [];
  const fullRequestText = input.text.trim();
  for (const candidate of checkpoint.candidates) {
    const { needsPlacement: _prevNeedsPlacement, ...clean } = candidate;
    const item = directory.find(entry => entry.bundle.definition.module === clean.module);
    const resolvedParent =
      clean.parentContextId || clean.parentCandidateId || !item ? undefined : appPathParent(item.bundle, clean.path);
    if (!resolvedParent) {
      kept.push(clean);
      continue;
    }

    const pushIfNotDuplicateForParent = (placed: CaptureCandidate) => {
      const duplicate = kept.some(other => {
        if (
          other.module !== placed.module ||
          other.path !== placed.path ||
          canonicalJson(other.data) !== canonicalJson(placed.data)
        ) {
          return false;
        }
        if (placed.parentContextId || other.parentContextId) {
          return other.parentContextId === placed.parentContextId;
        }
        if (placed.parentCandidateId || other.parentCandidateId) {
          return other.parentCandidateId === placed.parentCandidateId;
        }
        // Both unplaced: only collapse if they also come from the exact same excerpt so two
        // distinct items targeting different parents aren't dropped before parent selection.
        return Boolean(
          other.needsPlacement && placed.needsPlacement && other.evidence.excerpt === placed.evidence.excerpt,
        );
      });
      if (!duplicate) kept.push(placed);
    };

    const resolvedChain = await resolveParentChain(
      host,
      owner,
      item!.bundle,
      clean.path,
      directory,
      access.modules,
      context,
      chainCache,
    );
    if (resolvedChain.rows === undefined) {
      // Parent access (worker or connector) is missing: interactive requests (chat/MCP) wait
      // for combined parent+child access; passive extraction abstains cleanly.
      if (interactive) pushIfNotDuplicateForParent({ ...clean, needsPlacement: true });
      continue;
    }

    const decision = matchParentPool(
      clean,
      resolvedParent,
      resolvedChain.rows,
      resolvedChain.truncated,
      checkpoint.candidates,
      fullRequestText,
      interactive,
    );
    if (decision.kind === 'attach-existing')
      pushIfNotDuplicateForParent({ ...clean, parentContextId: decision.contextId });
    else if (decision.kind === 'attach-batch')
      pushIfNotDuplicateForParent({ ...clean, parentCandidateId: decision.candidateId });
    else if (decision.kind === 'needs-placement') pushIfNotDuplicateForParent({ ...clean, needsPlacement: true });
  }
  checkpoint.candidates = kept;
}
