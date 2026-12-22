import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, LoaderCircle, Search, Upload, UserPen } from 'lucide-react';
import type { ProtocolDetail, ProtocolSummary } from '@briand/shared/record-schema';
import { appBindingPaths } from '@briand/shared/personal-apps';
import {
  MODULE_CATEGORIES,
  captureDescriptors,
  isPlatformModule,
  matchesModuleSearch,
  moduleCategory,
} from '@briand/shared/module-directory';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import type { CapturePolicy } from '@briand/shared/workspace-protocol';
import { browserProtocols } from '../enbox-client';
import { backgroundApi, browserBackground, useBackgroundConnection } from '../background-client';
import { watchChanges } from '../change-stream';
import DataRecords from './DataRecords';
import { BriandMark } from '../shared/BriandMark';
import { ModuleStructure } from './ModuleStructure';
import { InitialTile, errorText, timeAgo } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import './directory.css';

export default function DataDirectoryPanel({
  connected,
  ownerDid,
  onConnect,
  renderApp,
  legacy,
  revision = 0,
  focusedModuleUri,
  focusedRecordId,
  focusedRecordPath,
  focusedRecordParent,
  onSelectModuleUri,
  onCatalogChanged,
  onEditModule,
  onEditProfile,
}: {
  connected: boolean;
  ownerDid?: string;
  onConnect(): void;
  renderApp(module: string): ReactNode;
  legacy?: ReactNode;
  revision?: number;
  focusedModuleUri?: string;
  focusedRecordId?: string;
  focusedRecordPath?: string;
  focusedRecordParent?: string;
  onSelectModuleUri?(moduleUri?: string): void;
  onCatalogChanged?(): void;
  onEditModule?(id?: string): void;
  onEditProfile?(): void;
}) {
  const backgroundConnection = useBackgroundConnection();
  const [modules, setModules] = useState<ProtocolSummary[]>([]);
  const [policies, setPolicies] = useState<CapturePolicy[]>([]);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [selected, setSelected] = useState<ProtocolDetail>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const upload = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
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
    if (selected && window.matchMedia('(max-width: 760px)').matches) detailHeading.current?.focus();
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
          url.searchParams.delete('record');
          url.searchParams.delete('path');
          url.searchParams.delete('parent');
          if (url.href !== window.location.href) window.history.pushState(null, '', url);
        }
        setSelected(detail);
      } catch (problem) {
        if (generation === selection.current) setError(errorText(problem));
      } finally {
        if (generation === selection.current) setBusy('');
      }
    },
    [onSelectModuleUri],
  );
  const lastResolvedModule = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!connected || loadingDirectory) return;
    const targetUri = focusedModuleUri ?? new URLSearchParams(window.location.search).get('module') ?? undefined;
    if (!targetUri) {
      if (lastResolvedModule.current) {
        lastResolvedModule.current = undefined;
        setSelected(undefined);
      }
      return;
    }
    if (selected?.protocol === targetUri || selected?.id === targetUri) {
      lastResolvedModule.current = targetUri;
      return;
    }
    if (!modules.length) return;
    const module = modules.find(item => item.id === targetUri || item.protocol === targetUri);
    lastResolvedModule.current = targetUri;
    if (module) void select(module, { fromDeepLink: true });
    else setError('This module is unavailable in your directory.');
  }, [connected, loadingDirectory, modules, focusedModuleUri, selected?.protocol, selected?.id, select]);
  function showDirectory() {
    selection.current++;
    lastResolvedModule.current = undefined;
    onSelectModuleUri?.(undefined);
    setSelected(undefined);
    setError('');
    setNotice('');
    const url = new URL(window.location.href);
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
              : 'Agent saving is off for this module.',
      );
    });
  };
  const importFile = async (file: File) =>
    act('import', async () => {
      if (file.size > 5 * 1024 * 1024) throw new Error('Choose a module bundle smaller than 5 MiB.');
      const parsed = JSON.parse(await file.text());
      const bundles = Array.isArray(parsed) ? parsed : Array.isArray(parsed.modules) ? parsed.modules : [parsed];
      if (!bundles.length || bundles.length > 100)
        throw new Error('Import between one and 100 module definitions at a time.');
      for (const bundle of bundles)
        await browserProtocols.import(
          ('definition' in bundle ? bundle : { definition: bundle, schemas: {} }) as Parameters<
            typeof browserProtocols.import
          >[0],
        );
      void backgroundApi('/directory/notify', { method: 'POST' }).catch(() => {});
      await refresh();
      onCatalogChanged?.();
      setNotice('Imported ' + bundles.length + (bundles.length === 1 ? ' module.' : ' modules.'));
    });
  if (!connected)
    return (
      <section className="background-page">
        <div className="background-empty">
          <BriandMark className="lively" size={84} />
          <h2>Your data</h2>
          <p>Connect your wallet to view your modules and saved records.</p>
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
      setNotice(`Enabled browser reading for ${uris.length} ${uris.length === 1 ? 'collection' : 'collections'}.`);
    });
  // Browsing everything, what can be added reads by category; a search or a chosen category is one list.
  const sections =
    category || term
      ? [{ title: '', items: available }]
      : categories
          .map(name => ({ title: name, items: available.filter(module => moduleCategory(module.protocol) === name) }))
          .filter(section => section.items.length);
  const groups = [
    { title: 'In your Enbox Node', sections: [{ title: '', items: shown.filter(inNode) }] },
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
            ? 'Accessible via workspace'
            : module.installed === true
              ? 'On Enbox Node · allow access to view'
              : '',
      policies.some(policy => policy.module === module.protocol && policy.mode === 'automatic')
        ? 'Automatic capture'
        : module.source === 'imported'
          ? 'Imported'
          : '',
    ]
      .filter(Boolean)
      .join(' · ');
  const selectedWrite = modules.find(module => module.id === selected?.id)?.lastWrite;
  return (
    <section className="background-page directory-page" aria-label="Data and module directory">
      <header className="background-heading">
        <div>
          <h1>Your data</h1>
          <p>Your personal collections — watchlists, tasks, contacts, and more.</p>
        </div>
        <div className="directory-tools">
          <button className="button secondary" onClick={() => onEditModule?.(selected?.id)}>
            Edit records
          </button>
          <button className="text-button" disabled={!!busy} onClick={() => upload.current?.click()}>
            <Upload size={15} /> Import definitions
          </button>
          <input
            ref={upload}
            hidden
            type="file"
            accept="application/json,.json"
            onChange={event => {
              const file = event.target.files?.[0];
              if (file) void importFile(file);
              event.target.value = '';
            }}
          />
        </div>
      </header>
      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="background-notice" role="status">
          {notice}
        </p>
      )}
      <div className={'directory-layout' + (selected ? ' detail-open' : '')}>
        <aside className="module-directory" aria-label="Module directory">
          <label className="module-search">
            <Search size={16} />
            <input
              ref={searchInput}
              aria-label="Search module directory"
              placeholder="Find a collection…"
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
          </label>
          <div className="category-chips" role="group" aria-label="Filter by category">
            <button type="button" aria-pressed={!category} onClick={() => setCategory('')}>
              All
            </button>
            {categories.map(name => (
              <button
                type="button"
                key={name}
                aria-pressed={category === name}
                onClick={() => setCategory(category === name ? '' : name)}
              >
                {name}
              </button>
            ))}
          </div>
          {loadingDirectory && (
            <p className="directory-message" role="status">
              Loading modules…
            </p>
          )}
          {!loadingDirectory && !shown.length && (
            <p className="directory-message" role="status">
              {term || category ? 'No matching modules.' : 'No modules available.'}
            </p>
          )}
          {groups.map(group => (
            <div key={group.title} className="directory-group" role="group" aria-label={group.title}>
              <h3>
                {group.title} <span>{group.count}</span>
              </h3>
              {group.title === 'In your Enbox Node' && lockedInstalled.length > 0 && (
                <div
                  className="directory-unlock-banner"
                  role="region"
                  aria-label="Installed collections needing access"
                >
                  <span>
                    {lockedInstalled.length} {lockedInstalled.length === 1 ? 'collection is' : 'collections are'} on
                    your Enbox Node without access in this browser.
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
                  {section.title && <h4 className="directory-category">{section.title}</h4>}
                  {section.items.map(module => {
                    const accessible = hasAccess(module);
                    const nodePresent = inNode(module);
                    return (
                      <button
                        key={module.id}
                        className={
                          'directory-module' +
                          (selected?.id === module.id ? ' selected' : '') +
                          (nodePresent ? '' : ' available')
                        }
                        aria-current={selected?.id === module.id ? 'true' : undefined}
                        onClick={() => void select(module)}
                      >
                        <InitialTile label={module.label} hueKey={module.protocol} />
                        <span className="directory-module-text">
                          <strong>
                            {module.label}
                            {nodePresent && (
                              <em className={`installed-badge${accessible ? '' : ' is-locked'}`}>
                                {accessible ? 'Installed' : 'Installed'}
                              </em>
                            )}
                          </strong>
                          {moduleNote(module) ? (
                            <small>{moduleNote(module)}</small>
                          ) : (
                            <small className="clamp">{module.description}</small>
                          )}
                        </span>
                        {busy === module.id ? <LoaderCircle className="spin" size={15} /> : <ChevronRight size={15} />}
                      </button>
                    );
                  })}
                </Fragment>
              ))}
            </div>
          ))}
        </aside>
        <div className="module-detail">
          {selected ? (
            <>
              <button className="directory-return background-back" onClick={showDirectory}>
                <ArrowLeft size={15} /> All modules
              </button>
              <div className="module-detail-heading">
                <InitialTile label={selected.label} hueKey={selected.protocol} size="lg" />
                <div>
                  <h2 ref={detailHeading} tabIndex={-1}>
                    {selected.label}
                  </h2>
                  <p className="module-detail-meta">
                    <span className="pill muted">{moduleCategory(selected.protocol)}</span>
                    {hasAccess(selected) ? (
                      <em className="installed-badge">Installed</em>
                    ) : selected.installed === true ? (
                      <em className="installed-badge is-locked">Installed on Enbox Node</em>
                    ) : (
                      <span className="pill muted">Not enabled yet</span>
                    )}
                    {selectedWrite && <span>Updated {timeAgo(selectedWrite)}</span>}
                  </p>
                  <p>{selected.description}</p>
                  {selected.protocol === PROFILE_PROTOCOL_URI && onEditProfile && (
                    <div className="module-detail-actions">
                      <button type="button" className="button secondary small" onClick={onEditProfile}>
                        <UserPen size={14} /> Edit profile
                      </button>
                    </div>
                  )}
                </div>
              </div>
              {captureDescriptors(selected).length === 0 ? (
                <p>{selected.workflow || 'Use the module editor for this collection.'}</p>
              ) : (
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
              {appBindingPaths(selected).length > 0 && renderApp(selected.protocol)}
              <section className="module-records">
                <h3>Your records</h3>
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
                    onEditModule={onEditModule}
                  />
                )}
              </section>
              <ModuleStructure detail={selected} />
            </>
          ) : (
            <div className="background-empty directory-placeholder">
              <BriandMark className="lively" size={84} />
              <h2>Choose a collection</h2>
              <p>Open a collection to browse records and choose how Briand saves to it.</p>
            </div>
          )}
        </div>
      </div>
      {legacy && (
        <details className="legacy-review" open>
          <summary>Review an earlier prepared record</summary>
          {legacy}
        </details>
      )}
    </section>
  );
}
