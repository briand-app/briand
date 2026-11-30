import { useEffect, useState } from 'react';
import { ChevronRight, Download, LoaderCircle } from 'lucide-react';
import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
import { isImageAttachment, validAttachmentId } from '@briand/shared/attachments';
import { appPathParent } from '@briand/shared/personal-apps';
import { isRecord, type ProtocolDetail } from '@briand/shared/record-schema';
import { browserAttachments } from './attachment-store';
import { browserProtocols } from './enbox-client';
import { backgroundApi, browserBackground, useBackgroundConnection } from './background-client';
import { plural, recordFacts, recordTitle, typeLabel } from '@briand/shared/record-display';
import './records.css';
import { errorText, timeAgo } from './ui';
import { withApprovalReason } from './wallet-approval';
import { watchChanges } from './change-stream';

/** A record type, and the types stored beneath each of its records. */
interface Level { detail: ProtocolDetail; path: string; children: Level[] }
type Row = { id: string; contextId?: string; updatedAt?: string; createdAt?: string; data: unknown };
type Page = { records: Row[]; nextCursor?: string };

const browsable = (detail: ProtocolDetail) => new Set(detail.paths.filter(path => path.supported && !path.role).map(path => path.path));
function nested(detail: ProtocolDetail, path: string, own: Set<string>): Level {
  const children = [...own].filter(child => { const parent = appPathParent(detail, child); return parent?.module === detail.protocol && parent.path === path; });
  return { detail, path, children: children.map(child => nested(detail, child, own)) };
}

/**
 * The module's record types as a tree. A composed module keeps its records under
 * another module's records (Transactions under Financial Accounts), so those
 * parents become the top level and the module's own type sits beneath them.
 */
async function recordTree(detail: ProtocolDetail): Promise<Level[]> {
  const own = browsable(detail);
  const roots: Level[] = [];
  for (const path of own) {
    let parent = appPathParent(detail, path);
    if (parent?.module === detail.protocol && own.has(parent.path)) continue;
    let level: Level | undefined = nested(detail, path, own);
    for (let hops = 0; parent && level && hops < 4; hops++) {
      const owner: ProtocolDetail = parent.module === detail.protocol ? detail : await browserProtocols.describe(parent.module);
      level = browsable(owner).has(parent.path) ? { detail: owner, path: parent.path, children: [level] } : undefined;
      parent = appPathParent(owner, parent.path);
    }
    if (level) roots.push(level);
  }
  return roots;
}

function collectLevelProtocols(level: Level, acc = new Set<string>()): string[] {
  acc.add(level.detail.protocol);
  for (const child of level.children) collectLevelProtocols(child, acc);
  return [...acc];
}

