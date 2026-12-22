import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, validRecordParent } from '@briand/shared/record-schema';
import type { CaptureCandidate } from '@briand/shared/workspace-protocol';
import type { JobExecutionContext } from '../background-job-runner.js';
import { WATCHLIST_MODULE, WATCHLIST_STOCK_PATH } from '../record-requests.js';
import { buildCandidates } from './extract.js';
import { parentLabelOf, resolveParentChain, type ParentChainCache } from './links.js';
import type { CaptureCheckpoint, CaptureHost, CaptureInput } from './types.js';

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

function normalizeTickerWatchlistCandidate(candidate: CaptureCandidate): void {
  // A ticker filed as a watchlist of its own is a stock on the watchlist.
  const name = typeof candidate.data.name === 'string' ? candidate.data.name.trim() : '';
  if (
    candidate.module === WATCHLIST_MODULE &&
    candidate.path === 'watchlist' &&
    Object.keys(candidate.data).length === 1 &&
    /^\$?[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,4})?$/.test(name)
  ) {
    candidate.path = WATCHLIST_STOCK_PATH;
    candidate.data = { symbol: name.replace(/^\$/, ''), state: 'watching' };
    candidate.defaultedFields = ['state'];
  }
}

type PlacementDecision =
  | { kind: 'attach-existing'; contextId: string }
  | { kind: 'attach-batch'; candidateId: string }
  | { kind: 'needs-placement' }
  | { kind: 'await-watchlist-root' }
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
  if (
    !truncated &&
    existingPool.length === 0 &&
    batchPool.length === 0 &&
    clean.module === WATCHLIST_MODULE &&
    clean.path === WATCHLIST_STOCK_PATH
  ) {
    return { kind: 'await-watchlist-root' };
  }
  return interactive ? { kind: 'needs-placement' } : { kind: 'drop' };
}

export function createSyntheticWatchlistRoot(input: CaptureInput): CaptureCandidate {
  const [root] = buildCandidates(input, [
    {
      module: WATCHLIST_MODULE,
      path: 'watchlist',
      data: { name: 'My watchlist' },
      excerpt: input.text,
      confidence: 1,
    },
  ]);
  return root;
}

/**
 * Resolves parent records for nested paths across both same-module and composed cross-module
 * parents using `appPathParent`. Never infers a parent relationship from batch membership or
 * shared request text (even in an empty wallet), and never infers a unique parent from a
 * truncated traversal. Automatic capture abstains on missing access, zero, or ambiguous parents.
 */
export async function placeNested(
  host: CaptureHost,
  owner: string,
  input: CaptureInput,
  checkpoint: CaptureCheckpoint,
  directory: DirectoryModule[],
  context: JobExecutionContext,
  interactive = false,
): Promise<void> {
  const access = await host.options.data(owner, { operation: 'status' }, context);
  const chainCache: ParentChainCache = new Map();
  for (const candidate of checkpoint.candidates) {
    normalizeTickerWatchlistCandidate(candidate);
  }
  const kept: CaptureCandidate[] = [];
  const awaitingRoot: CaptureCandidate[] = [];
  const fullRequestText = input.text.trim();
  for (const candidate of checkpoint.candidates) {
    const { needsPlacement: _prevNeedsPlacement, ...clean } = candidate;
    const item = directory.find(entry => entry.bundle.definition.module === clean.module);
    const resolvedParent =
      clean.parentContextId || clean.parentCandidateId || !item ? undefined : appPathParent(item.bundle, clean.path);
    if (
      !resolvedParent ||
      (clean.module === WATCHLIST_MODULE && clean.path === WATCHLIST_STOCK_PATH && checkpoint.watchlistRootCandidateId)
    ) {
      kept.push(clean);
      continue;
    }
    if (
      kept
        .concat(awaitingRoot)
        .some(
          other =>
            other.module === clean.module &&
            other.path === clean.path &&
            canonicalJson(other.data) === canonicalJson(clean.data),
        )
    )
      continue;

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
      if (interactive) kept.push({ ...clean, needsPlacement: true });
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
    if (decision.kind === 'attach-existing') kept.push({ ...clean, parentContextId: decision.contextId });
    else if (decision.kind === 'attach-batch') kept.push({ ...clean, parentCandidateId: decision.candidateId });
    else if (decision.kind === 'await-watchlist-root') awaitingRoot.push(clean);
    else if (decision.kind === 'needs-placement') kept.push({ ...clean, needsPlacement: true });
  }
  if (
    awaitingRoot.length &&
    (await host.policies(owner, context)).find(policy => policy.module === WATCHLIST_MODULE)?.mode !== 'disabled'
  ) {
    const existingRoot = kept.find(item => item.module === WATCHLIST_MODULE && item.path === 'watchlist');
    let rootId = existingRoot?.id ?? checkpoint.watchlistRootCandidateId;
    if (!rootId) {
      const root = createSyntheticWatchlistRoot(input);
      checkpoint.watchlistRootCandidateId = root.id;
      rootId = root.id;
      kept.unshift(root);
    }
    for (const child of awaitingRoot) kept.push({ ...child, parentCandidateId: rootId });
  }
  checkpoint.candidates = kept;
}
