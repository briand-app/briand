import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import { PreferencesDefinition, ProfileDefinition } from '@enbox/modules';
import { PROTOCOL_CATALOG } from './protocol-catalog.js';
import type { JsonSchema, ProtocolBundle } from './record-schema.js';

export const PROFILE_PROTOCOL_URI = ProfileDefinition.module;
export const PREFERENCES_PROTOCOL_URI = PreferencesDefinition.module;
export const STOCKS_PROTOCOL_URI = 'https://enbox.id/modules/watchlist';
const WATCHLIST_BRIEFINGS_PROTOCOL_URI = 'https://enbox.id/modules/watchlist-briefings';
const IDENTITY_DOCUMENT_PROTOCOL_URI = 'https://enbox.id/modules/identity-document';
export const TASKS_PROTOCOL_URI = 'https://enbox.id/protocols/tasks/v1';

export interface StarterModulePack {
  packId: string;
  slug: string;
  label: string;
  tagline: string;
  description: string;
  moduleUri: string;
  defaultPath: string;
  definition: ModuleDefinition;
  schemas: Record<string, JsonSchema>;
  keywords?: readonly string[];
}

export const STARTER_MODULE_PACKS: readonly StarterModulePack[] = [
  {
    packId: STOCKS_PROTOCOL_URI,
    slug: 'stocks',
    label: 'Stock Watchlist & Holdings',
    tagline: 'Track stock tickers, holdings, cost basis, and investment notes.',
    description:
      'Keep track of the stocks you own or watch so you and your research workers can follow market updates and briefings.',
    moduleUri: STOCKS_PROTOCOL_URI,
    defaultPath: 'holding',
    keywords: [
      'stocks',
      'stock',
      'watchlist',
      'holdings',
      'holding',
      'portfolio',
      'ticker',
      'tickers',
      'equities',
      'market',
    ],
    definition: {
      module: STOCKS_PROTOCOL_URI,
      published: false,
      types: {
        holding: {
          schema: 'https://enbox.id/schemas/watchlist/holding',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
        note: {
          schema: 'https://enbox.id/schemas/watchlist/note',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        holding: {
          $size: { max: 32768 },
          $tags: { $allowUndefinedTags: true },
          note: {
            $size: { max: 32768 },
          },
        },
      },
    } as unknown as ModuleDefinition,
    schemas: {
      'https://enbox.id/schemas/watchlist/holding': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          symbol: {
            type: 'string',
            minLength: 1,
            maxLength: 16,
            description: 'Ticker symbol (e.g. GOOG, AAPL, TGT, XYZ, KDP).',
          },
          name: { type: 'string', maxLength: 160, description: 'Company or asset name.' },
          status: { type: 'string', enum: ['holding', 'watching', 'sold'], description: 'Position status.' },
          shares: { type: 'number', description: 'Optional number of shares held.' },
          averageCost: { type: 'number', description: 'Optional average cost basis per share.' },
          notes: { type: 'string', maxLength: 2000, description: 'Optional thesis, catalysts, or alert notes.' },
        },
        required: ['symbol', 'status'],
        additionalProperties: false,
      },
      'https://enbox.id/schemas/watchlist/note': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          headline: { type: 'string', minLength: 1, maxLength: 240 },
          body: { type: 'string', minLength: 1, maxLength: 4000 },
        },
        required: ['headline', 'body'],
        additionalProperties: false,
      },
    },
  },
  {
    packId: WATCHLIST_BRIEFINGS_PROTOCOL_URI,
    slug: 'watchlist-briefings',
    label: 'Watchlist Market Briefings',
    tagline: 'Morning and post-close market recaps linked to your watchlist.',
    description: 'Saves pre-market and post-close market briefings linked directly to the stocks in your watchlist.',
    moduleUri: WATCHLIST_BRIEFINGS_PROTOCOL_URI,
    defaultPath: 'briefing',
    keywords: ['briefing', 'briefings', 'recap', 'pre-market', 'post-close', 'market brief'],
    definition: {
      module: WATCHLIST_BRIEFINGS_PROTOCOL_URI,
      published: false,
      uses: {
        watchlist: STOCKS_PROTOCOL_URI,
      },
      types: {
        briefing: {
          schema: 'https://enbox.id/schemas/watchlist/briefing',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        briefing: {
          $size: { max: 65536 },
        },
        holding: {
          $ref: 'watchlist:holding',
          briefing: {
            $size: { max: 65536 },
          },
        },
      },
    } as unknown as ModuleDefinition,
    schemas: {
      'https://enbox.id/schemas/watchlist/briefing': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          session: { type: 'string', enum: ['pre-market', 'post-close', 'intraday', 'weekly'] },
          symbols: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string', minLength: 1, maxLength: 8000 },
        },
        required: ['session', 'summary'],
        additionalProperties: false,
      },
    },
  },
  {
    packId: 'tasks_v1',
    slug: 'tasks',
    label: 'Tasks & Action Items',
    tagline: 'Prioritized todos, deadlines, and worker-assignable action items.',
    description:
      'Encrypted personal task list with status tracking, priority levels, optional due dates, and implementation notes.',
    moduleUri: TASKS_PROTOCOL_URI,
    defaultPath: 'task',
    keywords: ['task', 'tasks', 'todo', 'todos', 'action item', 'checklist'],
    definition: {
      module: TASKS_PROTOCOL_URI,
      published: false,
      types: {
        task: {
          schema: 'https://enbox.id/schemas/tasks/task/v1',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        task: {
          $size: { max: 32768 },
          $tags: { $allowUndefinedTags: true },
        },
      },
    } as unknown as ModuleDefinition,
    schemas: {
      'https://enbox.id/schemas/tasks/task/v1': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 240 },
          status: { type: 'string', enum: ['todo', 'in-progress', 'blocked', 'done'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          dueDate: { type: 'string', maxLength: 40 },
          notes: { type: 'string', maxLength: 4000 },
        },
        required: ['title', 'status'],
        additionalProperties: false,
      },
    },
  },
  {
    packId: 'https://enbox.id/modules/bookmarks',
    slug: 'bookmarks',
    label: 'Bookmarks & Reading List',
    tagline: 'Save articles, papers, docs, and key takeaways.',
    description: 'Encrypted reading queue for technical articles, documentation links, and distilled research notes.',
    moduleUri: 'https://enbox.id/modules/bookmarks',
    defaultPath: 'bookmark',
    keywords: ['bookmark', 'bookmarks', 'reading list', 'link', 'article'],
    definition: {
      module: 'https://enbox.id/modules/bookmarks',
      published: false,
      types: {
        bookmark: {
          schema: 'https://enbox.id/schemas/bookmarks/bookmark',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        bookmark: {
          $size: { max: 32768 },
          $tags: { $allowUndefinedTags: true },
        },
      },
    } as unknown as ModuleDefinition,
    schemas: {
      'https://enbox.id/schemas/bookmarks/bookmark': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 240 },
          url: { type: 'string', minLength: 1, maxLength: 2048 },
          status: { type: 'string', enum: ['unread', 'reading', 'archived'] },
          topic: { type: 'string', maxLength: 120 },
          takeaways: { type: 'string', maxLength: 4000 },
        },
        required: ['title', 'url', 'status'],
        additionalProperties: false,
      },
    },
  },
  {
    packId: 'https://enbox.id/modules/projects',
    slug: 'projects',
    label: 'Project Briefs',
    tagline: 'Goals, architecture milestones, and active blockers.',
    description:
      'Structured project briefs that autonomous workers and connected IDE tools can reference for durable project context.',
    moduleUri: 'https://enbox.id/modules/projects',
    defaultPath: 'project',
    keywords: ['project', 'projects', 'milestone', 'roadmap'],
    definition: {
      module: 'https://enbox.id/modules/projects',
      published: false,
      types: {
        project: {
          schema: 'https://enbox.id/schemas/projects/project',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        project: {
          $size: { max: 65536 },
          $tags: { $allowUndefinedTags: true },
        },
      },
    } as unknown as ModuleDefinition,
    schemas: {
      'https://enbox.id/schemas/projects/project': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200 },
          status: { type: 'string', enum: ['planning', 'active', 'paused', 'completed'] },
          objective: { type: 'string', minLength: 1, maxLength: 2000 },
          nextMilestone: { type: 'string', maxLength: 500 },
          repositoryUrl: { type: 'string', maxLength: 2048 },
        },
        required: ['name', 'status', 'objective'],
        additionalProperties: false,
      },
    },
  },
  {
    packId: IDENTITY_DOCUMENT_PROTOCOL_URI,
    slug: 'identity-document',
    label: 'Government ID & Passport',
    tagline: 'Encrypted passport, national ID, and identity document details.',
    description:
      'Store structured fields extracted from a passport, state ID, or government identity card in your encrypted DWN.',
    moduleUri: IDENTITY_DOCUMENT_PROTOCOL_URI,
    defaultPath: 'document',
    keywords: [
      'passport',
      'id',
      'government id',
      'identity document',
      'national id',
      'state id',
      'https://enbox.org/protocols/passport/v1',
      'https://enbox.org/protocols/government-id/v1',
    ],
    definition: {
      module: IDENTITY_DOCUMENT_PROTOCOL_URI,
      published: false,
      types: {
        document: {
          schema: 'https://enbox.id/schemas/identity-document/document',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: {
        document: {
          $size: { max: 32768 },
          $tags: { $allowUndefinedTags: true },
        },
      },
    } as unknown as ModuleDefinition,
    schemas: {
      'https://enbox.id/schemas/identity-document/document': {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          documentType: {
            type: 'string',
            enum: ['passport', 'drivers-license', 'national-id', 'state-id', 'other'],
          },
          fullName: { type: 'string', minLength: 1, maxLength: 256 },
          documentNumber: { type: 'string', minLength: 1, maxLength: 100 },
          issuingCountry: { type: 'string', maxLength: 80 },
          issuingRegion: { type: 'string', maxLength: 120 },
          nationality: { type: 'string', maxLength: 100 },
          dateOfBirth: { type: 'string', maxLength: 40 },
          issueDate: { type: 'string', maxLength: 40 },
          expiryDate: { type: 'string', maxLength: 40 },
          notes: { type: 'string', maxLength: 2000 },
        },
        required: ['fullName', 'documentNumber'],
        additionalProperties: false,
      },
    },
  },
];

