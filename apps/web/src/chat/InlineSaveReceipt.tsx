import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckSquare,
  Library,
  ExternalLink,
  LoaderCircle,
  Lock,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { findModule, hasSensitiveFields, moduleTitle } from '@briand/shared/module-directory';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { recordFacts, recordTitle } from '@briand/shared/record-display';
import { isRecord, protocolPaths } from '@briand/shared/record-schema';
import type { CaptureReceipt } from '@briand/shared/workspace-protocol';
import type { SavedReceiptSummary } from '../api';
import { deriveReceiptAppIdeas, EVENTS_MODULE_URI, TASKS_MODULE_URI, type ReceiptAppIdea } from '../app-ideas';
import { findDirectoryBundle } from '../browser-protocols';
import { JobAccessPrompt, waitsForWallet } from '../inbox/JobAccessCard';
import {
  deriveUndoStatus,
  refreshSharedReceipts,
  submitTrackedUndo,
  useSharedApps,
  useSharedReceipts,
  useUndoJobs,
} from '../workspace-stores';
import { errorText } from '../shared/ui';
import './chat-workspace.css';

const RECEIPT_SUMMARY_CAP = 50;
const MAX_PREVIEW_ROWS = 3;

const collectionLabel = (uri: string) => {
  const bundle = findDirectoryBundle(uri);
  return (bundle ? moduleTitle(bundle) : undefined) ?? uri.split('/').slice(-2, -1)[0] ?? 'Collection';
};

interface PreviewRow {
  operationId: string;
  kind: 'event' | 'task' | 'sensitive' | 'deleted' | 'generic';
  title: string;
  facts?: readonly string[];
  undone: boolean;
}

function buildAtSaveRow(
  summary: SavedReceiptSummary,
  receipt: CaptureReceipt | undefined,
  undone: boolean,
): PreviewRow {
  const label = collectionLabel(summary.module);
  if (summary.status === 'deleted' || receipt?.operation === 'delete' || receipt?.after === null) {
    return { operationId: summary.operationId, kind: 'deleted', title: `Removed item from ${label}`, undone };
  }
  // Strict allowlist: ONLY recognized catalog modules + declared paths may format record fields.
  const mod = findModule(summary.module);
  if (!mod) return { operationId: summary.operationId, kind: 'generic', title: `Saved item in ${label}`, undone };
  if (mod.capture.sensitive) {
    return {
      operationId: summary.operationId,
      kind: 'sensitive',
      title: `Sensitive ${label.toLowerCase()} record`,
      facts: ['Details hidden in chat'],
      undone,
    };
  }
  const targetPath = summary.path ?? receipt?.path;
  const pathDesc = targetPath ? protocolPaths(mod.bundle).find(p => p.path === targetPath) : undefined;
  if (
    !receipt ||
    !pathDesc ||
    !isRecord(receipt.after) ||
    receipt.module !== summary.module ||
    (summary.path && receipt.path !== summary.path)
  ) {
    return { operationId: summary.operationId, kind: 'generic', title: `Saved item in ${label}`, undone };
  }
  if (hasSensitiveFields(receipt.after, mod.capture)) {
    return {
      operationId: summary.operationId,
      kind: 'sensitive',
      title: `Sensitive ${label.toLowerCase()} record`,
      facts: ['Details hidden in chat'],
      undone,
    };
  }
  const kind: PreviewRow['kind'] =
    summary.module === EVENTS_MODULE_URI ? 'event' : summary.module === TASKS_MODULE_URI ? 'task' : 'generic';
  const title = recordTitle(receipt.after) ?? `Saved item in ${label}`;
  const facts = recordFacts(receipt.after, pathDesc.schema, { summary: true, limit: 3 }).map(f => {
    if (f.key === 'servings') return `Serves ${f.value}`;
    if (f.key === 'prepMinutes') return `${f.value} min prep`;
    if (f.key === 'cookMinutes') return `${f.value} min cooking`;
    return f.value;
  });
  return { operationId: summary.operationId, kind, title, ...(facts.length ? { facts } : {}), undone };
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
  const undoJobs = useUndoJobs(ownerDid, jobs);

  const receiptByOpId = useMemo(() => {
    const map = new Map<string, CaptureReceipt>();
    for (const r of allReceipts) {
      if (r && typeof r.operationId === 'string') map.set(r.operationId, r);
    }
    return map;
  }, [allReceipts]);

  const matchedSummaries = useMemo(
    () =>
      summaries.map(summary => {
        const candidate = receiptByOpId.get(summary.operationId);
        const verifiedReceipt =
          candidate && candidate.module === summary.module && (!summary.path || candidate.path === summary.path)
            ? candidate
            : undefined;
        const undo = deriveUndoStatus(Boolean(verifiedReceipt?.undoneAt), undoJobs.get(summary.operationId));
        return {
          summary,
          receipt: verifiedReceipt,
          undoJob: undo.job,
          waitingJob: undo.waitingJob,
          undoCancelled: undo.cancelled,
          isUndone: undo.done,
          isUndoing: undo.running,
          undoFailure: undo.failure,
        };
      }),
    [summaries, receiptByOpId, undoJobs],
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

  const { apps } = useSharedApps(ownerDid, eligibleForIdeas);
  const ideaBundle = useMemo(() => {
    if (!eligibleForIdeas) return { ideas: [] as ReceiptAppIdea[], existingApp: undefined };
    const savedActiveModules = [...new Set(savedItems.filter(item => !item.isUndone).map(item => item.summary.module))];
    return deriveReceiptAppIdeas({
      modules: savedActiveModules,
      apps,
    });
  }, [eligibleForIdeas, savedItems, apps]);

  if (!hasSummaries || !modules.length) return null;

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
      const { admitted, errors } = await submitTrackedUndo(
        ownerDid,
        targets.map(item => ({
          operationId: item.summary.operationId,
          module: item.summary.module,
          path: item.summary.path,
          operation: item.summary.operation,
          status: item.summary.status === 'deleted' ? 'deleted' : 'saved',
          receipt: item.receipt,
          liveJob: item.undoJob,
        })),
        { recentJobs: jobs, requireResolvedOperation: true, onReloadJobs },
      );
      if (errors.length > 0) {
        setUndoSubmitError(
          admitted.length > 0
            ? `Started undo for ${admitted.length} of ${targets.length} items · ${errors[0]}`
            : errors[0]!,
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
          {allUndone ? <RotateCcw size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
          <span>{summaryHeading}</span>
        </span>
        <span className="inline-save-receipt-pills">
          {modules.map(uri => (
            <button key={uri} type="button" className="inline-save-pill" onClick={() => onOpenModule(uri)}>
              <Library size={12} aria-hidden="true" />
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
                  <Library size={13} />
                )}
              </span>
              <span className="inline-save-row-title">{row.title}</span>
              {row.facts && row.facts.length > 0 && (
                <span className="inline-save-row-meta">
                  {row.facts.map((fact, idx) => (
                    <span key={idx}>{fact}</span>
                  ))}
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
          <Library size={12} aria-hidden="true" /> Open in Library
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
