import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckSquare,
  Database,
  ExternalLink,
  LoaderCircle,
  Lock,
  MapPin,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { findModule, hasSensitiveFields, moduleTitle } from '@briand/shared/module-directory';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord, protocolPaths } from '@briand/shared/record-schema';
import type { CaptureReceipt } from '@briand/shared/workspace-protocol';
import type { SavedReceiptSummary } from '../api';
import {
  deriveReceiptAppIdeas,
  EVENTS_MODULE_URI,
  LEGACY_TASKS_MODULE_URI,
  TASKS_MODULE_URI,
  type ReceiptAppIdea,
} from '../app-ideas';
import { browserBackground } from '../background-client';
import { findDirectoryBundle } from '../browser-protocols';
import { browserData } from '../enbox-client';
import { JobAccessPrompt, waitsForWallet } from '../inbox/JobAccessCard';
import { withApprovalReason } from '../wallet-approval';
import {
  refreshSharedReceipts,
  trackUndoJob,
  useSharedApps,
  useSharedReceipts,
  useTrackedUndo,
} from '../workspace-stores';
import { errorText } from '../shared/ui';
import './chat-workspace.css';

const RECEIPT_SUMMARY_CAP = 50;
const MAX_PREVIEW_ROWS = 3;

function collectionLabel(uri: string): string {
  const bundle = findDirectoryBundle(uri);
  return (bundle ? moduleTitle(bundle) : undefined) ?? uri.split('/').slice(-2, -1)[0] ?? 'Collection';
}

function formatLocalDateTime(raw: unknown, dateOnly = false): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (!match) return undefined;
    const dt = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function cleanText(raw: unknown, maxLen = 88): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

interface PreviewRow {
  operationId: string;
  kind: 'event' | 'task' | 'sensitive' | 'deleted' | 'generic';
  title: string;
  when?: string;
  venue?: string;
  meta?: string;
  undone: boolean;
}

function buildAtSaveRow(
  summary: SavedReceiptSummary,
  receipt: CaptureReceipt | undefined,
  undone: boolean,
): PreviewRow {
  const label = collectionLabel(summary.module);
  if (summary.status === 'deleted' || receipt?.operation === 'delete' || receipt?.after === null) {
    return {
      operationId: summary.operationId,
      kind: 'deleted',
      title: `Removed item from ${label}`,
      undone,
    };
  }
  // Strict allowlist: ONLY recognized catalog modules + declared paths may format record fields.
  // Unknown/custom collections, mismatched receipts, or unrecognized paths stay label-only.
  const mod = findModule(summary.module);
  if (!mod) {
    return {
      operationId: summary.operationId,
      kind: 'generic',
      title: `Saved item in ${label}`,
      undone,
    };
  }
  if (mod.capture.sensitive) {
    return {
      operationId: summary.operationId,
      kind: 'sensitive',
      title: `Sensitive ${label.toLowerCase()} record`,
      meta: 'Details hidden in chat',
      undone,
    };
  }
  if (
    !receipt ||
    !isRecord(receipt.after) ||
    receipt.module !== summary.module ||
    (summary.path && receipt.path !== summary.path)
  ) {
    return {
      operationId: summary.operationId,
      kind: 'generic',
      title: `Saved item in ${label}`,
      undone,
    };
  }
  const targetPath = summary.path ?? receipt.path;
  const recognizedPath = Boolean(targetPath && protocolPaths(mod.bundle).some(p => p.path === targetPath));
  if (!recognizedPath) {
    return {
      operationId: summary.operationId,
      kind: 'generic',
      title: `Saved item in ${label}`,
      undone,
    };
  }
  if (hasSensitiveFields(receipt.after, mod.capture)) {
    return {
      operationId: summary.operationId,
      kind: 'sensitive',
      title: `Sensitive ${label.toLowerCase()} record`,
      meta: 'Details hidden in chat',
      undone,
    };
  }

  const after = receipt.after;
  if (summary.module === EVENTS_MODULE_URI && targetPath === 'event') {
    const title = cleanText(after.title) ?? 'Untitled event';
    const when = formatLocalDateTime(after.startsAt, false) ?? formatLocalDateTime(after.startsOn, true);
    const venue = cleanText(after.location, 72);
    return {
      operationId: summary.operationId,
      kind: 'event',
      title,
      ...(when ? { when } : {}),
      ...(venue ? { venue } : {}),
      undone,
    };
  }

  if ((summary.module === TASKS_MODULE_URI || summary.module === LEGACY_TASKS_MODULE_URI) && targetPath === 'task') {
    const title = cleanText(after.title) ?? 'Untitled task';
    const when = formatLocalDateTime(after.dueAt, false) ?? formatLocalDateTime(after.dueOn, true);
    return {
      operationId: summary.operationId,
      kind: 'task',
      title,
      ...(when ? { when: `Due ${when}` } : {}),
      undone,
    };
  }

  const title =
    cleanText(after.title) ??
    cleanText(after.name) ??
    cleanText(after.symbol, 24) ??
    cleanText(after.headline) ??
    cleanText(after.label) ??
    `Saved item in ${label}`;
  const secondary =
    cleanText(after.location, 56) ??
    cleanText(after.category, 40) ??
    cleanText(after.status, 32) ??
    cleanText(after.state, 32);
  return {
    operationId: summary.operationId,
    kind: 'generic',
    title,
    ...(secondary && secondary.toLowerCase() !== title.toLowerCase() ? { meta: secondary } : {}),
    undone,
  };
}

