import type { Enbox, MaterializedRecord, Record as DwnRecord } from '@enbox/api';
import { ProfileDefinition, ProfileModule, type ProfileData } from '@enbox/modules';
import { ownerDidHash } from '@briand/shared/capability-contract';
import { browserData } from './enbox-client';
import type { Memory } from './api';

export const PROFILE_PROTOCOL_URI = ProfileDefinition.module;
export const ALLOWED_PROFILE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const MAX_AVATAR_BYTES = 12 * 1024 * 1024;
export const MAX_HERO_BYTES = 24 * 1024 * 1024;
export const REAL_NAME_SLOT_KEY = 'profile:real_name';

const REAL_NAME_PREFIX = 'Real name: ';
const ONBOARDING_SEEN_PREFIX = 'briand:profile-onboarding:';

const GENERIC_PLACEHOLDER_NAMES = new Set([
  '',
  'default',
  'anonymous',
  'my profile',
  'new profile',
  'user',
  'enbox user',
  'unnamed',
  'untitled',
]);

const PLACEHOLDER_ADJECTIVES = new Set([
  'able', 'agile', 'alert', 'amber', 'azure', 'bold', 'brave', 'bright', 'brisk',
  'calm', 'clear', 'clever', 'cobalt', 'cool', 'coral', 'cosmic', 'crimson', 'crisp',
  'curious', 'daring', 'eager', 'early', 'fair', 'fast', 'fine', 'fleet', 'fond', 'frank',
  'free', 'fresh', 'gentle', 'glad', 'gold', 'golden', 'good', 'grand', 'great',
  'green', 'happy', 'jade', 'jolly', 'keen', 'kind', 'light', 'lively', 'lucid', 'lucky',
  'lunar', 'merry', 'mild', 'mint', 'misty', 'mystic', 'neat', 'nice', 'nimble', 'noble',
  'plum', 'prime', 'proud', 'pure', 'quick', 'quiet', 'radiant', 'rapid', 'rare', 'ready',
  'rich', 'sage', 'serene', 'sharp', 'shy', 'silent', 'silver', 'sleek', 'smart', 'smooth',
  'soft', 'solar', 'solid', 'steady', 'stellar', 'still', 'strong', 'sunny', 'super', 'sure',
  'sweet', 'swift', 'teal', 'tidy', 'true', 'vivid', 'warm', 'wild', 'wise', 'witty',
]);

const PLACEHOLDER_NOUNS = new Set([
  'alpaca', 'ant', 'antelope', 'atlas', 'badger', 'bat', 'bear', 'beaver', 'bee', 'bison',
  'bobcat', 'camel', 'caribou', 'carp', 'cat', 'cedar', 'cheetah', 'chipmunk', 'cobra',
  'cod', 'comet', 'coral', 'cougar', 'coyote', 'crane', 'crest', 'crow', 'cub', 'deer', 'dog',
  'dolphin', 'dove', 'dragon', 'drift', 'duck', 'eagle', 'eel', 'elk', 'ember', 'emu',
  'falcon', 'ferret', 'finch', 'fox', 'frog', 'gazelle', 'gecko', 'giraffe', 'gnu', 'goat',
  'gopher', 'griffin', 'gull', 'hare', 'hawk', 'hedgehog', 'heron', 'hippo', 'horse', 'ibis',
  'iguana', 'impala', 'jackal', 'jaguar', 'jay', 'jaybird', 'kestrel', 'kid', 'kit',
  'koala', 'koi', 'lark', 'lemur', 'leopard', 'lion', 'llama', 'loon', 'lynx',
  'magpie', 'mamba', 'marlin', 'marmot', 'martin', 'merlin', 'mink', 'moa', 'mole',
  'moose', 'moth', 'mouse', 'mustang', 'newt', 'nova', 'orca', 'osprey', 'otter', 'owl',
  'panda', 'panther', 'parrot', 'pelican', 'penguin', 'phoenix', 'pike', 'pony', 'prism',
  'puffin', 'puma', 'pup', 'python', 'quail', 'quill', 'rabbit', 'raccoon', 'ram', 'raven',
  'ray', 'reindeer', 'rhino', 'river', 'robin', 'salmon', 'seal', 'shade', 'shark', 'sheep',
  'shrew', 'sloth', 'snail', 'spark', 'sparrow', 'squid', 'squirrel', 'stag', 'stallion',
  'starling', 'stork', 'swallow', 'swan', 'swift', 'tapir', 'tiger', 'toad', 'trout', 'turtle',
  'viper', 'walrus', 'wasp', 'weasel', 'whale', 'wolf', 'wombat', 'wren', 'yak', 'zebra',
]);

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

