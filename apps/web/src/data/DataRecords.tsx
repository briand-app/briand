import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Download, LoaderCircle } from 'lucide-react';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI, isSafeInlineImageMime } from '@briand/shared/files-protocol';
import { validAttachmentId } from '@briand/shared/attachments';
import { appPathParent } from '@briand/shared/personal-apps';
import { moduleParentSetup } from '@briand/shared/module-directory';
import { isRecord, type ProtocolDetail } from '@briand/shared/record-schema';
import { browserAttachments } from '../attachment-store';
import { browserProtocols } from '../enbox';
import { backgroundApi, browserBackground, useBackgroundConnection } from '../background-client';
import { plural, recordFacts, recordTitle, typeLabel } from '@briand/shared/record-display';
import './records.css';
import {
  ItemBrowser,
  ItemPreview,
  MapLink,
  RecipeInstructions,
  collectionKind,
  type LibraryRow as Row,
} from './LibraryViews';
import { errorText, timeAgo } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import { watchChanges } from '../change-stream';

/** A record type, and the types stored beneath each of its records. */
interface Level {
  detail: ProtocolDetail;
  path: string;
  children: Level[];
}
type Page = { records: Row[]; nextCursor?: string };

const browsable = (detail: ProtocolDetail) =>
  new Set(detail.paths.filter(path => path.supported && !path.role).map(path => path.path));
