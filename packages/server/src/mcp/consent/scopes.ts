import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';

export const READ_ONLY_CONSENT_OAUTH_SCOPES = ['memory:read', 'module:read', 'offline_access'] as const;

export const OAUTH_SCOPE_LABELS: Record<string, string> = {
  'memory:read': 'Read your memories',
  'memory:propose': 'Suggest new memories for review',
  'conversation:sync': 'Sync chats to Briand',
  'session:read': 'Search your chat history',
  'module:read': 'Read approved collections',
  'module:prepare': 'Prepare saves for your approval',
  'apps:manage': 'Build private personal apps',
  'apps:publish': 'Publish personal apps to the web',
  offline_access: 'Keep connected (refresh access)',
};

export const CORE_CONSENT_SCOPES = [
  'memory:read',
  'memory:propose',
  'module:read',
  'module:prepare',
  'apps:manage',
  'offline_access',
] as const;

export const OPTIONAL_CONSENT_SCOPES = ['session:read', 'conversation:sync', 'apps:publish'] as const;

export const SCOPE_HINTS: Record<string, string> = {
  'memory:read': 'Uses facts and preferences you choose below',
  'memory:propose': 'Drafts wait for your approval in Briand',
  'module:read': 'Only collections you explicitly approve',
  'module:prepare': 'Every change waits for your approval first',
  'apps:manage': 'Creates private previews only',
  offline_access: 'Stays linked without re-signing in each hour',
  'session:read': 'Lets this app search past synced Briand chats',
  'conversation:sync': 'Lets this app copy chats you choose into Briand',
  'apps:publish': 'Publishes apps to a public web link',
};

export const OAUTH_MEMORY_KIND_LABELS: ReadonlyArray<{
  kind: ConnectorMemoryScope;
  label: string;
  defaultChecked: boolean;
}> = [
  { kind: 'fact', label: 'Facts & profile', defaultChecked: true },
  { kind: 'preference', label: 'Preferences', defaultChecked: true },
  { kind: 'decision', label: 'Decisions', defaultChecked: true },
  { kind: 'constraint', label: 'Rules & boundaries', defaultChecked: true },
  { kind: 'session', label: 'Chat & session history', defaultChecked: false },
];

export interface SummaryItem {
  title: string;
  detail: string;
  tone?: 'warn';
}

export interface AccessSummaryRule {
  title: string;
  cases: ReadonlyArray<{ allOf: readonly string[]; detail: string }>;
}

export const ACCESS_SUMMARY_CONFIG: {
  empty: SummaryItem;
  base: SummaryItem;
  rules: readonly AccessSummaryRule[];
} = {
  empty: {
    title: 'No permissions selected yet',
    detail: 'Open Customize permissions below and pick at least one item.',
    tone: 'warn',
  },
  base: {
    title: 'Profile',
    detail: 'Read your Enbox identity profile (name, bio, links — read-only).',
  },
  rules: [
    {
      title: 'Memories',
      cases: [
        { allOf: ['memory:read', 'memory:propose'], detail: 'Read your memories and suggest new ones for review.' },
        { allOf: ['memory:read'], detail: 'Read your saved memories only.' },
        { allOf: ['memory:propose'], detail: 'Suggest new memories for your review (cannot read existing ones).' },
      ],
    },
    {
      title: 'Collections',
      cases: [
        {
          allOf: ['module:read', 'module:prepare'],
          detail: 'Read collections you approve and prepare saves for your approval.',
        },
        { allOf: ['module:read'], detail: 'Read collections you approve — nothing is changed.' },
        { allOf: ['module:prepare'], detail: 'Prepare saves for your approval in Briand.' },
      ],
    },
    {
      title: 'Personal apps',
      cases: [
        { allOf: ['apps:publish'], detail: 'Build private apps and publish them to public web links.' },
        { allOf: ['apps:manage'], detail: 'Build private previews (never published without your approval).' },
      ],
    },
    {
      title: 'Chat history',
      cases: [
        {
          allOf: ['session:read', 'conversation:sync'],
          detail: 'Search past synced chats and copy chats you choose into Briand.',
        },
        { allOf: ['session:read'], detail: 'Search past chats synced to Briand.' },
        { allOf: ['conversation:sync'], detail: 'Copy chats you choose into Briand.' },
      ],
    },
    {
      title: 'Stay connected',
      cases: [{ allOf: ['offline_access'], detail: 'Keep access refreshed until you disconnect in Briand.' }],
    },
  ],
};

export function formatOAuthScopeLabel(scope: string): string {
  return OAUTH_SCOPE_LABELS[scope] ?? scope;
}

export function formatRedirectHost(redirectUri?: string): string | undefined {
  if (!redirectUri) return undefined;
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host;
    }
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch {
    return undefined;
  }
}

export function buildUpgradePrefillScopes(
  existingScopes: readonly string[],
  requestedScopes: readonly string[],
): string[] {
  const set = new Set<string>([...existingScopes, ...requestedScopes]);
  if (set.has('apps:publish')) set.add('apps:manage');
  return [...set];
}

// Shared pure helpers executed on the server (SSR) and serialized once into the inline consent <script>.
// Keep these self-contained (no closed-over module references) so `.toString()` remains valid standalone JS.
export function sameScopeSet(scopes: readonly string[], target: readonly string[]): boolean {
  const set = new Set(scopes);
  return set.size === target.length && target.every(scope => set.has(scope));
}

export function detectAccessMode(
  scopes: readonly string[],
  recommended: readonly string[],
  readOnly: readonly string[],
): 'recommended' | 'readonly' | 'custom' {
  if (sameScopeSet(scopes, recommended)) return 'recommended';
  if (sameScopeSet(scopes, readOnly)) return 'readonly';
  return 'custom';
}

export function accessModeLabel(mode: 'recommended' | 'readonly' | 'custom'): string {
  return mode === 'recommended' ? 'Recommended' : mode === 'readonly' ? 'Read only' : 'Custom';
}

export function buildAccessSummaryItems(
  scopes: readonly string[],
  config: { empty: SummaryItem; base: SummaryItem; rules: readonly AccessSummaryRule[] },
): SummaryItem[] {
  const set = new Set(scopes);
  if (!scopes.some(s => s !== 'offline_access')) return [config.empty];
  const items: SummaryItem[] = [config.base];
  for (const rule of config.rules) {
    const matched = rule.cases.find(c => c.allOf.every(scope => set.has(scope)));
    if (matched) items.push({ title: rule.title, detail: matched.detail });
  }
  return items;
}