export type ProfileStoreAdapters = {
  localAccess?: (ownerDid: string) => Promise<Enbox>;
  writeAccess?: (ownerDid: string) => Promise<Enbox>;
  memories?: (ownerDid: string) => Promise<Memory[]>;
  createMemory?: (data: Record<string, unknown>, ownerDid: string) => Promise<Memory>;
  supersedeMemory?: (predecessorId: string, nextData: Record<string, unknown>, ownerDid: string) => Promise<{ created: Memory }>;
  hideMemory?: (id: string, ownerDid: string) => Promise<Memory>;
  flushPending?: (ownerDid: string) => Promise<unknown>;
  buildProvenance?: (ownerDid: string) => Promise<Record<string, unknown>>;
};

export function isPlaceholderDisplayName(name: string | undefined): boolean {
  const trimmed = (name ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (GENERIC_PLACEHOLDER_NAMES.has(lower)) return true;
  if (!/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(trimmed)) return false;
  const [first, second] = lower.split(' ');
  return PLACEHOLDER_ADJECTIVES.has(first) && PLACEHOLDER_NOUNS.has(second);
}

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
  const hasSecondaryFields = [
    data.tagline,
    data.bio,
    data.location,
    data.website,
    data.pronouns,
    input.realName,
  ].some(value => typeof value === 'string' && value.trim().length > 0);
  if (hasSecondaryFields || input.linkCount > 0) {
    return false;
  }
  return isPlaceholderDisplayName(data.displayName);
}

function normalizeHttpUrl(raw: string, fieldLabel: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`${fieldLabel} must be a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${fieldLabel} must start with https:// or http://.`);
  }
  if (!parsed.hostname) {
    throw new Error(`${fieldLabel} must include a valid host.`);
  }
  if (candidate.length > 500) {
    throw new Error(`${fieldLabel} must be 500 characters or fewer.`);
  }
  return candidate;
}

