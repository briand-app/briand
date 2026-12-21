import { protocolPaths, type ProtocolBundle } from './record-schema.js';

export const PERSONAL_APP_RUNTIME_VERSION = 1;

/** Paths the standalone app bridge can bind, including those in private imports. */
export function appBindingPaths(bundle: ProtocolBundle): string[] {
  return protocolPaths(bundle)
    .filter(
      path =>
        path.supported && path.encrypted && !path.role && path.schema && path.dataFormats.includes('application/json'),
    )
    .map(path => path.path);
}

/** A composition attachment is a structural alias. Its record lives under
 * the referenced module and path, which may itself be nested. */
export function appPathParent(bundle: ProtocolBundle, path: string): { module: string; path: string } | undefined {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return;
  const parentPath = path.slice(0, slash);
  const ref = bundle.definition.structure[parentPath]?.$ref;
  if (typeof ref === 'string') {
    const colon = ref.indexOf(':');
    const parentModule = bundle.definition.uses?.[ref.slice(0, colon)];
    if (colon > 0 && parentModule) return { module: parentModule, path: ref.slice(colon + 1) };
  }
  return { module: bundle.definition.module, path: parentPath };
}

/** For each usable path, collect the other modules needed to traverse its
 * actual record ancestry. A role, binary record, cycle or missing module in
 * that chain makes it inaccessible through the app's JSON record bridge. */
function appPathRequirements(bundle: ProtocolBundle, directory: readonly ProtocolBundle[]) {
  const available = new Map(directory.map(item => [item.definition.module, item]));
  available.set(bundle.definition.module, bundle);
  const ownPaths = appBindingPaths(bundle);
  const bindable = new Map([[bundle.definition.module, new Set(ownPaths)]]);
  const requirements = new Map<string, string[]>();
  for (const path of ownPaths) {
    const parents = new Set<string>();
    const seen = new Set<string>();
    let parent = appPathParent(bundle, path);
    while (parent) {
      const owner = available.get(parent.module);
      const key = JSON.stringify([parent.module, parent.path]);
      if (!owner || seen.has(key)) break;
      seen.add(key);
      if (!bindable.has(parent.module)) bindable.set(parent.module, new Set(appBindingPaths(owner)));
      if (!bindable.get(parent.module)!.has(parent.path)) break;
      if (parent.module !== bundle.definition.module) parents.add(parent.module);
      parent = appPathParent(owner, parent.path);
    }
    if (!parent) requirements.set(path, [...parents].sort());
  }
  return requirements;
}

export function reachableAppPaths(bundle: ProtocolBundle, selected: readonly ProtocolBundle[]): string[] {
  return [...appPathRequirements(bundle, selected).keys()];
}

/** Minimal alternative module selections that enable at least one path.
 * [[]] means the module can be used alone and [] means no path is usable. */
export function appModuleParentOptions(bundle: ProtocolBundle, directory: readonly ProtocolBundle[]): string[][] {
  const options: string[][] = [];
  for (const parents of [...appPathRequirements(bundle, directory).values()].sort((a, b) => a.length - b.length)) {
    if (!options.some(option => option.every(uri => parents.includes(uri)))) options.push(parents);
  }
  return options;
}

export function appModuleSelectionIssue(
  selected: readonly ProtocolBundle[],
  directory: readonly ProtocolBundle[],
): string | undefined {
  const selection = new Set(selected.map(bundle => bundle.definition.module));
  for (const bundle of selected) {
    const options = appModuleParentOptions(bundle, directory);
    if (!options.length)
      return `${bundle.label} has no encrypted JSON record path the app can access. Choose another module.`;
    const missing = options.map(option => option.filter(uri => !selection.has(uri)));
    if (missing.some(option => !option.length)) continue;
    const labels = missing.map(option =>
      option.map(uri => directory.find(item => item.definition.module === uri)?.label ?? uri).join(' and '),
    );
    return `Select ${[...new Set(labels)].join(' or ')} alongside ${bundle.label} to access its parent records.`;
  }
}
export interface PersonalAppBinding {
  module: string;
  fingerprint: string;
  paths: string[];
  permissions: Array<'read' | 'write' | 'delete'>;
  /** Compact schema contract snapshot captured at build time for additive vs breaking upgrade checks (Plan 18). */
  schemaSnapshot?: {
    definition: ProtocolBundle['definition'];
    schemas: ProtocolBundle['schemas'];
  };
}
export interface PersonalAppManifest {
  schemaVersion: 1;
  appId: string;
  name: string;
  description: string;
  runtimeVersion: number;
  bindings: PersonalAppBinding[];
  /** Agent-discovered, verified public data sources; generated code cannot fetch arbitrary URLs. */
  dataSources: import('./app-data-sources.js').AppDataSource[];
  services?: { dataSources: string; sourceToken: string };
  cache?: { module: string; path: 'cache' };
}
export type SchemaUpdateCompatibility = 'additive' | 'breaking' | 'unknown';

