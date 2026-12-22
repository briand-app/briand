import { MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { BarChart3, Calculator, Filter, Globe, MapPin, PlusCircle, ShieldCheck } from 'lucide-react';
import type { AppDraft } from '../chat/types';
import {
  type AppAccess,
  FEATURE_BOOSTERS,
  type FeatureBoosterIcon,
  LIVE_DATA_PRESETS,
  type ModuleChoice,
  type WizardStep,
  hasPresetValue,
  togglePresetValue,
} from './app-creator-helpers';

function FeatureIcon({ icon }: { icon: FeatureBoosterIcon }) {
  if (icon === 'charts') return <BarChart3 size={14} aria-hidden="true" />;
  if (icon === 'map') return <MapPin size={14} aria-hidden="true" />;
  if (icon === 'filters') return <Filter size={14} aria-hidden="true" />;
  if (icon === 'crud') return <PlusCircle size={14} aria-hidden="true" />;
  return <Calculator size={14} aria-hidden="true" />;
}

/** Shared wallet-access radio cards + auto-publish toggle used by both Create (Step 3) and Edit modals. */
export function AppAccessAndPublishFields({
  mode,
  access,
  publish,
  busy,
  publishedUrl,
  addedCount = 0,
  allowAddedWrites = false,
  onChangeAccess,
  onChangePublish,
}: {
  mode: 'create' | 'edit';
  access: AppAccess;
  publish: boolean;
  busy: boolean;
  publishedUrl?: string;
  addedCount?: number;
  allowAddedWrites?: boolean;
  onChangeAccess: (access: AppAccess) => void;
  onChangePublish: (checked: boolean) => void;
}) {
  return (
    <>
      <fieldset className="wizard-access-group" disabled={busy}>
        <legend>
          <ShieldCheck size={15} aria-hidden="true" /> Wallet access for this app
        </legend>
        {mode === 'edit' && (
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
        )}
        <label className="wizard-choice-card">
          <input
            type="radio"
            name="app-access"
            value="automatic"
            checked={access === 'automatic'}
            onChange={() => onChangeAccess('automatic')}
          />
          <span>
            {mode === 'create' ? (
              <span className="wizard-choice-title">
                <strong>Choose based on app features</strong>
                <em className="wizard-recommended-pill">Recommended</em>
              </span>
            ) : (
              <strong>Choose based on app features</strong>
            )}
            <small>
              Lets the app add or edit records where needed. You approve permissions in Enbox Wallet when connecting.
            </small>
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
            <small>Dashboards, charts, and browsing only — never modifies or creates records in your wallet.</small>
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
          <small>
            {publishedUrl && !publish
              ? 'Your live app stays unchanged until you publish the new version.'
              : 'Leave unchecked to inspect a private preview first.'}
          </small>
        </span>
      </label>
    </>
  );
}

interface AppCreatorStepBriefProps {
  selected: string[];
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  request: string;
  selectedFeatures: string[];
  externalData: string;
  interactive: boolean | 'auto';
  busy: boolean;
  onChangeStep: (step: WizardStep) => void;
  onChangeRequest: (value: string) => void;
  onToggleFeature: (id: string) => void;
  onChangeExternalData: (updater: (current: string) => string) => void;
  onChangeInteractive: (checked: boolean) => void;
}

export function AppCreatorStepBrief({
  selected,
  optionByUri,
  request,
  selectedFeatures,
  externalData,
  interactive,
  busy,
  onChangeStep,
  onChangeRequest,
  onToggleFeature,
  onChangeExternalData,
  onChangeInteractive,
}: AppCreatorStepBriefProps) {
  return (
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
            {selected.length > 4 && <span className="wizard-mini-pill is-more">+{selected.length - 4} more</span>}
          </div>
        </div>
        <button type="button" className="text-button" disabled={busy} onClick={() => onChangeStep(1)}>
          Change
        </button>
      </div>

      <label className="app-brief-label">
        What should this app do? (optional)
        <textarea
          rows={3}
          maxLength={MAX_APP_REQUEST_LENGTH}
          disabled={busy}
          value={request}
          onChange={event => onChangeRequest(event.target.value)}
          placeholder="Optional — describe views, workflows, or calculations you want, or leave blank and Briand will design it for your data."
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
                onClick={() => onToggleFeature(feature.id)}
              >
                <FeatureIcon icon={feature.icon} />
                <span>{feature.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      <div className="wizard-card">
        <label className="app-external-data-field">
          <span className="app-field-label">
            <Globe size={14} aria-hidden="true" /> External live data (optional)
          </span>
          <input
            type="text"
            maxLength={500}
            disabled={busy}
            value={externalData}
            onChange={event => {
              const nextValue = event.target.value;
              onChangeExternalData(() => nextValue);
            }}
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
                onClick={() => onChangeExternalData(current => togglePresetValue(current, preset.value))}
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
          onChange={event => onChangeInteractive(event.target.checked)}
        />
        <span>
          <strong>Ask a few quick questions before building</strong>
          <small>Briand analyzes your collections and asks short questions one at a time before writing code.</small>
        </span>
      </label>
    </div>
  );
}

interface AppCreatorStepLaunchProps {
  draft: AppDraft;
  selected: string[];
  optionByUri: ReadonlyMap<string, ModuleChoice>;
  request: string;
  selectedFeatures: string[];
  externalData: string;
  interactive: boolean | 'auto';
  access: AppAccess;
  publish: boolean;
  busy: boolean;
  onChangeStep: (step: WizardStep) => void;
  onChangeAccess: (access: AppAccess) => void;
  onChangePublish: (checked: boolean) => void;
}

export function AppCreatorStepLaunch({
  draft,
  selected,
  optionByUri,
  request,
  selectedFeatures,
  externalData,
  interactive,
  access,
  publish,
  busy,
  onChangeStep,
  onChangeAccess,
  onChangePublish,
}: AppCreatorStepLaunchProps) {
  const selectedFeatureLabels = selectedFeatures
    .map(id => FEATURE_BOOSTERS.find(feature => feature.id === id)?.label)
    .filter((value): value is string => Boolean(value));

  return (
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
              onClick={() => onChangeStep(1)}
            >
              Edit
            </button>
          </div>
          <div className="wizard-summary-chips">
            {selected.map(uri => (
              <span key={uri} className="wizard-mini-pill">
                {optionByUri.get(uri)?.label ?? uri}
              </span>
            ))}
          </div>
        </div>
        <div className="wizard-summary-row">
          <div className="wizard-summary-head">
            <strong>Plan &amp; features</strong>
            <button
              type="button"
              className="text-button"
              disabled={busy}
              aria-label="Edit app details"
              onClick={() => onChangeStep(2)}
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

      <AppAccessAndPublishFields
        mode="create"
        access={access}
        publish={publish}
        busy={busy}
        publishedUrl={draft.publishedUrl}
        onChangeAccess={onChangeAccess}
        onChangePublish={onChangePublish}
      />
    </div>
  );
}
