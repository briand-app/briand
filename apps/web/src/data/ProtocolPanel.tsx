import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Code2,
  Database,
  FilePlus2,
  FolderOpen,
  Layers3,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  Wallet,
  X,
} from 'lucide-react';
import type {
  ProtocolAction,
  ProtocolDetail,
  ProtocolPath,
  ProtocolRecord,
  ProtocolSummary,
  RecordInput,
} from '../api';
import { JsonInput, SchemaFields, schemaDefault } from './SchemaFields';
import './protocols.css';
import { browserData, browserProtocols } from '../enbox-client';
import { isRecord } from '@briand/shared/record-schema';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { classifyRecordWorkflowError, clearPendingRecordWorkflow, savePendingRecordWorkflow } from '../record-workflow';

const message = (error: unknown) => (error instanceof Error ? error.message : 'The request could not be completed.');
const preferredFormat = (path: ProtocolPath | undefined) =>
  path?.dataFormats.find(format => format === 'application/json') ||
  path?.dataFormats.find(format => format === 'text/plain') ||
  path?.dataFormats[0];
const object = (value: unknown) => (isRecord(value) ? value : {});
const displayRecord = (record: ProtocolRecord) => {
  if (typeof record.data === 'string') return record.data.slice(0, 100);
  const data = object(record.data);
  const preferred = ['name', 'fullName', 'displayName', 'title', 'subject', 'merchant', 'vehicleMake', 'licenseNumber'];
  for (const key of preferred) if (typeof data[key] === 'string' && data[key]) return String(data[key]);
  return (Object.values(data).find(value => typeof value === 'string' && value) as string) || record.id.slice(0, 20);
};
const describeRecord = (record: ProtocolRecord) =>
  Object.entries(object(record.data))
    .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .slice(0, 4)
    .map(([key, value]) => `${key}: ${value}`)
    .join(' · ');