function Collection({ level, owner, parentContextId, openGroups = false, onAuthorized }: { level: Level; owner: string; parentContextId?: string; openGroups?: boolean; onAuthorized?(): void }) {
  const { detail, path } = level;
  const connection = useBackgroundConnection();
  const [local, setLocal] = useState(detail.authorized);
  const hasAccess = local || connection.owner === owner && connection.modules.includes(detail.protocol);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState<Page>();
  const [pages, setPages] = useState(1);
  const [approving, setApproving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const label = typeLabel(path);

  useEffect(() => {
    if (!hasAccess || denied) return;
    let active = true;
    const load = async () => {
      try {
        let result: Page;
        if (local) {
          const records: Row[] = [];
          let cursor: string | undefined;
          for (let i = 0; i < pages; i++) {
            const next = await browserProtocols.records(detail.id, { path, limit: 100, ...(parentContextId ? { parentContextId } : {}), ...(cursor ? { cursor } : {}) });
            if (!active) return;
            records.push(...next.records);
            cursor = next.nextCursor;
            if (!cursor) break;
          }
          result = { records, nextCursor: cursor };
        } else {
          const query = new URLSearchParams({ module: detail.protocol, path });
          if (parentContextId) query.set('parentContextId', parentContextId);
          result = await backgroundApi<Page>('/records?' + query.toString());
        }
        if (active) { setPage(result); setError(''); }
      } catch (problem) {
        if (!active) return;
        setPage(undefined);
        if ([401, 403].includes(Number((problem as { status?: number })?.status))) { setDenied(true); return; }
        setError(errorText(problem));
      }
    };
    // Deferred one tick, so a mount that is immediately undone (React's development checks) reads nothing.
    const first = setTimeout(() => void load(), 0);
    // No timer: Briand's saves write a receipt, so read again when one is announced, or when
    // the user comes back to the tab (another app may have changed the collection).
    let hiddenAt = 0;
    const visible = () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 30_000) void load();
      hiddenAt = 0;
    };
    const unwatch = watchChanges(owner, 'receipts', () => void load());
    document.addEventListener('visibilitychange', visible);
    return () => { active = false; clearTimeout(first); unwatch(); document.removeEventListener('visibilitychange', visible); };
  }, [local, hasAccess, denied, detail.id, detail.protocol, path, parentContextId, pages, attempt, owner]);

  useEffect(() => {
    setLocal(detail.authorized);
  }, [detail.authorized, detail.protocol]);

  async function authorize() {
    setApproving(true); setError('');
    try {
      const uris = collectLevelProtocols(level);
      await withApprovalReason({ purpose: `Show your ${detail.label} records here in Data.` }, () => browserBackground.authorize(uris, true, 'read'));
      setLocal((await browserProtocols.describe(detail.id)).authorized);
      setDenied(false); setAttempt(value => value + 1);
      onAuthorized?.();
    } catch (problem) { setError(errorText(problem)); }
    finally { setApproving(false); }
  }
  if (!hasAccess || denied) return <div className="background-empty data-access">
    <h3>Allow access to {detail.label}</h3>
    <p>{detail.installed === true
      ? `${detail.label} is installed on your Enbox Node. Allow access so Briand can display your saved records here.`
      : `Your wallet needs to let Briand read ${detail.label} before these records can be shown.`}</p>
    <button className="button primary" disabled={approving} onClick={() => void authorize()}>Allow reading</button>
    {error && <p className="background-error" role="alert">{error}</p>}
  </div>;
  if (error) return <p className="background-error" role="alert">{error} <button className="text-button" onClick={() => setAttempt(value => value + 1)}>Retry</button></p>;
  if (!page) return <p className="record-note" role="status"><LoaderCircle className="spin" size={14}/> Loading {plural(label).toLowerCase()}…</p>;
  if (!page.records.length) return parentContextId
    ? <p className="record-note">No {plural(label).toLowerCase()} yet.</p>
    : <div className="background-empty data-access"><h3>No {plural(label).toLowerCase()} yet</h3>
      <p>Ask Briand to save something here, or use Edit records.</p></div>;
  return <div className="record-list">
    {page.records.map(row => <RecordCard key={row.id} level={level} row={row} owner={owner} defaultOpen={openGroups} onAuthorized={onAuthorized}/>)}
    {page.nextCursor && <button className="text-button" onClick={() => setPages(count => count + 1)}>Show more</button>}
  </div>;
}

function linkedAttachmentIds(data: unknown): string[] {
  if (!isRecord(data) || !Array.isArray(data.sources)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const source of data.sources) {
    if (!isRecord(source) || !validAttachmentId(source.recordId) || seen.has(source.recordId)) continue;
    if (source.moduleUri !== ATTACHMENT_PROTOCOL_URI) continue;
    if (source.modulePath !== undefined && source.modulePath !== 'attachment') continue;
    seen.add(source.recordId);
    ids.push(source.recordId);
    if (ids.length >= 12) break;
  }
  return ids;
}

