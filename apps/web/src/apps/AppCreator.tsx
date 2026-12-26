import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppJobContext, BackgroundJob } from '@briand/shared/background-jobs';
import { sha256Hex } from '@briand/shared/capability-contract';
import { isPlatformModule, matchesModuleSearch } from '@briand/shared/module-directory';
import { MAX_APP_REQUEST_LENGTH, type PersonalApp } from '@briand/shared/personal-apps';
import { AlertCircle, LoaderCircle, Search, Sparkles, X } from 'lucide-react';
import { browserBackground } from '../background-client';
import type { AppDraft } from '../chat/types';
import { SharedCollectionWarning } from '../confidential/SharedCollectionWarning';
import { getActiveBriandProtocolUri } from '../confidential/vault';
import { browserData, browserProtocols } from '../enbox';
import { formatHost } from '../format';
import { Modal, errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import './app-creator.css';

export type { AppDraft };

type ModuleChoice = {
  protocol: string;
  label: string;
  description?: string;
  parentOptions?: string[][];
  authorized?: boolean;
  installed?: boolean;
};

export function draftFromApp(app: PersonalApp): AppDraft {
  const allModules = app.manifest.bindings.map(binding => binding.module);
  const userModules = allModules.filter(uri => !isPlatformModule(uri));
  const modules = userModules.length ? userModules : allModules;
  const moduleSet = new Set(modules);
  const writeModules = app.manifest.bindings
    .filter(binding => moduleSet.has(binding.module) && binding.permissions.includes('write'))
    .map(binding => binding.module);
  return {
    appId: app.appId,
    appName: app.name,
    publishedUrl: app.publishedUrl,
    modules,
    writeModules,
    dataSources: app.manifest.dataSources.map(({ id, label, url }) => ({ id, label, url })),
  };
}

function missingParentsFor(option: ModuleChoice, selectedUris: ReadonlySet<string>): string[] {
  if (!option.parentOptions?.length || option.parentOptions.some(group => group.length === 0)) return [];
  if (option.parentOptions.some(group => group.every(uri => selectedUris.has(uri)))) return [];
  return [
    ...(option.parentOptions
      .map(group => group.filter(uri => !selectedUris.has(uri)))
      .sort((a, b) => a.length - b.length)[0] ?? []),
  ];
}

export default function AppCreator({
  owner,
  draft,
  context,
  intentKey,
  onClose,
  onCreated,
}: {
  owner: string;
  draft: AppDraft;
  context?: AppJobContext;
  intentKey?: string;
  onClose(): void;
  onCreated(job: BackgroundJob): void;
}) {
  const isEditing = Boolean(draft.appId);
  const initialModules = useMemo(() => new Set(draft.modules), [draft.modules]);
  const initialWritable = useMemo(
    () => new Set(draft.writeModules ?? (isEditing ? [] : draft.modules)),
    [draft.writeModules, draft.modules, isEditing],
  );

  const [options, setOptions] = useState<ModuleChoice[]>([]);
  const [pending, setPending] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<string[]>(() => [...new Set(draft.modules)]);
  const [writable, setWritable] = useState<Set<string>>(() => new Set(initialWritable));
  const [query, setQuery] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [request, setRequest] = useState(() => (draft.initialRequest ?? '').slice(0, MAX_APP_REQUEST_LENGTH));
  const [interactive, setInteractive] = useState<boolean | 'auto'>(isEditing ? 'auto' : true);
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const [draftKey] = useState(() => intentKey ?? crypto.randomUUID());

  useEffect(() => {
    let active = true;
    setPending(true);
    setLoadError('');
    void browserProtocols
      .appModules()
      .then(choices => {
        if (!active || browserData.getSnapshot().did !== owner) return;
        const available = new Set(choices.map(choice => choice.protocol));
        setSelected(current => current.filter(uri => available.has(uri)));
        setOptions(
          [...choices]
            .filter(option => !isPlatformModule(option.protocol))
            .sort(
              (a, b) =>
                (b.authorized ? 1 : 0) - (a.authorized ? 1 : 0) ||
                (b.installed ? 1 : 0) - (a.installed ? 1 : 0) ||
                a.label.localeCompare(b.label),
            ),
        );
      })
      .catch(problem => {
        if (active) setLoadError(errorText(problem));
      })
      .finally(() => {
        if (active) setPending(false);
      });
    return () => {
      active = false;
    };
  }, [owner, attempt]);

  const optionByUri = useMemo(() => new Map(options.map(option => [option.protocol, option])), [options]);
  const selectedUris = useMemo(() => new Set(selected), [selected]);
  const term = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      options.filter(
        option => (!selectedOnly || selectedUris.has(option.protocol)) && matchesModuleSearch(option, term),
      ),
    [options, selectedOnly, selectedUris, term],
  );
  const allVisibleSelected = visible.length > 0 && visible.every(option => selectedUris.has(option.protocol));

  const needsParent = options.find(
    option => selectedUris.has(option.protocol) && missingParentsFor(option, selectedUris).length > 0,
  );
  const missing = needsParent ? missingParentsFor(needsParent, selectedUris) : [];
  const parentLabels = missing.map(uri => optionByUri.get(uri)?.label ?? uri).join(' and ');

  const addedModules = isEditing ? selected.filter(uri => !initialModules.has(uri)) : [];
  const removedModules = isEditing ? [...initialModules].filter(uri => !selectedUris.has(uri)) : [];
  const selectedWriteModules = useMemo(() => selected.filter(uri => writable.has(uri)).sort(), [selected, writable]);
  const writeChangedOnEdit =
    isEditing &&
    selected.some(uri => writable.has(uri) !== (initialModules.has(uri) ? initialWritable.has(uri) : false));

  const baseValid = selected.length > 0 && !needsParent && !pending && !loadError;
  const canSubmit =
    baseValid &&
    !busy &&
    (!isEditing ||
      request.trim().length > 0 ||
      addedModules.length > 0 ||
      removedModules.length > 0 ||
      writeChangedOnEdit);

  useEffect(() => {
    if (selected.length === 0 && selectedOnly) setSelectedOnly(false);
  }, [selected.length, selectedOnly]);

  const toggleModule = (uri: string) => {
    const removing = selectedUris.has(uri);
    setSelected(current => (removing ? current.filter(value => value !== uri) : [...current, uri]));
    if (!removing && !isEditing) {
      setWritable(prev => {
        const next = new Set(prev);
        next.add(uri);
        return next;
      });
    }
  };

  const toggleWrite = (uri: string) => {
    setWritable(prev => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  };

  const toggleVisible = () => {
    const matching = new Set(visible.map(option => option.protocol));
    if (allVisibleSelected) {
      setSelected(current => current.filter(uri => !matching.has(uri)));
    } else {
      setSelected(current => [...new Set([...current, ...matching])]);
      if (!isEditing) {
        setWritable(prev => new Set([...prev, ...matching]));
      }
    }
  };

  const addMissingParents = () => {
    setSelected(current => [...new Set([...current, ...missing])]);
    if (!isEditing) {
      setWritable(prev => new Set([...prev, ...missing]));
    }
  };

  async function build() {
    if (submitting.current || !canSubmit) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const assertOwner = () => {
        if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      };
      assertOwner();
      const modules = [...selected].sort();
      const writeModules = isEditing
        ? writeChangedOnEdit
          ? selectedWriteModules
          : undefined
        : selectedWriteModules.length < modules.length
          ? selectedWriteModules
          : undefined;

      let cleanContext: AppJobContext | undefined;
      if (context) {
        const { buildJobId: _omitBuildJobId, ...rest } = context;
        const kept = Object.fromEntries(
          Object.entries(rest).filter(([, value]) => typeof value === 'string' && value.length > 0),
        ) as AppJobContext;
        if (Object.keys(kept).length > 0) cleanContext = kept;
      }

      const input = {
        modules,
        request: request.trim().slice(0, MAX_APP_REQUEST_LENGTH),
        publish,
        interactive,
        ...(writeModules !== undefined ? { writeModules } : {}),
        ...(draft.appId ? { appId: draft.appId } : {}),
        ...(cleanContext ? { context: cleanContext } : {}),
      };
      const requestId = 'app-draft:' + (await sha256Hex(JSON.stringify([draftKey, input])));
      await withApprovalReason(
        {
          purpose: isEditing
            ? `Update your “${draft.appName || 'personal'}” app.`
            : 'Save and build your personal app.',
        },
        () => browserBackground.ensureReady([getActiveBriandProtocolUri()], 'write'),
      );
      assertOwner();
      const job = await browserBackground.submit('apps.build', input, requestId);
      assertOwner();
      onCreated(job);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const publishedHost = draft.publishedUrl ? formatHost(draft.publishedUrl) : undefined;
  const dialogTitle = isEditing
    ? draft.appName
      ? `Request changes to ${draft.appName}`
      : 'Request changes'
    : 'Create a personal app';
  const dialogSubtitle = isEditing
    ? publishedHost
      ? `Creates a private preview first — ${publishedHost} stays unchanged until you publish.`
      : 'Describe your changes and choose what the app can see or edit.'
    : 'Describe what you want and pick the collections this app may read or edit.';

  return (
    <Modal
      workspace
      title={dialogTitle}
      subtitle={dialogSubtitle}
      closeLabel="Close app form"
      className="app-creator"
      closeDisabled={busy}
      onClose={onClose}
    >
      <form
        className="app-creator-form"
        onSubmit={event => {
          event.preventDefault();
          void build();
        }}
      >
        <div className="app-creator-body">
          <label className="app-brief-label">
            {isEditing ? 'What should change or improve?' : 'What should this app do? (optional)'}
            <textarea
              rows={3}
              autoFocus={isEditing}
              maxLength={MAX_APP_REQUEST_LENGTH}
              disabled={busy}
              value={request}
              onChange={event => setRequest(event.target.value)}
              onKeyDown={event => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
                  event.preventDefault();
                  void build();
                }
              }}
              placeholder={
                isEditing
                  ? 'e.g. Add a filter, fix dark mode contrast, show a weekly chart, or connect live weather…'
                  : 'For example, show my tasks for today, with the most urgent ones first.'
              }
            />
          </label>

          {isEditing && draft.dataSources && draft.dataSources.length > 0 && (
            <div className="app-edit-sources">
              <span>Connected live sources ({draft.dataSources.length})</span>
              <ul>
                {draft.dataSources.map(src => (
                  <li key={src.id}>
                    <strong>{src.label}</strong> · {formatHost(src.url)}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <fieldset disabled={busy} aria-label="Collections" className="app-module-picker">
            <legend className="sr-only">Collections</legend>
            <div className="app-section-head">
              <span className="app-section-title">Collections &amp; access</span>
              {!pending && !loadError && options.length > 0 && (
                <div className="app-picker-tools">
                  <button
                    type="button"
                    aria-pressed={selectedOnly}
                    disabled={!selectedOnly && !selected.length}
                    onClick={() => setSelectedOnly(v => !v)}
                  >
                    Selected ({selected.length})
                  </button>
                  {visible.length > 0 && (
                    <button type="button" className="text-button" onClick={toggleVisible}>
                      {allVisibleSelected
                        ? term
                          ? 'Clear matches'
                          : 'Clear selection'
                        : term
                          ? 'Select matches'
                          : 'Select all'}
                    </button>
                  )}
                </div>
              )}
            </div>

            <p className="app-access-hint">Select a collection, then choose “Read only” or “Read &amp; write”.</p>
            <label className="app-module-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                aria-label="Search collections"
                placeholder="Search collections…"
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') event.preventDefault();
                }}
              />
              {query && (
                <button
                  type="button"
                  className="app-search-clear"
                  aria-label="Clear search"
                  onClick={() => setQuery('')}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </label>

            {pending ? (
              <p role="status" className="muted">
                Loading collections…
              </p>
            ) : loadError ? (
              <p role="alert" className="inline-error">
                {loadError}{' '}
                <button type="button" className="text-button" onClick={() => setAttempt(n => n + 1)}>
                  Retry
                </button>
              </p>
            ) : visible.length ? (
              <div className="module-options">
                {visible.map(option => {
                  const isChecked = selectedUris.has(option.protocol);
                  const canWrite = writable.has(option.protocol);
                  const cardMissing = missingParentsFor(option, selectedUris);
                  const cardParentHint = cardMissing.map(uri => optionByUri.get(uri)?.label ?? uri).join(' and ');
                  return (
                    <div key={option.protocol} className={`module-option-card${isChecked ? ' is-selected' : ''}`}>
                      <label className="module-option-check">
                        <input
                          type="checkbox"
                          aria-label={option.label}
                          checked={isChecked}
                          onChange={() => toggleModule(option.protocol)}
                        />
                        <span className="module-option-body">
                          <span className="module-option-title">
                            <span>{option.label}</span>
                            {option.authorized ? (
                              <em className="module-option-badge">In wallet</em>
                            ) : option.installed ? (
                              <em className="module-option-badge">In storage</em>
                            ) : null}
                          </span>
                          {cardParentHint && <small className="module-option-meta">Needs {cardParentHint}</small>}
                        </span>
                      </label>
                      {isChecked && (
                        <button
                          type="button"
                          className={`module-access-toggle${canWrite ? ' is-write' : ''}`}
                          aria-pressed={canWrite}
                          aria-label={`${option.label} access: ${canWrite ? 'Read & write' : 'Read only'}`}
                          onClick={() => toggleWrite(option.protocol)}
                        >
                          {canWrite ? 'Read & write' : 'Read only'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="muted">
                {term
                  ? 'No matching collections.'
                  : selectedOnly
                    ? 'No collections selected.'
                    : 'No collections available.'}
              </p>
            )}
          </fieldset>

          <div className="app-creator-options">
            {!isEditing && (
              <label className="app-toggle-row">
                <input
                  type="checkbox"
                  checked={interactive === true}
                  disabled={busy}
                  onChange={event => setInteractive(event.target.checked)}
                />
                <span>Ask a few quick questions before building</span>
              </label>
            )}
            <label className="app-toggle-row">
              <input
                type="checkbox"
                checked={publish}
                disabled={busy}
                onChange={event => setPublish(event.target.checked)}
              />
              <span>
                {publishedHost
                  ? 'Update live app automatically when the build passes'
                  : 'Publish automatically when the build passes'}
              </span>
            </label>
          </div>
        </div>

        <div className="app-creator-footer-wrap">
          <SharedCollectionWarning
            moduleUris={selected}
            labels={Object.fromEntries(options.map(option => [option.protocol, option.label]))}
          />
          {needsParent && (
            <div className="app-parent-hint" role="status">
              <AlertCircle size={16} aria-hidden="true" className="app-parent-hint-icon" />
              <div className="app-parent-hint-copy">
                <strong>{parentLabels} required</strong>
                <span>
                  {needsParent.label} needs {parentLabels} to open its records.
                </span>
              </div>
              <button
                type="button"
                className="button secondary app-parent-add"
                disabled={busy}
                onClick={addMissingParents}
              >
                Add {parentLabels}
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="inline-error">
              {error}
            </p>
          )}
          <footer className="app-creator-footer">
            <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <div className="app-creator-actions">
              {!isEditing && !busy && !needsParent && !loadError && !pending && !selected.length && (
                <span className="app-submit-hint">Pick a collection to continue</span>
              )}
              <button type="submit" className="button primary" disabled={!canSubmit}>
                {busy ? <LoaderCircle className="spin" size={16} /> : <Sparkles size={16} />}{' '}
                {isEditing ? 'Update app' : 'Build app'}
              </button>
            </div>
          </footer>
        </div>
      </form>
    </Modal>
  );
}
