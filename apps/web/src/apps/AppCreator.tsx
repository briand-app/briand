import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppJobContext, BackgroundJob } from '@briand/shared/background-jobs';
import { sha256Hex } from '@briand/shared/capability-contract';
import { MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { ArrowLeft, ArrowRight, Check, LoaderCircle, Sparkles } from 'lucide-react';
import { Modal } from '../shared/ui';
import { useAppAb } from '../app-ab';
import { browserBackground } from '../background-client';
import type { AppDraft } from '../chat/types';
import { browserData, browserProtocols } from '../enbox-client';
import { errorText } from '../shared/ui';
import { AppCreatorEditForm } from './AppCreatorEditForm';
import {
  AppCreatorModulePicker,
  INITIAL_PICKER_FILTER,
  type ModulePickerFilter,
  ParentRequirementHint,
} from './AppCreatorModulePicker';
import { AppCreatorStepBrief, AppCreatorStepLaunch } from './AppCreatorSteps';
import {
  type AppAccess,
  type ModuleChoice,
  type WizardStep,
  buildAppJobInput,
  draftFromApp,
  formatHost,
  missingParentsFor,
} from './app-creator-helpers';
import './app-creator.css';

export { draftFromApp, type AppDraft };

const WIZARD_STEPS: ReadonlyArray<{ num: WizardStep; label: string }> = [
  { num: 1, label: 'Your data' },
  { num: 2, label: 'What to build' },
  { num: 3, label: 'Launch' },
];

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
  const [pickerFilter, setPickerFilter] = useState<ModulePickerFilter>(INITIAL_PICKER_FILTER);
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
  const selectedUris = useMemo(() => new Set(selected), [selected]);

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

  const toggleModule = (uri: string) =>
    setSelected(current => (current.includes(uri) ? current.filter(value => value !== uri) : [...current, uri]));
  const toggleFeature = (id: string) =>
    setSelectedFeatures(current => (current.includes(id) ? current.filter(value => value !== id) : [...current, id]));
  const addMissingParents = () => setSelected(current => [...new Set([...current, ...missing])]);
  const handleModelVariantChange = (value: string) => {
    setVariantTouched(true);
    setModelVariant(value);
  };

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
      const selectedVariant =
        ab.enabled && modelVariant && ab.variants.some(v => v.id === modelVariant) ? modelVariant : undefined;
      const input = buildAppJobInput({
        draft,
        selected,
        addedModules,
        access,
        allowAddedWrites,
        request,
        selectedFeatures,
        externalData,
        publish,
        interactive,
        selectedVariant,
        context,
      });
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

  if (isEditing) {
    const canSubmitEdit =
      canAdvance && !busy && (request.trim().length > 0 || addedModules.length > 0 || removedModules.length > 0);
    return (
      <AppCreatorEditForm
        title={dialogTitle}
        subtitle={dialogSubtitle}
        draft={draft}
        bodyRef={bodyRef}
        busy={busy}
        pending={pending}
        loadError={loadError}
        error={error}
        options={options}
        optionByUri={optionByUri}
        initialModules={initialModules}
        selected={selected}
        selectedUris={selectedUris}
        addedModules={addedModules}
        removedModules={removedModules}
        filter={pickerFilter}
        showEditCollections={showEditCollections}
        request={request}
        access={access}
        allowAddedWrites={allowAddedWrites}
        publish={publish}
        needsParentLabel={needsParent?.label}
        parentLabels={parentLabels}
        canSubmitEdit={canSubmitEdit}
        abEnabled={ab.enabled}
        abVariants={ab.variants}
        modelVariant={modelVariant}
        onChangeFilter={setPickerFilter}
        onToggleModule={toggleModule}
        onChangeSelected={setSelected}
        onRetryModules={() => setAttempt(n => n + 1)}
        onToggleEditCollections={() => setShowEditCollections(v => !v)}
        onChangeRequest={setRequest}
        onChangeAccess={setAccess}
        onToggleAllowAddedWrites={() => setAllowAddedWrites(v => !v)}
        onChangePublish={setPublish}
        onChangeModelVariant={handleModelVariantChange}
        onAddMissingParents={addMissingParents}
        onSubmit={() => void build()}
        onClose={onClose}
      />
    );
  }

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
          if (step < 3) {
            if (canAdvance) setStep((step + 1) as WizardStep);
          } else {
            void build();
          }
        }}
      >
        <nav className="app-wizard-steps" aria-label="App setup steps">
          {WIZARD_STEPS.map(item => {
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
            <AppCreatorModulePicker
              busy={busy}
              pending={pending}
              loadError={loadError}
              options={options}
              optionByUri={optionByUri}
              selected={selected}
              selectedUris={selectedUris}
              filter={pickerFilter}
              onChangeFilter={setPickerFilter}
              onToggle={toggleModule}
              onChangeSelected={setSelected}
              onRetry={() => setAttempt(n => n + 1)}
            />
          )}

          {step === 2 && (
            <AppCreatorStepBrief
              selected={selected}
              optionByUri={optionByUri}
              request={request}
              selectedFeatures={selectedFeatures}
              externalData={externalData}
              interactive={interactive}
              busy={busy}
              onChangeStep={setStep}
              onChangeRequest={setRequest}
              onToggleFeature={toggleFeature}
              onChangeExternalData={setExternalData}
              onChangeInteractive={setInteractive}
            />
          )}

          {step === 3 && (
            <AppCreatorStepLaunch
              draft={draft}
              selected={selected}
              optionByUri={optionByUri}
              request={request}
              selectedFeatures={selectedFeatures}
              externalData={externalData}
              interactive={interactive}
              access={access}
              publish={publish}
              busy={busy}
              abEnabled={ab.enabled}
              abVariants={ab.variants}
              modelVariant={modelVariant}
              onChangeStep={setStep}
              onChangeAccess={setAccess}
              onChangePublish={setPublish}
              onChangeModelVariant={handleModelVariantChange}
            />
          )}
        </div>

        <div className="app-creator-footer-wrap">
          {step === 1 && needsParent && (
            <ParentRequirementHint
              needsParentLabel={needsParent.label}
              parentLabels={parentLabels}
              busy={busy}
              onAddParents={addMissingParents}
            />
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
                  {busy ? <LoaderCircle className="spin" size={16} /> : <Sparkles size={16} />} Build app
                </button>
              )}
            </div>
          </footer>
        </div>
      </form>
    </Modal>
  );
}
