import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Calculator,
  Check,
  Filter,
  Globe,
  LoaderCircle,
  MapPin,
  PlusCircle,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { sha256Hex } from '@briand/shared/capability-contract';
import type { AppJobContext, BackgroundJob } from '@briand/shared/background-jobs';
import { MAX_APP_REQUEST_LENGTH, type AppRevisionAccess, type PersonalApp } from '@briand/shared/personal-apps';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  MODULE_CATEGORIES,
  isPlatformModule,
  matchesModuleSearch,
  moduleCategory,
} from '@briand/shared/module-directory';
import { browserData, browserProtocols } from './enbox-client';
import { browserBackground } from './background-client';
import AppDialog from './AppDialog';
import { useAppAb } from './app-ab';
import { errorText } from './ui';

type ModuleChoice = {
  protocol: string;
  label: string;
  description?: string;
  parentOptions?: string[][];
  authorized?: boolean;
  installed?: boolean;
};
const isInUserNode = (option: ModuleChoice): boolean => option.authorized === true || option.installed === true;
type AppAccess = 'automatic' | 'read-only' | 'existing';
type WizardStep = 1 | 2 | 3;

export type AppDraft = {
  modules: readonly string[];
  appId?: string;
  suggestionId?: string;
  initialRequest?: string;
  writeModules?: readonly string[];
  appName?: string;
  appDescription?: string;
  publishedUrl?: string;
  dataSources?: ReadonlyArray<{ id: string; label: string; url: string }>;
};

const FEATURE_BOOSTERS: ReadonlyArray<{
  id: string;
  label: string;
  prompt: string;
  icon: 'charts' | 'map' | 'filters' | 'crud' | 'calculator';
}> = [
  { id: 'charts', label: 'Charts & summaries', prompt: 'Include summary KPIs and interactive charts.', icon: 'charts' },
  {
    id: 'map',
    label: 'Interactive map',
    prompt: 'Include an interactive Leaflet map with pins for locations.',
    icon: 'map',
  },
  {
    id: 'filters',
    label: 'Search & filters',
    prompt: 'Include fast search, sorting, and filter controls.',
    icon: 'filters',
  },
  {
    id: 'crud',
    label: 'Quick add & edit',
    prompt: 'Include clean modals or drawers for adding and editing records.',
    icon: 'crud',
  },
  {
    id: 'calculator',
    label: 'What-if calculator',
    prompt: 'Include an interactive what-if calculator or comparison view.',
    icon: 'calculator',
  },
];

const LIVE_DATA_PRESETS: ReadonlyArray<{ id: string; label: string; value: string }> = [
  { id: 'quotes', label: 'Stock quotes', value: 'Live public stock price quotes' },
  { id: 'fx', label: 'Exchange rates', value: 'ECB currency exchange rates' },
  { id: 'weather', label: 'Weather forecast', value: 'Open-Meteo weather forecast' },
  { id: 'holidays', label: 'Public holidays', value: 'Nager.Date public holidays' },
];

function FeatureIcon({ icon }: { icon: 'charts' | 'map' | 'filters' | 'crud' | 'calculator' }) {
  if (icon === 'charts') return <BarChart3 size={14} aria-hidden="true" />;
  if (icon === 'map') return <MapPin size={14} aria-hidden="true" />;
  if (icon === 'filters') return <Filter size={14} aria-hidden="true" />;
  if (icon === 'crud') return <PlusCircle size={14} aria-hidden="true" />;
  return <Calculator size={14} aria-hidden="true" />;
}

export function draftFromApp(app: PersonalApp): AppDraft {
  const allModules = app.manifest.bindings.map(binding => binding.module);
  const userModules = allModules.filter(uri => !isPlatformModule(uri));
  const modules = userModules.length ? userModules : allModules;
  const userSet = new Set(modules);
  return {
    appId: app.appId,
    appName: app.name,
    appDescription: app.description,
    publishedUrl: app.publishedUrl,
    modules,
    // Track writable bindings separately; revisions using "Keep current access" omit writeModules
    // so the server preserves exact existing write and delete-only bindings without promoting delete to write.
    writeModules: app.manifest.bindings
      .filter(binding => userSet.has(binding.module) && binding.permissions.includes('write'))
      .map(binding => binding.module),
    dataSources: app.manifest.dataSources.map(({ id, label, url }) => ({ id, label, url })),
  };
}

function formatHost(url: string): string {
  try {
    return new URL(url.replace(/\{[^}]+\}/g, 'example')).hostname;
  } catch {
    return url;
  }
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

function hasPresetValue(externalData: string, presetValue: string): boolean {
  const target = presetValue.toLowerCase();
  return externalData
    .split(',')
    .map(part => part.trim().toLowerCase())
    .includes(target);
}

