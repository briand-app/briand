import { type Dispatch, type SetStateAction, useMemo } from 'react';
import {
  MODULE_CATEGORIES,
  isPlatformModule,
  matchesModuleSearch,
  moduleCategory,
} from '@briand/shared/module-directory';
import { AlertCircle, Search, X } from 'lucide-react';
import { type ModuleChoice, isInUserNode, missingParentsFor } from './app-creator-helpers';

export interface ModulePickerFilter {
  query: string;
  activeCategory: string;
  walletOnly: boolean;
  selectedOnly: boolean;
  showAllChips: boolean;
}

export const INITIAL_PICKER_FILTER: ModulePickerFilter = {
  query: '',
  activeCategory: 'All',
  walletOnly: false,
  selectedOnly: false,
  showAllChips: false,
};

export function ParentRequirementHint({
  needsParentLabel,
  parentLabels,
  busy,
  onAddParents,
}: {
  needsParentLabel: string;
  parentLabels: string;
  busy: boolean;
  onAddParents: () => void;
}) {
  return (
    <div className="app-parent-hint" role="status">
      <AlertCircle size={16} aria-hidden="true" className="app-parent-hint-icon" />
      <div className="app-parent-hint-copy">
        <strong>{parentLabels} required</strong>
        <span>
          {needsParentLabel} needs {parentLabels} to open its records.
        </span>
      </div>
      <button type="button" className="button secondary app-parent-add" disabled={busy} onClick={onAddParents}>
        Add {parentLabels}
      </button>
    </div>
  );
}

interface ModuleOptionGroupsProps {
  compact: boolean;
  sections: ReadonlyArray<{ name: string; items: ModuleChoice[] }>;
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  selectedUris: ReadonlySet<string>;
  onToggle: (uri: string) => void;
  onToggleSection: (items: ModuleChoice[], allSelected: boolean) => void;
}

