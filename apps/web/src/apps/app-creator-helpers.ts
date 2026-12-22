import type { AppJobContext } from '@briand/shared/background-jobs';
import { isPlatformModule } from '@briand/shared/module-directory';
import { type AppRevisionAccess, MAX_APP_REQUEST_LENGTH, type PersonalApp } from '@briand/shared/personal-apps';
import type { AppDraft } from '../chat/types';

export type ModuleChoice = {
  protocol: string;
  label: string;
  description?: string;
  parentOptions?: string[][];
  authorized?: boolean;
  installed?: boolean;
};

export type AppAccess = 'automatic' | 'read-only' | 'existing';
export type WizardStep = 1 | 2 | 3;
export type FeatureBoosterIcon = 'charts' | 'map' | 'filters' | 'crud' | 'calculator';

export const isInUserNode = (option: ModuleChoice): boolean => option.authorized === true || option.installed === true;

export const FEATURE_BOOSTERS: ReadonlyArray<{
  id: string;
  label: string;
  prompt: string;
  icon: FeatureBoosterIcon;
}> = [
  { id: 'charts', label: 'Charts & summaries', prompt: 'Include summary KPIs and interactive charts.', icon: 'charts' },
  {
    id: 'map',
    label: 'Interactive map',
    prompt: 'Include an interactive Leaflet map with pins for locations.',
    icon: 'map',
  },
  {
    id: 'filters',
    label: 'Search & filters',
    prompt: 'Include fast search, sorting, and filter controls.',
    icon: 'filters',
  },
  {
    id: 'crud',
    label: 'Quick add & edit',
    prompt: 'Include clean modals or drawers for adding and editing records.',
    icon: 'crud',
  },
  {
    id: 'calculator',
    label: 'What-if calculator',
    prompt: 'Include an interactive what-if calculator or comparison view.',
    icon: 'calculator',
  },
];

export const LIVE_DATA_PRESETS: ReadonlyArray<{ id: string; label: string; value: string }> = [
  { id: 'quotes', label: 'Stock quotes', value: 'Live public stock price quotes' },
  { id: 'fx', label: 'Exchange rates', value: 'ECB currency exchange rates' },
  { id: 'weather', label: 'Weather forecast', value: 'Open-Meteo weather forecast' },
  { id: 'holidays', label: 'Public holidays', value: 'Nager.Date public holidays' },
];

export function draftFromApp(app: PersonalApp): AppDraft {
  const allModules = app.manifest.bindings.map(binding => binding.module);
  const userModules = allModules.filter(uri => !isPlatformModule(uri));
  const modules = userModules.length ? userModules : allModules;
  const userSet = new Set(modules);
  return {
    appId: app.appId,
    appName: app.name,
    appDescription: app.description,
    publishedUrl: app.publishedUrl,
    modules,
    // Track writable bindings separately; revisions using "Keep current access" omit writeModules
    // so the server preserves exact existing write and delete-only bindings without promoting delete to write.
    writeModules: app.manifest.bindings
      .filter(binding => userSet.has(binding.module) && binding.permissions.includes('write'))
      .map(binding => binding.module),
    dataSources: app.manifest.dataSources.map(({ id, label, url }) => ({ id, label, url })),
  };
}

export function formatHost(url: string): string {
  try {
    return new URL(url.replace(/\{[^}]+\}/g, 'example')).hostname;
  } catch {
    return url;
  }
}

export function missingParentsFor(option: ModuleChoice, selectedUris: ReadonlySet<string>): string[] {
  if (!option.parentOptions?.length || option.parentOptions.some(group => group.length === 0)) return [];
  if (option.parentOptions.some(group => group.every(uri => selectedUris.has(uri)))) return [];
  return [
    ...(option.parentOptions
      .map(group => group.filter(uri => !selectedUris.has(uri)))
      .sort((a, b) => a.length - b.length)[0] ?? []),
  ];
}

export function hasPresetValue(externalData: string, presetValue: string): boolean {
  const target = presetValue.toLowerCase();
  return externalData
    .split(',')
    .map(part => part.trim().toLowerCase())
    .includes(target);
}

export function togglePresetValue(externalData: string, presetValue: string): string {
  const parts = externalData
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  const target = presetValue.toLowerCase();
  const next = parts.some(part => part.toLowerCase() === target)
    ? parts.filter(part => part.toLowerCase() !== target)
    : [...parts, presetValue];
  return next.join(', ').slice(0, 500);
}

export function buildAppJobInput(params: {
  draft: AppDraft;
  selected: readonly string[];
  addedModules: readonly string[];
  access: AppAccess;
  allowAddedWrites: boolean;
  request: string;
  selectedFeatures: readonly string[];
  externalData: string;
  publish: boolean;
  interactive: boolean | 'auto';
  selectedVariant?: string;
  context?: AppJobContext;
}) {
  const modules = [...params.selected].sort();
  let writeModules: string[] | undefined;
  let revisionAccess: AppRevisionAccess | undefined;
  if (params.draft.appId) {
    if (params.access === 'read-only') {
      revisionAccess = 'read-only';
      writeModules = [];
    } else if (params.access === 'existing') {
      // Explicit revisionAccess preserves each existing module's exact per-operation permissions
      // (read-only, write-only, delete-only, or read+write+delete) without expanding existing
      // write-only bindings to include delete when allowing edits on newly added collections.
      revisionAccess = params.allowAddedWrites && params.addedModules.length > 0 ? 'allow-added' : 'keep';
    } else {
      revisionAccess = 'automatic';
      writeModules = modules;
    }
  } else if (params.access === 'read-only') {
    writeModules = [];
  }
  const parts: string[] = [];
  const trimmedRequest = params.request.trim();
  if (trimmedRequest) parts.push(trimmedRequest);
  if (params.selectedFeatures.length) {
    const prompts = params.selectedFeatures
      .map(id => FEATURE_BOOSTERS.find(feature => feature.id === id)?.prompt)
      .filter((value): value is string => Boolean(value));
    if (prompts.length) parts.push(`Preferred features: ${prompts.join(' ')}`);
  }
  const trimmedExternal = params.externalData.trim();
  if (trimmedExternal) parts.push(`External live data to include: ${trimmedExternal}`);
  const combinedRequest = parts.join('\n\n').slice(0, MAX_APP_REQUEST_LENGTH);
  return {
    modules,
    request: combinedRequest,
    publish: params.publish,
    interactive: params.interactive,
    ...(writeModules !== undefined ? { writeModules } : {}),
    ...(revisionAccess ? { revisionAccess } : {}),
    ...(params.selectedVariant ? { modelVariant: params.selectedVariant } : {}),
    ...(params.draft.appId ? { appId: params.draft.appId } : {}),
    ...(params.draft.suggestionId ? { suggestionId: params.draft.suggestionId } : {}),
    ...(params.context ? { context: params.context } : {}),
  };
}
