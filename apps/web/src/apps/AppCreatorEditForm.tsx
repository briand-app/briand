import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import { MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { LoaderCircle, ShieldCheck, Sparkles } from 'lucide-react';
import { Modal } from '../shared/ui';
import type { AppDraft } from '../chat/types';
import { AppCreatorModulePicker, type ModulePickerFilter, ParentRequirementHint } from './AppCreatorModulePicker';
import { ModelVariantField } from './AppCreatorSteps';
import { type AppAccess, type ModuleChoice, formatHost } from './app-creator-helpers';

function EditAdvancedOptions({
  busy,
  addedCount,
  access,
  allowAddedWrites,
  publish,
  publishedUrl,
  abEnabled,
  abVariants,
  modelVariant,
  onChangeAccess,
  onChangePublish,
  onChangeModelVariant,
}: {
  busy: boolean;
  addedCount: number;
  access: AppAccess;
  allowAddedWrites: boolean;
  publish: boolean;
  publishedUrl?: string;
  abEnabled: boolean;
  abVariants: readonly AppModelVariant[];
  modelVariant: string;
  onChangeAccess: (access: AppAccess) => void;
  onChangePublish: (checked: boolean) => void;
  onChangeModelVariant: (value: string) => void;
}) {
  return (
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
              onChange={() => onChangeAccess('existing')}
            />
            <span>
              <strong>Keep current access</strong>
              <small>
                {addedCount > 0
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
              onChange={() => onChangeAccess('automatic')}
            />
            <span>
              <strong>Choose based on app features</strong>
              <small>Lets the app add or edit records where needed. Approved in Enbox Wallet when connecting.</small>
            </span>
          </label>
          <label className="wizard-choice-card">
            <input
              type="radio"
              name="app-access"
              value="read-only"
              checked={access === 'read-only'}
              onChange={() => onChangeAccess('read-only')}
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
            onChange={event => onChangePublish(event.target.checked)}
          />
          <span>
            <strong>
              {publishedUrl
                ? 'Update live app automatically when the build passes'
                : 'Publish automatically when the build passes'}
            </strong>
            <small>Leave unchecked to inspect a private preview first.</small>
          </span>
        </label>

        <ModelVariantField
          enabled={abEnabled}
          variants={abVariants}
          value={modelVariant}
          busy={busy}
          onChange={onChangeModelVariant}
        />
      </div>
    </details>
  );
}

interface AppCreatorEditFormProps {
  title: string;
  subtitle: string;
  draft: AppDraft;
  bodyRef: RefObject<HTMLDivElement | null>;
  busy: boolean;
  pending: boolean;
  loadError: string;
  error: string;
  options: ModuleChoice[];
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  initialModules: ReadonlySet<string>;
  selected: string[];
  selectedUris: ReadonlySet<string>;
  addedModules: string[];
  removedModules: string[];
  filter: ModulePickerFilter;
  showEditCollections: boolean;
  request: string;
  access: AppAccess;
  allowAddedWrites: boolean;
  publish: boolean;
  needsParentLabel?: string;
  parentLabels: string;
  canSubmitEdit: boolean;
  abEnabled: boolean;
  abVariants: readonly AppModelVariant[];
  modelVariant: string;
  onChangeFilter: Dispatch<SetStateAction<ModulePickerFilter>>;
  onToggleModule: (uri: string) => void;
  onChangeSelected: Dispatch<SetStateAction<string[]>>;
  onRetryModules: () => void;
  onToggleEditCollections: () => void;
  onChangeRequest: (value: string) => void;
  onChangeAccess: (access: AppAccess) => void;
  onToggleAllowAddedWrites: () => void;
  onChangePublish: (checked: boolean) => void;
  onChangeModelVariant: (value: string) => void;
  onAddMissingParents: () => void;
  onSubmit: () => void;
  onClose: () => void;
}

export function AppCreatorEditForm({
  title,
  subtitle,
  draft,
  bodyRef,
  busy,
  pending,
  loadError,
  error,
  options,
  optionByUri,
  initialModules,
  selected,
  selectedUris,
  addedModules,
  removedModules,
  filter,
  showEditCollections,
  request,
  access,
  allowAddedWrites,
  publish,
  needsParentLabel,
  parentLabels,
  canSubmitEdit,
  abEnabled,
  abVariants,
  modelVariant,
  onChangeFilter,
  onToggleModule,
  onChangeSelected,
  onRetryModules,
  onToggleEditCollections,
  onChangeRequest,
  onChangeAccess,
  onToggleAllowAddedWrites,
  onChangePublish,
  onChangeModelVariant,
  onAddMissingParents,
  onSubmit,
  onClose,
}: AppCreatorEditFormProps) {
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
                onClick={onToggleEditCollections}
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
                  <button type="button" className="text-button" disabled={busy} onClick={onToggleAllowAddedWrites}>
                    {allowAddedWrites ? 'Keep added read-only' : 'Allow edits on added'}
                  </button>
                )}
              </div>
            )}

            {showEditCollections && (
              <AppCreatorModulePicker
                compact
                busy={busy}
                pending={pending}
                loadError={loadError}
                options={options}
                optionByUri={optionByUri}
                selected={selected}
                selectedUris={selectedUris}
                filter={filter}
                onChangeFilter={onChangeFilter}
                onToggle={onToggleModule}
                onChangeSelected={onChangeSelected}
                onRetry={onRetryModules}
              />
            )}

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

            <EditAdvancedOptions
              busy={busy}
              addedCount={addedModules.length}
              access={access}
              allowAddedWrites={allowAddedWrites}
              publish={publish}
              publishedUrl={draft.publishedUrl}
              abEnabled={abEnabled}
              abVariants={abVariants}
              modelVariant={modelVariant}
              onChangeAccess={onChangeAccess}
              onChangePublish={onChangePublish}
              onChangeModelVariant={onChangeModelVariant}
            />
          </div>
        </div>

        <div className="app-creator-footer-wrap">
          {needsParentLabel && (
            <ParentRequirementHint
              needsParentLabel={needsParentLabel}
              parentLabels={parentLabels}
              busy={busy}
              onAddParents={onAddMissingParents}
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