function togglePresetValue(externalData: string, presetValue: string): string {
  const parts = externalData
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  const target = presetValue.toLowerCase();
  const next = parts.some(part => part.toLowerCase() === target)
    ? parts.filter(part => part.toLowerCase() !== target)
    : [...parts, presetValue];
  return next.join(', ').slice(0, 500);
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
  const [step, setStep] = useState<WizardStep>(1);
  const [options, setOptions] = useState<ModuleChoice[]>([]);
  const [pending, setPending] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<string[]>(() => [...new Set(draft.modules)]);
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>('All');
  const [walletOnly, setWalletOnly] = useState(false);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [showAllChips, setShowAllChips] = useState(false);
  const [request, setRequest] = useState(() => (draft.initialRequest ?? '').slice(0, MAX_APP_REQUEST_LENGTH));
  const [selectedFeatures, setSelectedFeatures] = useState<string[]>([]);
  const [externalData, setExternalData] = useState('');
  const [interactive, setInteractive] = useState<boolean | 'auto'>(draft.appId ? 'auto' : true);
  const [showEditCollections, setShowEditCollections] = useState(false);
  const [access, setAccess] = useState<AppAccess>(draft.appId ? 'existing' : 'automatic');
  const [allowAddedWrites, setAllowAddedWrites] = useState(false);
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [draftKey] = useState(() => intentKey ?? crypto.randomUUID());
  const ab = useAppAb();
  const [modelVariant, setModelVariant] = useState(() => ab.activeVariant?.id ?? '');
  const [variantTouched, setVariantTouched] = useState(false);
  useEffect(() => {
    if (!variantTouched) setModelVariant(ab.activeVariant?.id ?? '');
  }, [ab.activeVariant?.id, variantTouched]);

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
          [...choices].sort(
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

  const isEditing = Boolean(draft.appId);
  const initialModules = useMemo(() => new Set(draft.modules), [draft.modules]);
  const optionByUri = useMemo(() => new Map(options.map(option => [option.protocol, option])), [options]);
  const term = query.trim().toLowerCase();
  const selectedUris = useMemo(() => new Set(selected), [selected]);

  // Platform modules are dependencies of other modules, never an app's subject.
  const directoryOptions = useMemo(() => options.filter(option => !isPlatformModule(option.protocol)), [options]);
  const authorizedCount = useMemo(() => directoryOptions.filter(isInUserNode).length, [directoryOptions]);
  // Surface categories containing already-authorized or installed collections first so users find their data quickly.
  const orderedCategories = useMemo(() => {
    const withWallet = new Set(directoryOptions.filter(isInUserNode).map(option => moduleCategory(option.protocol)));
    return [
      ...MODULE_CATEGORIES.filter(name => withWallet.has(name)),
      ...MODULE_CATEGORIES.filter(name => !withWallet.has(name)),
    ];
  }, [directoryOptions]);
  const categories = useMemo(() => {
    const counts = new Map<string, { total: number; selected: number }>();
    for (const option of directoryOptions) {
      const cat = moduleCategory(option.protocol);
      const entry = counts.get(cat) ?? { total: 0, selected: 0 };
      entry.total++;
      if (selectedUris.has(option.protocol)) entry.selected++;
      counts.set(cat, entry);
    }
    return orderedCategories.filter(name => counts.has(name)).map(name => ({ name, ...counts.get(name)! }));
  }, [directoryOptions, orderedCategories, selectedUris]);

  const visible = directoryOptions.filter(
    option =>
      (!selectedOnly || selectedUris.has(option.protocol)) &&
      (!walletOnly || isInUserNode(option)) &&
      (activeCategory === 'All' || moduleCategory(option.protocol) === activeCategory) &&
      matchesModuleSearch(option, term),
  );
  const sections = orderedCategories
    .map(name => ({
      name,
      items: visible.filter(option => moduleCategory(option.protocol) === name),
    }))
    .filter(section => section.items.length);
  const allVisibleSelected = visible.length > 0 && visible.every(option => selectedUris.has(option.protocol));

  // Each alternative contains the modules needed to reach one usable record path.
  const needsParent = options.find(
    option => selectedUris.has(option.protocol) && missingParentsFor(option, selectedUris).length > 0,
  );
  const missing = needsParent ? missingParentsFor(needsParent, selectedUris) : [];
  const parentLabels = missing.map(uri => optionByUri.get(uri)?.label ?? uri).join(' and ');

  const canAdvance = selected.length > 0 && !needsParent && !pending && !loadError;

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [step]);

  useEffect(() => {
    if (step > 1 && !canAdvance && !busy) setStep(1);
  }, [step, canAdvance, busy]);

  const addedModules = isEditing ? selected.filter(uri => !initialModules.has(uri)) : [];
  const removedModules = isEditing ? [...initialModules].filter(uri => !selectedUris.has(uri)) : [];
  const visibleChips = showAllChips || selected.length <= 6 ? selected : selected.slice(0, 6);

  const toggle = (uri: string) =>
    setSelected(current => (current.includes(uri) ? current.filter(value => value !== uri) : [...current, uri]));
  function toggleSection(items: ModuleChoice[], allSelected: boolean) {
    const uris = new Set(items.map(item => item.protocol));
    setSelected(current => (allSelected ? current.filter(uri => !uris.has(uri)) : [...new Set([...current, ...uris])]));
  }
  function toggleVisible() {
    const matching = new Set(visible.map(option => option.protocol));
    setSelected(current =>
      allVisibleSelected ? current.filter(uri => !matching.has(uri)) : [...new Set([...current, ...matching])],
    );
  }
  const toggleFeature = (id: string) =>
    setSelectedFeatures(current => (current.includes(id) ? current.filter(value => value !== id) : [...current, id]));

  async function build() {
    if (submitting.current || !canAdvance) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const assertOwner = () => {
        if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      };
      assertOwner();
      const modules = [...selected].sort();
      let writeModules: string[] | undefined;
      let revisionAccess: AppRevisionAccess | undefined;
      if (draft.appId) {
        if (access === 'read-only') {
          revisionAccess = 'read-only';
          writeModules = [];
        } else if (access === 'existing') {
          // Explicit revisionAccess preserves each existing module's exact per-operation permissions
          // (read-only, write-only, delete-only, or read+write+delete) without expanding existing
          // write-only bindings to include delete when allowing edits on newly added collections.
          revisionAccess = allowAddedWrites && addedModules.length > 0 ? 'allow-added' : 'keep';
        } else {
          revisionAccess = 'automatic';
          writeModules = modules;
        }
      } else if (access === 'read-only') {
        writeModules = [];
      }
      const parts: string[] = [];
      const trimmedRequest = request.trim();
      if (trimmedRequest) parts.push(trimmedRequest);
      if (selectedFeatures.length) {
        const prompts = selectedFeatures
          .map(id => FEATURE_BOOSTERS.find(feature => feature.id === id)?.prompt)
          .filter((value): value is string => Boolean(value));
        if (prompts.length) parts.push(`Preferred features: ${prompts.join(' ')}`);
      }
      const trimmedExternal = externalData.trim();
      if (trimmedExternal) parts.push(`External live data to include: ${trimmedExternal}`);
      const combinedRequest = parts.join('\n\n').slice(0, MAX_APP_REQUEST_LENGTH);
      const selectedVariant =
        ab.enabled && modelVariant && ab.variants.some(v => v.id === modelVariant) ? modelVariant : undefined;
      const input = {
        modules,
        request: combinedRequest,
        publish,
        interactive,
        ...(writeModules !== undefined ? { writeModules } : {}),
        ...(revisionAccess ? { revisionAccess } : {}),
        ...(selectedVariant ? { modelVariant: selectedVariant } : {}),
        ...(draft.appId ? { appId: draft.appId } : {}),
        ...(draft.suggestionId ? { suggestionId: draft.suggestionId } : {}),
        ...(context ? { context } : {}),
      };
      const requestId = 'app-draft:' + (await sha256Hex(JSON.stringify([draftKey, input])));
      await browserBackground.ensureReady([APPS_PROTOCOL_URI], 'write');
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
      : 'Describe what to change. Briand will build directly or ask a quick question only if needed.'
    : step === 1
      ? 'Pick the collections this app should work with.'
      : step === 2
        ? 'Describe what you want and pick helpful capabilities.'
        : 'Review your choices and choose what the app may access.';

  const canSubmitEdit =
    canAdvance && !busy && (request.trim().length > 0 || addedModules.length > 0 || removedModules.length > 0);

  if (isEditing) {
    return (
      <AppDialog
        title={dialogTitle}
        subtitle={dialogSubtitle}
        closeLabel="Close app form"
        className="app-creator app-creator-edit"
        busy={busy}
        onClose={onClose}
      >
        <form
          className="app-creator-form"
          onSubmit={event => {
            event.preventDefault();
            if (canSubmitEdit) void build();
          }}
        >
          <div className="app-creator-body" ref={bodyRef}>
            <div className="wizard-step-pane">
              <div className="wizard-context-bar">
                <div className="wizard-context-copy">
                  <span className="wizard-context-label">Collections</span>
                  <div className="wizard-context-pills">
                    {selected.map(uri => {
                      const label = optionByUri.get(uri)?.label ?? uri;
                      const isNew = !initialModules.has(uri);
                      return (
                        <span key={uri} className={`wizard-mini-pill${isNew ? ' is-added' : ''}`}>
                          {label}
                          {isNew ? ' · Added' : ''}
                        </span>
                      );
                    })}
                    {selected.length === 0 && <span className="background-muted">Select at least one collection</span>}
                  </div>
                </div>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  aria-expanded={showEditCollections}
                  onClick={() => setShowEditCollections(v => !v)}
                >
                  {showEditCollections ? 'Done' : '+ Collections'}
                </button>
              </div>

              {(addedModules.length > 0 || removedModules.length > 0) && (
                <div className="app-added-access-hint" role="status">
                  <span>
                    {addedModules.length > 0 &&
                      `${addedModules.length} added (${access === 'read-only' ? 'read-only' : access === 'automatic' || allowAddedWrites ? 'edits allowed if needed' : 'read-only until allowed'})`}
                    {addedModules.length > 0 && removedModules.length > 0 && ' · '}
                    {removedModules.length > 0 && `${removedModules.length} removed`}
                  </span>
                  {addedModules.length > 0 && access === 'existing' && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => setAllowAddedWrites(v => !v)}
                    >
                      {allowAddedWrites ? 'Keep added read-only' : 'Allow edits on added'}
                    </button>
                  )}
                </div>
              )}

              {showEditCollections && (
                <fieldset
                  disabled={busy}
                  aria-label="Collections"
                  className="app-module-picker app-edit-collections-picker"
                >
                  <legend className="sr-only">Collections</legend>
                  <label className="app-module-search">
                    <Search size={15} aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="Search modules"
                      placeholder="Search collections…"
                      value={query}
                      onChange={event => setQuery(event.target.value)}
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
                    <p role="status" className="background-muted">
                      Loading modules…
                    </p>
                  ) : loadError ? (
                    <p role="alert" className="background-error">
                      {loadError}{' '}
                      <button type="button" className="text-button" onClick={() => setAttempt(n => n + 1)}>
                        Retry
                      </button>
                    </p>
                  ) : visible.length ? (
                    <div className="module-option-groups">
                      {sections.map(section => (
                        <section key={section.name} className="module-option-group" aria-label={section.name}>
                          <header>
                            <h4>{section.name}</h4>
                          </header>
                          <div className="module-options">
                            {section.items.map(option => {
                              const cardMissing = missingParentsFor(option, selectedUris);
                              const cardParentHint = cardMissing
                                .map(uri => optionByUri.get(uri)?.label ?? uri)
                                .join(' and ');
                              return (
                                <label key={option.protocol} className="module-option-card">
                                  <input
                                    type="checkbox"
                                    aria-label={option.label}
                                    checked={selectedUris.has(option.protocol)}
                                    onChange={() => toggle(option.protocol)}
                                  />
                                  <span className="module-option-body">
                                    <span className="module-option-title">
                                      <span>{option.label}</span>
                                      {option.authorized ? (
                                        <em className="module-option-badge">In wallet</em>
                                      ) : option.installed ? (
                                        <em className="module-option-badge">On node</em>
                                      ) : null}
                                    </span>
                                    {cardParentHint && (
                                      <small className="module-option-meta">Needs {cardParentHint}</small>
                                    )}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </section>
                      ))}
                    </div>
                  ) : (
                    <p className="background-muted">No matching modules.</p>
                  )}
                </fieldset>
              )}

              <label className="app-brief-label">
                What should change or improve?
                <textarea
                  rows={4}
                  autoFocus
                  maxLength={MAX_APP_REQUEST_LENGTH}
                  disabled={busy}
                  value={request}
                  onChange={event => setRequest(event.target.value)}
                  onKeyDown={event => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmitEdit) {
                      event.preventDefault();
                      void build();
                    }
                  }}
                  placeholder="e.g. Add a neighborhood filter, fix dark mode contrast, show a weekly summary chart, or connect live weather…"
                />
              </label>

              {draft.dataSources && draft.dataSources.length > 0 && (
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

              <details className="app-edit-advanced">
                <summary>Advanced options</summary>
                <div className="app-edit-advanced-body">
                  <fieldset className="wizard-access-group" disabled={busy}>
                    <legend>
                      <ShieldCheck size={15} aria-hidden="true" /> Wallet access for this app
                    </legend>
                    <label className="wizard-choice-card">
                      <input
                        type="radio"
                        name="app-access"
                        value="existing"
                        checked={access === 'existing'}
                        onChange={() => setAccess('existing')}
                      />
                      <span>
                        <strong>Keep current access</strong>
                        <small>
                          {addedModules.length > 0
                            ? allowAddedWrites
                              ? 'Preserves existing permissions; newly added collections may edit records if needed.'
                              : 'Preserves existing permissions; newly added collections stay read-only.'
                            : 'Keeps the existing read, write, and delete permissions for this app.'}
                        </small>
                      </span>
                    </label>
                    <label className="wizard-choice-card">
                      <input
                        type="radio"
                        name="app-access"
                        value="automatic"
                        checked={access === 'automatic'}
                        onChange={() => setAccess('automatic')}
                      />
                      <span>
                        <strong>Choose based on app features</strong>
                        <small>
                          Lets the app add or edit records where needed. Approved in Enbox Wallet when connecting.
                        </small>
                      </span>
                    </label>
                    <label className="wizard-choice-card">
                      <input
                        type="radio"
                        name="app-access"
                        value="read-only"
                        checked={access === 'read-only'}
                        onChange={() => setAccess('read-only')}
                      />
                      <span>
                        <strong>Read only</strong>
                        <small>Browsing and charts only — never modifies records in your wallet.</small>
                      </span>
                    </label>
                  </fieldset>

                  <label className="app-interactive-toggle wizard-publish-toggle">
                    <input
                      type="checkbox"
                      checked={publish}
                      disabled={busy}
                      onChange={event => setPublish(event.target.checked)}
                    />
                    <span>
                      <strong>
                        {draft.publishedUrl
                          ? 'Update live app automatically when the build passes'
                          : 'Publish automatically when the build passes'}
                      </strong>
                      <small>Leave unchecked to inspect a private preview first.</small>
                    </span>
                  </label>

                  {ab.enabled && ab.variants.length > 0 && (
                    <label className="app-access-option">
                      App builder A/B variant
                      <select
                        disabled={busy}
                        value={modelVariant}
                        onChange={event => {
                          setVariantTouched(true);
                          setModelVariant(event.target.value);
                        }}
                      >
                        <option value="">Server default</option>
                        {ab.variants.map(variant => (
                          <option key={variant.id} value={variant.id}>
                            {variant.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              </details>
            </div>
          </div>

          <div className="app-creator-footer-wrap">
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
                  onClick={() => setSelected(current => [...new Set([...current, ...missing])])}
                >
                  Add {parentLabels}
                </button>
              </div>
            )}
            {error && (
              <p role="alert" className="background-error">
                {error}
              </p>
            )}
            <footer className="app-creator-footer">
              <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <div className="app-creator-actions">
                <button key="edit-submit" type="submit" className="button primary" disabled={!canSubmitEdit}>
                  {busy ? <LoaderCircle className="spin" size={16} /> : <Sparkles size={16} />} Update app
                </button>
              </div>
            </footer>
          </div>
        </form>
      </AppDialog>
    );
  }

  const wizardSteps: ReadonlyArray<{ num: WizardStep; label: string }> = [
    { num: 1, label: 'Your data' },
    { num: 2, label: isEditing ? 'Changes' : 'What to build' },
    { num: 3, label: 'Launch' },
  ];

  const selectedFeatureLabels = selectedFeatures
    .map(id => FEATURE_BOOSTERS.find(feature => feature.id === id)?.label)
    .filter((value): value is string => Boolean(value));

  return (
    <AppDialog
      title={dialogTitle}
      subtitle={dialogSubtitle}
      closeLabel="Close app form"
      className="app-creator"
      busy={busy}
      onClose={onClose}
    >
      <form
        className="app-creator-form"
        onSubmit={event => {
          event.preventDefault();
          if (step < 3) {
            if (canAdvance) setStep((step + 1) as WizardStep);
          } else {
            void build();
          }
        }}
      >
        <nav className="app-wizard-steps" aria-label="App setup steps">
          {wizardSteps.map(item => {
            const done = step > item.num;
            const current = step === item.num;
            const disabled = busy || (item.num > 1 && !canAdvance);
            return (
              <button
                key={item.num}
                type="button"
                className={`app-wizard-step${current ? ' is-current' : ''}${done ? ' is-done' : ''}`}
                aria-current={current ? 'step' : undefined}
                disabled={disabled}
                onClick={() => setStep(item.num)}
              >
                <span className="wizard-step-badge" aria-hidden="true">
                  {done ? <Check size={12} /> : item.num}
                </span>
                <span className="wizard-step-label">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="app-creator-body" ref={bodyRef}>
          {step === 1 && (
            <fieldset disabled={busy} aria-label="Modules" className="app-module-picker">
              <legend className="sr-only">Collections</legend>
              <div className="app-picker-inner">
                <div className="app-section-head">
                  <span className="app-section-title">Choose your collections</span>
                  {!pending && !loadError && options.length > 0 && (
                    <div className="app-picker-tools">
                      <button
                        type="button"
                        aria-pressed={selectedOnly}
                        disabled={!selectedOnly && !selected.length}
                        onClick={() => setSelectedOnly(value => !value)}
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

                <div className="app-selected-strip" role="region" aria-label="Selected collections">
                  {selected.length > 0 ? (
                    <>
                      <div className="app-selected-chips">
                        {visibleChips.map(uri => {
                          const label = optionByUri.get(uri)?.label ?? uri;
                          const isNew = isEditing && !initialModules.has(uri);
                          return (
                            <button
                              key={uri}
                              type="button"
                              className={`selected-module-chip${isNew ? ' is-added' : ''}`}
                              disabled={busy}
                              aria-label={`Remove ${label}`}
                              onClick={() => toggle(uri)}
                            >
                              <span>{label}</span>
                              {isNew && <em className="selected-chip-tag">Added</em>}
                              <X size={12} aria-hidden="true" />
                            </button>
                          );
                        })}
                        {selected.length > 6 && (
                          <button
                            type="button"
                            className="selected-module-chip is-more"
                            disabled={busy}
                            onClick={() => setShowAllChips(value => !value)}
                          >
                            {showAllChips ? 'Show less' : `+${selected.length - 6} more`}
                          </button>
                        )}
                        {selected.length > 1 && (
                          <button
                            type="button"
                            className="text-button app-clear-chips"
                            disabled={busy}
                            onClick={() => setSelected([])}
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="app-selected-empty">Pick one or more collections below.</p>
                  )}
                  {isEditing && addedModules.length > 0 && access === 'existing' && (
                    <div className="app-added-access-hint" role="status">
                      <span>
                        {addedModules.length} added {addedModules.length === 1 ? 'collection' : 'collections'} will stay
                        read-only.
                      </span>
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => setAccess('automatic')}
                      >
                        Allow edits on added collections
                      </button>
                    </div>
                  )}
                </div>

                <label className="app-module-search">
                  <Search size={15} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="Search modules"
                    placeholder="Search collections…"
                    value={query}
                    onChange={event => setQuery(event.target.value)}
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

                {!pending && !loadError && (categories.length > 1 || authorizedCount > 0) && (
                  <div className="app-category-pills" role="group" aria-label="Filter by category">
                    <button
                      type="button"
                      aria-pressed={!walletOnly && activeCategory === 'All'}
                      onClick={() => {
                        setWalletOnly(false);
                        setActiveCategory('All');
                      }}
                    >
                      All
                    </button>
                    {authorizedCount > 0 && (
                      <button
                        type="button"
                        aria-pressed={walletOnly}
                        onClick={() => {
                          setWalletOnly(value => !value);
                          setActiveCategory('All');
                        }}
                      >
                        In wallet <span className="pill-count">{authorizedCount}</span>
                      </button>
                    )}
                    {categories.map(cat => (
                      <button
                        key={cat.name}
                        type="button"
                        aria-pressed={!walletOnly && activeCategory === cat.name}
                        onClick={() => {
                          setWalletOnly(false);
                          setActiveCategory(cat.name);
                        }}
                      >
                        {cat.name}
                        {cat.selected > 0 ? <span className="pill-count">{cat.selected}</span> : null}
                      </button>
                    ))}
                  </div>
                )}

                {pending ? (
                  <p role="status" className="background-muted">
                    Loading modules…
                  </p>
                ) : loadError ? (
                  <p role="alert" className="background-error">
                    {loadError}{' '}
                    <button type="button" className="text-button" onClick={() => setAttempt(n => n + 1)}>
                      Retry
                    </button>
                  </p>
                ) : visible.length ? (
                  <div className="module-option-groups">
                    {sections.map(section => {
                      const allSelected = section.items.every(option => selectedUris.has(option.protocol));
                      return (
                        <section key={section.name} className="module-option-group" aria-label={section.name}>
                          <header>
                            <h4>{section.name}</h4>
                            <button
                              type="button"
                              className="text-button"
                              aria-label={`${allSelected ? 'Clear' : 'Add all'} ${section.name}`}
                              onClick={() => toggleSection(section.items, allSelected)}
                            >
                              {allSelected ? 'Clear' : 'Add all'}
                            </button>
                          </header>
                          <div className="module-options">
                            {section.items.map(option => {
                              const cardMissing = missingParentsFor(option, selectedUris);
                              const cardParentHint = cardMissing
                                .map(uri => optionByUri.get(uri)?.label ?? uri)
                                .join(' and ');
                              return (
                                <label key={option.protocol} className="module-option-card">
                                  <input
                                    type="checkbox"
                                    aria-label={option.label}
                                    checked={selectedUris.has(option.protocol)}
                                    onChange={() => toggle(option.protocol)}
                                  />
                                  <span className="module-option-body">
                                    <span className="module-option-title">
                                      <span>{option.label}</span>
                                      {option.authorized ? (
                                        <em className="module-option-badge">In wallet</em>
                                      ) : option.installed ? (
                                        <em className="module-option-badge">On node</em>
                                      ) : null}
                                    </span>
                                    {cardParentHint && (
                                      <small className="module-option-meta">Needs {cardParentHint}</small>
                                    )}
                                    {option.description && (
                                      <small className="module-option-desc">{option.description}</small>
                                    )}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                ) : (
                  <div className="app-empty-filter">
                    <p className="background-muted">
                      {term
                        ? 'No matching modules.'
                        : selectedOnly
                          ? 'No selected modules.'
                          : walletOnly
                            ? 'No in-wallet collections match these filters.'
                            : activeCategory !== 'All'
                              ? `No modules in ${activeCategory}.`
                              : 'No modules available for this app.'}
                    </p>
                    {(activeCategory !== 'All' || walletOnly) && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          setWalletOnly(false);
                          setActiveCategory('All');
                        }}
                      >
                        Show all categories
                      </button>
                    )}
                  </div>
                )}
              </div>
            </fieldset>
          )}

          {step === 2 && (
            <div className="wizard-step-pane">
              <div className="wizard-context-bar">
                <div className="wizard-context-copy">
                  <span className="wizard-context-label">Using</span>
                  <div className="wizard-context-pills">
                    {selected.slice(0, 4).map(uri => (
                      <span key={uri} className="wizard-mini-pill">
                        {optionByUri.get(uri)?.label ?? uri}
                      </span>
                    ))}
                    {selected.length > 4 && (
                      <span className="wizard-mini-pill is-more">+{selected.length - 4} more</span>
                    )}
                  </div>
                </div>
                <button type="button" className="text-button" disabled={busy} onClick={() => setStep(1)}>
                  Change
                </button>
              </div>

              <label className="app-brief-label">
                {isEditing ? 'What should change or improve? (optional)' : 'What should this app do? (optional)'}
                <textarea
                  rows={3}
                  maxLength={MAX_APP_REQUEST_LENGTH}
                  disabled={busy}
                  value={request}
                  onChange={event => setRequest(event.target.value)}
                  placeholder={
                    isEditing
                      ? 'Describe a bug to fix, layout tweak, new feature, or live web data to add.'
                      : 'Optional — describe views, workflows, or calculations you want, or leave blank and Briand will design it for your data.'
                  }
                />
              </label>

              <section className="wizard-section" aria-label="Popular dapp features">
                <div className="wizard-section-head">
                  <strong>
                    Popular dapp features <span className="wizard-optional">(optional)</span>
                  </strong>
                  <small>Tap any to include them in the build.</small>
                </div>
                <div className="wizard-feature-chips" role="group" aria-label="App features">
                  {FEATURE_BOOSTERS.map(feature => {
                    const pressed = selectedFeatures.includes(feature.id);
                    return (
                      <button
                        key={feature.id}
                        type="button"
                        className="wizard-feature-chip"
                        aria-pressed={pressed}
                        disabled={busy}
                        onClick={() => toggleFeature(feature.id)}
                      >
                        <FeatureIcon icon={feature.icon} />
                        <span>{feature.label}</span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <div className="wizard-card">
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
                <label className="app-external-data-field">
                  <span className="app-field-label">
                    <Globe size={14} aria-hidden="true" /> External live data (optional)
                  </span>
                  <input
                    type="text"
                    maxLength={500}
                    disabled={busy}
                    value={externalData}
                    onChange={event => setExternalData(event.target.value)}
                    placeholder="e.g. live stock prices, local weather, exchange rates, or an RSS feed URL"
                  />
                </label>
                <div className="wizard-preset-pills" role="group" aria-label="Quick live data presets">
                  {LIVE_DATA_PRESETS.map(preset => {
                    const pressed = hasPresetValue(externalData, preset.value);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className="wizard-preset-chip"
                        aria-pressed={pressed}
                        disabled={busy}
                        onClick={() => setExternalData(current => togglePresetValue(current, preset.value))}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
                <small className="wizard-card-hint">
                  Briand finds and verifies public sources — never paste API keys or passwords.
                </small>
              </div>

              <label className="app-interactive-toggle">
                <input
                  type="checkbox"
                  checked={interactive === true}
                  disabled={busy}
                  onChange={event => setInteractive(event.target.checked)}
                />
                <span>
                  <strong>Ask a few quick questions before building</strong>
                  <small>
                    Briand analyzes your collections and asks short questions one at a time before writing code.
                  </small>
                </span>
              </label>
            </div>
          )}

          {step === 3 && (
            <div className="wizard-step-pane">
              <section className="wizard-summary-card" aria-label="App summary">
                <div className="wizard-summary-row">
                  <div className="wizard-summary-head">
                    <strong>Collections ({selected.length})</strong>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      aria-label="Edit collections"
                      onClick={() => setStep(1)}
                    >
                      Edit
                    </button>
                  </div>
                  <div className="wizard-summary-chips">
                    {selected.map(uri => {
                      const label = optionByUri.get(uri)?.label ?? uri;
                      const isNew = isEditing && !initialModules.has(uri);
                      return (
                        <span key={uri} className={`wizard-mini-pill${isNew ? ' is-added' : ''}`}>
                          {label}
                          {isNew ? ' · Added' : ''}
                        </span>
                      );
                    })}
                  </div>
                </div>
                <div className="wizard-summary-row">
                  <div className="wizard-summary-head">
                    <strong>{isEditing ? 'Requested changes' : 'Plan & features'}</strong>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      aria-label="Edit app details"
                      onClick={() => setStep(2)}
                    >
                      Edit
                    </button>
                  </div>
                  <p className="wizard-summary-text">
                    {request.trim()
                      ? request.trim()
                      : 'Briand will design the best workspace around your selected collections.'}
                  </p>
                  {(selectedFeatureLabels.length > 0 || externalData.trim()) && (
                    <p className="wizard-summary-extras">
                      {selectedFeatureLabels.length > 0 && <span>Features: {selectedFeatureLabels.join(', ')}</span>}
                      {selectedFeatureLabels.length > 0 && externalData.trim() && <span> · </span>}
                      {externalData.trim() && <span>Live data: {externalData.trim()}</span>}
                    </p>
                  )}
                  <p className="wizard-summary-mode">
                    {interactive
                      ? 'Guided mode — asks a few quick questions before building'
                      : 'Direct mode — starts building right away'}
                  </p>
                </div>
              </section>

              <fieldset className="wizard-access-group" disabled={busy}>
                <legend>
                  <ShieldCheck size={15} aria-hidden="true" /> Wallet access for this app
                </legend>
                {draft.appId && (
                  <label className="wizard-choice-card">
                    <input
                      type="radio"
                      name="app-access"
                      value="existing"
                      checked={access === 'existing'}
                      onChange={() => setAccess('existing')}
                    />
                    <span>
                      <strong>Keep current access</strong>
                      <small>
                        {addedModules.length > 0
                          ? 'Preserves current permissions; newly added collections stay read-only.'
                          : 'Keep the existing read and write permissions for this app.'}
                      </small>
                    </span>
                  </label>
                )}
                <label className="wizard-choice-card">
                  <input
                    type="radio"
                    name="app-access"
                    value="automatic"
                    checked={access === 'automatic'}
                    onChange={() => setAccess('automatic')}
                  />
                  <span>
                    <span className="wizard-choice-title">
                      <strong>Choose based on app features</strong>
                      {!isEditing && <em className="wizard-recommended-pill">Recommended</em>}
                    </span>
                    <small>
                      Lets the app add or edit records where needed. You approve permissions in Enbox Wallet when
                      connecting.
                    </small>
                  </span>
                </label>
                <label className="wizard-choice-card">
                  <input
                    type="radio"
                    name="app-access"
                    value="read-only"
                    checked={access === 'read-only'}
                    onChange={() => setAccess('read-only')}
                  />
                  <span>
                    <strong>Read only</strong>
                    <small>
                      Dashboards, charts, and browsing only — never modifies or creates records in your wallet.
                    </small>
                  </span>
                </label>
              </fieldset>

              <label className="app-interactive-toggle wizard-publish-toggle">
                <input
                  type="checkbox"
                  checked={publish}
                  disabled={busy}
                  onChange={event => setPublish(event.target.checked)}
                />
                <span>
                  <strong>
                    {draft.publishedUrl
                      ? 'Update live app automatically when the build passes'
                      : 'Publish automatically when the build passes'}
                  </strong>
                  <small>
                    {draft.publishedUrl && !publish
                      ? 'Your live app stays unchanged until you publish the new version.'
                      : 'Leave unchecked to inspect a private preview first before publishing.'}
                  </small>
                </span>
              </label>

              {ab.enabled && ab.variants.length > 0 && (
                <label className="app-access-option">
                  App builder A/B variant
                  <select
                    disabled={busy}
                    value={modelVariant}
                    onChange={event => {
                      setVariantTouched(true);
                      setModelVariant(event.target.value);
                    }}
                  >
                    <option value="">Server default</option>
                    {ab.variants.map(variant => (
                      <option key={variant.id} value={variant.id}>
                        {variant.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
        </div>

        <div className="app-creator-footer-wrap">
          {step === 1 && needsParent && (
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
                onClick={() => setSelected(current => [...new Set([...current, ...missing])])}
              >
                Add {parentLabels}
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="background-error">
              {error}
            </p>
          )}
          <footer className="app-creator-footer">
            <div>
              {step > 1 ? (
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => setStep((step - 1) as WizardStep)}
                >
                  <ArrowLeft size={15} aria-hidden="true" /> Back
                </button>
              ) : (
                <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
                  Cancel
                </button>
              )}
            </div>
            <div className="app-creator-actions">
              {step === 1 &&
                !busy &&
                !needsParent &&
                !loadError &&
                (pending ? (
                  <span className="app-submit-hint">Loading…</span>
                ) : !selected.length ? (
                  <span className="app-submit-hint">Pick a collection to continue</span>
                ) : null)}
              {step > 1 && (
                <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
                  Cancel
                </button>
              )}
              {step < 3 ? (
                <button
                  key="wizard-continue"
                  type="button"
                  className="button primary"
                  disabled={!canAdvance || busy}
                  onClick={() => setStep((step + 1) as WizardStep)}
                >
                  Continue <ArrowRight size={15} aria-hidden="true" />
                </button>
              ) : (
                <button key="wizard-submit" type="submit" className="button primary" disabled={!canAdvance || busy}>
                  {busy ? <LoaderCircle className="spin" size={16} /> : <Sparkles size={16} />}{' '}
                  {isEditing ? 'Build new version' : 'Build app'}
                </button>
              )}
            </div>
          </footer>
        </div>
      </form>
    </AppDialog>
  );
}