export interface PersonalAppSchemaUpdate {
  module: string;
  label: string;
  currentFingerprint: string;
  compatibility: SchemaUpdateCompatibility;
  reasons?: string[];
}

export interface AppRefreshStatus {
  hasCachedSources: boolean;
  mode?: 'direct_wallet' | 'cached_sources';
  enabled?: boolean;
  intervalMinutes?: number;
  lastCompletedAt?: string;
  nextDueEstimateAt?: string;
  cadenceNote?: string;
  ownerScheduleNote?: string;
  scheduleUrl?: string;
  note?: string;
}
export interface PersonalApp {
  schemaVersion: 1;
  appId: string;
  name: string;
  description: string;
  status: 'building' | 'preview' | 'published' | 'failed';
  manifest: PersonalAppManifest;
  currentVersion?: string;
  publishedVersion?: string;
  publishedUrl?: string;
  /** Verification summary for `currentVersion` (omitted for historical versions predating structured verification). */
  verification?: import('./app-artifacts.js').AppVerificationSummary;
  /** Transient API-only hint populated when a bound module's schema contract upgraded after this app was built. */
  schemaUpdates?: PersonalAppSchemaUpdate[];
  createdAt: string;
  updatedAt: string;
  createdByActor?: string;
  createdByGeneration?: number;
  createdByLineage?: number;
  buildJobId?: string;
  lastRefreshedAt?: string;
}
export interface PersonalAppSuggestion {
  schemaVersion: 1;
  suggestionId: string;
  name: string;
  description: string;
  modules: string[];
  recordCount: number;
  status: 'available' | 'dismissed' | 'created';
  createdAt: string;
}
export const MAX_APP_REQUEST_LENGTH = 4000;

export interface AppBuildProposal {
  name?: string;
  summary: string;
  highlights?: string[];
}

export interface AppBuildQuestionOption {
  label: string;
  detail?: string;
  recommended?: boolean;
}

export interface AppBuildQuestion {
  id: string;
  prompt: string;
  kind: 'single' | 'multi' | 'text';
  options?: AppBuildQuestionOption[];
  allowCustom?: boolean;
  placeholder?: string;
}

export type AppRevisionAccess = 'keep' | 'allow-added' | 'automatic' | 'read-only';

export interface AppBuildInput {
  /** Optional requirements for the workflow inferred from the selected modules. */
  request?: string;
  modules: string[];
  appId?: string;
  suggestionId?: string;
  publish?: boolean;
  /** Caps editable modules. Omission lets the planner choose, within existing scope on revisions. */
  writeModules?: string[];
  /**
   * Explicit permission mode for app revisions (`appId` set); ignored on new builds.
   * - `'keep'` (default when `writeModules` is omitted on a revision): preserve each existing
   *   collection's exact prior read/write/delete operations; newly added collections stay read-only.
   * - `'allow-added'`: preserve each existing collection's exact prior read/write/delete operations
   *   independently (so an existing `['read', 'write']` binding never gains `'delete'`, an existing
   *   `['read', 'delete']` binding never gains `'write'`, and existing read-only collections stay
   *   read-only), while allowing write/delete on newly added collections only.
   * - `'automatic'`: reconsider read/write/delete permissions across all selected collections based
   *   on requested app features.
   * - `'read-only'`: lock all selected collections to read-only.
   */
  revisionAccess?: AppRevisionAccess;
  /**
   * Controls planning clarification behavior across four distinct modes:
   * - `true`: analyze selected collections first, then ask 2–4 tailored product questions before generating code.
   * - `'auto'`: build concrete requests directly; ask 1–3 focused questions only when genuinely ambiguous (never repeats once answered).
   * - `false`: strict direct mode — reject both structured `{ questions }` arrays and singular `{ question }` pauses, replanning directly into code.
   * - omitted (`undefined`): direct by default (rejects proactive `{ questions }` arrays), while intentionally allowing at most one blocking singular `{ question }` when a required user decision is genuinely missing (used by MCP `app_build` / `job_answer`; never repeats once answered).
   */
  interactive?: boolean | 'auto';
  clarifications?: string[];
  /** Optional allowlisted A/B variant ID resolved on the server. */
  modelVariant?: string;
  /** Set only by the authenticated app-clarification decision path. */
  approvedSourceBindings?: string[];
  context?: import('./background-jobs.js').AppJobContext;
}
export interface PersonalAppVersion {
  schemaVersion: 1;
  appId: string;
  versionId: string;
  manifest: PersonalAppManifest;
  createdAt: string;
  artifactDigest: string;
  /** Gzip-compressed JSON source archive, encrypted with this DWN record. */
  sourceArchive: string;
  source: { tsx: string; css: string };
  parentVersion?: string;
  modelVariant?: string;
  buildModels?: { appPlanning: string; appCode: string };
  verification?: import('./app-artifacts.js').AppVerificationSummary;
  deployment?: { url: string; deploymentId: string; publishedAt: string };
}
