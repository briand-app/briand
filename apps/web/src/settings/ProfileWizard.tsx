import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Globe, ImagePlus, Link2, LoaderCircle, Lock, Plus, Trash2, Upload, User } from 'lucide-react';
import { browserData } from '../enbox';
import { formatBytes } from '../format';
import {
  ALLOWED_PROFILE_IMAGE_TYPES,
  browserProfile,
  markProfileOnboardingSeen,
  MAX_AVATAR_BYTES,
  MAX_HERO_BYTES,
  validateProfileInput,
  type ProfileLinkItem,
  type UserProfile,
} from '../profile-service';
import { Modal, errorText, useBlobUrl } from '../shared/ui';
import './profile-wizard.css';

type EditableField = 'displayName' | 'realName' | 'pronouns' | 'tagline' | 'bio' | 'location' | 'website' | 'links';

export type ProfileWizardProps = {
  ownerDid: string;
  mode: 'onboarding' | 'edit';
  initialProfile: UserProfile | null;
  onSaved(profile: UserProfile): void;
  onClose(): void;
};

function initialsForName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  return parts.length === 1
    ? parts[0].slice(0, 2).toUpperCase()
    : `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export default function ProfileWizard({ ownerDid, mode, initialProfile, onSaved, onClose }: ProfileWizardProps) {
  const [displayName, setDisplayName] = useState(() => initialProfile?.data.displayName ?? '');
  const [realName, setRealName] = useState(() => initialProfile?.realName ?? '');
  const [pronouns, setPronouns] = useState(() => initialProfile?.data.pronouns ?? '');
  const [tagline, setTagline] = useState(() => initialProfile?.data.tagline ?? '');
  const [bio, setBio] = useState(() => initialProfile?.data.bio ?? '');
  const [location, setLocation] = useState(() => initialProfile?.data.location ?? '');
  const [website, setWebsite] = useState(() => initialProfile?.data.website ?? '');
  const [links, setLinks] = useState<ProfileLinkItem[]>(() => initialProfile?.links?.map(item => ({ ...item })) ?? []);
  const [removedLinkIds, setRemovedLinkIds] = useState<string[]>([]);
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [heroFile, setHeroFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submitting = useRef(false);
  const dirtyRef = useRef<Set<EditableField>>(new Set());
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const heroInputRef = useRef<HTMLInputElement>(null);

  const isOnboardingPlaceholder =
    mode === 'onboarding' &&
    Boolean(initialProfile?.isPlaceholderDisplayName) &&
    Boolean(initialProfile?.data.displayName?.trim());

  useEffect(() => {
    if (!initialProfile?.exists) return;
    const dirty = dirtyRef.current;
    if (!dirty.has('displayName') && initialProfile.data.displayName) setDisplayName(initialProfile.data.displayName);
    if (!dirty.has('realName')) setRealName(initialProfile.realName ?? '');
    if (!dirty.has('pronouns')) setPronouns(initialProfile.data.pronouns ?? '');
    if (!dirty.has('tagline')) setTagline(initialProfile.data.tagline ?? '');
    if (!dirty.has('bio')) setBio(initialProfile.data.bio ?? '');
    if (!dirty.has('location')) setLocation(initialProfile.data.location ?? '');
    if (!dirty.has('website')) setWebsite(initialProfile.data.website ?? '');
    if (!dirty.has('links')) setLinks(initialProfile.links.map(item => ({ ...item })));
  }, [initialProfile]);

  const avatarPreviewUrl = useBlobUrl(avatarFile ?? initialProfile?.avatarBlob);
  const heroPreviewUrl = useBlobUrl(heroFile ?? initialProfile?.heroBlob);
  const initials = useMemo(() => initialsForName(displayName), [displayName]);
  const canSave = displayName.trim().length > 0 && !busy;

  function markDirty(field: EditableField) {
    dirtyRef.current.add(field);
    if (error) setError('');
  }

  function selectImage(kind: 'avatar' | 'hero', file: File | undefined) {
    if (!file) return;
    const maxBytes = kind === 'avatar' ? MAX_AVATAR_BYTES : MAX_HERO_BYTES;
    const label = kind === 'avatar' ? 'Avatar image' : 'Hero image';
    if (!(ALLOWED_PROFILE_IMAGE_TYPES as readonly string[]).includes(file.type)) {
      setError(`${label} must be a PNG, JPEG, WebP, or GIF image.`);
      return;
    }
    if (file.size > maxBytes) {
      setError(`${label} must be smaller than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
      return;
    }
    setError('');
    if (kind === 'avatar') setAvatarFile(file);
    else setHeroFile(file);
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
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (browserData.getSnapshot().did !== ownerDid) throw new Error('The connected wallet changed.');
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

  const closeDialog = () => {
    if (mode === 'onboarding') void markProfileOnboardingSeen(ownerDid);
    onClose();
  };

  return (
    <Modal
      workspace
      title={mode === 'onboarding' ? 'Set up your profile' : 'Edit your profile'}
      subtitle={
        mode === 'onboarding'
          ? 'Personalize your Enbox identity. You can update or skip this anytime.'
          : 'Update your public Enbox profile and private details for Briand.'
      }
      closeLabel="Close profile setup"
      className="app-creator profile-wizard"
      closeDisabled={busy}
      onClose={closeDialog}
    >
      <form
        className="app-creator-form"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          void submitProfile();
        }}
      >
        <div className="app-creator-body">
          <div className="profile-preview-card" aria-label="Profile preview">
            <div className={`profile-preview-hero${heroPreviewUrl ? ' has-image' : ''}`}>
              {heroPreviewUrl && <img src={heroPreviewUrl} alt="Profile hero preview" />}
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
                  {isOnboardingPlaceholder && displayName.trim() === initialProfile?.data.displayName?.trim() && (
                    <span className="pill warn">Wallet default</span>
                  )}
                </div>
                <p>
                  {initialProfile === null
                    ? 'Loading your wallet profile…'
                    : tagline.trim() || 'Add a short tagline or headline'}
                </p>
              </div>
            </div>
          </div>

          <div className="profile-field">
            <div className="profile-field-head">
              <label htmlFor="profile-display-name">Display name</label>
              <span className="profile-privacy-pill is-public">
                <Globe size={11} aria-hidden="true" /> Public
              </span>
            </div>
            <input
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

          <div className="profile-upload-grid">
            {(
              [
                {
                  kind: 'avatar' as const,
                  title: 'Avatar photo',
                  inputLabel: 'Choose avatar image',
                  alt: 'Selected avatar preview',
                  file: avatarFile,
                  url: avatarPreviewUrl,
                  ref: avatarInputRef,
                  hint: 'Default avatar from your wallet',
                  clear: () => setAvatarFile(null),
                },
                {
                  kind: 'hero' as const,
                  title: 'Hero banner',
                  inputLabel: 'Choose hero banner image',
                  alt: 'Selected hero banner preview',
                  file: heroFile,
                  url: heroPreviewUrl,
                  ref: heroInputRef,
                  hint: 'Default banner from your wallet',
                  clear: () => setHeroFile(null),
                },
              ] as const
            ).map(slot => (
              <div key={slot.kind} className="profile-dropzone">
                <div className="profile-dropzone-head">
                  <strong>{slot.title}</strong>
                  <div className="profile-dropzone-actions">
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={busy}
                      onClick={() => slot.ref.current?.click()}
                    >
                      <Upload size={13} /> {slot.url ? 'Change' : 'Upload'}
                    </button>
                    {slot.file && (
                      <button type="button" className="text-button" disabled={busy} onClick={slot.clear}>
                        Undo
                      </button>
                    )}
                  </div>
                </div>
                <div className={`profile-dropzone-preview is-${slot.kind}`}>
                  {slot.url ? <img src={slot.url} alt={slot.alt} /> : <ImagePlus size={20} aria-hidden="true" />}
                </div>
                <input
                  ref={slot.ref}
                  className="sr-only"
                  type="file"
                  aria-label={slot.inputLabel}
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  disabled={busy}
                  onChange={event => {
                    selectImage(slot.kind, event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
                <small className="profile-field-hint">
                  {slot.file
                    ? `${slot.file.name} (${formatBytes(slot.file.size)})`
                    : isOnboardingPlaceholder && slot.url
                      ? slot.hint
                      : 'PNG, JPEG, WebP, or GIF'}
                </small>
              </div>
            ))}
          </div>

          <div className="profile-field">
            <label htmlFor="profile-bio">
              Bio <span className="wizard-optional">(optional)</span>
            </label>
            <textarea
              id="profile-bio"
              rows={2}
              maxLength={1000}
              disabled={busy}
              placeholder="Share a little about what you do or are building…"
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
                <Link2 size={14} aria-hidden="true" /> Links <span className="wizard-optional">(optional)</span>
              </strong>
              {links.length < 8 && (
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    markDirty('links');
                    setLinks(current => [...current, { title: '', url: '' }]);
                  }}
                >
                  <Plus size={13} /> Add link
                </button>
              )}
            </div>
            {links.length > 0 && (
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
                      onChange={event => {
                        markDirty('links');
                        setLinks(current =>
                          current.map((row, i) => (i === idx ? { ...row, title: event.target.value } : row)),
                        );
                      }}
                    />
                    <input
                      type="text"
                      inputMode="url"
                      aria-label={`Link ${idx + 1} URL`}
                      maxLength={500}
                      disabled={busy}
                      placeholder="https://github.com/username"
                      value={item.url}
                      onChange={event => {
                        markDirty('links');
                        setLinks(current =>
                          current.map((row, i) => (i === idx ? { ...row, url: event.target.value } : row)),
                        );
                      }}
                    />
                    <button
                      type="button"
                      className="icon-button subtle"
                      aria-label={`Remove link ${idx + 1}`}
                      disabled={busy}
                      onClick={() => {
                        markDirty('links');
                        if (item.recordId) setRemovedLinkIds(prev => [...new Set([...prev, item.recordId!])]);
                        setLinks(current => current.filter((_, i) => i !== idx));
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <footer className="app-creator-footer-wrap">
          {error && (
            <p className="background-error" role="alert">
              {error}
            </p>
          )}
          <div className="app-creator-footer">
            {mode === 'onboarding' ? (
              <button type="button" className="text-button" disabled={busy} onClick={closeDialog}>
                Skip for now
              </button>
            ) : (
              <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
                Cancel
              </button>
            )}
            <button type="submit" className="button primary" disabled={!canSave}>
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
          </div>
        </footer>
      </form>
    </Modal>
  );
}