export function validateProfileInput(input: ProfileSaveInput): {
  valid: true;
  profileData: ProfileData;
  links: ProfileLinkItem[];
  realName: string;
} | {
  valid: false;
  error: string;
} {
  try {
    const displayName = (input.displayName ?? '').trim();
    if (!displayName) {
      return { valid: false, error: 'Enter a display name.' };
    }
    if (displayName.length > 120) {
      return { valid: false, error: 'Display name must be 120 characters or fewer.' };
    }

    const realName = (input.realName ?? '').trim();
    if (realName.length > 120) {
      return { valid: false, error: 'Real name must be 120 characters or fewer.' };
    }

    const tagline = (input.tagline ?? '').trim();
    if (tagline.length > 240) {
      return { valid: false, error: 'Tagline must be 240 characters or fewer.' };
    }

    const bio = (input.bio ?? '').trim();
    if (bio.length > 1000) {
      return { valid: false, error: 'Bio must be 1,000 characters or fewer.' };
    }

    const location = (input.location ?? '').trim();
    if (location.length > 160) {
      return { valid: false, error: 'Location must be 160 characters or fewer.' };
    }

    const pronouns = (input.pronouns ?? '').trim();
    if (pronouns.length > 80) {
      return { valid: false, error: 'Pronouns must be 80 characters or fewer.' };
    }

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

    const rawLinks = input.links ?? [];
    const links: ProfileLinkItem[] = [];
    for (let i = 0; i < rawLinks.length; i++) {
      const row = rawLinks[i];
      const title = (row.title ?? '').trim();
      const urlRaw = (row.url ?? '').trim();
      if (!title && !urlRaw) continue;
      if (!title) {
        return { valid: false, error: `Link #${i + 1} needs a title.` };
      }
      if (title.length > 120) {
        return { valid: false, error: `Link #${i + 1} title must be 120 characters or fewer.` };
      }
      if (!urlRaw) {
        return { valid: false, error: `Link "${title}" needs a URL.` };
      }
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

export function extractRealNameFromMemory(content: string | undefined): string {
  if (!content) return '';
  const trimmed = content.trim();
  if (trimmed.toLowerCase().startsWith(REAL_NAME_PREFIX.toLowerCase())) {
    return trimmed.slice(REAL_NAME_PREFIX.length).trim();
  }
  return trimmed;
}

export async function prepareImageBlob(
  file: Blob,
  options: { maxDimension: number; maxBytes: number; targetMime?: string },
): Promise<Blob> {
  const mime = file.type;
  const isAllowedInput = (ALLOWED_PROFILE_IMAGE_TYPES as readonly string[]).includes(mime);
  if (!isAllowedInput && !options.targetMime) {
    throw new Error('Choose a PNG, JPEG, WebP, or GIF image.');
  }
  const desiredMime = options.targetMime ?? mime;
  if (desiredMime === 'image/gif' && mime !== 'image/gif') {
    throw new Error('The existing image is a GIF. Choose another GIF file to replace it.');
  }
  if (!(ALLOWED_PROFILE_IMAGE_TYPES as readonly string[]).includes(desiredMime)) {
    throw new Error('Choose a PNG, JPEG, WebP, or GIF image.');
  }

  const canCanvasConvert =
    typeof document !== 'undefined' &&
    typeof createImageBitmap === 'function' &&
    desiredMime !== 'image/gif';

  if (!canCanvasConvert) {
    if (!isAllowedInput) {
      throw new Error('Choose a PNG, JPEG, WebP, or GIF image.');
    }
    if (file.size > options.maxBytes) {
      throw new Error(`Image must be smaller than ${Math.round(options.maxBytes / (1024 * 1024))} MB.`);
    }
    return file;
  }

  const needsReencode = mime !== desiredMime || file.size > Math.min(options.maxBytes, 2 * 1024 * 1024);
  if (!needsReencode && isAllowedInput) {
    try {
      const bitmap = await createImageBitmap(file);
      const largest = Math.max(bitmap.width, bitmap.height);
      bitmap.close();
      if (largest <= options.maxDimension) {
        return file;
      }
    } catch {
      /* Fall back to decode/resize below. */
    }
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('Could not read that image file. Try another PNG, JPEG, or WebP.');
  }

  try {
    const scale = Math.min(1, options.maxDimension / Math.max(bitmap.width, bitmap.height, 1));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (file.size > options.maxBytes) {
        throw new Error(`Image must be smaller than ${Math.round(options.maxBytes / (1024 * 1024))} MB.`);
      }
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    const quality = desiredMime === 'image/png' ? undefined : 0.88;
    const encoded = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(result => resolve(result), desiredMime, quality),
    );
    if (!encoded) {
      throw new Error('Could not process that image file.');
    }
    if (encoded.size > options.maxBytes) {
      throw new Error(`Processed image exceeds ${Math.round(options.maxBytes / (1024 * 1024))} MB.`);
    }
    return encoded;
  } finally {
    bitmap.close();
  }
}

export async function hasSeenProfileOnboarding(ownerDid: string): Promise<boolean> {
  if (!ownerDid || typeof window === 'undefined' || typeof localStorage === 'undefined') return true;
  try {
    const hash = await ownerDidHash(ownerDid);
    return localStorage.getItem(ONBOARDING_SEEN_PREFIX + hash) === '1';
  } catch {
    return false;
  }
}

export async function markProfileOnboardingSeen(ownerDid: string): Promise<void> {
  if (!ownerDid || typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const hash = await ownerDidHash(ownerDid);
    localStorage.setItem(ONBOARDING_SEEN_PREFIX + hash, '1');
  } catch {
    /* Ignore private browsing / storage quota failures. */
  }
}

export type ProfileViewState = {
  profile: UserProfile | null;
  current: boolean;
};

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

function sanitizeProfileJson(raw: unknown): ProfileData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { displayName: '' };
  }
  const obj = raw as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof obj[key] === 'string' && (obj[key] as string).trim() ? (obj[key] as string).trim() : undefined;
  return {
    displayName: typeof obj.displayName === 'string' ? obj.displayName.trim() : '',
    ...(str('bio') ? { bio: str('bio') } : {}),
    ...(str('tagline') ? { tagline: str('tagline') } : {}),
    ...(str('location') ? { location: str('location') } : {}),
    ...(str('website') ? { website: str('website') } : {}),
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
    if (typeof val?.url === 'string' && typeof val?.title === 'string') {
      links.push({
        recordId: item.record.id,
        url: val.url,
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
  constructor(private readonly adapters: ProfileStoreAdapters = {}) {}

  private async accessLocal(ownerDid: string): Promise<Enbox> {
    return this.adapters.localAccess ? this.adapters.localAccess(ownerDid) : browserData.localAccess(ownerDid);
  }

  private async accessWrite(ownerDid: string): Promise<Enbox> {
    return this.adapters.writeAccess ? this.adapters.writeAccess(ownerDid) : browserData.access(ownerDid);
  }

  private async readRealName(ownerDid: string): Promise<string> {
    try {
      const memories = this.adapters.memories
        ? await this.adapters.memories(ownerDid)
        : await browserData.memories(ownerDid);
      return extractRealNameFromMemory(memories.find(item => item.slotKey === REAL_NAME_SLOT_KEY)?.content);
    } catch {
      return '';
    }
  }

  /**
   * Observe the synced local profile via the SDK's native `RecordView`
   * (`records.observe()`), which handles wake subscriptions, live sync updates,
   * and replication currentness (`current`) automatically.
   */
  observe(ownerDid: string, onState: (state: ProfileViewState) => void): () => void {
    if (!ownerDid) return () => {};
    const controller = new AbortController();
    const closers: Array<() => void | Promise<void>> = [];
    let emitSeq = 0;

    void this.accessLocal(ownerDid)
      .then(async api => {
        if (controller.signal.aborted || !api || api.connectedDid !== ownerDid) return;
        const typed = api.using(ProfileModule);
        if (typeof typed.records?.observe !== 'function') {
          const loaded = await this.load(ownerDid);
          if (!controller.signal.aborted) onState({ profile: loaded, current: loaded !== null });
          return;
        }

        const profileView = await typed.records.observe('profile', {
          materialize: PROFILE_MATERIALIZATION,
          pagination: { limit: 1 },
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          await profileView.close();
          return;
        }

        let linksContextId: string | undefined;
        let linksView: Awaited<ReturnType<typeof typed.records.observe<'profile/link', true>>> | undefined;
        let linksUnsub: (() => void) | undefined;
        let openingLinksFor: string | undefined;

        const closeLinksView = () => {
          linksUnsub?.();
          linksUnsub = undefined;
          const prev = linksView;
          linksView = undefined;
          linksContextId = undefined;
          openingLinksFor = undefined;
          if (prev) void prev.close().catch(() => {});
        };

        const ensureLinksView = async (contextId: string | undefined) => {
          if (!contextId) {
            closeLinksView();
            return;
          }
          if (linksContextId === contextId || openingLinksFor === contextId) return;
          closeLinksView();
          openingLinksFor = contextId;
          try {
            const nextView = await typed.records.observe('profile/link', {
              within: contextId,
              materialize: true,
              pagination: { limit: 50 },
              signal: controller.signal,
            });
            if (controller.signal.aborted || openingLinksFor !== contextId) {
              await nextView.close().catch(() => {});
              return;
            }
            linksContextId = contextId;
            linksView = nextView;
            linksUnsub = nextView.subscribe(() => { void publish(); });
            await nextView.ready({ signal: controller.signal }).catch(() => {});
          } catch {
            if (openingLinksFor === contextId) openingLinksFor = undefined;
          }
        };

        const publish = async () => {
          const seq = ++emitSeq;
          const profileSnap = profileView.getSnapshot();
          if (profileSnap.status === 'loading') return;
          if (profileSnap.status === 'error' && profileSnap.records.length === 0) {
            onState({ profile: null, current: false });
            return;
          }
          const root = profileSnap.records[0] as unknown as MaterializedProfileEntry | undefined;
          await ensureLinksView(root?.record.contextId);
          const linksSnap = linksView?.getSnapshot();
          const realName = await this.readRealName(ownerDid);
          if (controller.signal.aborted || seq !== emitSeq) return;
          const profile = buildUserProfile(
            root,
            (linksSnap?.status === 'ready' ? linksSnap.records : []) as unknown as MaterializedLinkEntry[],
            realName,
          );
          onState({ profile, current: profileSnap.status === 'ready' && profileSnap.current });
        };

        closers.push(
          profileView.subscribe(() => { void publish(); }),
          () => closeLinksView(),
          () => profileView.close(),
        );
        await publish();
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          onState({ profile: null, current: false });
        }
      });

    return () => {
      controller.abort();
      for (const close of closers.splice(0)) {
        void Promise.resolve(close()).catch(() => {});
      }
    };
  }

  async load(ownerDid: string): Promise<UserProfile | null> {
    const api = await this.accessLocal(ownerDid);
    if (!api || typeof (api as unknown as { dwn?: { records?: { query?: unknown } } }).dwn?.records?.query !== 'function') {
      return null;
    }
    if (api.connectedDid !== ownerDid) return null;
    const typed = api.using(ProfileModule);

    try {
      const [profilePage, realName] = await Promise.all([
        typed.records.query('profile', {
          materialize: PROFILE_MATERIALIZATION,
          pagination: { limit: 1 },
        }),
        this.readRealName(ownerDid),
      ]);

      const root = profilePage.records[0] as unknown as MaterializedProfileEntry | undefined;
      const linksPage = root?.record.contextId
        ? await typed.records.query('profile/link', {
            within: root.record.contextId,
            materialize: true,
            pagination: { limit: 50 },
          }).catch(() => ({ records: [] }))
        : { records: [] };

      return buildUserProfile(
        root,
        linksPage.records as unknown as MaterializedLinkEntry[],
        realName,
      );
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
    const api = await this.accessWrite(ownerDid);
    if (api.connectedDid !== ownerDid) {
      throw new Error('The connected wallet changed.');
    }

    const typed = api.using(ProfileModule);

    let savedRoot: DwnRecord;
    try {
      savedRoot = await typed.records.set('profile', {
        data: profileData,
        published: true,
      });
    } catch (error) {
      const statusCode = (error as { status?: { code?: number }; code?: number } | null)?.status?.code
        ?? (error as { statusCode?: number } | null)?.statusCode;
      if (statusCode === 401 || statusCode === 403) {
        throw new Error('Briand needs permission to update your profile in Enbox Wallet. Reconnect your wallet in Settings and try again.');
      }
      throw error;
    }

    const contextId = savedRoot.contextId || current?.contextId || savedRoot.id;

    let nextAvatarBlob = current?.avatarBlob;
    let nextAvatarRecordId = current?.avatarRecordId;
    let nextAvatarFormat = current?.avatarFormat;
    if (input.avatarFile) {
      const existingFormat = current?.avatarFormat
        ?? (await typed.records.query('profile/avatar', { within: contextId, pagination: { limit: 1 } }).catch(() => ({ records: [] }))).records[0]?.dataFormat;
      const prepared = await prepareImageBlob(input.avatarFile, {
        maxDimension: 1024,
        maxBytes: MAX_AVATAR_BYTES,
        targetMime: existingFormat,
      });
      const savedAvatar = await typed.records.set('profile/avatar', {
        within: contextId,
        data: prepared,
        published: true,
      });
      nextAvatarBlob = prepared;
      nextAvatarRecordId = savedAvatar.id;
      nextAvatarFormat = prepared.type;
    }

    let nextHeroBlob = current?.heroBlob;
    let nextHeroRecordId = current?.heroRecordId;
    let nextHeroFormat = current?.heroFormat;
    if (input.heroFile) {
      const existingFormat = current?.heroFormat
        ?? (await typed.records.query('profile/hero', { within: contextId, pagination: { limit: 1 } }).catch(() => ({ records: [] }))).records[0]?.dataFormat;
      const prepared = await prepareImageBlob(input.heroFile, {
        maxDimension: 2400,
        maxBytes: MAX_HERO_BYTES,
        targetMime: existingFormat,
      });
      const savedHero = await typed.records.set('profile/hero', {
        within: contextId,
        data: prepared,
        published: true,
      });
      nextHeroBlob = prepared;
      nextHeroRecordId = savedHero.id;
      nextHeroFormat = prepared.type;
    }

    let finalLinks = current?.links ?? [];
    if (input.links !== undefined) {
      const existingLinks = (await typed.records.query('profile/link', { within: contextId, pagination: { limit: 50 } })).records;
      const byId = new Map(existingLinks.map(rec => [rec.id, rec]));
      const keptLinks: ProfileLinkItem[] = [];

      if (input.removedLinkIds?.length) {
        for (const removeId of input.removedLinkIds) {
          if (!byId.has(removeId)) continue;
          try {
            await typed.records.delete('profile/link', { recordId: removeId });
          } catch {
            throw new Error('Removing saved links requires delete permission in Enbox Wallet. You can edit the link URL or title instead.');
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
      const existingMemories = this.adapters.memories
        ? await this.adapters.memories(ownerDid)
        : await browserData.memories(ownerDid).catch(() => [] as Memory[]);
      const existingRealNameMem = existingMemories.find(item => item.slotKey === REAL_NAME_SLOT_KEY);
      if (realName) {
        const content = `${REAL_NAME_PREFIX}${realName}`;
        if (existingRealNameMem) {
          const doSupersede = this.adapters.supersedeMemory
            ?? ((id, next, owner) => browserData.supersedeMemory(id, next as Parameters<typeof browserData.supersedeMemory>[1], owner));
          await doSupersede(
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
          const provenance = this.adapters.buildProvenance
            ? await this.adapters.buildProvenance(ownerDid)
            : await browserData.buildBrowserProvenance(ownerDid, 'user');
          const doCreate = this.adapters.createMemory
            ?? ((data, owner) => browserData.createDurable('memory', data as Parameters<typeof browserData.createDurable>[1], owner));
          await doCreate(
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
        const doHide = this.adapters.hideMemory ?? ((id, owner) => browserData.hideMemory(id, owner));
        await doHide(existingRealNameMem.id, ownerDid);
        savedRealName = '';
      }
      const doFlush = this.adapters.flushPending ?? (owner => browserData.flushPending(owner));
      void doFlush(ownerDid).catch(() => {});
    }

    await markProfileOnboardingSeen(ownerDid);
    void api.agent?.sync?.sync('push', { did: ownerDid }).catch(() => {});

    const placeholder = isPlaceholderDisplayName(profileData.displayName);
    return {
      exists: true,
      recordId: savedRoot.id,
      contextId,
      data: profileData,
      ...(nextAvatarBlob ? { avatarBlob: nextAvatarBlob } : {}),
      ...(nextAvatarRecordId ? { avatarRecordId: nextAvatarRecordId } : {}),
      ...(nextAvatarFormat ? { avatarFormat: nextAvatarFormat } : {}),
      ...(nextHeroBlob ? { heroBlob: nextHeroBlob } : {}),
      ...(nextHeroRecordId ? { heroRecordId: nextHeroRecordId } : {}),
      ...(nextHeroFormat ? { heroFormat: nextHeroFormat } : {}),
      links: finalLinks,
      realName: savedRealName,
      isNewlyCreated: false,
      isPlaceholderDisplayName: placeholder,
    };
  }
}

export const browserProfile = new BrowserProfileService();