const CATALOG_STARTER_META: ReadonlyArray<{
  moduleUri: string;
  slug: string;
  label: string;
  tagline: string;
  description: string;
  defaultPath: string;
  keywords: readonly string[];
}> = [
  {
    moduleUri: PROFILE_PROTOCOL_URI,
    slug: 'profile',
    label: 'Identity Profile',
    tagline: 'Your display name, bio, location, website, and social links.',
    description: 'Your personal identity profile stored in your wallet.',
    defaultPath: 'profile',
    keywords: [
      'profile',
      'name',
      'displayname',
      'bio',
      'tagline',
      'location',
      'website',
      'pronouns',
      'identity',
      'https://enbox.id/protocols/profile/v1',
    ],
  },
  {
    moduleUri: PREFERENCES_PROTOCOL_URI,
    slug: 'preferences',
    label: 'Preferences & Locale',
    tagline: 'Your language, timezone, theme, and notification preferences.',
    description: 'Your personal locale, timezone, theme, and notification settings.',
    defaultPath: 'locale',
    keywords: ['preferences', 'locale', 'timezone', 'language', 'region', 'theme', 'notification', 'privacy'],
  },
];

export function starterPackToBundle(pack: StarterModulePack): ProtocolBundle {
  return {
    id: pack.moduleUri,
    label: pack.label,
    description: pack.description,
    definition: pack.definition,
    schemas: pack.schemas,
    source: 'catalog',
  };
}