export interface InlineSaveReceiptProps {
  ownerDid: string;
  savedModules?: readonly string[];
  savedReceipts?: readonly SavedReceiptSummary[];
  jobs?: readonly BackgroundJob[];
  isLatestSave?: boolean;
  hasLinkedAppJob?: boolean;
  onOpenModule(moduleUri: string): void;
  onSelectAppIdea?(idea: ReceiptAppIdea): void;
  onOpenExistingApp?(app: PersonalApp): void;
  onReloadJobs?(): void;
}

/**
 * Post-save receipt strip rendered under an assistant reply.
 * Joins authoritative message summaries against one shared owner-scoped receipt read,
 * renders up to 3 readable at-save rows for recognized catalog modules, executes truthful
 * tracked Undo/Restore (preserving partial admissions, waits, and evicted terminal states),
 * and surfaces up to 2 concise editable app ideas for the latest eligible save.
 */
export function InlineSaveReceipt({
  ownerDid,
  savedModules,
  savedReceipts,
  jobs = [],
  isLatestSave = false,
  hasLinkedAppJob = false,
  onOpenModule,
  onSelectAppIdea,
  onOpenExistingApp,
  onReloadJobs,
}: InlineSaveReceiptProps) {
  const [submittingUndo, setSubmittingUndo] = useState(false);
  const [undoSubmitError, setUndoSubmitError] = useState('');

  // Deduplicate authoritative message summaries by operationId (up to cap 50).
  const summaries = useMemo(() => {
    const out: SavedReceiptSummary[] = [];
    const seen = new Set<string>();
    for (const item of savedReceipts ?? []) {
      if (!item || typeof item.operationId !== 'string' || !item.operationId || typeof item.module !== 'string')
        continue;
      if (seen.has(item.operationId)) continue;
      seen.add(item.operationId);
      out.push(item);
      if (out.length >= RECEIPT_SUMMARY_CAP) break;
    }
    return out;
  }, [savedReceipts]);

  const modules = useMemo(
    () => [
      ...new Set([
        ...summaries.map(item => item.module),
        ...(savedModules ?? []).filter((uri): uri is string => typeof uri === 'string'),
      ]),
    ],
    [summaries, savedModules],
  );

  const hasSummaries = summaries.length > 0;
  const { receipts: allReceipts } = useSharedReceipts(ownerDid, hasSummaries);
  const trackedUndo = useTrackedUndo(ownerDid, jobs);

  const receiptByOpId = useMemo(() => {
    const map = new Map<string, CaptureReceipt>();
    for (const r of allReceipts) {
      if (r && typeof r.operationId === 'string') map.set(r.operationId, r);
    }
    return map;
  }, [allReceipts]);

  const undoJobByOpId = useMemo(() => {
    const byId = new Map(jobs.map(job => [job.id, job]));
    const map = new Map<string, BackgroundJob>();
    for (const [opId, tracked] of trackedUndo.entries()) {
      const found = byId.get(tracked.jobId) ?? tracked.job;
      if (found) map.set(opId, found);
    }
    return map;
  }, [jobs, trackedUndo]);

  const matchedSummaries = useMemo(
    () =>
      summaries.map(summary => {
        const candidate = receiptByOpId.get(summary.operationId);
        const verifiedReceipt =
          candidate && candidate.module === summary.module && (!summary.path || candidate.path === summary.path)
            ? candidate
            : undefined;
        const undoJob = undoJobByOpId.get(summary.operationId);
        const tracked = trackedUndo.get(summary.operationId);
        const isUndone = Boolean(verifiedReceipt?.undoneAt) || undoJob?.status === 'succeeded';
        const waitingJob =
          !isUndone &&
          undoJob &&
          (undoJob.status === 'waiting_permission' ||
            undoJob.status === 'waiting_review' ||
            undoJob.status === 'waiting_configuration')
            ? undoJob
            : undefined;
        const undoCancelled = !isUndone && undoJob?.status === 'cancelled';
        const undoFailure =
          !isUndone && undoJob?.status === 'failed' ? undoJob.error?.message || 'Could not undo this item.' : undefined;
        const isUndoing =
          !isUndone &&
          !waitingJob &&
          !undoCancelled &&
          !undoFailure &&
          Boolean((undoJob && (undoJob.status === 'queued' || undoJob.status === 'running')) || (tracked && !undoJob));
        return {
          summary,
          receipt: verifiedReceipt,
          tracked,
          undoJob,
          waitingJob,
          undoCancelled,
          isUndone,
          isUndoing,
          undoFailure,
        };
      }),
    [summaries, receiptByOpId, undoJobByOpId, trackedUndo],
  );

  const undoable = matchedSummaries.filter(
    item => item.summary.status === 'saved' || item.summary.status === 'deleted',
  );
  const unresolvedUndoable = undoable.filter(item => !item.isUndone);
  const waitingUndoJobs = unresolvedUndoable
    .map(item => item.waitingJob)
    .filter((job): job is BackgroundJob => Boolean(job));
  const uniqueWaitingJobs = useMemo(() => {
    const seen = new Set<string>();
    return waitingUndoJobs.filter(job => {
      if (seen.has(job.id)) return false;
      seen.add(job.id);
      return true;
    });
  }, [waitingUndoJobs]);
  const cancelledUndos = unresolvedUndoable.filter(item => item.undoCancelled);
  const undoFailures = unresolvedUndoable.filter(item => item.undoFailure);
  const retryableTargets = unresolvedUndoable.filter(item => !item.isUndoing && !item.waitingJob);
  const anyUndoing = submittingUndo || unresolvedUndoable.some(item => item.isUndoing);
  const undoneCount = undoable.filter(item => item.isUndone).length;
  const allUndone = undoable.length > 0 && unresolvedUndoable.length === 0;

  const savedItems = matchedSummaries.filter(item => item.summary.status === 'saved');
  const deletedItems = matchedSummaries.filter(item => item.summary.status === 'deleted');
  const duplicateItems = matchedSummaries.filter(item => item.summary.status === 'duplicate');
  const allDeleted = deletedItems.length > 0 && savedItems.length === 0;
  const isAtCap = summaries.length >= RECEIPT_SUMMARY_CAP;

  // Determine whether this save is eligible for automatic app suggestions.
  const eligibleForIdeas =
    isLatestSave &&
    !hasLinkedAppJob &&
    hasSummaries &&
    savedItems.some(item => !item.isUndone) &&
    Boolean(onSelectAppIdea);

  const { apps, suggestions, dismissedIds } = useSharedApps(ownerDid, eligibleForIdeas);
  const ideaBundle = useMemo(() => {
    if (!eligibleForIdeas) return { ideas: [] as ReceiptAppIdea[], existingApp: undefined };
    const savedActiveModules = [...new Set(savedItems.filter(item => !item.isUndone).map(item => item.summary.module))];
    return deriveReceiptAppIdeas({
      modules: savedActiveModules,
      apps,
      suggestions,
      dismissedIds,
    });
  }, [eligibleForIdeas, savedItems, apps, suggestions, dismissedIds]);

  if (!modules.length) return null;

  // Legacy single-line fallback for historical messages that only carry savedModules.
  if (!hasSummaries) {
    return (
      <div className="inline-save-receipt is-legacy" role="status">
        <span className="inline-save-receipt-label">
          <Check size={13} aria-hidden="true" />
          <span>Saved to</span>
        </span>
        <span className="inline-save-receipt-pills">
          {modules.map(uri => (
            <button key={uri} type="button" className="inline-save-pill" onClick={() => onOpenModule(uri)}>
              <Database size={12} aria-hidden="true" />
              <span>{collectionLabel(uri)}</span>
            </button>
          ))}
        </span>
        <button type="button" className="text-button inline-save-view" onClick={() => onOpenModule(modules[0]!)}>
          View saved records
        </button>
      </div>
    );
  }

  const formatCount = (count: number) => (isAtCap ? `${count}+` : String(count));

  const summaryHeading = (() => {
    if (allUndone) {
      return allDeleted
        ? `Restored ${formatCount(deletedItems.length)} ${deletedItems.length === 1 ? 'item' : 'items'} in`
        : `Undone (${formatCount(undoneCount)}) in`;
    }
    const parts: string[] = [];
    if (savedItems.length > 0) {
      const activeSaved = savedItems.filter(item => !item.isUndone).length;
      const shown = activeSaved > 0 ? activeSaved : savedItems.length;
      parts.push(`Saved ${formatCount(shown)} ${shown === 1 ? 'item' : 'items'}`);
    }
    if (deletedItems.length > 0) {
      const activeDeleted = deletedItems.filter(item => !item.isUndone).length;
      const shown = activeDeleted > 0 ? activeDeleted : deletedItems.length;
      parts.push(`Removed ${formatCount(shown)} ${shown === 1 ? 'item' : 'items'}`);
    }
    if (duplicateItems.length > 0) {
      parts.push(
        parts.length > 0
          ? `${duplicateItems.length} already saved`
          : duplicateItems.length === 1
            ? 'Already saved (1 duplicate)'
            : `Already saved (${duplicateItems.length} duplicates)`,
      );
    }
    if (undoneCount > 0 && !allUndone) {
      parts.push(`${undoneCount} undone`);
    }
    return parts.length ? `${parts.join(' · ')} in` : 'Saved to';
  })();

  const previewSource = savedItems.length > 0 ? savedItems : deletedItems.length > 0 ? deletedItems : duplicateItems;
  const previewRows = previewSource
    .slice(0, MAX_PREVIEW_ROWS)
    .map(item => buildAtSaveRow(item.summary, item.receipt, item.isUndone));
  const hiddenRowCount = Math.max(0, previewSource.length - previewRows.length);

  const handleUndo = async () => {
    if (submittingUndo || !retryableTargets.length) return;
    const targets = retryableTargets;

    setSubmittingUndo(true);
    setUndoSubmitError('');
    try {
      if (browserData.getSnapshot().did !== ownerDid) {
        throw new Error('The connected wallet changed.');
      }

      // Ensure we know the authoritative operation (`create` vs `update` vs `delete`) before asking the wallet
      // for permissions — never infer `delete` from a missing delayed receipt for an update!
      let resolvedReceipts = receiptByOpId;
      const missingSavedReceipt = targets.some(
        item => item.summary.status === 'saved' && !item.summary.operation && !item.receipt,
      );
      if (missingSavedReceipt) {
        const fresh = await refreshSharedReceipts(ownerDid);
        if (browserData.getSnapshot().did !== ownerDid) {
          throw new Error('The connected wallet changed.');
        }
        const freshMap = new Map<string, CaptureReceipt>();
        for (const r of fresh) {
          if (r && typeof r.operationId === 'string') freshMap.set(r.operationId, r);
        }
        resolvedReceipts = freshMap;
      }

      const resolvedTargets = targets.map(item => {
        const candidate = resolvedReceipts.get(item.summary.operationId);
        const receipt =
          candidate &&
          candidate.module === item.summary.module &&
          (!item.summary.path || candidate.path === item.summary.path)
            ? candidate
            : item.receipt;
        return { ...item, receipt };
      });

      const unresolvedReceipt = resolvedTargets.find(
        item => item.summary.status === 'saved' && !item.summary.operation && !item.receipt,
      );
      if (unresolvedReceipt) {
        throw new Error('Save details are still loading. Try Undo again in a moment.');
      }

      // Derive exact per-module access from actual receipt/summary operations:
      // reversing a create needs `delete`; reversing an edit or delete needs `write`.
      const accessByModule: Record<string, 'write' | 'delete'> = {};
      for (const item of resolvedTargets) {
        const isDeleteOrEdit =
          item.summary.status === 'deleted' ||
          item.summary.operation === 'delete' ||
          item.summary.operation === 'update' ||
          item.receipt?.operation === 'delete' ||
          item.receipt?.operation === 'update' ||
          isRecord(item.receipt?.before);
        const needed = isDeleteOrEdit ? 'write' : 'delete';
        if (accessByModule[item.summary.module] !== 'delete') {
          accessByModule[item.summary.module] = needed;
        }
      }
      const neededModules = Object.keys(accessByModule);
      if (neededModules.length > 0) {
        const needsDelete = Object.values(accessByModule).includes('delete');
        await withApprovalReason(
          {
            purpose: allDeleted
              ? 'Restore removed records in your Enbox Node.'
              : needsDelete
                ? 'Undo saved records in your Enbox Node.'
                : 'Restore previous versions of edited records.',
          },
          () => browserBackground.authorize(neededModules, true, accessByModule),
        );
      }
      if (browserData.getSnapshot().did !== ownerDid) {
        throw new Error('The connected wallet changed.');
      }

      // Settle each undo admission individually and track every accepted job IMMEDIATELY on response
      // so a sibling failure (e.g. HTTP 503) never causes an admitted undo to be resubmitted.
      let admittedCount = 0;
      const submissionErrors: string[] = [];
      const outcomes = await Promise.allSettled(
        resolvedTargets.map(async item => {
          const isExplicitRetry = Boolean(item.tracked && (item.undoFailure || item.undoCancelled));
          const nextAttempt = isExplicitRetry ? item.tracked!.attempt + 1 : (item.tracked?.attempt ?? 0);
          const idempotencyKey =
            nextAttempt === 0
              ? `undo:${item.summary.operationId}`
              : `undo:${item.summary.operationId}:retry:${nextAttempt}`;
          const job = await browserBackground.submit(
            'capture.undo',
            { operationId: item.summary.operationId },
            idempotencyKey,
          );
          trackUndoJob(ownerDid, item.summary.operationId, job, nextAttempt);
          admittedCount += 1;
          return { operationId: item.summary.operationId, job };
        }),
      );
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          submissionErrors.push(errorText(outcome.reason));
        }
      }
      if (admittedCount > 0) {
        onReloadJobs?.();
        void refreshSharedReceipts(ownerDid);
      }
      if (submissionErrors.length > 0) {
        setUndoSubmitError(
          admittedCount > 0
            ? `Started undo for ${admittedCount} of ${resolvedTargets.length} items · ${submissionErrors[0]}`
            : submissionErrors[0]!,
        );
      }
    } catch (problem) {
      setUndoSubmitError(errorText(problem));
    } finally {
      setSubmittingUndo(false);
    }
  };

  const showRetryLabel =
    undoFailures.length > 0 ||
    cancelledUndos.length > 0 ||
    Boolean(undoSubmitError) ||
    (undoneCount > 0 && retryableTargets.length > 0);

  return (
    <section className={`inline-save-receipt-card${allUndone ? ' is-undone' : ''}`} aria-label="Save receipt">
      <div className="inline-save-receipt-top" role="status">
        <span className="inline-save-receipt-label">
          <Check size={13} aria-hidden="true" />
          <span>{summaryHeading}</span>
        </span>
        <span className="inline-save-receipt-pills">
          {modules.map(uri => (
            <button key={uri} type="button" className="inline-save-pill" onClick={() => onOpenModule(uri)}>
              <Database size={12} aria-hidden="true" />
              <span>{collectionLabel(uri)}</span>
            </button>
          ))}
        </span>
      </div>

      {previewRows.length > 0 && (
        <ul className="inline-save-rows" aria-label="Saved records">
          {previewRows.map(row => (
            <li key={row.operationId} className={`inline-save-row${row.undone ? ' is-undone' : ''}`}>
              <span className="inline-save-row-icon" aria-hidden="true">
                {row.kind === 'event' ? (
                  <Calendar size={13} />
                ) : row.kind === 'task' ? (
                  <CheckSquare size={13} />
                ) : row.kind === 'sensitive' ? (
                  <Lock size={13} />
                ) : (
                  <Database size={13} />
                )}
              </span>
              <span className="inline-save-row-title">{row.title}</span>
              {(row.when || row.venue || row.meta) && (
                <span className="inline-save-row-meta">
                  {row.when && <span>{row.when}</span>}
                  {row.venue && (
                    <span className="inline-save-row-venue">
                      <MapPin size={11} aria-hidden="true" />
                      {row.venue}
                    </span>
                  )}
                  {row.meta && <span>{row.meta}</span>}
                </span>
              )}
              {row.undone && <span className="inline-save-row-tag">Undone</span>}
            </li>
          ))}
          {hiddenRowCount > 0 && (
            <li className="inline-save-row is-more">
              <span>
                +{hiddenRowCount} more{isAtCap ? ' (showing first 50)' : ''}
              </span>
            </li>
          )}
        </ul>
      )}

      {uniqueWaitingJobs.map(waitingJob =>
        waitsForWallet(waitingJob) ? (
          <JobAccessPrompt
            key={waitingJob.id}
            job={waitingJob}
            reason={{
              purpose: allDeleted
                ? 'Restore removed records in your Enbox Node.'
                : 'Undo saved records in your Enbox Node.',
            }}
            onChange={() => {
              onReloadJobs?.();
              void refreshSharedReceipts(ownerDid);
            }}
          />
        ) : (
          <p key={waitingJob.id} className="inline-save-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{waitingJob.error?.message || 'Undo is paused waiting for your attention.'}</span>
          </p>
        ),
      )}

      {(undoSubmitError || undoFailures.length > 0 || cancelledUndos.length > 0) && (
        <p className="inline-save-error" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {undoSubmitError ||
              (undoFailures.length > 0
                ? undoneCount > 0
                  ? `Undid ${undoneCount} of ${undoable.length} items · ${undoFailures.length} could not be undone: ${undoFailures[0]!.undoFailure}`
                  : undoFailures[0]!.undoFailure
                : 'Undo was cancelled. You can retry when ready.')}
          </span>
        </p>
      )}

      <div className="inline-save-actions">
        <button type="button" className="text-button inline-save-view" onClick={() => onOpenModule(modules[0]!)}>
          <Database size={12} aria-hidden="true" /> View saved records
        </button>

        {unresolvedUndoable.length > 0 && (retryableTargets.length > 0 || anyUndoing) && (
          <button
            type="button"
            className="text-button inline-save-undo"
            disabled={submittingUndo || (anyUndoing && retryableTargets.length === 0)}
            onClick={() => void handleUndo()}
          >
            {submittingUndo || (anyUndoing && retryableTargets.length === 0) ? (
              <>
                <LoaderCircle size={12} className="spin" aria-hidden="true" /> {allDeleted ? 'Restoring…' : 'Undoing…'}
              </>
            ) : (
              <>
                <RotateCcw size={12} aria-hidden="true" />{' '}
                {showRetryLabel ? 'Retry remaining undo' : allDeleted ? 'Restore' : 'Undo'}
              </>
            )}
          </button>
        )}

        {ideaBundle.existingApp &&
          onOpenExistingApp &&
          (ideaBundle.existingApp.publishedUrl?.startsWith('https://') ? (
            <a
              className="text-button inline-save-app-open"
              href={ideaBundle.existingApp.publishedUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={12} aria-hidden="true" /> Open {ideaBundle.existingApp.name}
            </a>
          ) : (
            <button
              type="button"
              className="text-button inline-save-app-open"
              onClick={() => onOpenExistingApp(ideaBundle.existingApp!)}
            >
              <Sparkles size={12} aria-hidden="true" /> Open {ideaBundle.existingApp.name}
            </button>
          ))}
      </div>

      {ideaBundle.ideas.length > 0 && onSelectAppIdea && (
        <div className="inline-save-ideas" aria-label="Suggested personal apps">
          <span className="inline-save-ideas-label">Turn into an app:</span>
          <div className="inline-save-idea-chips">
            {ideaBundle.ideas.map(idea => (
              <button
                key={idea.id}
                type="button"
                className="inline-save-idea-chip"
                title={idea.description}
                onClick={() => onSelectAppIdea(idea)}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span>{idea.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
