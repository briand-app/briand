import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Globe,
  ImagePlus,
  Link2,
  LoaderCircle,
  Lock,
  Plus,
  Trash2,
  Upload,
  User,
} from 'lucide-react';
import AppDialog from './AppDialog';
import { browserData } from './enbox-client';
import {
  ALLOWED_PROFILE_IMAGE_TYPES,
  browserProfile,
  markProfileOnboardingSeen,
  MAX_AVATAR_BYTES,
  MAX_HERO_BYTES,
  validateProfileInput,
  type ProfileLinkItem,
  type UserProfile,
} from './profile-service';
import { errorText } from './ui';
import './background-workspace.css';

type WizardStep = 1 | 2 | 3;

type EditableField =
  | 'displayName'
  | 'realName'
  | 'pronouns'
  | 'tagline'
  | 'bio'
  | 'location'
  | 'website'
  | 'links';

export type ProfileWizardProps = {
  ownerDid: string;
  mode: 'onboarding' | 'edit';
  initialProfile: UserProfile | null;
  onSaved(profile: UserProfile): void;
  onClose(): void;
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function initialsForName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function validateSelectedImage(file: File, maxBytes: number, label: string): string | null {
  if (!(ALLOWED_PROFILE_IMAGE_TYPES as readonly string[]).includes(file.type)) {
    return `${label} must be a PNG, JPEG, WebP, or GIF image.`;
  }
  if (file.size > maxBytes) {
    return `${label} must be smaller than ${Math.round(maxBytes / (1024 * 1024))} MB.`;
  }
  return null;
}

export default function ProfileWizard({
  ownerDid,
  mode,
  initialProfile,
  onSaved,
  onClose,
}: ProfileWizardProps) {
  const hydrating = initialProfile === null;
  const [step, setStep] = useState<WizardStep>(1);

  // Always pre-fill the wallet's current profile values (including placeholder names)
  // so users immediately see what their wallet created and can edit or keep it.
  const [displayName, setDisplayName] = useState(() => initialProfile?.data.displayName ?? '');
  const [realName, setRealName] = useState(() => initialProfile?.realName ?? '');
  const [pronouns, setPronouns] = useState(() => initialProfile?.data.pronouns ?? '');
  const [tagline, setTagline] = useState(() => initialProfile?.data.tagline ?? '');
  const [bio, setBio] = useState(() => initialProfile?.data.bio ?? '');
  const [location, setLocation] = useState(() => initialProfile?.data.location ?? '');
  const [website, setWebsite] = useState(() => initialProfile?.data.website ?? '');
  const [links, setLinks] = useState<ProfileLinkItem[]>(() =>
    initialProfile?.links?.map(item => ({ ...item })) ?? [],
  );
  const [removedLinkIds, setRemovedLinkIds] = useState<string[]>([]);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [heroFile, setHeroFile] = useState<File | null>(null);
  const [avatarDragging, setAvatarDragging] = useState(false);
  const [heroDragging, setHeroDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const bodyRef = useRef<HTMLDivElement>(null);
  const displayNameInputRef = useRef<HTMLInputElement>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const heroInputRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const dirtyFieldsRef = useRef<Set<EditableField>>(new Set());
  const selectedPlaceholderOnceRef = useRef(false);

  const isOnboardingPlaceholder =
    mode === 'onboarding' &&
    Boolean(initialProfile?.isPlaceholderDisplayName) &&
    Boolean(initialProfile?.data.displayName?.trim());

  // Hydrate untouched fields whenever the parent's live RecordView emits a newer profile snapshot.
  useEffect(() => {
    if (!initialProfile?.exists) return;
    const dirty = dirtyFieldsRef.current;
    if (!dirty.has('displayName') && initialProfile.data.displayName) setDisplayName(initialProfile.data.displayName);
    if (!dirty.has('realName')) setRealName(initialProfile.realName ?? '');
    if (!dirty.has('pronouns')) setPronouns(initialProfile.data.pronouns ?? '');
    if (!dirty.has('tagline')) setTagline(initialProfile.data.tagline ?? '');
    if (!dirty.has('bio')) setBio(initialProfile.data.bio ?? '');
    if (!dirty.has('location')) setLocation(initialProfile.data.location ?? '');
    if (!dirty.has('website')) setWebsite(initialProfile.data.website ?? '');
    if (!dirty.has('links')) setLinks(initialProfile.links.map(item => ({ ...item })));
  }, [initialProfile]);

  // Select the pre-filled placeholder name once so typing replaces it in one keystroke
  // while keeping the existing wallet name visible and editable.
  useEffect(() => {
    if (
      step !== 1 ||
      selectedPlaceholderOnceRef.current ||
      !isOnboardingPlaceholder ||
      dirtyFieldsRef.current.has('displayName') ||
      !displayName
    ) {
      return;
    }
    const input = displayNameInputRef.current;
    if (input && document.activeElement === input) {
      input.select();
      selectedPlaceholderOnceRef.current = true;
    }
  }, [step, isOnboardingPlaceholder, displayName]);

  const [avatarPreviewUrl, setAvatarPreviewUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    const blob = avatarFile ?? initialProfile?.avatarBlob;
    if (!blob) {
      setAvatarPreviewUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(blob);
    setAvatarPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [avatarFile, initialProfile?.avatarBlob]);

  const [heroPreviewUrl, setHeroPreviewUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    const blob = heroFile ?? initialProfile?.heroBlob;
    if (!blob) {
      setHeroPreviewUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(blob);
    setHeroPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [heroFile, initialProfile?.heroBlob]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [step]);

  const canAdvance = displayName.trim().length > 0;
  const initials = useMemo(() => initialsForName(displayName), [displayName]);

  const wizardSteps: ReadonlyArray<{ num: WizardStep; label: string }> = [
    { num: 1, label: 'Identity' },
    { num: 2, label: 'Photos' },
    { num: 3, label: 'About & Links' },
  ];

  function markDirty(field: EditableField) {
    dirtyFieldsRef.current.add(field);
    if (error) setError('');
  }

  function goToStep(next: WizardStep) {
    if (next > 1 && !canAdvance) {
      setError('Enter a display name.');
      displayNameInputRef.current?.focus();
      return;
    }
    setError('');
    setStep(next);
  }

  function handleAvatarSelected(file: File | undefined) {
    if (!file) return;
    const issue = validateSelectedImage(file, MAX_AVATAR_BYTES, 'Avatar image');
    if (issue) {
      setError(issue);
      return;
    }
    setError('');
    setAvatarFile(file);
  }

  function handleHeroSelected(file: File | undefined) {
    if (!file) return;
    const issue = validateSelectedImage(file, MAX_HERO_BYTES, 'Hero image');
    if (issue) {
      setError(issue);
      return;
    }
    setError('');
    setHeroFile(file);
  }

  function onDropImage(kind: 'avatar' | 'hero', event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (kind === 'avatar') setAvatarDragging(false);
    else setHeroDragging(false);
    if (busy) return;
    const file = event.dataTransfer.files?.[0];
    if (kind === 'avatar') handleAvatarSelected(file);
    else handleHeroSelected(file);
  }

  function addLinkRow() {
    if (links.length >= 8) return;
    markDirty('links');
    setLinks(current => [...current, { title: '', url: '' }]);
  }

  function updateLinkRow(index: number, patch: Partial<ProfileLinkItem>) {
    markDirty('links');
    setLinks(current => current.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  }

  function removeLinkRow(index: number) {
    markDirty('links');
    const target = links[index];
    if (target?.recordId) {
      setRemovedLinkIds(prev => [...new Set([...prev, target.recordId!])]);
    }
    setLinks(current => current.filter((_, idx) => idx !== index));
  }

  async function skipOnboarding() {
    if (busy) return;
    await markProfileOnboardingSeen(ownerDid);
    onClose();
  }

  async function submitProfile() {
    if (submitting.current) return;
    const payload = {
      displayName,
      realName,
      tagline,
      bio,
      location,
      website,
      pronouns,
      avatarFile,
      heroFile,
      links,
      removedLinkIds,
    };
    const checked = validateProfileInput(payload);
    if (!checked.valid) {
      setError(checked.error);
      if (!displayName.trim()) {
        setStep(1);
      }
      return;
    }

    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (browserData.getSnapshot().did !== ownerDid) {
        throw new Error('The connected wallet changed.');
      }
      const saved = await browserProfile.save(ownerDid, payload, initialProfile);
      if (browserData.getSnapshot().did !== ownerDid) return;
      onSaved(saved);
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const title = mode === 'onboarding' ? 'Set up your profile' : 'Edit your profile';
  const subtitle =
    mode === 'onboarding'
      ? 'Personalize your Enbox identity. You can update or skip this anytime.'
      : 'Update your public Enbox profile and private details for Briand.';

  return (
    <AppDialog
      title={title}
      subtitle={subtitle}
      closeLabel="Close profile setup"
      className="app-creator profile-wizard"
      busy={busy}
      onClose={() => {
        if (mode === 'onboarding') void markProfileOnboardingSeen(ownerDid);
        onClose();
      }}
    >
      <form
        className="app-creator-form"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          if (step < 3) {
            goToStep((step + 1) as WizardStep);
          } else {
            void submitProfile();
          }
        }}
      >
        <nav className="app-wizard-steps" aria-label="Profile setup steps">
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
                onClick={() => goToStep(item.num)}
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
          <div className="profile-preview-card" aria-label="Profile preview">
            <div className={`profile-preview-hero${heroPreviewUrl ? ' has-image' : ''}`}>
              {heroPreviewUrl ? <img src={heroPreviewUrl} alt="Profile hero preview" /> : null}
            </div>
            <div className="profile-preview-identity">
              <span className="profile-preview-avatar" aria-hidden="true">
                {avatarPreviewUrl ? (
                  <img src={avatarPreviewUrl} alt="" />
                ) : initials ? (
                  <span className="profile-preview-initials">{initials}</span>
                ) : (
                  <User size={22} />
                )}
              </span>
              <div className="profile-preview-text">
                <div className="profile-preview-name-row">
                  <strong>{displayName.trim() || 'Your display name'}</strong>
                  {pronouns.trim() && <span className="pill muted">{pronouns.trim()}</span>}
                  {isOnboardingPlaceholder &&
                    displayName.trim() === initialProfile?.data.displayName?.trim() && (
                      <span className="pill warn">Wallet default</span>
                    )}
                </div>
                <p>
                  {hydrating
                    ? 'Loading your wallet profile…'
                    : tagline.trim() || 'Add a short tagline or headline'}
                </p>
              </div>
            </div>
          </div>

          {step === 1 && (
            <div className="wizard-step-pane profile-step-pane">
              <div className="profile-field">
                <div className="profile-field-head">
                  <label htmlFor="profile-display-name">Display name</label>
                  <span className="profile-privacy-pill is-public">
                    <Globe size={11} aria-hidden="true" /> Public
                  </span>
                </div>
                <input
                  ref={displayNameInputRef}
                  id="profile-display-name"
                  type="text"
                  required
                  maxLength={120}
                  disabled={busy}
                  autoFocus
                  placeholder="How you appear across Enbox (e.g. Alex Rivera)"
                  value={displayName}
                  onChange={event => {
                    markDirty('displayName');
                    setDisplayName(event.target.value);
                  }}
                />
                <small className="profile-field-hint">
                  {isOnboardingPlaceholder && initialProfile?.data.displayName
                    ? `Your wallet started with the default name “${initialProfile.data.displayName}” — edit it here or keep it as-is.`
                    : 'Your public name saved to your Enbox Profile.'}
                </small>
              </div>

              <div className="profile-field">
                <div className="profile-field-head">
                  <label htmlFor="profile-real-name">
                    Real name <span className="wizard-optional">(optional)</span>
                  </label>
                  <span className="profile-privacy-pill is-private">
                    <Lock size={11} aria-hidden="true" /> Private · Briand only
                  </span>
                </div>
                <input
                  id="profile-real-name"
                  type="text"
                  maxLength={120}
                  disabled={busy}
                  placeholder="Optional — only Briand sees this"
                  value={realName}
                  onChange={event => {
                    markDirty('realName');
                    setRealName(event.target.value);
                  }}
                />
                <small className="profile-field-hint">
                  Stored encrypted in your private Briand Memory — never published on your public profile.
                </small>
              </div>

              <div className="profile-field-row">
                <div className="profile-field">
                  <label htmlFor="profile-pronouns">
                    Pronouns <span className="wizard-optional">(optional)</span>
                  </label>
                  <input
                    id="profile-pronouns"
                    type="text"
                    maxLength={80}
                    disabled={busy}
                    placeholder="e.g. she/her, they/them"
                    value={pronouns}
                    onChange={event => {
                      markDirty('pronouns');
                      setPronouns(event.target.value);
                    }}
                  />
                </div>

                <div className="profile-field">
                  <label htmlFor="profile-tagline">
                    Tagline <span className="wizard-optional">(optional)</span>
                  </label>
                  <input
                    id="profile-tagline"
                    type="text"
                    maxLength={240}
                    disabled={busy}
                    placeholder="Short one-liner about you"
                    value={tagline}
                    onChange={event => {
                      markDirty('tagline');
                      setTagline(event.target.value);
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="wizard-step-pane profile-step-pane">
              <div className="profile-upload-grid">
                <section
                  className={`profile-dropzone${avatarDragging ? ' is-dragging' : ''}`}
                  aria-label="Avatar image"
                  onDragOver={event => {
                    event.preventDefault();
                    if (!busy) setAvatarDragging(true);
                  }}
                  onDragLeave={() => setAvatarDragging(false)}
                  onDrop={event => onDropImage('avatar', event)}
                >
                  <div className="profile-dropzone-head">
                    <strong>Avatar photo</strong>
                    <span className="wizard-optional">Optional · square image</span>
                  </div>
                  <div className="profile-dropzone-preview is-avatar">
                    {avatarPreviewUrl ? (
                      <img src={avatarPreviewUrl} alt="Selected avatar preview" />
                    ) : (
                      <ImagePlus size={22} aria-hidden="true" />
                    )}
                  </div>
                  <input
                    ref={avatarInputRef}
                    className="sr-only"
                    type="file"
                    aria-label="Choose avatar image"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    disabled={busy}
                    onChange={event => {
                      handleAvatarSelected(event.target.files?.[0]);
                      event.target.value = '';
                    }}
                  />
                  <div className="profile-dropzone-actions">
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={busy}
                      onClick={() => avatarInputRef.current?.click()}
                    >
                      <Upload size={13} /> {avatarPreviewUrl ? 'Change photo' : 'Upload photo'}
                    </button>
                    {avatarFile && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => setAvatarFile(null)}
                      >
                        Undo
                      </button>
                    )}
                  </div>
                  <small className="profile-field-hint">
                    {avatarFile
                      ? `${avatarFile.name} (${formatFileSize(avatarFile.size)})`
                      : isOnboardingPlaceholder && avatarPreviewUrl
                        ? 'Default avatar from your wallet — upload a new one or keep this.'
                        : 'PNG, JPEG, WebP, or GIF up to 12 MB.'}
                  </small>
                </section>

                <section
                  className={`profile-dropzone${heroDragging ? ' is-dragging' : ''}`}
                  aria-label="Hero banner image"
                  onDragOver={event => {
                    event.preventDefault();
                    if (!busy) setHeroDragging(true);
                  }}
                  onDragLeave={() => setHeroDragging(false)}
                  onDrop={event => onDropImage('hero', event)}
                >
                  <div className="profile-dropzone-head">
                    <strong>Hero banner</strong>
                    <span className="wizard-optional">Optional · wide cover</span>
                  </div>
                  <div className="profile-dropzone-preview is-hero">
                    {heroPreviewUrl ? (
                      <img src={heroPreviewUrl} alt="Selected hero banner preview" />
                    ) : (
                      <ImagePlus size={22} aria-hidden="true" />
                    )}
                  </div>
                  <input
                    ref={heroInputRef}
                    className="sr-only"
                    type="file"
                    aria-label="Choose hero banner image"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    disabled={busy}
                    onChange={event => {
                      handleHeroSelected(event.target.files?.[0]);
                      event.target.value = '';
                    }}
                  />
                  <div className="profile-dropzone-actions">
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={busy}
                      onClick={() => heroInputRef.current?.click()}
                    >
                      <Upload size={13} /> {heroPreviewUrl ? 'Change banner' : 'Upload banner'}
                    </button>
                    {heroFile && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => setHeroFile(null)}
                      >
                        Undo
                      </button>
                    )}
                  </div>
                  <small className="profile-field-hint">
                    {heroFile
                      ? `${heroFile.name} (${formatFileSize(heroFile.size)})`
                      : isOnboardingPlaceholder && heroPreviewUrl
                        ? 'Default banner from your wallet — upload a new one or keep this.'
                        : 'PNG, JPEG, WebP, or GIF up to 24 MB.'}
                  </small>
                </section>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="wizard-step-pane profile-step-pane">
              <div className="profile-field">
                <div className="profile-field-head">
                  <label htmlFor="profile-bio">
                    Bio <span className="wizard-optional">(optional)</span>
                  </label>
                  <span className="wizard-optional">{bio.length}/1000</span>
                </div>
                <textarea
                  id="profile-bio"
                  rows={3}
                  maxLength={1000}
                  disabled={busy}
                  placeholder="Share a little about what you do, care about, or are building…"
                  value={bio}
                  onChange={event => {
                    markDirty('bio');
                    setBio(event.target.value);
                  }}
                />
              </div>

              <div className="profile-field-row">
                <div className="profile-field">
                  <label htmlFor="profile-location">
                    Location <span className="wizard-optional">(optional)</span>
                  </label>
                  <input
                    id="profile-location"
                    type="text"
                    maxLength={160}
                    disabled={busy}
                    placeholder="City, Country"
                    value={location}
                    onChange={event => {
                      markDirty('location');
                      setLocation(event.target.value);
                    }}
                  />
                </div>

                <div className="profile-field">
                  <label htmlFor="profile-website">
                    Website <span className="wizard-optional">(optional)</span>
                  </label>
                  <input
                    id="profile-website"
                    type="text"
                    inputMode="url"
                    maxLength={500}
                    disabled={busy}
                    placeholder="https://example.com"
                    value={website}
                    onChange={event => {
                      markDirty('website');
                      setWebsite(event.target.value);
                    }}
                  />
                </div>
              </div>

              <section className="wizard-section" aria-label="Profile links">
                <div className="wizard-section-head">
                  <strong>
                    <Link2 size={14} aria-hidden="true" /> Links{' '}
                    <span className="wizard-optional">(optional)</span>
                  </strong>
                  {links.length < 8 && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={addLinkRow}
                    >
                      <Plus size={13} /> Add link
                    </button>
                  )}
                </div>
                {links.length > 0 ? (
                  <div className="profile-links-list">
                    {links.map((item, idx) => (
                      <div key={item.recordId ?? `new-${idx}`} className="profile-link-row">
                        <input
                          type="text"
                          aria-label={`Link ${idx + 1} title`}
                          maxLength={120}
                          disabled={busy}
                          placeholder="Label (e.g. GitHub)"
                          value={item.title}
                          onChange={event => updateLinkRow(idx, { title: event.target.value })}
                        />
                        <input
                          type="text"
                          inputMode="url"
                          aria-label={`Link ${idx + 1} URL`}
                          maxLength={500}
                          disabled={busy}
                          placeholder="https://github.com/username"
                          value={item.url}
                          onChange={event => updateLinkRow(idx, { url: event.target.value })}
                        />
                        <button
                          type="button"
                          className="icon-button subtle"
                          aria-label={`Remove link ${idx + 1}`}
                          disabled={busy}
                          onClick={() => removeLinkRow(idx)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="wizard-card-hint" style={{ margin: 0 }}>
                    Add links to your website, GitHub, portfolio, or social profiles.
                  </p>
                )}
              </section>

              <div className="profile-visibility-note" role="note">
                <div>
                  <Globe size={14} aria-hidden="true" />
                  <span>
                    <strong>Public on your Enbox Node:</strong> display name, pronouns, tagline, bio,
                    location, website, photos, and links.
                  </span>
                </div>
                {realName.trim() && (
                  <div>
                    <Lock size={14} aria-hidden="true" />
                    <span>
                      <strong>Private in Briand Memory:</strong> real name “{realName.trim()}” (never
                      published).
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <footer className="app-creator-footer-wrap">
          {error && (
            <p className="background-error" role="alert">
              {error}
            </p>
          )}
          <div className="app-creator-footer">
            {mode === 'onboarding' ? (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => void skipOnboarding()}
              >
                Skip for now
              </button>
            ) : (
              <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
                Cancel
              </button>
            )}

            <div className="app-creator-actions">
              {step > 1 && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => goToStep((step - 1) as WizardStep)}
                >
                  <ArrowLeft size={14} /> Back
                </button>
              )}
              {step < 3 ? (
                <button
                  type="submit"
                  className="button primary"
                  disabled={busy || (step === 1 && !canAdvance)}
                >
                  Continue <ArrowRight size={14} />
                </button>
              ) : (
                <button
                  type="submit"
                  className="button primary"
                  disabled={busy || !canAdvance}
                >
                  {busy ? (
                    <>
                      <LoaderCircle size={14} className="spin" /> Saving profile…
                    </>
                  ) : (
                    <>
                      <Check size={14} /> Save profile
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </footer>
      </form>
    </AppDialog>
  );
}
