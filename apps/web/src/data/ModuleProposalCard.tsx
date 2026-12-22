import { useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Database,
  Edit3,
  FolderOpen,
  Link2,
  LoaderCircle,
  Lock,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  DRAFT_FIELD_KINDS,
  type DraftField,
  type DraftFieldKind,
  type ModuleDraft,
} from '@briand/shared/module-compiler';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import {
  jobModuleProposal,
  type ModuleProposalDecisionRequest,
  type ModuleProposalDetailResponse,
  type ModuleProposalSummary,
} from '@briand/shared/module-proposal';
import { backgroundApi } from '../background-client';
import { browserHash } from '../browser-protocols';
import { browserData, browserProtocols } from '../enbox-client';
import { retrySignInNow } from '../inference-auth';
import { approveJobAccess, jobPermission } from '../job-access';
import { errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import './module-proposal.css';

/**
 * Shared action lock across Chat and Inbox cards for the same proposal, so a click
 * locks every copy immediately and prevents duplicate imports or competing edits.
 */
type PendingProposalAction = 'approve' | 'edit' | 'use_existing' | 'cancel' | 'bump_version';
const inFlightProposals = new Map<string, PendingProposalAction>();
const proposalLockListeners = new Set<() => void>();
const notifyProposalLocks = () => {
  for (const listener of proposalLockListeners) listener();
};
const subscribeProposalLocks = (listener: () => void) => {
  proposalLockListeners.add(listener);
  return () => {
    proposalLockListeners.delete(listener);
  };
};

function formatSampleValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.map(item => String(item)).join(', ');
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.amount === 'number' && typeof obj.currency === 'string') {
      return `${obj.amount} ${obj.currency}`;
    }
    if (typeof obj.value === 'number' && typeof obj.unit === 'string') {
      return `${obj.value} ${obj.unit}`;
    }
    if (typeof obj.recordId === 'string' && typeof obj.moduleUri === 'string' && typeof obj.modulePath === 'string') {
      const mod = obj.moduleUri.split('/').slice(-2, -1)[0] || obj.moduleUri;
      return `${mod}/${obj.modulePath} (${obj.recordId})`;
    }
    return JSON.stringify(value);
  }
  const str = String(value);
  return str.length > 72 ? `${str.slice(0, 71)}…` : str;
}

const EDITABLE_KINDS: readonly DraftFieldKind[] = DRAFT_FIELD_KINDS;

