import { useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { LoaderCircle, Sparkles } from 'lucide-react';
import { Modal } from '../shared/ui';
import type { AppDraft } from '../chat/types';
import { AppCreatorModulePicker, type ModulePickerFilter, ParentRequirementHint } from './AppCreatorModulePicker';
import { AppAccessAndPublishFields } from './AppCreatorSteps';
import { type AppAccess, type ModuleChoice, formatHost } from './app-creator-helpers';

export interface EditCollectionsState {
  options: ModuleChoice[];
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  initialModules: ReadonlySet<string>;
  selected: string[];
  selectedUris: ReadonlySet<string>;
  addedModules: string[];
  removedModules: string[];
  pending: boolean;
  loadError: string;
  filter: ModulePickerFilter;
  needsParentLabel?: string;
  parentLabels: string;
  onChangeFilter: Dispatch<SetStateAction<ModulePickerFilter>>;
  onToggleModule: (uri: string) => void;
  onChangeSelected: Dispatch<SetStateAction<string[]>>;
  onRetryModules: () => void;
  onAddMissingParents: () => void;
}

export interface EditPermissionsState {
  access: AppAccess;
  allowAddedWrites: boolean;
  publish: boolean;
  onChangeAccess: (access: AppAccess) => void;
  onToggleAllowAddedWrites: () => void;
  onChangePublish: (checked: boolean) => void;
}

export function AppCreatorEditForm({
  title,
  subtitle,
  draft,
  bodyRef,
  busy,
  error,
  request,
  canSubmitEdit,
  collections,
  permissions,
  onChangeRequest,
  onSubmit,
  onClose,
}: {
  title: string;
  subtitle: string;
  draft: AppDraft;
  bodyRef: RefObject<HTMLDivElement | null>;
  busy: boolean;
  error: string;
  request: string;
  canSubmitEdit: boolean;
  collections: EditCollectionsState;
  permissions: EditPermissionsState;
  onChangeRequest: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const [showPicker, setShowPicker] = useState(false);

  return (
    <Modal
      workspace
      title={title}
      subtitle={subtitle}
      closeLabel="Close app form"
      className="app-creator app-creator-edit"
      closeDisabled={busy}
      onClose={onClose}
    >
      <form
        className="app-creator-form"
        onSubmit={event => {
          event.preventDefault();
          if (canSubmitEdit) onSubmit();
        }}
      >
        <div className="app-creator-body" ref={bodyRef}>
          <div className="wizard-step-pane">
            <label className="app-brief-label">
              What should change or improve?
              <textarea
                rows={4}
                autoFocus
                maxLength={MAX_APP_REQUEST_LENGTH}
                disabled={busy}
                value={request}
                onChange={event => onChangeRequest(event.target.value)}
                onKeyDown={event => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmitEdit) {
                    event.preventDefault();
                    onSubmit();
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
              <summary>Collections &amp; permissions</summary>
              <div className="app-edit-advanced-body">
                <div className="wizard-context-bar">
                  <div className="wizard-context-copy">
                    <span className="wizard-context-label">Collections</span>
                    <div className="wizard-context-pills">
                      {collections.selected.map(uri => {
                        const label = collections.optionByUri.get(uri)?.label ?? uri;
                        const isNew = !collections.initialModules.has(uri);
                        return (
                          <span key={uri} className={`wizard-mini-pill${isNew ? ' is-added' : ''}`}>
                            {label}
                            {isNew ? ' · Added' : ''}
                          </span>
                        );
                      })}
                      {collections.selected.length === 0 && (
                        <span className="background-muted">Select at least one collection</span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    aria-expanded={showPicker}
                    onClick={() => setShowPicker(v => !v)}
                  >
                    {showPicker ? 'Done' : '+ Collections'}
                  </button>
                </div>

                {(collections.addedModules.length > 0 || collections.removedModules.length > 0) && (
                  <div className="app-added-access-hint" role="status">
                    <span>
                      {collections.addedModules.length > 0 &&
                        `${collections.addedModules.length} added (${permissions.access === 'read-only' ? 'read-only' : permissions.access === 'automatic' || permissions.allowAddedWrites ? 'edits allowed if needed' : 'read-only until allowed'})`}
                      {collections.addedModules.length > 0 && collections.removedModules.length > 0 && ' · '}
                      {collections.removedModules.length > 0 && `${collections.removedModules.length} removed`}
                    </span>
                    {collections.addedModules.length > 0 && permissions.access === 'existing' && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={permissions.onToggleAllowAddedWrites}
                      >
                        {permissions.allowAddedWrites ? 'Keep added read-only' : 'Allow edits on added'}
                      </button>
                    )}
                  </div>
                )}

                {showPicker && (
                  <AppCreatorModulePicker
                    compact
                    busy={busy}
                    pending={collections.pending}
                    loadError={collections.loadError}
                    options={collections.options}
                    optionByUri={collections.optionByUri}
                    selected={collections.selected}
                    selectedUris={collections.selectedUris}
                    filter={collections.filter}
                    onChangeFilter={collections.onChangeFilter}
                    onToggle={collections.onToggleModule}
                    onChangeSelected={collections.onChangeSelected}
                    onRetry={collections.onRetryModules}
                  />
                )}

                <AppAccessAndPublishFields
                  mode="edit"
                  access={permissions.access}
                  publish={permissions.publish}
                  busy={busy}
                  publishedUrl={draft.publishedUrl}
                  addedCount={collections.addedModules.length}
                  allowAddedWrites={permissions.allowAddedWrites}
                  onChangeAccess={permissions.onChangeAccess}
                  onChangePublish={permissions.onChangePublish}
                />
              </div>
            </details>
          </div>
        </div>

        <div className="app-creator-footer-wrap">
          {collections.needsParentLabel && (
            <ParentRequirementHint
              needsParentLabel={collections.needsParentLabel}
              parentLabels={collections.parentLabels}
              busy={busy}
              onAddParents={collections.onAddMissingParents}
            />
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
    </Modal>
  );
}