export function findStarterModulePack(query: string): StarterModulePack | undefined {
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) return undefined;
  const legacy = STARTER_MODULE_PACKS.find(
    pack =>
      pack.moduleUri.toLowerCase() === cleaned ||
      pack.packId.toLowerCase() === cleaned ||
      pack.slug.toLowerCase() === cleaned ||
      pack.defaultPath.toLowerCase() === cleaned ||
      pack.label.toLowerCase() === cleaned ||
      (pack.keywords ?? []).some(k => k.toLowerCase() === cleaned) ||
      (cleaned === 'https://enbox.id/protocols/stocks/v1' && pack.slug === 'stocks') ||
      (cleaned === 'https://enbox.id/modules/tasks' && pack.slug === 'tasks'),
  );
  if (legacy) return legacy;
  const meta = CATALOG_STARTER_META.find(
    entry =>
      entry.moduleUri.toLowerCase() === cleaned ||
      entry.slug === cleaned ||
      entry.defaultPath === cleaned ||
      entry.label.toLowerCase() === cleaned ||
      entry.keywords.some(k => k === cleaned),
  );
  if (!meta) return undefined;
  const bundle = PROTOCOL_CATALOG.find(item => item.definition.module === meta.moduleUri);
  if (!bundle) return undefined;
  return {
    packId: meta.moduleUri,
    slug: meta.slug,
    label: meta.label,
    tagline: meta.tagline,
    description: meta.description,
    moduleUri: meta.moduleUri,
    defaultPath: meta.defaultPath,
    definition: bundle.definition,
    schemas: bundle.schemas,
    keywords: meta.keywords,
  };
}
