import type { MaterializedRecord, Record as DwnRecord } from '@enbox/api';
import { ProfileModule, type ProfileData } from '@enbox/modules';
import { ownerDidHash } from '@briand/shared/capability-contract';
import { isPlaceholderDisplayName } from '@briand/shared/profile-identity';
import { safeWebSourceUrl } from '@briand/shared/web-sources';
import { browserData } from './enbox';
import type { Memory } from './api';

export { isPlaceholderDisplayName };

export const ALLOWED_PROFILE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const MAX_AVATAR_BYTES = 12 * 1024 * 1024;
export const MAX_HERO_BYTES = 24 * 1024 * 1024;
export const REAL_NAME_SLOT_KEY = 'profile:real_name';

const REAL_NAME_PREFIX = 'Real name: ';
const ONBOARDING_SEEN_PREFIX = 'briand:profile-onboarding:';
const PROFILE_PULL_TIMEOUT_MS = 10_000;

async function pullProfileBounded(
  api: Awaited<ReturnType<typeof browserData.access>>,
  ownerDid: string,
): Promise<void> {
  const syncFn = api.agent?.sync?.sync;
  if (typeof syncFn !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pullPromise = Promise.resolve()
      .then(() => syncFn.call(api.agent.sync, 'pull', { did: ownerDid }))
      .catch(() => undefined);
    await Promise.race([
      pullPromise,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, PROFILE_PULL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type ProfileLinkItem = {
  recordId?: string;
  url: string;
  title: string;
  icon?: string;
  sortOrder?: number;
};

export type UserProfile = {
  exists: boolean;
  recordId?: string;
  contextId?: string;
  data: ProfileData;
  avatarBlob?: Blob;
  avatarRecordId?: string;
  avatarFormat?: string;
  heroBlob?: Blob;
  heroRecordId?: string;
  heroFormat?: string;
  links: ProfileLinkItem[];
  realName: string;
  isNewlyCreated: boolean;
  isPlaceholderDisplayName: boolean;
};

export type ProfileSaveInput = {
  displayName: string;
  realName?: string;
  tagline?: string;
  bio?: string;
  location?: string;
  website?: string;
  pronouns?: string;
  avatarFile?: File | Blob | null;
  heroFile?: File | Blob | null;
  links?: ProfileLinkItem[];
  removedLinkIds?: string[];
};

/**
 * Returns `true` when the profile is empty or still holds a wallet-generated
 * placeholder identity with no user-supplied details. Enbox Wallet generates
 * default `avatar` and `hero` images on identity creation, so image presence
 * alone does not suppress onboarding.
 */
export function isNewlyCreatedProfile(input: {
  exists: boolean;
  data?: Partial<ProfileData>;
  hasAvatar: boolean;
  hasHero: boolean;
  linkCount: number;
  realName?: string;
}): boolean {
  if (!input.exists) return true;
  const data = input.data ?? {};
  const hasSecondaryFields = [data.tagline, data.bio, data.location, data.website, data.pronouns, input.realName].some(
    value => typeof value === 'string' && value.trim().length > 0,
  );
  if (hasSecondaryFields || input.linkCount > 0) {
    return false;
  }
  return isPlaceholderDisplayName(data.displayName);
}

function boundedText(raw: string | undefined, max: number, label: string): string {
  const value = (raw ?? '').trim();
  if (value.length > max) {
    throw new Error(`${label} must be ${max.toLocaleString('en-US')} characters or fewer.`);
  }
  return value;
}

function sanitizeProfileUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  return safeWebSourceUrl(trimmed) ? trimmed : undefined;
}

function normalizeHttpUrl(raw: string, fieldLabel: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (candidate.length > 500) {
    throw new Error(`${fieldLabel} must be 500 characters or fewer.`);
  }
  if (!safeWebSourceUrl(candidate)) {
    throw new Error(`${fieldLabel} must be a valid https:// or http:// URL.`);
  }
  return candidate;
}

export function validateProfileInput(input: ProfileSaveInput):
  | {
      valid: true;
      profileData: ProfileData;
      links: ProfileLinkItem[];
      realName: string;
    }
  | {
      valid: false;
      error: string;
    } {
  try {
    const displayName = boundedText(input.displayName, 120, 'Display name');
    if (!displayName) return { valid: false, error: 'Enter a display name.' };
    const realName = boundedText(input.realName, 120, 'Real name');
    const tagline = boundedText(input.tagline, 240, 'Tagline');
    const bio = boundedText(input.bio, 1000, 'Bio');
    const location = boundedText(input.location, 160, 'Location');
    const pronouns = boundedText(input.pronouns, 80, 'Pronouns');
    const website = input.website ? normalizeHttpUrl(input.website, 'Website') : '';

    // Never add non-schema keys such as realName; ProfileDefinition enforces additionalProperties: false.
    const profileData: ProfileData = {
      displayName,
      ...(bio ? { bio } : {}),
      ...(tagline ? { tagline } : {}),
      ...(location ? { location } : {}),
      ...(website ? { website } : {}),
      ...(pronouns ? { pronouns } : {}),
    };

    const links: ProfileLinkItem[] = [];
    for (const [i, row] of (input.links ?? []).entries()) {
      const title = boundedText(row.title, 120, `Link #${i + 1} title`);
      const urlRaw = (row.url ?? '').trim();
      if (!title && !urlRaw) continue;
      if (!title) return { valid: false, error: `Link #${i + 1} needs a title.` };
      if (!urlRaw) return { valid: false, error: `Link "${title}" needs a URL.` };
      const url = normalizeHttpUrl(urlRaw, `Link "${title}"`);
      const icon = typeof row.icon === 'string' && row.icon.trim() ? row.icon.trim().slice(0, 64) : undefined;
      links.push({
        ...(row.recordId ? { recordId: row.recordId } : {}),
        title,
        url,
        ...(icon ? { icon } : {}),
        sortOrder: links.length,
      });
    }

    return { valid: true, profileData, links, realName };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : 'Check your profile details.' };
  }
}

export function validateProfileImage(file: Blob, maxBytes: number, label = 'Image'): Blob {
  if (!(ALLOWED_PROFILE_IMAGE_TYPES as readonly string[]).includes(file.type)) {
    throw new Error(`${label} must be a PNG, JPEG, WebP, or GIF image.`);
  }
  if (file.size === 0) {
    throw new Error(`${label} is empty.`);
  }
  if (file.size > maxBytes) {
    throw new Error(`${label} must be smaller than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }
  return file;
}

export function extractRealNameFromMemory(content: string | undefined): string {
  if (!content) return '';
  const trimmed = content.trim();
  if (trimmed.toLowerCase().startsWith(REAL_NAME_PREFIX.toLowerCase())) {
    return trimmed.slice(REAL_NAME_PREFIX.length).trim();
  }
  return trimmed;
}

export async function hasSeenProfileOnboarding(ownerDid: string): Promise<boolean> {
  if (!ownerDid || typeof window === 'undefined' || typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(ONBOARDING_SEEN_PREFIX + (await ownerDidHash(ownerDid))) === '1';
  } catch {
    return false;
  }
}

export async function markProfileOnboardingSeen(ownerDid: string): Promise<void> {
  if (!ownerDid || typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(ONBOARDING_SEEN_PREFIX + (await ownerDidHash(ownerDid)), '1');
  } catch {
    /* Ignore private browsing / storage quota failures. */
  }
}

const PROFILE_MATERIALIZATION = {
  children: ['profile/avatar', 'profile/hero'],
} as const;

type MaterializedProfileEntry = {
  record: DwnRecord;
  value: ProfileData;
  children: {
    avatar?: MaterializedRecord<Blob>;
    hero?: MaterializedRecord<Blob>;
  };
};

type MaterializedLinkEntry = {
  record: DwnRecord;
  value: {
    url?: string;
    title?: string;
    icon?: string;
    sortOrder?: number;
  };
};

function extractMaterializedImage(
  entry: MaterializedRecord<Blob> | undefined,
  maxBytes: number,
): { blob?: Blob; recordId?: string; format?: string } {
  if (!entry) return {};
  const format = entry.record.dataFormat || entry.value.type;
  if (!entry.value || entry.value.size === 0 || entry.value.size > maxBytes) {
    return { recordId: entry.record.id, format };
  }
  const blob = entry.value.type || !format ? entry.value : new Blob([entry.value], { type: format });
  return { blob, recordId: entry.record.id, format };
}

export function sanitizeProfileJson(raw: unknown): ProfileData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { displayName: '' };
  }
  const obj = raw as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof obj[key] === 'string' && (obj[key] as string).trim() ? (obj[key] as string).trim() : undefined;
  const website = sanitizeProfileUrl(obj.website);
  return {
    displayName: typeof obj.displayName === 'string' ? obj.displayName.trim() : '',
    ...(str('bio') ? { bio: str('bio') } : {}),
    ...(str('tagline') ? { tagline: str('tagline') } : {}),
    ...(str('location') ? { location: str('location') } : {}),
    ...(website ? { website } : {}),
    ...(str('pronouns') ? { pronouns: str('pronouns') } : {}),
  };
}

function buildUserProfile(
  root: MaterializedProfileEntry | undefined,
  linkEntries: readonly MaterializedLinkEntry[],
  realName: string,
): UserProfile {
  if (!root) {
    return {
      exists: false,
      data: { displayName: '' },
      links: [],
      realName,
      isNewlyCreated: true,
      isPlaceholderDisplayName: true,
    };
  }

  const data = sanitizeProfileJson(root.value);
  const contextId = root.record.contextId;
  const avatar = extractMaterializedImage(root.children.avatar, MAX_AVATAR_BYTES);
  const hero = extractMaterializedImage(root.children.hero, MAX_HERO_BYTES);

  const links: ProfileLinkItem[] = [];
  for (const item of linkEntries) {
    if (contextId && item.record.contextId && !item.record.contextId.startsWith(contextId)) continue;
    const val = item.value;
    const safeUrl = sanitizeProfileUrl(val?.url);
    if (safeUrl && typeof val?.title === 'string') {
      links.push({
        recordId: item.record.id,
        url: safeUrl,
        title: val.title,
        ...(typeof val.icon === 'string' ? { icon: val.icon } : {}),
        ...(typeof val.sortOrder === 'number' ? { sortOrder: val.sortOrder } : {}),
      });
    }
  }
  links.sort((a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER));

  const placeholder = isPlaceholderDisplayName(data.displayName);
  const newlyCreated = isNewlyCreatedProfile({
    exists: true,
    data,
    hasAvatar: Boolean(avatar.blob),
    hasHero: Boolean(hero.blob),
    linkCount: links.length,
    realName,
  });

  return {
    exists: true,
    recordId: root.record.id,
    contextId,
    data,
    ...(avatar.blob ? { avatarBlob: avatar.blob } : {}),
    ...(avatar.recordId ? { avatarRecordId: avatar.recordId } : {}),
    ...(avatar.format ? { avatarFormat: avatar.format } : {}),
    ...(hero.blob ? { heroBlob: hero.blob } : {}),
    ...(hero.recordId ? { heroRecordId: hero.recordId } : {}),
    ...(hero.format ? { heroFormat: hero.format } : {}),
    links,
    realName,
    isNewlyCreated: newlyCreated,
    isPlaceholderDisplayName: placeholder,
  };
}

export class BrowserProfileService {
  private readonly listeners = new Set<(ownerDid: string, profile: UserProfile) => void>();

  subscribe(ownerDid: string, onProfile: (profile: UserProfile) => void): () => void {
    const listener = (did: string, profile: UserProfile) => {
      if (did === ownerDid) onProfile(profile);
    };
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(ownerDid: string, profile: UserProfile): void {
    for (const listener of this.listeners) listener(ownerDid, profile);
  }

  private async readRealName(ownerDid: string): Promise<string> {
    try {
      const memories = await browserData.memories(ownerDid);
      return extractRealNameFromMemory(memories.find(item => item.slotKey === REAL_NAME_SLOT_KEY)?.content);
    } catch {
      return '';
    }
  }

  async load(ownerDid: string): Promise<UserProfile | null> {
    if (!ownerDid) return null;
    try {
      const api = await browserData.localAccess(ownerDid);
      if (!api || api.connectedDid !== ownerDid) return null;
      const typed = api.using(ProfileModule);
      const [localPage, realName] = await Promise.all([
        typed.records.query('profile', {
          materialize: PROFILE_MATERIALIZATION,
          pagination: { limit: 1 },
        }),
        this.readRealName(ownerDid),
      ]);
      let root = localPage.records[0] as unknown as MaterializedProfileEntry | undefined;
      let fromRemote = false;
      if (!root) {
        const remotePage = await typed.records.query('profile', {
          from: ownerDid,
          materialize: PROFILE_MATERIALIZATION,
          pagination: { limit: 1 },
        });
        root = remotePage.records[0] as unknown as MaterializedProfileEntry | undefined;
        fromRemote = Boolean(root);
      }
      const contextId = root?.record.contextId;
      const linkEntries = contextId
        ? ((
            await typed.records
              .query('profile/link', {
                ...(fromRemote ? { from: ownerDid } : {}),
                within: contextId,
                materialize: true,
                pagination: { limit: 50 },
              })
              .catch(() => ({ records: [] }))
          ).records as unknown as MaterializedLinkEntry[])
        : [];
      return buildUserProfile(root, linkEntries, realName);
    } catch {
      return null;
    }
  }

  async save(ownerDid: string, input: ProfileSaveInput, current?: UserProfile | null): Promise<UserProfile> {
    const validated = validateProfileInput(input);
    if (!validated.valid) {
      throw new Error(validated.error);
    }
    const { profileData, links, realName } = validated;
    const api = await browserData.access(ownerDid);
    if (api.connectedDid !== ownerDid) {
      throw new Error('The connected wallet changed.');
    }

    const typed = api.using(ProfileModule);

    if (current?.exists && current.recordId) {
      const expectedLinkIds =
        input.links !== undefined
          ? [
              ...new Set([
                ...links.map(link => link.recordId).filter((id): id is string => Boolean(id)),
                ...(input.removedLinkIds ?? []).filter(Boolean),
              ]),
            ]
          : [];
      const verifyLocal = async (): Promise<boolean> => {
        const localRoot = (await typed.records.query('profile', { pagination: { limit: 1 } })).records[0];
        if (localRoot?.id !== current.recordId) return false;
        if (!expectedLinkIds.length) return true;
        const lookupContext = localRoot.contextId || current.contextId;
        if (!lookupContext) return false;
        const localLinks = (
          await typed.records.query('profile/link', { within: lookupContext, pagination: { limit: 50 } })
        ).records;
        const localLinkIds = new Set(localLinks.map(rec => rec.id));
        return expectedLinkIds.every(id => localLinkIds.has(id));
      };

      let localReady = await verifyLocal().catch(() => false);
      if (!localReady) {
        await pullProfileBounded(api, ownerDid);
        if (api.connectedDid !== ownerDid) {
          throw new Error('The connected wallet changed.');
        }
        localReady = await verifyLocal().catch(() => false);
      }
      if (!localReady) {
        throw new Error('Your profile is still syncing from your Enbox wallet. Wait a moment and try saving again.');
      }
    }

    let savedRoot: DwnRecord;
    try {
      savedRoot = await typed.records.set('profile', {
        data: profileData,
        published: true,
      });
    } catch (error) {
      const statusCode =
        (error as { status?: { code?: number }; code?: number } | null)?.status?.code ??
        (error as { statusCode?: number } | null)?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        throw new Error(
          'Briand needs permission to update your profile in Enbox Wallet. Reconnect your wallet in Settings and try again.',
        );
      }
      throw error;
    }

    const contextId = savedRoot.contextId || current?.contextId || savedRoot.id;

    const saveImage = async (
      path: 'profile/avatar' | 'profile/hero',
      file: Blob | File | null | undefined,
      existing: { blob?: Blob; recordId?: string; format?: string },
      maxBytes: number,
      label: string,
    ) => {
      if (!file) return existing;
      const image = validateProfileImage(file, maxBytes, label);
      const saved = await typed.records.set(path, { within: contextId, data: image, published: true });
      return { blob: image, recordId: saved.id, format: image.type };
    };

    const nextAvatar = await saveImage(
      'profile/avatar',
      input.avatarFile,
      { blob: current?.avatarBlob, recordId: current?.avatarRecordId, format: current?.avatarFormat },
      MAX_AVATAR_BYTES,
      'Avatar image',
    );
    const nextHero = await saveImage(
      'profile/hero',
      input.heroFile,
      { blob: current?.heroBlob, recordId: current?.heroRecordId, format: current?.heroFormat },
      MAX_HERO_BYTES,
      'Hero image',
    );

    let finalLinks = current?.links ?? [];
    if (input.links !== undefined) {
      const existingLinks = (
        await typed.records.query('profile/link', { within: contextId, pagination: { limit: 50 } })
      ).records;
      const byId = new Map(existingLinks.map(rec => [rec.id, rec]));
      const keptLinks: ProfileLinkItem[] = [];

      if (input.removedLinkIds?.length) {
        for (const removeId of input.removedLinkIds) {
          if (!byId.has(removeId)) continue;
          try {
            await typed.records.delete('profile/link', { recordId: removeId });
          } catch {
            throw new Error(
              'Removing saved links requires delete permission in Enbox Wallet. You can edit the link URL or title instead.',
            );
          }
        }
      }

      for (const link of links) {
        const payload = {
          url: link.url,
          title: link.title,
          ...(link.icon ? { icon: link.icon } : {}),
          ...(link.sortOrder !== undefined ? { sortOrder: link.sortOrder } : {}),
        };
        const existingRec = link.recordId ? byId.get(link.recordId) : undefined;
        if (existingRec) {
          let prevData: Record<string, unknown> | undefined;
          try {
            prevData = (await existingRec.value()) as unknown as Record<string, unknown>;
          } catch {
            prevData = undefined;
          }
          const unchanged =
            prevData?.url === payload.url &&
            prevData?.title === payload.title &&
            prevData?.icon === payload.icon &&
            prevData?.sortOrder === payload.sortOrder;
          if (!unchanged) {
            await existingRec.update({ data: payload, published: true });
          }
          keptLinks.push({ ...payload, recordId: existingRec.id });
        } else {
          const created = await typed.records.create('profile/link', {
            parentContextId: contextId,
            data: payload,
            published: true,
          });
          keptLinks.push({ ...payload, recordId: created.id });
        }
      }
      finalLinks = keptLinks;
    }

    let savedRealName = current?.realName ?? '';
    if (input.realName !== undefined && realName !== savedRealName) {
      const existingMemories = await browserData.memories(ownerDid).catch(() => [] as Memory[]);
      const existingRealNameMem = existingMemories.find(item => item.slotKey === REAL_NAME_SLOT_KEY);
      if (realName) {
        const content = `${REAL_NAME_PREFIX}${realName}`;
        if (existingRealNameMem) {
          await browserData.supersedeMemory(
            existingRealNameMem.id,
            {
              content,
              category: 'profile',
              kind: 'fact',
              slotKey: REAL_NAME_SLOT_KEY,
              status: 'confirmed',
            },
            ownerDid,
          );
        } else {
          const ts = new Date().toISOString();
          const provenance = await browserData.buildBrowserProvenance(ownerDid, 'user');
          await browserData.createDurable(
            'memory',
            {
              content,
              category: 'profile',
              kind: 'fact',
              slotKey: REAL_NAME_SLOT_KEY,
              status: 'confirmed',
              originClass: 'user',
              validFrom: ts,
              provenance,
              createdAt: ts,
              updatedAt: ts,
            },
            ownerDid,
          );
        }
        savedRealName = realName;
      } else if (existingRealNameMem) {
        await browserData.hideMemory(existingRealNameMem.id, ownerDid);
        savedRealName = '';
      }
      void browserData.flushPending(ownerDid).catch(() => {});
    }

    await markProfileOnboardingSeen(ownerDid);
    void api.agent?.sync?.sync('push', { did: ownerDid }).catch(() => {});

    const savedProfile: UserProfile = {
      exists: true,
      recordId: savedRoot.id,
      contextId,
      data: profileData,
      ...(nextAvatar.blob ? { avatarBlob: nextAvatar.blob } : {}),
      ...(nextAvatar.recordId ? { avatarRecordId: nextAvatar.recordId } : {}),
      ...(nextAvatar.format ? { avatarFormat: nextAvatar.format } : {}),
      ...(nextHero.blob ? { heroBlob: nextHero.blob } : {}),
      ...(nextHero.recordId ? { heroRecordId: nextHero.recordId } : {}),
      ...(nextHero.format ? { heroFormat: nextHero.format } : {}),
      links: finalLinks,
      realName: savedRealName,
      isNewlyCreated: false,
      isPlaceholderDisplayName: isPlaceholderDisplayName(profileData.displayName),
    };
    this.notify(ownerDid, savedProfile);
    return savedProfile;
  }
}

export const browserProfile = new BrowserProfileService();