export default function ProtocolPanel({
  active,
  connected,
  revision,
  action,
  initialModuleId,
  onAuthorize,
  onBack,
  onActionHandled,
  onCatalogChanged,
  onUpdateBlockedChange,
}: {
  active: boolean;
  connected: boolean;
  revision: number;
  action: ProtocolAction | null;
  initialModuleId?: string;
  onAuthorize: (protocolId?: string) => void;
  onBack: () => void;
  onActionHandled: () => void;
  onCatalogChanged: (protocolId?: string) => Promise<void>;
  onUpdateBlockedChange: (blocked: boolean) => void;
}) {
  const [catalog, setCatalog] = useState<ProtocolSummary[]>([]);
  const [accessRequested, setAccessRequested] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProtocolDetail | null>(null);
  const [path, setPath] = useState('');
  const [records, setRecords] = useState<ProtocolRecord[]>([]);
  const [parents, setParents] = useState<ProtocolRecord[]>([]);
  const [loadingParents, setLoadingParents] = useState(false);
  const [query, setQuery] = useState('');
  const [recordQuery, setRecordQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [error, setError] = useState('');
  const [fieldIssues, setFieldIssues] = useState<{ path: string; message: string }[]>([]);
  const [success, setSuccess] = useState('');
  const [incomplete, setIncomplete] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);
  const [draft, setDraft] = useState<RecordInput | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingSave, setPendingSave] = useState(false);
  const locked = saving || pendingSave;
  useEffect(() => {
    onUpdateBlockedChange(!!draft || saving || pendingSave || importing || showImport || !!importText.trim());
  }, [draft, saving, pendingSave, importing, showImport, importText, onUpdateBlockedChange]);
  useEffect(() => () => onUpdateBlockedChange(false), [onUpdateBlockedChange]);
  const [raw, setRaw] = useState(false);
  const [needsAccess, setNeedsAccess] = useState(false);
  const generation = useRef(0);
  const recordGeneration = useRef(0);
  const lastSave = useRef<{ key: string; body: string } | null>(null);
  const handledAction = useRef<string | null>(null);
  const paths = detail?.paths || [];
  const descriptor = paths.find(item => item.path === (draft?.path || path));
  const allowEdit = !!descriptor?.supported;

  async function loadCatalog() {
    setLoading(true);
    setError('');
    try {
      setCatalog(await browserProtocols.list());
    } catch (error) {
      setError(message(error));
    } finally {
      setLoading(false);
    }
  }
  async function loadDetail(id: string, preferredPath?: string) {
    const current = ++generation.current;
    setLoading(true);
    setError('');
    setNeedsAccess(false);
    try {
      const next = await browserProtocols.describe(id);
      if (current !== generation.current) return;
      setDetail(next);
      setPath(
        preferredPath && next.paths.some(item => item.path === preferredPath)
          ? preferredPath
          : next.paths[0]?.path || '',
      );
    } catch (error) {
      if (current === generation.current) setError(message(error));
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }
  async function loadRecords(cursor?: string) {
    if (!detail?.authorized || !path) {
      setRecords([]);
      return;
    }
    const current = ++recordGeneration.current;
    setLoadingRecords(true);
    setError('');
    setNeedsAccess(false);
    if (!cursor) setNextCursor(undefined);
    try {
      const result = await browserProtocols.records(detail.id, { path, ...(cursor ? { cursor } : {}) });
      if (current === recordGeneration.current) {
        setRecords(previous =>
          cursor
            ? [...previous, ...result.records.filter(record => !previous.some(existing => existing.id === record.id))]
            : result.records,
        );
        setIncomplete(result.incomplete === true);
        setNextCursor(result.nextCursor);
      }
    } catch (error) {
      if (current === recordGeneration.current) {
        setError(message(error));
        if (
          typeof (error as { status?: number })?.status === 'number' &&
          [401, 403].includes((error as { status: number }).status)
        )
          setNeedsAccess(true);
      }
    } finally {
      if (current === recordGeneration.current) setLoadingRecords(false);
    }
  }
  useEffect(() => {
    if (!active || !connected) return;
    void loadCatalog();
    if (selected) void loadDetail(selected, draft?.path || path);
  }, [active, connected, revision]);
  useEffect(() => {
    if (active && detail) void loadRecords();
    return () => {
      recordGeneration.current++;
    };
  }, [active, detail, path]);
  useEffect(() => {
    if (!active || !detail?.authorized || !descriptor?.parentPath) {
      setParents([]);
      return;
    }
    let live = true;
    setLoadingParents(true);
    void browserProtocols
      .records(detail.id, { path: descriptor.parentPath })
      .then(result => {
        if (live) setParents(result.records);
      })
      .catch(() => {
        if (live) setParents([]);
      })
      .finally(() => {
        if (live) setLoadingParents(false);
      });
    return () => {
      live = false;
    };
  }, [active, detail?.id, detail?.authorized, descriptor?.parentPath, revision]);
  useEffect(() => {
    if (!active || !action || action.id === handledAction.current || pendingSave) return;
    handledAction.current = action.id;
    setAccessRequested(action.type === 'protocol_install' ? action.protocolId : null);
    setSelected(action.protocolId);
    setDraft(null);
    setSuccess('');
    setShowImport(false);
    setRaw(false);
    void loadDetail(action.protocolId, action.pendingRecord?.path || action.path).then(() => {
      if (action.type === 'record_prepare')
        setDraft({
          path: action.path || '',
          data: action.data ?? {},
          recordId: action.recordId,
          parentContextId: action.parentContextId,
          recipient: action.recipient,
          protocolRole: action.protocolRole,
          tags: action.tags,
          dataFormat: action.dataFormat,
          idempotencyKey: action.id,
        });
      else if (action.type === 'protocol_install' && action.pendingRecord)
        setDraft({
          path: action.pendingRecord.path,
          data: action.pendingRecord.data ?? {},
          recordId: action.pendingRecord.recordId,
          parentContextId: action.pendingRecord.parentContextId,
          recipient: action.pendingRecord.recipient,
          protocolRole: action.pendingRecord.protocolRole,
          tags: action.pendingRecord.tags,
          dataFormat: action.pendingRecord.dataFormat,
          idempotencyKey: action.pendingRecord.idempotencyKey || action.id,
        });
      onActionHandled();
    });
  }, [active, action, pendingSave]);
  useEffect(() => {
    if (draft && detail && (!draft.path || !draft.dataFormat)) {
      const path = detail.paths.find(p => p.path === draft.path) || detail.paths[0];
      setDraft({
        ...draft,
        path: draft.path || path?.path || '',
        dataFormat: draft.dataFormat || preferredFormat(path),
      });
    }
  }, [draft, detail]);
  useEffect(() => {
    if (!connected) {
      setCatalog([]);
      setSelected(null);
      setDetail(null);
      setDraft(null);
      setRecords([]);
      setPendingSave(false);
      setNextCursor(undefined);
    }
  }, [connected]);

  useEffect(() => {
    if (active && initialModuleId && !action) select(initialModuleId);
  }, [active, initialModuleId]);
  function select(id: string) {
    if (pendingSave) return;
    setSelected(id);
    setDetail(null);
    setDraft(null);
    setRecords([]);
    setSuccess('');
    setRaw(false);
    void loadDetail(id);
  }
  function newRecord(record?: ProtocolRecord) {
    if (!descriptor && !record) return;
    const effectiveRecord =
      record ??
      (!descriptor?.immutable &&
      (descriptor?.rules?.$recordLimit as { max?: number } | undefined)?.max === 1 &&
      records.length === 1
        ? records[0]
        : undefined);
    const recordPath = effectiveRecord?.path || path;
    const type = paths.find(item => item.path === recordPath);
    setDraft({
      path: recordPath,
      data: effectiveRecord
        ? effectiveRecord.data
        : type?.dataFormats.includes('application/json')
          ? (schemaDefault(type.schema) ?? {})
          : '',
      recordId: effectiveRecord?.id,
      parentContextId: effectiveRecord?.parentContextId,
      recipient: effectiveRecord?.recipient,
      tags: effectiveRecord?.tags,
      protocolRole: effectiveRecord?.protocolRole,
      dataFormat: effectiveRecord?.dataFormat || preferredFormat(type),
      idempotencyKey: crypto.randomUUID(),
    });
    setRaw(false);
    setError('');
    setSuccess('');
  }
  function changeDraft(next: Partial<RecordInput>) {
    if (pendingSave) return;
    setFieldIssues([]);
    if (draft) setDraft({ ...draft, ...next });
    setSuccess('');
  }
  async function requestAuthorizeWithDraft(protocolId?: string) {
    const owner = browserData.getSnapshot().did;
    if (owner && draft && detail) {
      await savePendingRecordWorkflow(browserData, {
        ownerDid: owner,
        protocolId: detail.id,
        protocolLabel: detail.label,
        draft,
        status: 'awaiting-wallet',
        failureKind: needsAccess ? 'authorization-expired' : 'authorization-required',
      }).catch(() => {});
    }
    onAuthorize(protocolId);
  }
  async function saveRecord(event: FormEvent) {
    event.preventDefault();
    if (!draft || !detail || !descriptor) return;
    if (!detail.authorized || detail.writable === false || needsAccess) {
      await requestAuthorizeWithDraft(detail.id);
      return;
    }
    setSaving(true);
    setError('');
    setSuccess('');
    setFieldIssues([]);
    const fingerprint = JSON.stringify({ ...draft, idempotencyKey: undefined });
    const submitted =
      lastSave.current?.key === draft.idempotencyKey && lastSave.current.body !== fingerprint
        ? { ...draft, idempotencyKey: crypto.randomUUID() }
        : draft;
    lastSave.current = { key: submitted.idempotencyKey, body: fingerprint };
    if (submitted !== draft) setDraft(submitted);
    try {
      const result = await browserProtocols.save(detail.id, submitted);
      if (result.committed !== true) {
        setPendingSave(true);
        const owner = browserData.getSnapshot().did;
        if (owner)
          await savePendingRecordWorkflow(browserData, {
            ownerDid: owner,
            protocolId: detail.id,
            protocolLabel: detail.label,
            draft: submitted,
            status: 'temporary-failure',
            failureKind: 'temporary-failure',
            errorMessage: result.message,
          }).catch(() => {});
        setError(
          result.message ||
            'The remote write is still unconfirmed. Your draft is retained; retry to check the same save.',
        );
        return;
      }
      setPendingSave(false);
      setDraft(null);
      setAccessRequested(null);
      await clearPendingRecordWorkflow(browserData).catch(() => {});
      setSuccess('Saved and confirmed in your remote data store.');
      await loadRecords();
    } catch (error) {
      const errMsg = message(error);
      setError(errMsg);
      if (Array.isArray((error as { issues?: unknown })?.issues))
        setFieldIssues((error as { issues: { path: string; message: string }[] }).issues);
      const failureKind = classifyRecordWorkflowError(error, browserData.getSnapshot().connection);
      const owner = browserData.getSnapshot().did;
      if (failureKind === 'authorization-expired' || failureKind === 'authorization-required') {
        setNeedsAccess(true);
        setPendingSave(false);
        if (owner)
          await savePendingRecordWorkflow(browserData, {
            ownerDid: owner,
            protocolId: detail.id,
            protocolLabel: detail.label,
            draft: submitted,
            status: 'awaiting-wallet',
            failureKind,
            errorMessage: errMsg,
          }).catch(() => {});
      } else if (failureKind === 'temporary-failure') {
        setNeedsAccess(false);
        setPendingSave(true);
        if (owner)
          await savePendingRecordWorkflow(browserData, {
            ownerDid: owner,
            protocolId: detail.id,
            protocolLabel: detail.label,
            draft: submitted,
            status: 'temporary-failure',
            failureKind,
            errorMessage: errMsg,
          }).catch(() => {});
      }
    } finally {
      setSaving(false);
    }
  }
  async function importProtocol(event: FormEvent) {
    event.preventDefault();
    setImporting(true);
    setError('');
    try {
      const parsed: unknown = JSON.parse(importText);
      const body = object(parsed);
      const next = await browserProtocols.import(
        ('definition' in body ? body : { definition: body, schemas: {} }) as Parameters<
          typeof browserProtocols.import
        >[0],
      );
      setShowImport(false);
      setImportText('');
      await loadCatalog();
      select(next.id);
      try {
        await onCatalogChanged(next.id);
      } catch {
        setError('The definition is saved in your DWN. The local catalog could not refresh yet; reopen it to retry.');
      }
    } catch (error) {
      setError(
        error instanceof SyntaxError
          ? 'Enter a valid JSON protocol definition or a bundle with definition and schemas.'
          : message(error),
      );
    } finally {
      setImporting(false);
    }
  }
  function openStarterPack(pack: ProtocolBundle) {
    const entry = catalog.find(item => item.protocol === pack.definition.module);
    const id = entry?.id ?? pack.id;
    select(id);
    if (!entry?.authorized) onAuthorize(id);
  }
  if (!active) return null;
  const filtered = catalog.filter(protocol =>
    `${protocol.label} ${protocol.description} ${protocol.protocol}`.toLowerCase().includes(query.toLowerCase()),
  );
  const shownRecords = records.filter(record =>
    `${displayRecord(record)} ${describeRecord(record)}`.toLowerCase().includes(recordQuery.toLowerCase()),
  );
  const requiresAccess = detail && (!detail.authorized || (!!draft && detail.writable === false) || needsAccess);

  function renderProtocolContent() {
    if (!selected) {
      return (
        <div className="protocol-empty">
          <div className="empty-icon">
            <FolderOpen size={30} />
          </div>
          <h2>Give your information a home.</h2>
          <p>
            Choose a protocol or install a directory module above to inspect its record types and fields. Briand can
            also prepare a record from your conversation, ready for you to review here.
          </p>
          <div className="protocol-principles">
            <span>
              <ShieldCheck size={16} />
              Access approved in your wallet
            </span>
            <span>
              <Database size={16} />
              Saved to your Enbox Node
            </span>
            <span>
              <Code2 size={16} />
              Fields read from the schema
            </span>
          </div>
        </div>
      );
    }
    if (loading && !detail) {
      return (
        <div className="protocol-empty">
          <LoaderCircle className="spin" size={28} />
          <p>Reading the definition…</p>
        </div>
      );
    }
    if (!detail) return null;
    return (
      <>
        <div className="protocol-detail-heading">
          <div>
            <span className="protocol-kicker">
              {detail.source === 'imported' ? 'YOUR IMPORTED PROTOCOL' : 'PROTOCOL'}
            </span>
            <h2>{detail.label}</h2>
            <p>{detail.description}</p>
            <code>{detail.protocol}</code>
          </div>
          {requiresAccess && (
            <button
              className="button primary"
              disabled={saving}
              onClick={() => void requestAuthorizeWithDraft(detail.id)}
            >
              <Wallet size={15} />
              {needsAccess ? 'Renew wallet access' : 'Install with wallet'}
            </button>
          )}
        </div>
        {accessRequested === detail.id && !detail.authorized && (
          <div className="protocol-access-note">
            <div>
              <p>Briand suggested this protocol. Approve it for this browser to read and save its records.</p>
              <button className="button secondary" onClick={() => void requestAuthorizeWithDraft(detail.id)}>
                <Wallet size={15} />
                Approve protocol access
              </button>
            </div>
          </div>
        )}
        {requiresAccess && (
          <div className="protocol-access-note">
            <ShieldCheck size={18} />
            <p>
              Review the definition freely. Your wallet must approve this browser before it can read or save records in
              your Enbox Node. Existing permissions are preserved.
            </p>
          </div>
        )}
        <div className="protocol-path-bar">
          <label>
            Record type
            <select
              aria-label="Record type"
              value={draft?.path || path}
              disabled={!!draft?.recordId || locked}
              onChange={e => {
                setPath(e.target.value);
                if (draft) {
                  const next = paths.find(p => p.path === e.target.value);
                  setDraft({
                    ...draft,
                    path: e.target.value,
                    data: schemaDefault(next?.schema) ?? {},
                    dataFormat: preferredFormat(next),
                    parentContextId: undefined,
                    tags: undefined,
                    protocolRole: undefined,
                    idempotencyKey: crypto.randomUUID(),
                  });
                }
              }}
            >
              {paths.map(p => (
                <option key={p.path} value={p.path}>
                  {p.path}
                  {p.role ? ' · role' : ''}
                </option>
              ))}
            </select>
          </label>
          {!draft && (
            <button className="button secondary" disabled={!allowEdit} onClick={() => newRecord()}>
              <FilePlus2 size={15} />
              New record
            </button>
          )}
        </div>
        {descriptor && (
          <div className="protocol-rules">
            <span>{descriptor.encrypted ? 'Encrypted records' : 'Encryption follows protocol policy'}</span>
            <span>{descriptor.immutable ? 'Immutable records' : 'Updates supported'}</span>
            {descriptor.parentPath && <span>Parent: {descriptor.parentPath}</span>}
            {descriptor.role && <span>Role assignment</span>}
          </div>
        )}
        {descriptor && !descriptor.supported && (
          <p className="protocol-access-note">
            {descriptor.reason || 'This record type is not supported by this editor.'}
          </p>
        )}
        {draft && descriptor ? (
          <form className="protocol-record-form" onSubmit={e => void saveRecord(e)}>
            <div className="protocol-form-title">
              <h3>{draft.recordId ? 'Edit record' : 'Review your new record'}</h3>
              <button
                type="button"
                className="text-button"
                disabled={locked}
                onClick={() => {
                  setDraft(null);
                  void clearPendingRecordWorkflow(browserData).catch(() => {});
                }}
              >
                Cancel
              </button>
            </div>
            <p className="protocol-muted">
              Review the exact fields below. Saving validates the schema and protocol rules, then confirms the write on
              your remote data store.
            </p>
            <div className="protocol-form-meta">
              {descriptor.parentPath && (
                <div className="schema-field">
                  <label htmlFor="parent-choice">Parent record</label>
                  <select
                    id="parent-choice"
                    value={parents.some(item => item.contextId === draft.parentContextId) ? draft.parentContextId : ''}
                    onChange={e => changeDraft({ parentContextId: e.target.value || undefined })}
                    disabled={locked || !!draft.recordId || loadingParents}
                  >
                    <option value="">
                      {loadingParents ? 'Loading parent records…' : 'Choose a parent, or enter its context below'}
                    </option>
                    {parents
                      .filter(item => item.contextId)
                      .map(item => (
                        <option key={item.id} value={item.contextId}>
                          {displayRecord(item)}
                        </option>
                      ))}
                  </select>
                  <label htmlFor="parent-context" className="parent-context-label">
                    Parent context ID *
                  </label>
                  <input
                    id="parent-context"
                    value={draft.parentContextId || ''}
                    onChange={e => changeDraft({ parentContextId: e.target.value || undefined })}
                    required
                    disabled={locked || !!draft.recordId}
                  />
                  <small className="field-hint">The context of an existing {descriptor.parentPath} record.</small>
                </div>
              )}
              {descriptor.role && (
                <div className="schema-field">
                  <label htmlFor="role-recipient">Recipient DID *</label>
                  <input
                    id="role-recipient"
                    value={draft.recipient || ''}
                    onChange={e => changeDraft({ recipient: e.target.value || undefined })}
                    required
                    disabled={locked || !!draft.recordId}
                    placeholder="did:…"
                  />
                </div>
              )}
            </div>
            {descriptor.schema && draft.dataFormat === 'application/json' && (
              <div className="protocol-editor-switch">
                <button
                  type="button"
                  className={!raw ? 'selected' : ''}
                  aria-pressed={!raw}
                  disabled={locked}
                  onClick={() => setRaw(false)}
                >
                  Fields
                </button>
                <button
                  type="button"
                  className={raw ? 'selected' : ''}
                  aria-pressed={raw}
                  disabled={locked}
                  onClick={() => setRaw(true)}
                >
                  JSON
                </button>
              </div>
            )}
            {draft.dataFormat === 'text/plain' ? (
              <div className="schema-field">
                <label htmlFor="record-text">Record text</label>
                <textarea
                  id="record-text"
                  value={typeof draft.data === 'string' ? draft.data : ''}
                  onChange={e => changeDraft({ data: e.target.value })}
                  rows={8}
                  disabled={locked}
                />
              </div>
            ) : !raw && descriptor.schema ? (
              <SchemaFields
                key={`${detail.id}:${draft.path}:${draft.idempotencyKey}`}
                schema={descriptor.schema}
                name="Record fields"
                value={draft.data}
                onChange={data => changeDraft({ data })}
                disabled={locked || (!!draft.recordId && descriptor.immutable)}
              />
            ) : (
              <>
                <p className="field-hint">
                  {descriptor.schema
                    ? 'Edit the complete payload as JSON.'
                    : 'This definition has no bundled field schema. Enter JSON; protocol constraints still apply.'}
                </p>
                <JsonInput
                  key={`${detail.id}:${draft.path}:${draft.idempotencyKey}:raw`}
                  value={draft.data}
                  onChange={data => changeDraft({ data })}
                  disabled={locked}
                  required
                />
              </>
            )}
            {descriptor.tagsSchema && (
              <>
                <p className="field-hint">
                  Tags are query metadata and may be visible outside the encrypted record payload.
                </p>
                <SchemaFields
                  key={`${draft.idempotencyKey}:tags`}
                  schema={descriptor.tagsSchema}
                  name="Record tags"
                  value={draft.tags || {}}
                  onChange={tags => changeDraft({ tags: object(tags) })}
                  disabled={locked}
                />
              </>
            )}
            <details className="protocol-metadata">
              <summary>Record metadata</summary>
              {!descriptor.role && (
                <div className="schema-field">
                  <label htmlFor="record-recipient">Recipient DID (optional)</label>
                  <input
                    id="record-recipient"
                    value={draft.recipient || ''}
                    onChange={e => changeDraft({ recipient: e.target.value || undefined })}
                    disabled={locked || !!draft.recordId}
                    placeholder="Only if the protocol requires a recipient"
                  />
                </div>
              )}
              {descriptor.roles.length > 0 && (
                <div className="schema-field">
                  <label htmlFor="record-role">Act using a protocol role</label>
                  <select
                    id="record-role"
                    value={draft.protocolRole || ''}
                    onChange={e => changeDraft({ protocolRole: e.target.value || undefined })}
                    disabled={locked}
                  >
                    <option value="">Owner / delegated access</option>
                    {descriptor.roles.map(role => (
                      <option key={role} value={role}>
                        {role}
                      </option>
                    ))}
                  </select>
                  <small className="field-hint">
                    Selecting a role does not grant it. The DWN checks your assignment.
                  </small>
                </div>
              )}
              <div className="schema-field">
                <label htmlFor="record-format">Data format</label>
                <select
                  id="record-format"
                  value={draft.dataFormat || preferredFormat(descriptor)}
                  onChange={e =>
                    changeDraft({ dataFormat: e.target.value, data: e.target.value === 'text/plain' ? '' : {} })
                  }
                  disabled={locked || !!draft.recordId}
                >
                  {descriptor.dataFormats.map(format => (
                    <option key={format} disabled={!['application/json', 'text/plain'].includes(format)}>
                      {format}
                    </option>
                  ))}
                </select>
              </div>
              {!descriptor.tagsSchema && (
                <JsonInput
                  label="Tags JSON (optional)"
                  value={draft.tags}
                  expectedType="object"
                  onChange={tags => changeDraft({ tags: tags === undefined ? undefined : object(tags) })}
                  disabled={locked}
                />
              )}
            </details>
            {!!draft.recordId && descriptor.immutable && (
              <p className="protocol-access-note">
                This protocol makes records immutable. Create a new record instead of changing this one.
              </p>
            )}
            <div className="protocol-form-actions">
              <span className="protocol-muted">
                {requiresAccess
                  ? 'Your draft stays here during wallet approval.'
                  : pendingSave
                    ? 'This draft is locked until the original save is confirmed.'
                    : 'Only a confirmed remote write is marked saved.'}
              </span>
              <button
                className="button primary"
                disabled={saving || !allowEdit || (!!draft.recordId && descriptor.immutable)}
              >
                {saving ? (
                  <LoaderCircle className="spin" size={15} />
                ) : requiresAccess ? (
                  <Wallet size={15} />
                ) : (
                  <Check size={15} />
                )}{' '}
                {requiresAccess ? 'Approve access to save' : pendingSave ? 'Retry save' : 'Save record'}
              </button>
            </div>
          </form>
        ) : (
          <div className="protocol-records">
            <div className="protocol-records-heading">
              <h3>
                Records <span>{records.length}</span>
              </h3>
              {detail.authorized && (
                <button className="text-button" disabled={loadingRecords} onClick={() => void loadRecords()}>
                  Refresh
                </button>
              )}
            </div>
            {records.length > 3 && (
              <label className="protocol-search">
                <Search size={15} />
                <input
                  aria-label="Filter records"
                  value={recordQuery}
                  onChange={e => setRecordQuery(e.target.value)}
                  placeholder="Filter loaded records"
                />
              </label>
            )}
            {loadingRecords ? (
              <p className="protocol-muted">
                <LoaderCircle className="spin" size={15} />
                Reading your records…
              </p>
            ) : shownRecords.length ? (
              shownRecords.map(record => (
                <details className="protocol-record-card" key={record.id}>
                  <summary>
                    <div>
                      <strong>{displayRecord(record)}</strong>
                      <p>{describeRecord(record)}</p>
                    </div>
                    <ArrowRight size={16} />
                  </summary>
                  <dl>
                    <div>
                      <dt>Record ID</dt>
                      <dd>
                        <code>{record.id}</code>
                      </dd>
                    </div>
                    {record.contextId && (
                      <div>
                        <dt>Context ID</dt>
                        <dd>
                          <code>{record.contextId}</code>
                        </dd>
                      </div>
                    )}
                    <div>
                      <dt>Updated</dt>
                      <dd>{record.updatedAt ? new Date(record.updatedAt).toLocaleString() : 'Not provided'}</dd>
                    </div>
                  </dl>
                  <pre>{typeof record.data === 'string' ? record.data : JSON.stringify(record.data, null, 2)}</pre>
                  {!record.immutable && descriptor?.supported && (
                    <button className="text-button" onClick={() => newRecord(record)}>
                      <Pencil size={14} />
                      Edit record
                    </button>
                  )}
                </details>
              ))
            ) : (
              <div className="protocol-records-empty">
                <Database size={23} />
                <p>
                  {requiresAccess
                    ? 'Approve wallet access to see records in this protocol.'
                    : 'No records were returned for this type.'}
                </p>
              </div>
            )}
            {nextCursor && (
              <div className="protocol-load-more">
                <button
                  className="button secondary"
                  disabled={loadingRecords}
                  onClick={() => void loadRecords(nextCursor)}
                >
                  {loadingRecords ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />}Load more records
                </button>
              </div>
            )}
            {incomplete && (
              <p className="protocol-access-note">This is a bounded result set; more records may exist.</p>
            )}
          </div>
        )}
        <details className="protocol-definition">
          <summary>
            <Code2 size={15} />
            Read the protocol definition and field schema
          </summary>
          <p>
            The protocol controls relationships and permissions. The JSON schema describes fields inside the selected
            record.
          </p>
          <h4>Protocol definition</h4>
          <pre>{JSON.stringify(detail.definition, null, 2)}</pre>
          {descriptor?.schema && (
            <>
              <h4>Payload schema{descriptor.schemaUri ? ` · ${descriptor.schemaUri}` : ''}</h4>
              <pre>{JSON.stringify(descriptor.schema, null, 2)}</pre>
            </>
          )}
          {descriptor && (
            <>
              <h4>Path rules</h4>
              <pre>{JSON.stringify(descriptor.rules, null, 2)}</pre>
            </>
          )}
        </details>
      </>
    );
  }

  function renderWorkspaceBody() {
    if (!connected) {
      return (
        <div className="protocol-connect">
          <Wallet size={32} />
          <h2>A place for more than conversation.</h2>
          <p>Connect your wallet to browse protocols, grant access, and create records in your own data store.</p>
          <button className="button primary" onClick={() => onAuthorize()}>
            Connect Enbox Wallet
            <ArrowRight size={15} />
          </button>
        </div>
      );
    }
    if (showImport) {
      return (
        <form className="protocol-import" onSubmit={e => void importProtocol(e)}>
          <h2>Bring a protocol definition.</h2>
          <p>
            Paste a definition, or a bundle with <code>definition</code> and <code>schemas</code>. Schema keys are the
            URIs referenced by each record type. Importing does not grant access or install it in your Enbox Node.
          </p>
          <label htmlFor="protocol-import-json">Protocol definition JSON</label>
          <textarea
            id="protocol-import-json"
            value={importText}
            onChange={e => setImportText(e.target.value)}
            rows={15}
            spellCheck={false}
            required
            placeholder={
              '{\n  "definition": { "protocol": "https://example.com/my-protocol", ... },\n  "schemas": { "https://example.com/schema": { ... } }\n}'
            }
          />
          <div className="protocol-form-actions">
            <button className="button secondary" type="button" onClick={() => setShowImport(false)}>
              Cancel
            </button>
            <button className="button primary" disabled={importing || !importText.trim()}>
              {importing ? <LoaderCircle className="spin" size={15} /> : <Upload size={15} />}Read definition
            </button>
          </div>
        </form>
      );
    }
    return (
      <>
        <div className="starter-packs-section" data-testid="starter-module-packs">
          <div className="starter-packs-header">
            <h2>
              <Sparkles size={14} style={{ marginRight: '6px' }} />
              Module directory
            </h2>
            <span>Choose which modules to grant access to.</span>
          </div>
          <div className="starter-packs-grid">
            {PROTOCOL_CATALOG.map(pack => {
              const match = catalog.find(item => item.protocol === pack.definition.module);
              const authorized = Boolean(match?.authorized);
              return (
                <article className="starter-pack-card" key={pack.id} data-testid={`starter-pack-${pack.id}`}>
                  <div>
                    <div className="starter-pack-top">
                      <strong>{pack.label}</strong>
                      <span className="starter-pack-badge">
                        <Lock size={10} style={{ marginRight: '3px' }} />
                        {match?.installed === true
                          ? 'Installed'
                          : match?.installed === false
                            ? 'Not installed'
                            : 'Available'}
                      </span>
                    </div>
                    <p>{pack.description}</p>
                  </div>
                  <div className="starter-pack-actions">
                    <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>
                      {authorized ? 'Active in wallet' : 'Requires wallet approval'}
                    </span>
                    <button
                      type="button"
                      className={authorized ? 'button secondary' : 'button primary'}
                      disabled={pendingSave}
                      onClick={() => openStarterPack(pack)}
                    >
                      {authorized ? <FolderOpen size={13} /> : <Plus size={13} />}
                      {authorized ? 'Open module' : 'Allow access'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
        <div className="protocol-layout">
          <aside className="protocol-catalog">
            <label className="protocol-search">
              <Search size={15} />
              <input
                aria-label="Search protocols"
                placeholder="Find a protocol"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
            </label>
            <div className="protocol-catalog-label">AVAILABLE PROTOCOLS</div>
            {loading && !catalog.length ? (
              <p className="protocol-muted">
                <LoaderCircle className="spin" size={16} />
                Reading protocols…
              </p>
            ) : (
              filtered.map(protocol => (
                <button
                  className={`protocol-choice ${selected === protocol.id ? 'selected' : ''}`}
                  key={protocol.id}
                  disabled={pendingSave}
                  onClick={() => select(protocol.id)}
                >
                  <span className="protocol-choice-icon">
                    <Layers3 size={19} />
                  </span>
                  <span>
                    <strong>{protocol.label}</strong>
                    <small>
                      {protocol.authorized
                        ? 'Wallet access approved'
                        : protocol.source === 'imported'
                          ? 'Imported definition'
                          : 'Ready to explore'}
                    </small>
                  </span>
                  {protocol.authorized && <ShieldCheck size={15} />}
                </button>
              ))
            )}
            {!loading && !filtered.length && <p className="protocol-muted">No matching protocols.</p>}
          </aside>
          <div className="protocol-content">{renderProtocolContent()}</div>
        </div>
      </>
    );
  }

  return (
    <section className="protocol-workspace" aria-label="Your data">
      <header className="protocol-heading">
        <div>
          <button className="text-button" onClick={onBack}>
            <ArrowLeft size={15} />
            All collections
          </button>
          <h1>Edit records</h1>
          <p>
            Inspect how a collection is defined, then add or edit its records. Your Enbox Wallet decides what Briand can
            access.
          </p>
        </div>
        <button
          className="button secondary"
          onClick={() => {
            setShowImport(!showImport);
            setError('');
          }}
          disabled={!connected}
        >
          <Upload size={15} />
          Import definition
        </button>
      </header>
      {error && (
        <div className="protocol-error" role="alert">
          <div>
            <span>{error}</span>
            {fieldIssues.length > 0 && (
              <ul className="protocol-field-errors">
                {fieldIssues.map((issue, index) => (
                  <li key={index}>
                    <code>{issue.path || 'Record'}</code>: {issue.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button className="icon-button" aria-label="Dismiss data error" onClick={() => setError('')}>
            <X size={15} />
          </button>
        </div>
      )}
      {success && (
        <div className="protocol-success" role="status">
          <Check size={16} />
          {success}
        </div>
      )}
      {renderWorkspaceBody()}
    </section>
  );
}