export function ModuleProposalCard({
  job,
  inChat = false,
  onChange,
  onCatalogChanged,
}: {
  job: BackgroundJob;
  inChat?: boolean;
  onChange(): void;
  onCatalogChanged?(): void;
}) {
  const proposal = jobModuleProposal(job);
  const lockKey = proposal ? `${job.id}:${proposal.proposalId}` : '';
  const pendingAction = useSyncExternalStore(subscribeProposalLocks, () =>
    lockKey ? inFlightProposals.get(lockKey) : undefined,
  );

  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [uriConflict, setUriConflict] = useState(false);
  const [expandedTypes, setExpandedTypes] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [draftEdit, setDraftEdit] = useState<ModuleDraft | null>(null);
  const [editBase, setEditBase] = useState<{
    proposalId: string;
    revision: number;
    proposalHash: string;
    contractHash: string;
  } | null>(null);
  const [newFieldByType, setNewFieldByType] = useState<
    Record<
      string,
      {
        name: string;
        kind: DraftFieldKind;
        unit: string;
        enumText: string;
        targetModule: string;
        description: string;
        required: boolean;
      }
    >
  >({});
  const [choosingExisting, setChoosingExisting] = useState(false);
  const [selectedExistingUri, setSelectedExistingUri] = useState('');

  const existingOptions = useMemo(() => {
    if (!proposal) return [];
    const seen = new Set<string>();
    const options: Array<{ uri: string; label: string; note: string }> = [];
    for (const overlap of proposal.overlappingModules ?? []) {
      if (overlap.source === 'draft' || !overlap.module || seen.has(overlap.module)) continue;
      seen.add(overlap.module);
      options.push({
        uri: overlap.module,
        label: overlap.label,
        note: overlap.source === 'imported' ? 'Your existing private collection' : 'Built-in collection',
      });
    }
    for (const alt of proposal.alternatives) {
      if (!alt.module || seen.has(alt.module)) continue;
      seen.add(alt.module);
      options.push({
        uri: alt.module,
        label: alt.label,
        note: alt.whyInsufficient,
      });
    }
    return options;
  }, [proposal]);

  if (!proposal || job.status !== 'waiting_review') return null;

  const busy = Boolean(pendingAction) || loadingDetail;

  const withLock = async (action: PendingProposalAction, work: () => Promise<void>) => {
    if (inFlightProposals.has(lockKey)) return;
    inFlightProposals.set(lockKey, action);
    notifyProposalLocks();
    setError('');
    try {
      await work();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      inFlightProposals.delete(lockKey);
      setStatusNote('');
      notifyProposalLocks();
    }
  };

  const fetchVerifiedDetail = async (expected: ModuleProposalSummary): Promise<ModuleProposalDetailResponse> => {
    const detail = await backgroundApi<ModuleProposalDetailResponse>(
      `/jobs/${encodeURIComponent(job.id)}/module-proposal`,
    );
    if (
      detail.proposal.proposalId !== expected.proposalId ||
      detail.revision !== expected.revision ||
      detail.proposalHash !== expected.proposalHash ||
      detail.contractHash !== expected.contractHash
    ) {
      throw new Error(
        'This collection proposal changed while you were reviewing it. Refresh and review the latest version.',
      );
    }
    return detail;
  };

  const postDecision = async (payload: ModuleProposalDecisionRequest): Promise<BackgroundJob> => {
    const response = await backgroundApi<{ job: BackgroundJob }>(
      `/jobs/${encodeURIComponent(job.id)}/module-proposal/decide`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    return response.job;
  };

  const isImportingReserved = proposal.status === 'importing';
  const editConflicted = Boolean(
    editing &&
      editBase &&
      (editBase.proposalId !== proposal.proposalId ||
        editBase.revision !== proposal.revision ||
        editBase.proposalHash !== proposal.proposalHash ||
        editBase.contractHash !== proposal.contractHash),
  );

  const handleApproveImport = () =>
    void withLock('approve', async () => {
      const owner = browserData.getSnapshot().did;
      if (!owner) throw new Error('Connect your wallet first.');
      retrySignInNow();
      setUriConflict(false);

      // 1. Reserve this exact pending revision on the server BEFORE touching the browser importer.
      // Any stale tab fails here with 409 PROPOSAL_STALE without writing to the DWN.
      setStatusNote('Reserving reviewed revision…');
      await postDecision({
        proposalId: proposal.proposalId,
        revision: proposal.revision,
        proposalHash: proposal.proposalHash,
        contractHash: proposal.contractHash,
        action: 'reserve_import',
      });
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');

      setStatusNote('Loading verified collection definition…');
      const detail = await fetchVerifiedDetail({ ...proposal, status: 'importing' });
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');

      // 2. Inspect existing directory entry before repeating an import (handles reload / lost ack / URI conflict).
      setStatusNote('Checking existing collection definitions…');
      const moduleUri = detail.bundle.definition.module;
      let confirmed = await browserProtocols.bundle(moduleUri).catch(() => undefined);
      if (confirmed) {
        const existingHash = await browserHash(moduleFingerprintSource(confirmed));
        if (existingHash !== detail.contractHash) {
          if (detail.proposal.upgradeMode === 'in_place_additive') {
            setStatusNote('Upgrading existing collection schema in place…');
            try {
              await browserProtocols.import({ ...detail.bundle, allowAdditiveUpgrade: true });
            } catch (importErr) {
              const msg = errorText(importErr);
              if (/different definition|already exists|409|conflict|breaking/i.test(msg)) setUriConflict(true);
              throw importErr;
            }
            if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
            setStatusNote('Verifying upgraded contract…');
            confirmed = await browserProtocols.bundle(moduleUri);
          } else {
            setUriConflict(true);
            throw new Error(
              'A different collection definition is already stored at this URI. Allocate the next version instead of overwriting it.',
            );
          }
        }
      } else {
        setStatusNote('Saving private collection definition to your Enbox Node…');
        try {
          await browserProtocols.import(detail.bundle);
        } catch (importErr) {
          const msg = errorText(importErr);
          if (/different definition|already exists|409|conflict/i.test(msg)) setUriConflict(true);
          throw importErr;
        }
        if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
        setStatusNote('Verifying saved contract…');
        confirmed = await browserProtocols.bundle(moduleUri);
      }

      const confirmedHash = await browserHash(moduleFingerprintSource(confirmed));
      if (confirmedHash !== detail.contractHash) {
        setUriConflict(true);
        throw new Error('The saved collection definition did not match the reviewed proposal.');
      }
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');

      setStatusNote('Recording approval…');
      const nextJob = await postDecision({
        proposalId: detail.proposal.proposalId,
        revision: detail.revision,
        proposalHash: detail.proposalHash,
        contractHash: detail.contractHash,
        action: 'approve_imported',
        importedBundleHash: confirmedHash,
      });
      onCatalogChanged?.();

      // Immediately step into incremental wallet permission approval for this private collection.
      // Declining keeps the job in waiting_permission without undoing the private definition import.
      if (nextJob.status === 'waiting_permission' && jobPermission(nextJob)) {
        if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
        setStatusNote('Waiting for Enbox Wallet approval…');
        const reason = {
          purpose: `Allow Briand to read and save records in your new private "${proposal.title}" collection.`,
        };
        await withApprovalReason(reason, () => approveJobAccess(nextJob, reason, { keepPendingOnDeny: true }));
      }
      onChange();
    });

  const handleBumpVersion = () =>
    void withLock('bump_version', async () => {
      retrySignInNow();
      setStatusNote('Allocating next private version…');
      await postDecision({
        proposalId: proposal.proposalId,
        revision: proposal.revision,
        proposalHash: proposal.proposalHash,
        contractHash: proposal.contractHash,
        action: 'bump_version',
      });
      setUriConflict(false);
      onChange();
    });

  const loadEditorFromLatest = async () => {
    setLoadingDetail(true);
    setError('');
    try {
      const detail = await fetchVerifiedDetail(proposal);
      setDraftEdit(structuredClone(detail.draft));
      setEditBase({
        proposalId: detail.proposal.proposalId,
        revision: detail.revision,
        proposalHash: detail.proposalHash,
        contractHash: detail.contractHash,
      });
      setEditing(true);
      setChoosingExisting(false);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleOpenEdit = async () => {
    if (editing) {
      setEditing(false);
      setEditBase(null);
      return;
    }
    await loadEditorFromLatest();
  };

  const handleSaveEdit = () => {
    if (!draftEdit || !editBase || editConflicted) return;
    void withLock('edit', async () => {
      retrySignInNow();
      setStatusNote('Checking your edits…');
      // Always bind edits to the exact revision & hashes loaded into the edit buffer (never silent-overwrite).
      await postDecision({
        proposalId: editBase.proposalId,
        revision: editBase.revision,
        proposalHash: editBase.proposalHash,
        contractHash: editBase.contractHash,
        action: 'edit',
        draft: draftEdit,
      });
      setEditing(false);
      setDraftEdit(null);
      setEditBase(null);
      onChange();
    });
  };

  const handleUseExisting = (uri: string) => {
    if (!uri) return;
    void withLock('use_existing', async () => {
      retrySignInNow();
      setStatusNote('Switching to existing collection…');
      await postDecision({
        proposalId: proposal.proposalId,
        revision: proposal.revision,
        proposalHash: proposal.proposalHash,
        contractHash: proposal.contractHash,
        action: 'use_existing',
        existingModuleUri: uri,
      });
      setChoosingExisting(false);
      onChange();
    });
  };

  const handleCancel = () =>
    void withLock('cancel', async () => {
      retrySignInNow();
      setStatusNote('Cancelling proposal…');
      await postDecision({
        proposalId: proposal.proposalId,
        revision: proposal.revision,
        proposalHash: proposal.proposalHash,
        contractHash: proposal.contractHash,
        action: 'cancel',
      });
      onChange();
    });

  const updateDraftField = (typeName: string, fieldName: string, patch: Partial<DraftField>) => {
    setDraftEdit(current => {
      if (!current) return current;
      return {
        ...current,
        types: current.types.map(type =>
          type.name === typeName
            ? {
                ...type,
                fields: type.fields.map(field => (field.name === fieldName ? { ...field, ...patch } : field)),
              }
            : type,
        ),
      };
    });
  };

  const removeDraftField = (typeName: string, fieldName: string) => {
    setDraftEdit(current => {
      if (!current) return current;
      return {
        ...current,
        types: current.types.map(type => {
          if (type.name !== typeName) return type;
          return {
            ...type,
            fields: type.fields.filter(field => field.name !== fieldName),
            ...(type.examples
              ? {
                  examples: {
                    ...type.examples,
                    ...(type.examples.valid
                      ? {
                          valid: type.examples.valid.map(example => {
                            const next = { ...example };
                            delete next[fieldName];
                            return next;
                          }),
                        }
                      : {}),
                  },
                }
              : {}),
          };
        }),
      };
    });
  };

  const parseEnumOptions = (raw: string): string[] => [
    ...new Set(
      raw
        .split(',')
        .map(v => v.trim())
        .filter(Boolean),
    ),
  ];

  const addDraftField = (typeName: string) => {
    const pending = newFieldByType[typeName];
    const cleanName = pending?.name.trim() ?? '';
    if (!cleanName) return;
    const kind = pending?.kind ?? 'text';
    const enumOptions = kind === 'enum' ? parseEnumOptions(pending?.enumText ?? '') : undefined;
    if (kind === 'enum' && (!enumOptions || enumOptions.length < 2)) {
      setError(`Enum field "${cleanName}" needs at least 2 comma-separated options.`);
      return;
    }
    setError('');
    setDraftEdit(current => {
      if (!current) return current;
      return {
        ...current,
        types: current.types.map(type => {
          if (type.name !== typeName) return type;
          if (type.fields.some(f => f.name === cleanName)) return type;
          const nextField: DraftField = {
            name: cleanName,
            kind,
            description: pending?.description.trim() || `${cleanName} value`,
            required: Boolean(pending?.required),
            ...(kind !== 'record-ref' && pending?.unit.trim() ? { unit: pending.unit.trim() } : {}),
            ...(kind === 'record-ref' && pending?.targetModule.trim()
              ? { targetModule: pending.targetModule.trim() }
              : {}),
            ...(enumOptions ? { enum: enumOptions } : {}),
          };
          return { ...type, fields: [...type.fields, nextField] };
        }),
      };
    });
    setNewFieldByType(prev => ({
      ...prev,
      [typeName]: {
        name: '',
        kind: 'text',
        unit: '',
        enumText: '',
        targetModule: '',
        description: '',
        required: false,
      },
    }));
  };

  const diff = proposal.diffFromPrevious;
  const hasDiff = Boolean(
    diff &&
      (diff.metadataChanged ||
        diff.contractChanged ||
        diff.addedTypes.length ||
        diff.removedTypes.length ||
        diff.changedTypes.length),
  );

  return (
    <article
      className={`module-proposal-card${inChat ? ' in-chat' : ''}`}
      aria-label={`Private collection proposal: ${proposal.title}`}
    >
      <header className="module-proposal-header">
        <div className="module-proposal-icon" aria-hidden="true">
          <Database size={18} />
        </div>
        <div className="module-proposal-heading">
          <div className="module-proposal-badges">
            <span className="module-proposal-badge is-private">
              <Lock size={12} /> Private · owner-only
            </span>
            {proposal.revision > 1 && <span className="module-proposal-badge">Revision {proposal.revision}</span>}
            <span className="module-proposal-badge">
              {proposal.types.length} {proposal.types.length === 1 ? 'record type' : 'record types'}
            </span>
          </div>
          <h3>Create a private {proposal.title} collection?</h3>
          <p className="module-proposal-purpose">{proposal.purpose}</p>
        </div>
      </header>

      <div className="module-proposal-section">
        <strong>Why existing collections fall short</strong>
        <p>{proposal.whyExistingFallShort}</p>
        {proposal.notFor && <p className="module-proposal-muted">Not intended for: {proposal.notFor}</p>}
      </div>

      {proposal.upgradeMode === 'in_place_additive' && (
        <div className="module-proposal-diff" role="status">
          <strong>Additive in-place schema upgrade</strong>
          <p className="module-proposal-muted">
            Adds new optional fields or types to the existing collection URI with zero record migration.
          </p>
        </div>
      )}
      {proposal.upgradeMode === 'breaking_new_uri' && (
        <div className="module-proposal-overlap" role="status">
          <div className="module-proposal-overlap-head">
            <AlertTriangle size={15} />
            <strong>New version allocated for breaking schema changes</strong>
          </div>
          {proposal.breakingReasons?.length ? (
            <ul>
              {proposal.breakingReasons.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
          ) : null}
        </div>
      )}

      {hasDiff && diff && (
        <div className="module-proposal-diff" role="status">
          <strong>Changes since revision {proposal.revision - 1}</strong>
          <ul>
            {diff.metadataChanged && <li>Collection title or description updated</li>}
            {diff.addedTypes.length > 0 && <li>Added types: {diff.addedTypes.join(', ')}</li>}
            {diff.removedTypes.length > 0 && <li>Removed types: {diff.removedTypes.join(', ')}</li>}
            {diff.changedTypes.map(item => (
              <li key={item.name}>
                <code>{item.name}</code>:{item.addedFields.length > 0 && ` +${item.addedFields.join(', ')}`}
                {item.removedFields.length > 0 && ` -${item.removedFields.join(', ')}`}
                {item.changedFields.length > 0 && ` updated ${item.changedFields.join(', ')}`}
                {item.identityChanged && ' (identity updated)'}
                {item.rulesChanged && ' (validation rules updated)'}
              </li>
            ))}
          </ul>
        </div>
      )}

      {proposal.overlappingModules && proposal.overlappingModules.length > 0 && (
        <div className="module-proposal-overlap">
          <div className="module-proposal-overlap-head">
            <AlertTriangle size={15} />
            <strong>Possible overlap with existing collections</strong>
          </div>
          <ul>
            {proposal.overlappingModules.map(item => (
              <li key={item.module ?? item.id}>
                <div>
                  <strong>{item.label}</strong>{' '}
                  <span className="module-proposal-muted">
                    (
                    {item.source === 'draft'
                      ? 'pending proposal'
                      : item.source === 'imported'
                        ? 'your private collection'
                        : 'built-in'}
                    )
                  </span>
                  {item.similarityReasons.length > 0 && (
                    <p className="module-proposal-muted">{item.similarityReasons.join(' · ')}</p>
                  )}
                </div>
                {item.source !== 'draft' && item.module && (
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={busy}
                    onClick={() => handleUseExisting(item.module!)}
                  >
                    Use this instead
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {proposal.alternatives.length > 0 && (
        <details className="module-proposal-details">
          <summary>Closest existing collections ({proposal.alternatives.length})</summary>
          <ul className="module-proposal-alternatives">
            {proposal.alternatives.map(alt => (
              <li key={alt.module}>
                <div className="module-proposal-alt-row">
                  <strong>{alt.label}</strong>
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={busy}
                    onClick={() => handleUseExisting(alt.module)}
                  >
                    Use existing
                  </button>
                </div>
                <p>{alt.whyInsufficient}</p>
                {alt.lostInformation.length > 0 && (
                  <p className="module-proposal-muted">Would lose: {alt.lostInformation.join(', ')}</p>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="module-proposal-section">
        <strong>Proposed structure</strong>
        <div className="module-proposal-types">
          {proposal.types.map((type, idx) => {
            const expanded = expandedTypes[type.name] ?? idx === 0;
            return (
              <div className="module-proposal-type" key={type.name}>
                <button
                  type="button"
                  className="module-proposal-type-toggle"
                  onClick={() => setExpandedTypes(prev => ({ ...prev, [type.name]: !expanded }))}
                  aria-expanded={expanded}
                >
                  <span>
                    <strong>{type.name}</strong>
                    <span className="module-proposal-kind">{type.identityKind}</span>
                    <span className="module-proposal-muted"> · {type.columns.length} fields</span>
                  </span>
                  {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>
                <p className="module-proposal-type-one">{type.oneRecord}</p>
                {expanded && (
                  <div className="module-proposal-type-body">
                    <dl className="module-proposal-rules">
                      <div>
                        <dt>Identity</dt>
                        <dd>
                          {type.identity.map(id => (
                            <code key={id}>{id}</code>
                          ))}
                        </dd>
                      </div>
                      <div>
                        <dt>Updates</dt>
                        <dd>{type.updateRule}</dd>
                      </div>
                      <div>
                        <dt>Missing values</dt>
                        <dd>{type.missingValueRule}</dd>
                      </div>
                    </dl>
                    <div className="module-proposal-table-wrap">
                      <table className="module-proposal-table">
                        <thead>
                          <tr>
                            <th>Field</th>
                            <th>Type</th>
                            <th>Unit / Link</th>
                          </tr>
                        </thead>
                        <tbody>
                          {type.columns.map(col => (
                            <tr key={col.name}>
                              <td>
                                <code>{col.name}</code>
                                {col.required && (
                                  <span className="module-proposal-req" title="Required">
                                    *
                                  </span>
                                )}
                                <div className="module-proposal-col-desc">{col.description}</div>
                              </td>
                              <td>{col.kind}</td>
                              <td>
                                {col.unit && <span className="module-proposal-unit">{col.unit}</span>}
                                {col.references && (
                                  <span className="module-proposal-link">
                                    <Link2 size={12} /> {col.references.type}.{col.references.field}
                                  </span>
                                )}
                                {col.targetModule && (
                                  <span className="module-proposal-link" title={col.targetModule}>
                                    <Link2 size={12} /> {col.targetModule.split('/').slice(-2).join('/')}
                                  </span>
                                )}
                                {!col.unit && !col.references && !col.targetModule && '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {type.sampleRows.length > 0 && (
                      <div className="module-proposal-samples">
                        <small>Example rows (synthetic preview)</small>
                        {type.sampleRows.slice(0, 2).map((row, rowIdx) => (
                          <div className="module-proposal-sample-row" key={rowIdx}>
                            {Object.entries(row)
                              .slice(0, 6)
                              .map(([key, val]) => (
                                <span key={key}>
                                  <b>{key}:</b> {formatSampleValue(val)}
                                </span>
                              ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <dl className="module-proposal-meta">
        <div>
          <dt>Storage &amp; privacy</dt>
          <dd>{proposal.linkedOwnersNote}</dd>
        </div>
        <div>
          <dt>Wallet access after import</dt>
          <dd>{proposal.proposedAccess}</dd>
        </div>
        <div>
          <dt>Refresh &amp; size</dt>
          <dd>
            {proposal.refreshCostNote}
            {proposal.expectedSizeNote ? ` ${proposal.expectedSizeNote}` : ''}
          </dd>
        </div>
        {proposal.origins && proposal.origins.length > 0 && (
          <div>
            <dt>Reference origins</dt>
            <dd>{proposal.origins.join(', ')}</dd>
          </div>
        )}
        {typeof proposal.stagedRowCount === 'number' && proposal.stagedRowCount > 0 && (
          <div>
            <dt>Initial records</dt>
            <dd>
              {proposal.stagedRowCount} staged {proposal.stagedRowCount === 1 ? 'record' : 'records'} will still ask for
              your explicit review before saving.
              {proposal.stagedRowsWarning && (
                <span className="module-proposal-muted"> {proposal.stagedRowsWarning}</span>
              )}
            </dd>
          </div>
        )}
        {!proposal.stagedRowCount && proposal.stagedRowsWarning && (
          <div>
            <dt>Initial records</dt>
            <dd>{proposal.stagedRowsWarning}</dd>
          </div>
        )}
      </dl>

      {editing && draftEdit && (
        <div className="module-proposal-editor">
          <h4>Edit proposal before creating{editBase ? ` (based on revision ${editBase.revision})` : ''}</h4>
          {editConflicted && (
            <div className="module-proposal-overlap" role="alert">
              <div className="module-proposal-overlap-head">
                <AlertTriangle size={15} />
                <strong>Proposal updated to revision {proposal.revision} in another view</strong>
              </div>
              <p className="module-proposal-muted">
                Your unsaved changes below are kept for comparison. Reload revision {proposal.revision} before saving so
                other changes are not overwritten.
              </p>
              <div className="module-proposal-actions" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="button secondary small"
                  disabled={busy}
                  onClick={() => void loadEditorFromLatest()}
                >
                  Reload revision {proposal.revision}
                </button>
              </div>
            </div>
          )}
          <label>
            <span>Collection title</span>
            <input
              type="text"
              value={draftEdit.title}
              disabled={busy}
              onChange={e => setDraftEdit(curr => (curr ? { ...curr, title: e.target.value } : curr))}
            />
          </label>
          <label>
            <span>Purpose</span>
            <textarea
              rows={2}
              value={draftEdit.purpose}
              disabled={busy}
              onChange={e => setDraftEdit(curr => (curr ? { ...curr, purpose: e.target.value } : curr))}
            />
          </label>
          <label>
            <span>Not intended for</span>
            <input
              type="text"
              value={draftEdit.notFor}
              disabled={busy}
              onChange={e => setDraftEdit(curr => (curr ? { ...curr, notFor: e.target.value } : curr))}
            />
          </label>
          {draftEdit.types.map(type => {
            const identitySet = new Set(type.identity);
            const pendingNew = newFieldByType[type.name] ?? {
              name: '',
              kind: 'text' as DraftFieldKind,
              unit: '',
              enumText: '',
              targetModule: '',
              description: '',
              required: false,
            };
            const pendingEnumCount = pendingNew.kind === 'enum' ? parseEnumOptions(pendingNew.enumText).length : 0;
            return (
              <fieldset className="module-proposal-edit-type" key={type.name}>
                <legend>{type.name} fields</legend>
                {type.fields.map(field => {
                  const locked = identitySet.has(field.name) || Boolean(field.references);
                  return (
                    <div className="module-proposal-edit-field" key={field.name}>
                      <code>{field.name}</code>
                      <span className="module-proposal-muted">{field.kind}</span>
                      {field.kind === 'enum' ? (
                        <input
                          type="text"
                          placeholder="Options (comma-separated)"
                          value={(field.enum ?? []).join(', ')}
                          disabled={busy}
                          onChange={e =>
                            updateDraftField(type.name, field.name, { enum: parseEnumOptions(e.target.value) })
                          }
                        />
                      ) : field.kind === 'record-ref' ? (
                        <input
                          type="text"
                          placeholder="Target module URI (optional)"
                          value={field.targetModule ?? ''}
                          disabled={busy}
                          onChange={e =>
                            updateDraftField(type.name, field.name, {
                              targetModule: e.target.value.trim() || undefined,
                            })
                          }
                        />
                      ) : (
                        <input
                          type="text"
                          placeholder="Unit (optional)"
                          value={field.unit ?? ''}
                          disabled={busy}
                          onChange={e => updateDraftField(type.name, field.name, { unit: e.target.value || undefined })}
                        />
                      )}
                      <label className="module-proposal-inline-check">
                        <input
                          type="checkbox"
                          checked={Boolean(field.required) || identitySet.has(field.name)}
                          disabled={busy || identitySet.has(field.name)}
                          onChange={e => updateDraftField(type.name, field.name, { required: e.target.checked })}
                        />
                        Req
                      </label>
                      {!locked && (
                        <button
                          type="button"
                          className="icon-button"
                          title={`Remove ${field.name}`}
                          aria-label={`Remove ${field.name}`}
                          disabled={busy}
                          onClick={() => removeDraftField(type.name, field.name)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  );
                })}
                <div className="module-proposal-add-field">
                  <input
                    type="text"
                    placeholder="Add field name (camelCase)"
                    value={pendingNew.name}
                    disabled={busy}
                    onChange={e =>
                      setNewFieldByType(prev => ({ ...prev, [type.name]: { ...pendingNew, name: e.target.value } }))
                    }
                  />
                  <select
                    value={pendingNew.kind}
                    disabled={busy}
                    onChange={e =>
                      setNewFieldByType(prev => ({
                        ...prev,
                        [type.name]: { ...pendingNew, kind: e.target.value as DraftFieldKind },
                      }))
                    }
                  >
                    {EDITABLE_KINDS.map(kind => (
                      <option key={kind} value={kind}>
                        {kind}
                      </option>
                    ))}
                  </select>
                  {pendingNew.kind === 'enum' ? (
                    <input
                      type="text"
                      placeholder="Options (comma-separated, min 2)"
                      value={pendingNew.enumText}
                      disabled={busy}
                      onChange={e =>
                        setNewFieldByType(prev => ({
                          ...prev,
                          [type.name]: { ...pendingNew, enumText: e.target.value },
                        }))
                      }
                    />
                  ) : pendingNew.kind === 'record-ref' ? (
                    <input
                      type="text"
                      placeholder="Target module URI (optional)"
                      value={pendingNew.targetModule}
                      disabled={busy}
                      onChange={e =>
                        setNewFieldByType(prev => ({
                          ...prev,
                          [type.name]: { ...pendingNew, targetModule: e.target.value },
                        }))
                      }
                    />
                  ) : (
                    <input
                      type="text"
                      placeholder="Unit"
                      value={pendingNew.unit}
                      disabled={busy}
                      onChange={e =>
                        setNewFieldByType(prev => ({ ...prev, [type.name]: { ...pendingNew, unit: e.target.value } }))
                      }
                    />
                  )}
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={busy || !pendingNew.name.trim() || (pendingNew.kind === 'enum' && pendingEnumCount < 2)}
                    onClick={() => addDraftField(type.name)}
                  >
                    <Plus size={13} /> Add
                  </button>
                </div>
              </fieldset>
            );
          })}
          <div className="module-proposal-actions">
            <button type="button" className="button primary" disabled={busy || editConflicted} onClick={handleSaveEdit}>
              {pendingAction === 'edit' ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}
              Save changes
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setEditBase(null);
              }}
            >
              Discard edits
            </button>
          </div>
        </div>
      )}

      {choosingExisting && existingOptions.length > 0 && (
        <div className="module-proposal-existing-picker">
          <label>
            <span>Choose an existing collection instead</span>
            <select
              value={selectedExistingUri || existingOptions[0]?.uri || ''}
              disabled={busy}
              onChange={e => setSelectedExistingUri(e.target.value)}
            >
              {existingOptions.map(opt => (
                <option key={opt.uri} value={opt.uri}>
                  {opt.label} — {opt.note}
                </option>
              ))}
            </select>
          </label>
          <div className="module-proposal-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy}
              onClick={() => handleUseExisting(selectedExistingUri || existingOptions[0]?.uri || '')}
            >
              Use selected collection
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => setChoosingExisting(false)}
            >
              Back
            </button>
          </div>
        </div>
      )}

      {statusNote && (
        <p className="module-proposal-status" role="status">
          <LoaderCircle size={14} className="spin" /> {statusNote}
        </p>
      )}
      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}

      {uriConflict && (
        <div className="module-proposal-overlap" role="alert">
          <div className="module-proposal-overlap-head">
            <AlertTriangle size={15} />
            <strong>Existing definition conflict at this URI</strong>
          </div>
          <p className="module-proposal-muted">
            Another definition is already stored at this address. Briand will not overwrite or remove it. Allocate the
            next version to save this collection cleanly alongside it.
          </p>
          <div className="module-proposal-actions" style={{ marginTop: 8 }}>
            <button type="button" className="button primary small" disabled={busy} onClick={handleBumpVersion}>
              {pendingAction === 'bump_version' ? <LoaderCircle size={13} className="spin" /> : <Plus size={13} />}
              Allocate next version
            </button>
          </div>
        </div>
      )}

      {!editing && !choosingExisting && (
        <div className="module-proposal-actions">
          <button type="button" className="button primary" disabled={busy} onClick={handleApproveImport}>
            {pendingAction === 'approve' ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}
            {isImportingReserved ? 'Resume private creation' : 'Create privately'}
          </button>
          {!isImportingReserved && (
            <button type="button" className="button secondary" disabled={busy} onClick={() => void handleOpenEdit()}>
              {loadingDetail ? <LoaderCircle size={14} className="spin" /> : <Edit3 size={14} />}
              Edit
            </button>
          )}
          {!isImportingReserved && existingOptions.length > 0 && (
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => {
                setSelectedExistingUri(existingOptions[0]?.uri ?? '');
                setChoosingExisting(true);
              }}
            >
              <FolderOpen size={14} /> Use existing
            </button>
          )}
          {!isImportingReserved && (
            <button type="button" className="button secondary" disabled={busy} onClick={handleCancel}>
              <X size={14} /> Cancel
            </button>
          )}
        </div>
      )}
    </article>
  );
}
