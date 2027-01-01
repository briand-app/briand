import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  LoaderCircle,
  Search,
  LayoutGrid,
  List,
  MessageCircle,
  LockKeyhole,
  MapPinned,
  Library,
  NotebookPen,
  Landmark,
  Files,
  X,
  UserPen,
  BookOpen,
  Bookmark,
  Boxes,
  CalendarDays,
  ChefHat,
  Contact,
  GraduationCap,
  HeartPulse,
  House,
  ListChecks,
  MapPin,
  Notebook,
  Receipt,
  ShoppingBasket,
  TrendingUp,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import type { ProtocolDetail, ProtocolSummary } from '@briand/shared/record-schema';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { appBindingPaths } from '@briand/shared/personal-apps';
import {
  MODULE_CATEGORIES,
  PROFILE_PROTOCOL_URI,
  captureDescriptors,
  isPlatformModule,
  matchesModuleSearch,
  moduleCategory,
} from '@briand/shared/module-directory';
import type { CapturePolicy } from '@briand/shared/workspace-protocol';
import { browserProtocols } from '../enbox';
import { backgroundApi, browserBackground, useBackgroundConnection } from '../background-client';
import { watchChanges } from '../change-stream';
import DataRecords from './DataRecords';
import FilesExplorer from './FilesExplorer';
import { BriandMark } from '../shared/BriandMark';
import { InitialTile, hueClass, PageHeader, errorText, timeAgo } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import './directory.css';

// Give common collections distinct symbols, then fall back to the category
// or the collection initial for custom entries.
const collectionIcons = new Map<string, LucideIcon>([
  ['tasks', ListChecks],
  ['stock-watchlists', TrendingUp],
  ['events', CalendarDays],
  ['bookmarks', Bookmark],
  ['pantry', Boxes],
  ['recipes', ChefHat],
  ['warranties', Receipt],
  ['contacts', Contact],
  ['belongings', House],
  ['places', MapPinned],
  ['media-library', Library],
  ['notebook', NotebookPen],
  ['expenses', Wallet],
  ['bills', Receipt],
  ['financial-accounts', Landmark],
  ['files', Files],
  ['Money', Wallet],
  ['Home', House],
  ['Health', HeartPulse],
  ['Food and shopping', ShoppingBasket],
  ['Plans and tasks', Notebook],
  ['Notes and media', BookOpen],
  ['Work and learning', GraduationCap],
  ['Travel', MapPin],
  ['People and identity', Users],
]);

const guides = new Map<string, [string, string]>([
  ['tasks', ['See what’s due and what you’ve finished.', 'Which of my saved tasks should I tackle first?']],
  ['events', ['Your plans and appointments in date order.', 'What’s on my calendar this week?']],
  [
    'recipes',
    [
      'Find a dish by ingredient or cuisine, then follow the steps as you cook.',
      'Help me pick something to cook from my Recipes collection.',
    ],
  ],
  [
    'expenses',
    [
      'See how your spending adds up by category and currency.',
      'Summarize my saved expenses this month by category and currency.',
    ],
  ],
  ['places', ['Keep favorite spots and places to visit together.', 'Help me plan a day out from my saved places.']],
  ['media-library', ['Browse your books, movies, music and games.', 'Help me pick something from my Media Library.']],
  ['notebook', ['Open a notebook to browse its pages.', 'Help me find a page in my notebooks.']],
]);

function guideFor(item: Pick<ProtocolSummary, 'id' | 'protocol'>) {
  return item.protocol === `https://enbox.id/modules/${item.id}/v1` ? guides.get(item.id) : undefined;
}

function CollectionTile({
  item,
  large,
}: {
  item: Pick<ProtocolSummary, 'id' | 'protocol' | 'label'>;
  large?: boolean;
}) {
  const Icon = collectionIcons.get(item.id) ?? collectionIcons.get(moduleCategory(item.protocol));
  return (
    <InitialTile label={item.label} hueKey={item.protocol} size={large ? 'lg' : 'md'}>
      {Icon && <Icon size={large ? 24 : 18} />}
    </InitialTile>
  );
}