function LinkedAttachmentGallery({ owner, recordIds }: { owner: string; recordIds: readonly string[] }) {
  const [items, setItems] = useState<Array<{ recordId: string; filename: string; mimeType: string; url: string }>>([]);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const createdUrls: string[] = [];
    void (async () => {
      try {
        if (!await browserAttachments.authorized(owner)) return;
        const loaded: Array<{ recordId: string; filename: string; mimeType: string; url: string }> = [];
        for (const recordId of recordIds) {
          if (!active) break;
          try {
            const file = await browserAttachments.read(owner, recordId, controller.signal);
            if (!active) break;
            if (!isImageAttachment(file.mimeType)) continue;
            const url = URL.createObjectURL(file.blob);
            createdUrls.push(url);
            loaded.push({ recordId, filename: file.filename, mimeType: file.mimeType, url });
          } catch {
            // Skip unavailable or deleted attachment references cleanly.
          }
        }
        if (active) setItems(loaded);
      } catch {
        // Ignore unauthorized or offline attachment reads here.
      }
    })();
    return () => {
      active = false;
      controller.abort();
      for (const url of createdUrls) URL.revokeObjectURL(url);
    };
  }, [owner, recordIds.join(',')]);

  if (!items.length) return null;
  return <div className="record-linked-media" aria-label="Linked images">
    {items.map(item => (
      <figure key={item.recordId} className="record-linked-item">
        <img src={item.url} alt={item.filename} />
        <figcaption>
          <span>{item.filename}</span>
          <a href={item.url} download={item.filename} rel="noopener noreferrer"><Download size={13}/>Download</a>
        </figcaption>
      </figure>
    ))}
  </div>;
}

function RecordCard({ level, row, owner, defaultOpen, onAuthorized }: { level: Level; row: Row; owner: string; defaultOpen: boolean; onAuthorized?(): void }) {
  const [open, setOpen] = useState(defaultOpen);
  const schema = level.detail.paths.find(path => path.path === level.path)?.schema;
  const when = row.updatedAt ?? row.createdAt;
  const title = recordTitle(row.data) ?? `${typeLabel(level.path)}${when ? ' from ' + new Date(when).toLocaleDateString() : ''}`;
  const facts = recordFacts(row.data, schema, { summary: true, limit: 4 });
  // The card's title already names the record, so its field isn't repeated below it.
  const fields = open ? recordFacts(row.data, schema).filter(fact => fact.value !== title) : [];
  const linkedIds = open ? linkedAttachmentIds(row.data) : [];
  return <article className={'record-card' + (open ? ' is-open' : '')}>
    <button type="button" className="record-card-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="record-card-title">
        <strong>{title}</strong>
        {facts.length > 0 && <span className="review-facts">{facts.map(fact => <span key={fact.key} title={fact.label}>{fact.value}</span>)}</span>}
      </span>
      <span className="record-card-meta">{when && timeAgo(when)}<ChevronRight size={15}/></span>
    </button>
    {open && <div className="record-card-body">
      {linkedIds.length > 0 && <LinkedAttachmentGallery owner={owner} recordIds={linkedIds}/>}
      {fields.length > 0 && <dl className="record-fields">{fields.map(fact => <div key={fact.key}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl>}
      {row.contextId && level.children.map(child => <section key={child.detail.protocol + child.path} className="record-children">
        <h4>{child.detail.protocol === level.detail.protocol ? plural(typeLabel(child.path)) : `${plural(typeLabel(child.path))} in ${child.detail.label}`}</h4>
        <Collection level={child} owner={owner} parentContextId={row.contextId} onAuthorized={onAuthorized}/>
      </section>)}
    </div>}
  </article>;
}

/** Every record in a module, organised the way the module nests them. */
export default function DataRecords({ detail, owner, onAuthorized }: { detail: ProtocolDetail; owner: string; onAuthorized?(): void }) {
  const [roots, setRoots] = useState<Level[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setRoots(undefined); setError('');
    recordTree(detail).then(tree => { if (active) setRoots(tree); },
      problem => { if (active) setError(errorText(problem)); });
    return () => { active = false; };
  }, [detail]);
  if (error) return <p className="background-error" role="alert">{error}</p>;
  if (!roots) return <p className="record-note" role="status"><LoaderCircle className="spin" size={14}/> Loading records…</p>;
  if (!roots.length) return <p className="background-muted">These records need a dedicated editor. Use Edit records to inspect them.</p>;
  return <div className="record-tree">{roots.map(root => {
    const foreign = root.detail.protocol !== detail.protocol;
    const heading = foreign ? `${detail.label} is organised by ${typeLabel(root.path).toLowerCase()} in ${root.detail.label}` : roots.length > 1 ? plural(typeLabel(root.path)) : '';
    return <section key={root.detail.protocol + root.path} className="record-root">
      {heading && <h4>{heading}</h4>}
      <Collection level={root} owner={owner} openGroups={foreign} onAuthorized={onAuthorized}/>
    </section>;
  })}</div>;
}
