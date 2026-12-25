import type { RuntimeModuleBundle } from '@briand/shared/app-artifacts';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { findModule, type DirectoryModule } from '@briand/shared/module-directory';
import {
  appModuleSelectionIssue,
  appPathParent,
  reachableAppPaths,
  type AppBuildInput,
  type PersonalApp,
} from '@briand/shared/personal-apps';
import { protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { JobExecutionError } from '../background-job-runner.js';

export function resolveBuildAccess(
  input: AppBuildInput,
  previous: PersonalApp | undefined,
  selectedBundles: readonly ProtocolBundle[],
  eligibleWriteModules?: readonly string[],
): { allowedWrites: Set<string>; allowedDeletes: Set<string> } {
  const priorPerms = new Map((previous?.manifest.bindings ?? []).map(b => [b.module, b.permissions]));
  const priorWith = (perm: 'write' | 'delete') =>
    (previous?.manifest.bindings ?? [])
      .filter(b => b.permissions.includes(perm) && input.modules.includes(b.module))
      .map(b => b.module);

  let baseWrites: string[];
  let baseDeletes: string[];
  let expandParents = false;

  if (!previous) {
    baseWrites = input.writeModules ?? input.modules;
    baseDeletes = baseWrites;
    expandParents = true;
  } else if (input.writeModules?.length === 0) {
    baseWrites = [];
    baseDeletes = [];
  } else if (input.writeModules === undefined) {
    baseWrites = priorWith('write');
    baseDeletes = priorWith('delete');
  } else {
    const explicit = new Set(input.writeModules);
    baseWrites = input.writeModules;
    baseDeletes = [
      ...new Set([
        ...priorWith('delete').filter(uri => explicit.has(uri) || !priorPerms.get(uri)?.includes('write')),
        ...input.writeModules.filter(uri => {
          const perms = priorPerms.get(uri);
          return !perms || (!perms.includes('write') && !perms.includes('delete'));
        }),
      ]),
    ];
    expandParents = true;
  }

  const writes = new Set(baseWrites);
  if (expandParents && writes.size > 0) {
    const byUri = new Map(selectedBundles.map(b => [b.definition.module, b]));
    let changed = true;
    while (changed) {
      changed = false;
      for (const uri of [...writes]) {
        const bundle = byUri.get(uri);
        if (!bundle) continue;
        for (const path of reachableAppPaths(bundle, selectedBundles)) {
          const parent = appPathParent(bundle, path);
          const blockedPrior =
            previous && priorPerms.has(parent?.module ?? '') && !priorPerms.get(parent!.module)?.includes('write');
          if (
            parent &&
            parent.module !== uri &&
            byUri.has(parent.module) &&
            !writes.has(parent.module) &&
            !blockedPrior
          ) {
            writes.add(parent.module);
            changed = true;
          }
        }
      }
    }
  }

  const eligible = eligibleWriteModules ? new Set(eligibleWriteModules) : undefined;
  return {
    allowedWrites: new Set([...writes].filter(uri => !eligible || eligible.has(uri))),
    allowedDeletes: new Set(baseDeletes.filter(uri => !eligible || eligible.has(uri))),
  };
}

export function collectRuntimeModuleBundles(
  uris: readonly string[],
  directory: readonly DirectoryModule[],
  options: { strictDependencies?: boolean; fallbackFiles?: boolean } = {},
): RuntimeModuleBundle[] {
  const byUri = new Map(directory.map(item => [item.bundle.definition.module, item.bundle]));
  const modules: RuntimeModuleBundle[] = [];
  const seen = new Set<string>();
  const addModule = (uri: string) => {
    if (seen.has(uri)) return;
    const bundle =
      byUri.get(uri) ?? (options.fallbackFiles && uri === FILES_PROTOCOL_URI ? findModule('files')?.bundle : undefined);
    if (!bundle) {
      if (options.strictDependencies) {
        throw new JobExecutionError(
          'APP_MODULE_DEPENDENCY',
          'A required module dependency is missing from the directory.',
          false,
        );
      }
      return;
    }
    seen.add(uri);
    modules.push({ ...bundle, paths: protocolPaths(bundle) });
    for (const dependency of Object.values(bundle.definition.uses ?? {})) addModule(dependency);
  };
  uris.forEach(addModule);
  return modules;
}

export function resolveRuntimeModules(
  inputModules: readonly string[],
  directory: readonly DirectoryModule[],
  hasExistingManifest: boolean,
): {
  selected: DirectoryModule[];
  selectedBundles: ProtocolBundle[];
  modules: RuntimeModuleBundle[];
} {
  const selected = inputModules.map(uri => {
    const item = directory.find(entry => entry.bundle.definition.module === uri);
    if (!item) throw new JobExecutionError('APP_MODULE_MISSING', 'Choose modules that exist in the directory.', false);
    return item;
  });
  const selectedBundles = selected.map(item => item.bundle);
  if (!hasExistingManifest) {
    const selectionIssue = appModuleSelectionIssue(
      selectedBundles,
      directory.map(item => item.bundle),
    );
    if (selectionIssue) throw new JobExecutionError('APP_MODULE_UNSUPPORTED', selectionIssue, false);
  }
  return {
    selected,
    selectedBundles,
    modules: collectRuntimeModuleBundles(inputModules, directory, { strictDependencies: true }),
  };
}

/** Ensures the platform `files/v1` runtime bundle is loaded into `modules` and returns its directory entry. */
export function ensureFilesModuleBundle(
  modules: RuntimeModuleBundle[],
  directory: readonly DirectoryModule[],
): DirectoryModule | undefined {
  const filesEntry =
    directory.find(item => item.bundle.definition.module === FILES_PROTOCOL_URI) ?? findModule('files');
  if (filesEntry && !modules.some(bundle => bundle.definition.module === FILES_PROTOCOL_URI)) {
    modules.push({ ...filesEntry.bundle, paths: protocolPaths(filesEntry.bundle) });
  }
  return filesEntry;
}