export default function DataDirectoryPanel({
  connected,
  ownerDid,
  onConnect,
  renderApp,
  revision = 0,
  focusedModuleUri,
  focusedRecordId,
  focusedRecordPath,
  focusedRecordParent,
  onSelectModuleUri,
  onCatalogChanged,
  onEditProfile,
  onAsk,
}: {
  connected: boolean;
  ownerDid?: string;
  onConnect(): void;
  renderApp(module: string): ReactNode;
  revision?: number;
  focusedModuleUri?: string;
  focusedRecordId?: string;
  focusedRecordPath?: string;
  focusedRecordParent?: string;
  onSelectModuleUri?(moduleUri?: string): void;
  onCatalogChanged?(): void;
  onEditProfile?(): void;
  onAsk?(prompt: string): void;
}) {
  const backgroundConnection = useBackgroundConnection();
  const [modules, setModules] = useState<ProtocolSummary[]>([]);
  const [policies, setPolicies] = useState<CapturePolicy[]>([]);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [selected, setSelected] = useState<ProtocolDetail>();
  const [libraryTab, setLibraryTab] = useState<'collections' | 'files'>(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('tab') === 'files') return 'files';
    const mod = focusedModuleUri ?? params.get('module');
    return mod === FILES_PROTOCOL_URI || mod === 'files' ? 'files' : 'collections';
  });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [compact, setCompact] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const focusDetail = useRef(false);
  const selection = useRef(0);
  const [loadingDirectory, setLoadingDirectory] = useState(true);
  const workspaceModules = new Set(
    ownerDid && backgroundConnection.owner === ownerDid ? backgroundConnection.modules : [],
  );
  const workspaceModuleKey = [...workspaceModules].sort().join('\0');
  useEffect(
    () => () => {
      selection.current++;
    },
    [],
  );
  useEffect(() => {
    if (!selected) return;
    detailHeading.current?.closest('.view-container')?.scrollTo(0, 0);
    if (focusDetail.current) detailHeading.current?.focus({ preventScroll: true });
    focusDetail.current = false;
  }, [selected?.id]);
  const refresh = useCallback(async () => {
    if (!connected) return;
    try {
      setModules(await browserProtocols.list());
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setLoadingDirectory(false);
    }
    try {
      setPolicies((await backgroundApi<{ policies: CapturePolicy[] }>('/policies')).policies);
    } catch {
      setPolicies([]);
    }
  }, [connected, ownerDid, revision, workspaceModuleKey]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!connected || !ownerDid) return;
    return watchChanges(ownerDid, 'directory', () => {
      void refresh();
    });
  }, [connected, ownerDid, refresh]);
  const refreshSelection = useCallback(
    async (detail?: ProtocolDetail) => {
      await refresh();
      onCatalogChanged?.();
      if (detail) {
        try {
          const updated = await browserProtocols.describe(detail.id);
          setSelected(current => (current?.id === detail.id ? updated : current));
        } catch {
          /* Keep existing selection if refresh race occurs. */
        }
      }
    },
    [refresh, onCatalogChanged],
  );
  const select = useCallback(
    async (module: ProtocolSummary, options?: { fromDeepLink?: boolean }) => {
      const generation = ++selection.current;
      setBusy(module.id);
      setError('');
      setNotice('');
      try {
        const detail = await browserProtocols.describe(module.id);
        if (generation !== selection.current) return;
        if (!options?.fromDeepLink) {
          onSelectModuleUri?.(module.protocol);
          const url = new URL(window.location.href);
          url.searchParams.set('view', 'data');
          url.searchParams.set('module', module.protocol);
          url.searchParams.delete('tab');
          url.searchParams.delete('record');
          url.searchParams.delete('path');
          url.searchParams.delete('parent');
          if (url.href !== window.location.href) window.history.pushState(null, '', url);
        }
        focusDetail.current = !options?.fromDeepLink;
        setSelected(detail);
      } catch (problem) {
        if (generation === selection.current) setError(errorText(problem));
      } finally {
        if (generation === selection.current) setBusy('');
      }
    },
    [onSelectModuleUri],
  );
  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search);
      const mod = params.get('module');
      if (params.get('tab') === 'files' || mod === FILES_PROTOCOL_URI || mod === 'files') {
        setLibraryTab('files');
        setSelected(undefined);
      } else if (!mod) {
        setLibraryTab('collections');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const lastResolvedModule = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!connected) return;
    const params = new URLSearchParams(window.location.search);
    const targetUri = focusedModuleUri ?? params.get('module') ?? undefined;
    if (targetUri === FILES_PROTOCOL_URI || targetUri === 'files') {
      selection.current++;
      lastResolvedModule.current = targetUri;
      setSelected(undefined);
      setLibraryTab('files');
      setError('');
      return;
    }
    if (loadingDirectory) return;
    if (!targetUri) {
      if (lastResolvedModule.current) {
        lastResolvedModule.current = undefined;
        setSelected(undefined);
      }
      if (params.get('tab') === 'files') setLibraryTab('files');
      return;
    }
    setLibraryTab('collections');
    if (selected?.protocol === targetUri || selected?.id === targetUri) {
      lastResolvedModule.current = targetUri;
      return;
    }
    if (!modules.length) return;
    const module = modules.find(item => item.id === targetUri || item.protocol === targetUri);
    lastResolvedModule.current = targetUri;
    if (module) void select(module, { fromDeepLink: true });
    else setError('This collection is unavailable.');
  }, [connected, loadingDirectory, modules, focusedModuleUri, selected?.protocol, selected?.id, select]);
  function switchLibraryTab(nextTab: 'collections' | 'files') {
    selection.current++;
    lastResolvedModule.current = undefined;
    onSelectModuleUri?.(undefined);
    setSelected(undefined);
    setLibraryTab(nextTab);
    setError('');
    setNotice('');
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'data');
    if (nextTab === 'files') url.searchParams.set('tab', 'files');
    else url.searchParams.delete('tab');
    url.searchParams.delete('module');
    url.searchParams.delete('record');
    url.searchParams.delete('path');
    url.searchParams.delete('parent');
    if (url.href !== window.location.href) window.history.pushState(null, '', url);
  }
  function updateFocusedFileRecord(recordId?: string) {
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'data');
    if (recordId) {
      url.searchParams.set('module', FILES_PROTOCOL_URI);
      url.searchParams.set('record', recordId);
      url.searchParams.delete('tab');
    } else {
      url.searchParams.set('tab', 'files');
      url.searchParams.delete('module');
      url.searchParams.delete('record');
      url.searchParams.delete('path');
      url.searchParams.delete('parent');
      onSelectModuleUri?.(undefined);
    }
    if (url.href !== window.location.href) window.history.replaceState(null, '', url);
  }
  function showDirectory() {
    selection.current++;
    lastResolvedModule.current = undefined;
    onSelectModuleUri?.(undefined);
    setSelected(undefined);
    setLibraryTab('collections');
    setError('');
    setNotice('');
    const url = new URL(window.location.href);
    url.searchParams.delete('tab');
    url.searchParams.delete('module');
    url.searchParams.delete('record');
    url.searchParams.delete('path');
    url.searchParams.delete('parent');
    if (url.href !== window.location.href) window.history.pushState(null, '', url);
    requestAnimationFrame(() => searchInput.current?.focus());
  }
  const act = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy('');
    }
  };
  const policy = async (mode: CapturePolicy['mode']) => {
    if (!selected) return;
    await act('policy', async () => {
      const saving = {
        requested: 'when you ask',
        review: 'after you review each save',
        automatic: 'automatically, for routine data',
      }[mode as 'requested'];
      if (mode !== 'disabled')
        await withApprovalReason({ purpose: `Save to ${selected.label} ${saving}.` }, () =>
          browserBackground.authorize([selected.protocol], true, 'write'),
        );
      await backgroundApi('/policies', {
        method: 'POST',
        body: JSON.stringify({ module: selected.protocol, mode, requestId: crypto.randomUUID() }),
      });
      await refresh();
      setNotice(
        mode === 'automatic'
          ? 'Routine saves are automatic. Sensitive or ambiguous changes still need review.'
          : mode === 'review'
            ? 'New saves will wait for your review.'
            : mode === 'requested'
              ? 'Briand will save when you ask.'
              : 'Briand won’t save items from chat to this collection.',
      );
    });
  };
  if (!connected)
    return (
      <section className="page">
        <div className="empty-box">
          <BriandMark className="lively" size={84} />
          <h2>Your library</h2>
          <p>Connect your wallet to see your collections and saved items.</p>
          <button className="button primary" onClick={onConnect}>
            Connect wallet
          </button>
        </div>
      </section>
    );
  // Platform modules (wallet discovery, social graph, live editing) are infrastructure, not collections.
  const listed = modules.filter(module => !isPlatformModule(module.protocol));
  const hasAccess = (module: Pick<ProtocolSummary, 'authorized' | 'protocol'>) =>
    module.authorized || workspaceModules.has(module.protocol);
  const inNode = (module: Pick<ProtocolSummary, 'authorized' | 'installed' | 'protocol'>) =>
    hasAccess(module) || module.installed === true;
  const directoryOrder = (a: ProtocolSummary, b: ProtocolSummary): number => {
    const rank = (module: ProtocolSummary) =>
      module.lastWrite ? 0 : hasAccess(module) ? 1 : module.installed === true ? 2 : 3;
    return rank(a) - rank(b) || (b.lastWrite ?? '').localeCompare(a.lastWrite ?? '') || a.label.localeCompare(b.label);
  };
  const categories = MODULE_CATEGORIES.filter(name => listed.some(module => moduleCategory(module.protocol) === name));
  const term = search.trim().toLowerCase();
  const shown = listed
    .filter(module => (!category || moduleCategory(module.protocol) === category) && matchesModuleSearch(module, term))
    .sort(directoryOrder);
  const available = shown.filter(module => !inNode(module));
  const lockedInstalled = listed.filter(module => module.installed === true && !hasAccess(module));
  const unlockInstalled = async () =>
    act('unlock-all', async () => {
      if (!lockedInstalled.length) return;
      const uris = lockedInstalled.map(module => module.protocol);
      const previewLabels =
        lockedInstalled
          .slice(0, 3)
          .map(module => module.label)
          .join(', ') + (lockedInstalled.length > 3 ? ` and ${lockedInstalled.length - 3} more` : '');
      await withApprovalReason(
        { purpose: `View records in your existing Enbox Node collections (${previewLabels}).` },
        () => browserBackground.authorize(uris, true, 'read'),
      );
      await refreshSelection(selected);
      setNotice(`You can now browse ${uris.length} ${uris.length === 1 ? 'collection' : 'collections'}.`);
    });
  // Browsing everything, what can be added reads by category; a search or a chosen category is one list.
  const sections =
    category || term
      ? [{ title: '', items: available }]
      : categories
          .map(name => ({ title: name, items: available.filter(module => moduleCategory(module.protocol) === name) }))
          .filter(section => section.items.length);
  const groups = [
    { title: 'My collections', sections: [{ title: '', items: shown.filter(inNode) }] },
    { title: 'Available to add', sections },
  ]
    .map(group => ({ ...group, count: group.sections.reduce((total, section) => total + section.items.length, 0) }))
    .filter(group => group.count);
  const moduleNote = (module: ProtocolSummary) =>
    [
      module.lastWrite
        ? `Updated ${timeAgo(module.lastWrite)}`
        : module.authorized
          ? 'No records yet'
          : workspaceModules.has(module.protocol)
            ? 'Ready to browse'
            : module.installed === true
              ? 'Allow access to view'
              : '',
      policies.some(policy => policy.module === module.protocol && policy.mode === 'automatic') ? 'Auto-save on' : '',
    ]
      .filter(Boolean)
      .join(' · ');
  const selectedWrite = modules.find(module => module.id === selected?.id)?.lastWrite;
  const guide = selected && guideFor(selected);
  return (
    <section className="page directory-page" aria-label="Library">
      {!selected && (
        <>
          <PageHeader
            section="data"
            title="Your library"
            description="Find what you’ve saved or explore a new collection."
          />
          <div className="segmented library-tabs" role="tablist" aria-label="Library sections">
            <button
              type="button"
              role="tab"
              aria-selected={libraryTab === 'collections'}
              className={libraryTab === 'collections' ? 'is-active' : undefined}
              onClick={() => switchLibraryTab('collections')}
            >
              Collections
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={libraryTab === 'files'}
              className={libraryTab === 'files' ? 'is-active' : undefined}
              onClick={() => switchLibraryTab('files')}
            >
              Files
            </button>
          </div>
        </>
      )}
      {!selected && libraryTab === 'files' && ownerDid ? (
        <FilesExplorer
          ownerDid={ownerDid}
          focusedRecordId={
            focusedModuleUri === FILES_PROTOCOL_URI || focusedModuleUri === 'files'
              ? focusedRecordId
              : (new URLSearchParams(window.location.search).get('record') ?? undefined)
          }
          onFocusRecordId={updateFocusedFileRecord}
          onAuthorized={() => void refreshSelection()}
          onAsk={onAsk}
        />
      ) : (
        <>
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
          {notice && (
            <p className="inline-notice" role="status">
              {notice}
            </p>
          )}
          <div className={'directory-layout' + (selected ? ' detail-open' : '')}>
            <div className="module-directory" hidden={!!selected} data-layout={compact ? 'list' : 'grid'}>
              <div className="library-toolbar">
                <label className="module-search">
                  <Search size={18} />
                  <input
                    ref={searchInput}
                    aria-label="Filter collections"
                    placeholder="Find a collection…"
                    value={search}
                    onChange={event => setSearch(event.target.value)}
                  />
                  {search && (
                    <button
                      className="icon-button"
                      aria-label="Clear search"
                      onClick={() => {
                        setSearch('');
                        searchInput.current?.focus();
                      }}
                    >
                      <X size={16} />
                    </button>
                  )}
                </label>
                <select
                  aria-label="Filter by category"
                  value={category}
                  onChange={event => setCategory(event.target.value)}
                >
                  <option value="">All categories</option>
                  {categories.map(name => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <div className="segmented is-icons" role="group" aria-label="Collection layout">
                  <button
                    aria-label="Grid view"
                    title="Grid view"
                    aria-pressed={!compact}
                    onClick={() => setCompact(false)}
                  >
                    <LayoutGrid size={17} />
                  </button>
                  <button
                    aria-label="List view"
                    title="List view"
                    aria-pressed={compact}
                    onClick={() => setCompact(true)}
                  >
                    <List size={18} />
                  </button>
                </div>
              </div>
              {loadingDirectory && (
                <p className="directory-message" role="status">
                  Loading collections…
                </p>
              )}
              {!loadingDirectory && !shown.length && (
                <div className="empty-box" role="status">
                  <BriandMark size={68} />
                  <h2>{term || category ? 'No matching collections' : 'No collections available'}</h2>
                  {(term || category) && (
                    <button
                      className="text-button"
                      onClick={() => {
                        setCategory('');
                        setSearch('');
                        searchInput.current?.focus();
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              )}
              {groups.map(group => (
                <div key={group.title} className="directory-group" role="group" aria-label={group.title}>
                  <h2>
                    {group.title} <span>{group.count}</span>
                  </h2>
                  {group.title === 'My collections' && lockedInstalled.length > 0 && (
                    <div
                      className="directory-unlock-banner"
                      role="region"
                      aria-label="Installed collections needing access"
                    >
                      <LockKeyhole size={18} />
                      <span>
                        {lockedInstalled.length}{' '}
                        {lockedInstalled.length === 1 ? 'collection needs' : 'collections need'} permission to show
                        saved items.
                      </span>
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={!!busy}
                        onClick={() => void unlockInstalled()}
                      >
                        {busy === 'unlock-all' ? (
                          <>
                            <LoaderCircle size={13} className="spin" /> Allowing…
                          </>
                        ) : (
                          'Allow access'
                        )}
                      </button>
                    </div>
                  )}
                  {group.sections.map(section => (
                    <Fragment key={section.title || 'all'}>
                      {section.title && <h3 className="directory-category">{section.title}</h3>}
                      <div className="library-shelf">
                        {section.items.map(module => {
                          const accessible = hasAccess(module);
                          const nodePresent = inNode(module);
                          return (
                            <button
                              key={module.id}
                              className={`directory-module ${hueClass(module.protocol)} ${nodePresent ? 'owned' : 'available'}`}
                              onClick={() => void select(module)}
                            >
                              <CollectionTile item={module} />
                              <span className="directory-module-text">
                                <strong>
                                  {module.label}
                                  {nodePresent && (
                                    <em className={`installed-badge${accessible ? '' : ' is-locked'}`}>Installed</em>
                                  )}
                                </strong>
                                {moduleNote(module) ? (
                                  <small>{moduleNote(module)}</small>
                                ) : (
                                  <small className="clamp">{guideFor(module)?.[0] ?? module.description}</small>
                                )}
                              </span>
                              {busy === module.id ? (
                                <LoaderCircle className="spin" size={15} />
                              ) : (
                                <ChevronRight size={15} />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </Fragment>
                  ))}
                </div>
              ))}
            </div>
            {selected && (
              <div className="module-detail">
                <button className="directory-return background-back" onClick={showDirectory}>
                  <ArrowLeft size={15} /> All collections
                </button>
                <div className="module-detail-heading">
                  <CollectionTile item={selected} large />
                  <div>
                    <h1 ref={detailHeading} tabIndex={-1}>
                      {selected.label}
                    </h1>
                    <p className="module-detail-meta">
                      <span className="pill muted">{moduleCategory(selected.protocol)}</span>
                      {hasAccess(selected) ? (
                        <em className="installed-badge">Installed</em>
                      ) : selected.installed === true ? (
                        <em className="installed-badge is-locked">Access needed</em>
                      ) : (
                        <span className="pill muted">Available to add</span>
                      )}
                      {selectedWrite && <span>Updated {timeAgo(selectedWrite)}</span>}
                    </p>
                    <p>{guide?.[0] ?? selected.description}</p>
                    {selected.protocol === PROFILE_PROTOCOL_URI && onEditProfile && (
                      <div className="module-detail-actions">
                        <button type="button" className="button secondary small" onClick={onEditProfile}>
                          <UserPen size={14} /> Edit profile
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                <div className="library-actions">
                  <button
                    type="button"
                    className="button primary"
                    disabled={!onAsk}
                    onClick={() => onAsk?.(guide?.[1] ?? `Help me with my ${selected.label} collection. `)}
                  >
                    <MessageCircle size={16} /> Ask Briand
                  </button>
                  {!onAsk && <span className="field-hint">Finish your current chat draft first.</span>}
                  {appBindingPaths(selected).length > 0 && renderApp(selected.protocol)}
                </div>
                <section className="module-records">
                  {ownerDid && (
                    <DataRecords
                      key={selected.protocol}
                      detail={selected}
                      owner={ownerDid}
                      focusedRecordId={
                        selected.protocol === focusedModuleUri || !focusedModuleUri ? focusedRecordId : undefined
                      }
                      focusedRecordPath={
                        selected.protocol === focusedModuleUri || !focusedModuleUri ? focusedRecordPath : undefined
                      }
                      focusedRecordParent={
                        selected.protocol === focusedModuleUri || !focusedModuleUri ? focusedRecordParent : undefined
                      }
                      onAuthorized={() => void refreshSelection(selected)}
                      onOpenModule={protocol => {
                        const target = modules.find(item => item.protocol === protocol);
                        if (target) void select(target);
                      }}
                    />
                  )}
                </section>
                {captureDescriptors(selected).length > 0 && (
                  <label className="capture-policy">
                    <strong>Saving from conversations</strong>
                    <select
                      aria-label="Capture policy"
                      disabled={!!busy}
                      value={policies.find(policy => policy.module === selected.protocol)?.mode ?? 'requested'}
                      onChange={event => void policy(event.target.value as CapturePolicy['mode'])}
                    >
                      <option value="requested">Save when I ask</option>
                      <option value="review">Review every save</option>
                      <option value="automatic">Save routine data automatically</option>
                      <option value="disabled">Don’t save from chat</option>
                    </select>
                  </label>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