function ModuleOptionGroups({
  compact,
  sections,
  optionByUri,
  selectedUris,
  onToggle,
  onToggleSection,
}: ModuleOptionGroupsProps) {
  return (
    <div className="module-option-groups">
      {sections.map(section => {
        const allSelected = section.items.every(option => selectedUris.has(option.protocol));
        return (
          <section key={section.name} className="module-option-group" aria-label={section.name}>
            <header>
              <h4>{section.name}</h4>
              {!compact && (
                <button
                  type="button"
                  className="text-button"
                  aria-label={`${allSelected ? 'Clear' : 'Add all'} ${section.name}`}
                  onClick={() => onToggleSection(section.items, allSelected)}
                >
                  {allSelected ? 'Clear' : 'Add all'}
                </button>
              )}
            </header>
            <div className="module-options">
              {section.items.map(option => {
                const cardMissing = missingParentsFor(option, selectedUris);
                const cardParentHint = cardMissing.map(uri => optionByUri.get(uri)?.label ?? uri).join(' and ');
                return (
                  <label key={option.protocol} className="module-option-card">
                    <input
                      type="checkbox"
                      aria-label={option.label}
                      checked={selectedUris.has(option.protocol)}
                      onChange={() => onToggle(option.protocol)}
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
                      {cardParentHint && <small className="module-option-meta">Needs {cardParentHint}</small>}
                      {!compact && option.description && (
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
  );
}

function SelectedModulesStrip({
  selected,
  optionByUri,
  showAllChips,
  busy,
  onToggle,
  onToggleShowAll,
  onClearAll,
}: {
  selected: string[];
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  showAllChips: boolean;
  busy: boolean;
  onToggle: (uri: string) => void;
  onToggleShowAll: () => void;
  onClearAll: () => void;
}) {
  const visibleChips = showAllChips || selected.length <= 6 ? selected : selected.slice(0, 6);
  return (
    <div className="app-selected-strip" role="region" aria-label="Selected collections">
      {selected.length > 0 ? (
        <div className="app-selected-chips">
          {visibleChips.map(uri => {
            const label = optionByUri.get(uri)?.label ?? uri;
            return (
              <button
                key={uri}
                type="button"
                className="selected-module-chip"
                disabled={busy}
                aria-label={`Remove ${label}`}
                onClick={() => onToggle(uri)}
              >
                <span>{label}</span>
                <X size={12} aria-hidden="true" />
              </button>
            );
          })}
          {selected.length > 6 && (
            <button type="button" className="selected-module-chip is-more" disabled={busy} onClick={onToggleShowAll}>
              {showAllChips ? 'Show less' : `+${selected.length - 6} more`}
            </button>
          )}
          {selected.length > 1 && (
            <button type="button" className="text-button app-clear-chips" disabled={busy} onClick={onClearAll}>
              Clear
            </button>
          )}
        </div>
      ) : (
        <p className="app-selected-empty">Pick one or more collections below.</p>
      )}
    </div>
  );
}

function CategoryFilterPills({
  categories,
  authorizedCount,
  walletOnly,
  activeCategory,
  onChangeFilter,
}: {
  categories: ReadonlyArray<{ name: string; total: number; selected: number }>;
  authorizedCount: number;
  walletOnly: boolean;
  activeCategory: string;
  onChangeFilter: Dispatch<SetStateAction<ModulePickerFilter>>;
}) {
  return (
    <div className="app-category-pills" role="group" aria-label="Filter by category">
      <button
        type="button"
        aria-pressed={!walletOnly && activeCategory === 'All'}
        onClick={() => onChangeFilter(prev => ({ ...prev, walletOnly: false, activeCategory: 'All' }))}
      >
        All
      </button>
      {authorizedCount > 0 && (
        <button
          type="button"
          aria-pressed={walletOnly}
          onClick={() => onChangeFilter(prev => ({ ...prev, walletOnly: !prev.walletOnly, activeCategory: 'All' }))}
        >
          In wallet <span className="pill-count">{authorizedCount}</span>
        </button>
      )}
      {categories.map(cat => (
        <button
          key={cat.name}
          type="button"
          aria-pressed={!walletOnly && activeCategory === cat.name}
          onClick={() => onChangeFilter(prev => ({ ...prev, walletOnly: false, activeCategory: cat.name }))}
        >
          {cat.name}
          {cat.selected > 0 ? <span className="pill-count">{cat.selected}</span> : null}
        </button>
      ))}
    </div>
  );
}

interface AppCreatorModulePickerProps {
  compact?: boolean;
  busy: boolean;
  pending: boolean;
  loadError: string;
  options: ModuleChoice[];
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  selected: string[];
  selectedUris: ReadonlySet<string>;
  filter: ModulePickerFilter;
  onChangeFilter: Dispatch<SetStateAction<ModulePickerFilter>>;
  onToggle: (uri: string) => void;
  onChangeSelected: Dispatch<SetStateAction<string[]>>;
  onRetry: () => void;
}

export function AppCreatorModulePicker({
  compact = false,
  busy,
  pending,
  loadError,
  options,
  optionByUri,
  selected,
  selectedUris,
  filter,
  onChangeFilter,
  onToggle,
  onChangeSelected,
  onRetry,
}: AppCreatorModulePickerProps) {
  const { query, activeCategory, walletOnly, selectedOnly, showAllChips } = filter;
  const term = query.trim().toLowerCase();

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
      (compact || !selectedOnly || selectedUris.has(option.protocol)) &&
      (compact || !walletOnly || isInUserNode(option)) &&
      (compact || activeCategory === 'All' || moduleCategory(option.protocol) === activeCategory) &&
      matchesModuleSearch(option, term),
  );
  const sections = orderedCategories
    .map(name => ({
      name,
      items: visible.filter(option => moduleCategory(option.protocol) === name),
    }))
    .filter(section => section.items.length);
  const allVisibleSelected = visible.length > 0 && visible.every(option => selectedUris.has(option.protocol));

  function toggleSection(items: ModuleChoice[], allSelected: boolean) {
    const uris = new Set(items.map(item => item.protocol));
    onChangeSelected(current =>
      allSelected ? current.filter(uri => !uris.has(uri)) : [...new Set([...current, ...uris])],
    );
  }

  function toggleVisible() {
    const matching = new Set(visible.map(option => option.protocol));
    onChangeSelected(current =>
      allVisibleSelected ? current.filter(uri => !matching.has(uri)) : [...new Set([...current, ...matching])],
    );
  }

  const searchField = (
    <label className="app-module-search">
      <Search size={15} aria-hidden="true" />
      <input
        type="search"
        aria-label="Search modules"
        placeholder="Search collections…"
        value={query}
        onChange={event => onChangeFilter(prev => ({ ...prev, query: event.target.value }))}
        onKeyDown={event => {
          if (event.key === 'Enter') event.preventDefault();
        }}
      />
      {query && (
        <button
          type="button"
          className="app-search-clear"
          aria-label="Clear search"
          onClick={() => onChangeFilter(prev => ({ ...prev, query: '' }))}
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </label>
  );

  const listBody = pending ? (
    <p role="status" className="background-muted">
      Loading modules…
    </p>
  ) : loadError ? (
    <p role="alert" className="background-error">
      {loadError}{' '}
      <button type="button" className="text-button" onClick={onRetry}>
        Retry
      </button>
    </p>
  ) : visible.length ? (
    <ModuleOptionGroups
      compact={compact}
      sections={sections}
      optionByUri={optionByUri}
      selectedUris={selectedUris}
      onToggle={onToggle}
      onToggleSection={toggleSection}
    />
  ) : compact ? (
    <p className="background-muted">No matching modules.</p>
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
          onClick={() => onChangeFilter(prev => ({ ...prev, walletOnly: false, activeCategory: 'All' }))}
        >
          Show all categories
        </button>
      )}
    </div>
  );

  if (compact) {
    return (
      <fieldset disabled={busy} aria-label="Collections" className="app-module-picker app-edit-collections-picker">
        <legend className="sr-only">Collections</legend>
        {searchField}
        {listBody}
      </fieldset>
    );
  }

  return (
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
                onClick={() => onChangeFilter(prev => ({ ...prev, selectedOnly: !prev.selectedOnly }))}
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

        <SelectedModulesStrip
          selected={selected}
          optionByUri={optionByUri}
          showAllChips={showAllChips}
          busy={busy}
          onToggle={onToggle}
          onToggleShowAll={() => onChangeFilter(prev => ({ ...prev, showAllChips: !prev.showAllChips }))}
          onClearAll={() => onChangeSelected([])}
        />

        {searchField}

        {!pending && !loadError && (categories.length > 1 || authorizedCount > 0) && (
          <CategoryFilterPills
            categories={categories}
            authorizedCount={authorizedCount}
            walletOnly={walletOnly}
            activeCategory={activeCategory}
            onChangeFilter={onChangeFilter}
          />
        )}

        {listBody}
      </div>
    </fieldset>
  );
}