function nested(detail: ProtocolDetail, path: string, own: Set<string>): Level {
  const children = [...own].filter(child => {
    const parent = appPathParent(detail, child);
    return parent?.module === detail.protocol && parent.path === path;
  });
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
      const owner: ProtocolDetail =
        parent.module === detail.protocol ? detail : await browserProtocols.describe(parent.module);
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

function Collection({
  level,
  owner,
  parentContextId,
  openGroups = false,
  secondary = false,
  targetDetail,
  focusedRecordId,
  focusedRecordPath,
  focusedRecordParent,
  onFocusedRecordResolved,
  onAuthorized,
  onOpenModule,
}: {
  level: Level;
  owner: string;
  parentContextId?: string;
  openGroups?: boolean;
  secondary?: boolean;
  targetDetail?: ProtocolDetail;
  focusedRecordId?: string;
  focusedRecordPath?: string;
  focusedRecordParent?: string;
  onFocusedRecordResolved?(found: boolean): void;
  onAuthorized?(): void;
  onOpenModule?(protocol: string): void;
}) {
  const { detail, path } = level;
  const connection = useBackgroundConnection();
  const [local, setLocal] = useState(detail.authorized);
  const hasAccess = local || (connection.owner === owner && connection.modules.includes(detail.protocol));
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState<Page>();
  const [pages, setPages] = useState(1);
  const [approving, setApproving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const label = typeLabel(path);
  const foreignParent = Boolean(targetDetail && targetDetail.protocol !== detail.protocol);
  const matchesTargetPath = !focusedRecordPath || focusedRecordPath === path;
  const targetRecordMatch =
    focusedRecordId && matchesTargetPath ? page?.records.find(row => row.id === focusedRecordId) : undefined;

  // Auto-advance pages (bounded to 10 pages) when a deep-linked record isn't on page 1 yet.
  useEffect(() => {
    if (!focusedRecordId || !page || targetRecordMatch) return;
    if (page.nextCursor && pages < 10) {
      setPages(count => count + 1);
      return;
    }
    if (!level.children.length) {
      onFocusedRecordResolved?.(false);
    }
  }, [focusedRecordId, page, targetRecordMatch, pages, level.children.length, onFocusedRecordResolved]);

  useEffect(() => {
    if (targetRecordMatch) {
      onFocusedRecordResolved?.(true);
    }
  }, [targetRecordMatch, onFocusedRecordResolved]);

  useEffect(() => {
    if (!hasAccess || denied) return;
    let active = true;
    let loadSeq = 0;
    const load = async () => {
      const seq = ++loadSeq;
      try {
        const records: Row[] = [];
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        for (let i = 0; i < pages; i++) {
          const next = local
            ? await browserProtocols.records(detail.id, {
                path,
                limit: 100,
                ...(parentContextId ? { parentContextId } : {}),
                ...(cursor ? { cursor } : {}),
              })
            : await backgroundApi<Page>(
                `/records?${new URLSearchParams({
                  module: detail.protocol,
                  path,
                  ...(parentContextId ? { parentContextId } : {}),
                  ...(cursor ? { cursor } : {}),
                })}`,
              );
          if (!active || seq !== loadSeq) return;
          records.push(...next.records);
          cursor = next.nextCursor;
          if (!cursor || seenCursors.has(cursor)) {
            cursor = undefined;
            break;
          }
          seenCursors.add(cursor);
        }
        const seenIds = new Set<string>();
        const result: Page = {
          records: local
            ? records
            : records.filter(row => (seenIds.has(row.id) ? false : Boolean(seenIds.add(row.id)))),
          nextCursor: cursor,
        };
        if (active && seq === loadSeq) {
          setPage(result);
          setError('');
        }
      } catch (problem) {
        if (!active || seq !== loadSeq) return;
        setPage(undefined);
        if ([401, 403].includes(Number((problem as { status?: number })?.status))) {
          setDenied(true);
          return;
        }
        setError(errorText(problem));
      }
    };
    // Deferred one tick, so a mount that is immediately undone (React's development checks) reads nothing.
    const first = setTimeout(() => void load(), 0);
    // No timer: Briand's saves write a receipt, so read again when one is announced, or when
    // the user comes back to the tab (another app may have changed the collection).
    let hiddenAt = 0;
    const visible = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt && Date.now() - hiddenAt > 30_000) void load();
      hiddenAt = 0;
    };
    const unwatch = watchChanges(owner, 'receipts', () => void load());
    document.addEventListener('visibilitychange', visible);
    return () => {
      active = false;
      clearTimeout(first);
      unwatch();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [local, hasAccess, denied, detail.id, detail.protocol, path, parentContextId, pages, attempt, owner]);

  useEffect(() => {
    setLocal(detail.authorized);
  }, [detail.authorized, detail.protocol]);

  async function authorize() {
    setApproving(true);
    setError('');
    try {
      const uris = collectLevelProtocols(level);
      await withApprovalReason({ purpose: `Show your ${detail.label} items in your Library.` }, () =>
        browserBackground.authorize(uris, true, 'read'),
      );
      setLocal((await browserProtocols.describe(detail.id)).authorized);
      setDenied(false);
      setAttempt(value => value + 1);
      onAuthorized?.();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setApproving(false);
    }
  }
  if (secondary && !focusedRecordId && (!hasAccess || denied || (page && !page.records.length && !error))) return null;
  if (!hasAccess || denied)
    return (
      <div className="empty-box data-access">
        <h3>{foreignParent ? `Start with ${detail.label} first` : `Allow access to ${detail.label}`}</h3>
        <p>
          {foreignParent
            ? `${targetDetail!.label} records live under a ${label.toLowerCase()} in ${detail.label}. Choose or create a ${label.toLowerCase()} in ${detail.label}, or allow reading both collections together.`
            : detail.installed === true
              ? `${detail.label} is installed on your Enbox Node. Allow access so Briand can display your saved records here.`
              : `Your wallet needs to let Briand read ${detail.label} before these records can be shown.`}
        </p>
        <div className="review-actions">
          {foreignParent && onOpenModule && (
            <button type="button" className="button secondary" onClick={() => onOpenModule(detail.protocol)}>
              Open {detail.label}
            </button>
          )}
          <button className="button primary" disabled={approving} onClick={() => void authorize()}>
            {foreignParent ? `Allow ${detail.label} and ${targetDetail!.label}` : 'Allow reading'}
          </button>
        </div>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  if (error)
    return (
      <p className="inline-error" role="alert">
        {error}{' '}
        <button className="text-button" onClick={() => setAttempt(value => value + 1)}>
          Retry
        </button>
      </p>
    );
  if (!page)
    return (
      <p className="record-note" role="status">
        <LoaderCircle className="spin" size={14} /> Loading {plural(label).toLowerCase()}…
      </p>
    );
  if (!page.records.length)
    return parentContextId ? (
      <p className="record-note">No {plural(label).toLowerCase()} yet.</p>
    ) : (
      <div className="empty-box data-access">
        <h3>No {plural(label).toLowerCase()} yet</h3>
        <p>
          {foreignParent
            ? `Add a ${label.toLowerCase()} in ${detail.label} first, then attach ${targetDetail!.label.toLowerCase()} records beneath it.`
            : 'Ask Briand to save something here.'}
        </p>
        {foreignParent && onOpenModule && (
          <div className="review-actions">
            <button type="button" className="button secondary" onClick={() => onOpenModule(detail.protocol)}>
              Open {detail.label}
            </button>
          </div>
        )}
      </div>
    );
  const card = (row: Row) => (
    <RecordCard
      key={row.id}
      level={level}
      row={row}
      owner={owner}
      defaultOpen={openGroups}
      focusedRecordId={focusedRecordId}
      focusedRecordPath={focusedRecordPath}
      focusedRecordParent={focusedRecordParent}
      onFocusedRecordResolved={onFocusedRecordResolved}
      onAuthorized={onAuthorized}
      onOpenModule={onOpenModule}
    />
  );
  return (
    <div className="record-list">
      {parentContextId || foreignParent || path === 'state' ? (
        page.records.map(card)
      ) : (
        <ItemBrowser key={focusedRecordId} detail={detail} path={path} records={page.records} more={!!page.nextCursor}>
          {card}
        </ItemBrowser>
      )}
      {page.nextCursor && (
        <button className="text-button" onClick={() => setPages(count => count + 1)}>
          Show more
        </button>
      )}
    </div>
  );
}

type LinkedFileRef = { recordId: string; kind: 'files-v1' | 'attachment' };

function linkedFileRefs(data: unknown): LinkedFileRef[] {
  if (!isRecord(data)) return [];
  const refs: LinkedFileRef[] = [];
  const seen = new Set<string>();
  const inspect = (candidate: unknown) => {
    if (!isRecord(candidate) || !validAttachmentId(candidate.recordId)) return;
    let kind: 'files-v1' | 'attachment' | undefined;
    if (
      candidate.moduleUri === FILES_PROTOCOL_URI &&
      (candidate.modulePath === undefined || candidate.modulePath === 'file')
    ) {
      kind = 'files-v1';
    } else if (
      candidate.moduleUri === BRIAND_PROTOCOL_URI &&
      (candidate.modulePath === undefined || candidate.modulePath === 'attachment')
    ) {
      kind = 'attachment';
    }
    if (!kind) return;
    const key = `${kind}:${candidate.recordId}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ recordId: candidate.recordId, kind });
  };
  const fields = [
    'sources',
    'files',
    'attachments',
    'photos',
    'images',
    'documents',
    'receiptFile',
    'documentFile',
    'file',
    'geometryFile',
  ];
  for (const field of fields) {
    const val = data[field];
    if (Array.isArray(val)) {
      for (const entry of val) {
        inspect(entry);
        if (refs.length >= 12) return refs;
      }
    } else if (isRecord(val)) {
      inspect(val);
      if (refs.length >= 12) return refs;
    }
  }
  return refs;
}

type LinkedMediaItem = { recordId: string; filename: string; mimeType: string; url: string; inlineImage: boolean };

function LinkedAttachmentGallery({ owner, refs }: { owner: string; refs: readonly LinkedFileRef[] }) {
  const [items, setItems] = useState<LinkedMediaItem[]>([]);
  const renderedUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    const keep = new Set(items.map(item => item.url));
    for (const prev of renderedUrlsRef.current) if (!keep.has(prev)) URL.revokeObjectURL(prev);
    renderedUrlsRef.current = [...keep];
  }, [items]);
  useEffect(() => () => renderedUrlsRef.current.splice(0).forEach(url => URL.revokeObjectURL(url)), []);

  const refsKey = refs.map(r => `${r.kind}:${r.recordId}`).join(',');
  useEffect(() => {
    let active = true;
    let committed = false;
    const controller = new AbortController();
    const createdUrls: string[] = [];
    const revokeCreated = () => createdUrls.splice(0).forEach(url => URL.revokeObjectURL(url));
    void (async () => {
      try {
        const loaded: LinkedMediaItem[] = [];
        for (const ref of refs) {
          if (!active) break;
          try {
            const file =
              ref.kind === 'files-v1'
                ? await browserAttachments.readPortableFile(owner, ref.recordId, controller.signal)
                : await browserAttachments.read(owner, ref.recordId, controller.signal);
            if (!active) break;
            const inlineImage = isSafeInlineImageMime(file.mimeType);
            // Non-raster files (PDF, SVG, HTML, binaries) use octet-stream blob URLs for download only (prevents stored XSS).
            const safeBlob = inlineImage ? file.blob : file.blob.slice(0, file.blob.size, 'application/octet-stream');
            const url = URL.createObjectURL(safeBlob);
            createdUrls.push(url);
            loaded.push({ recordId: ref.recordId, filename: file.filename, mimeType: file.mimeType, url, inlineImage });
          } catch {
            // Skip unavailable, unauthorized, or deleted file references cleanly.
          }
        }
        if (active) {
          committed = true;
          setItems(loaded);
        } else revokeCreated();
      } catch {
        revokeCreated();
      }
    })();
    return () => {
      active = false;
      controller.abort();
      if (!committed) revokeCreated();
    };
  }, [owner, refsKey]);

  if (!items.length) return null;
  return (
    <div className="record-linked-media" aria-label="Linked files">
      {items.map(item => (
        <figure key={item.recordId} className="record-linked-item">
          {item.inlineImage ? <img src={item.url} alt={item.filename} /> : null}
          <figcaption>
            <span>{item.filename}</span>
            <a href={item.url} download={item.filename} rel="noopener noreferrer">
              <Download size={13} />
              Download
            </a>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

function RecordCard({
  level,
  row,
  owner,
  defaultOpen,
  focusedRecordId,
  focusedRecordPath,
  focusedRecordParent,
  onFocusedRecordResolved,
  onAuthorized,
  onOpenModule,
}: {
  level: Level;
  row: Row;
  owner: string;
  defaultOpen: boolean;
  focusedRecordId?: string;
  focusedRecordPath?: string;
  focusedRecordParent?: string;
  onFocusedRecordResolved?(found: boolean): void;
  onAuthorized?(): void;
  onOpenModule?(protocol: string): void;
}) {
  const isCited = Boolean(
    focusedRecordId && row.id === focusedRecordId && (!focusedRecordPath || focusedRecordPath === level.path),
  );
  const isParentOfCited = Boolean(
    row.contextId &&
      focusedRecordParent &&
      (row.contextId === focusedRecordParent || focusedRecordParent.startsWith(`${row.contextId}/`)),
  );
  const shouldOpenForCitation =
    isCited || isParentOfCited || Boolean(focusedRecordId && level.children.length > 0 && !focusedRecordParent);
  const [open, setOpen] = useState(defaultOpen || shouldOpenForCitation);
  useEffect(() => {
    if (shouldOpenForCitation) setOpen(true);
  }, [shouldOpenForCitation]);
  useEffect(() => {
    if (!isCited) return;
    const frame = window.requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`[data-record-id="${CSS.escape(row.id)}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.focus({ preventScroll: false });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isCited, row.id]);
  const schema = level.detail.paths.find(path => path.path === level.path)?.schema;
  const when = row.updatedAt ?? row.createdAt;
  const title =
    recordTitle(row.data) ?? `${typeLabel(level.path)}${when ? ' from ' + new Date(when).toLocaleDateString() : ''}`;
  const kind = collectionKind(level.detail, level.path);
  const item = isRecord(row.data) ? row.data : {};
  const facts = kind ? [] : recordFacts(row.data, schema, { summary: true, limit: 4 });
  // The card's title already names the record, so its field isn't repeated below it.
  const fields = open
    ? recordFacts(row.data, schema).filter(
        fact =>
          fact.value !== title &&
          !(
            kind === 'recipes' &&
            (fact.key === 'ingredients' || fact.key === 'steps') &&
            Array.isArray(item[fact.key])
          ),
      )
    : [];
  const linkedRefs = open ? linkedFileRefs(row.data) : [];
  return (
    <article
      className={'record-card' + (open ? ' is-open' : '') + (isCited ? ' is-cited' : '')}
      data-record-id={row.id}
      data-cited={isCited ? 'true' : undefined}
      tabIndex={isCited ? -1 : undefined}
    >
      <button type="button" className="record-card-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {kind ? (
          <ItemPreview kind={kind} item={item} title={title} />
        ) : (
          <span className="record-card-title">
            <strong>{title}</strong>
            {facts.length > 0 && (
              <span className="review-facts">
                {facts.map(fact => (
                  <span key={fact.key} title={fact.label}>
                    {fact.value}
                  </span>
                ))}
              </span>
            )}
          </span>
        )}
        <span className="record-card-meta">
          {!kind && when && timeAgo(when)}
          <ChevronRight size={15} />
        </span>
      </button>
      {open && (
        <div className="record-card-body">
          {kind === 'recipes' && <RecipeInstructions item={item} />}
          {kind === 'places' && <MapLink item={item} />}
          {linkedRefs.length > 0 && <LinkedAttachmentGallery owner={owner} refs={linkedRefs} />}
          {fields.length > 0 && (
            <dl className="record-fields">
              {fields.map(fact => (
                <div key={fact.key}>
                  <dt>{fact.label}</dt>
                  <dd>{fact.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {row.contextId &&
            level.children.map(child => (
              <section key={child.detail.protocol + child.path} className="record-children">
                <h4>
                  {child.detail.protocol === level.detail.protocol
                    ? plural(typeLabel(child.path))
                    : `${plural(typeLabel(child.path))} in ${child.detail.label}`}
                </h4>
                <Collection
                  level={child}
                  owner={owner}
                  parentContextId={row.contextId}
                  focusedRecordId={focusedRecordId}
                  focusedRecordPath={focusedRecordPath}
                  focusedRecordParent={focusedRecordParent}
                  onFocusedRecordResolved={onFocusedRecordResolved}
                  onAuthorized={onAuthorized}
                  onOpenModule={onOpenModule}
                />
              </section>
            ))}
        </div>
      )}
    </article>
  );
}

/** Every record in a module, organised the way the module nests them. */
export default function DataRecords({
  detail,
  owner,
  focusedRecordId,
  focusedRecordPath,
  focusedRecordParent,
  onAuthorized,
  onOpenModule,
}: {
  detail: ProtocolDetail;
  owner: string;
  focusedRecordId?: string;
  focusedRecordPath?: string;
  focusedRecordParent?: string;
  onAuthorized?(): void;
  onOpenModule?(protocol: string): void;
}) {
  const [roots, setRoots] = useState<Level[]>();
  const [error, setError] = useState('');
  const [citationState, setCitationState] = useState<'idle' | 'found' | 'missing'>('idle');
  const parentSetup = moduleParentSetup(detail);
  useEffect(() => {
    setCitationState('idle');
  }, [detail.protocol, focusedRecordId, focusedRecordPath, focusedRecordParent]);
  useEffect(() => {
    let active = true;
    setRoots(undefined);
    setError('');
    recordTree(detail).then(
      tree => {
        if (active) setRoots(tree);
      },
      problem => {
        if (active) setError(errorText(problem));
      },
    );
    return () => {
      active = false;
    };
  }, [detail]);
  const handleResolved = useCallback((found: boolean) => {
    setCitationState(prev => (found ? 'found' : prev === 'found' ? 'found' : 'missing'));
  }, []);
  if (error)
    return (
      <p className="inline-error" role="alert">
        {error}
      </p>
    );
  if (!roots)
    return (
      <p className="record-note" role="status">
        <LoaderCircle className="spin" size={14} /> Loading records…
      </p>
    );
  if (!roots.length) return <p className="muted">These records are managed by their dedicated view.</p>;
  return (
    <div className="record-tree">
      {focusedRecordId && citationState === 'missing' && (
        <div className="inline-warning" role="status" data-testid="citation-unavailable">
          <strong>This cited record is no longer available.</strong>
          <p className="field-hint">
            It may have been deleted, belongs to a different collection, or requires wallet access.
          </p>
        </div>
      )}
      {!parentSetup.hasOwnRoot && parentSetup.summary && <p className="muted">{parentSetup.summary}</p>}
      {roots.map((root, index) => {
        const foreign = root.detail.protocol !== detail.protocol;
        const heading = foreign
          ? `${detail.label} is organised by ${typeLabel(root.path).toLowerCase()} in ${root.detail.label}`
          : roots.length > 1 && !collectionKind(detail, root.path)
            ? root.path === 'state'
              ? 'Preferences'
              : plural(typeLabel(root.path))
            : '';
        return (
          <section key={root.detail.protocol + root.path} className="record-root">
            {heading && <h4>{heading}</h4>}
            <Collection
              level={root}
              owner={owner}
              secondary={!foreign && index > 0 && roots[0].detail.protocol === root.detail.protocol}
              openGroups={foreign}
              targetDetail={detail}
              focusedRecordId={focusedRecordId}
              focusedRecordPath={focusedRecordPath}
              focusedRecordParent={focusedRecordParent}
              onFocusedRecordResolved={handleResolved}
              onAuthorized={onAuthorized}
              onOpenModule={onOpenModule}
            />
          </section>
        );
      })}
    </div>
  );
}
