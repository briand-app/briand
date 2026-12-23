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

interface BaseModuleAccess {
  baseWriteModules: string[];
  baseDeleteModules: string[];
  allowParentExpansion: boolean;
  protectPreviousNonWritableParents: boolean;
  previousNonWritableModules: Set<string>;
}

// Preserve existing per-operation permissions independently across revisions:
// - 'read-only' (or writeModules: []): no writes or deletes anywhere.
// - 'keep' (or omitted revisionAccess + omitted writeModules on a revision): exact existing write & delete
//   bindings only; newly added collections stay read-only and existing read-only parents never expand.
// - 'allow-added': exact existing write & delete bindings preserved independently (an existing ['read', 'write']
//   never gains 'delete', an existing ['read', 'delete'] never gains 'write', existing read-only never expands),
//   while newly added collections become eligible for write and delete.
// - 'automatic': reconsider write & delete across all selected collections based on app features.
// - Legacy/API revisions omitting revisionAccess while passing non-empty writeModules: honor writeModules for
//   writes, preserve exact prior delete permissions for existing bindings (never expanding ['read', 'write'] to
//   include 'delete'), and allow write+delete on newly added or newly write-enabled collections.
function computeBaseModuleAccess(input: AppBuildInput, previous: PersonalApp | undefined): BaseModuleAccess {
  const previousBindingsByModule = new Map(
    (previous?.manifest.bindings ?? []).map(binding => [binding.module, binding.permissions]),
  );
  const previousExistingWrites = previous
    ? previous.manifest.bindings
        .filter(binding => binding.permissions.includes('write') && input.modules.includes(binding.module))
        .map(binding => binding.module)
    : [];
  const previousExistingDeletes = previous
    ? previous.manifest.bindings
        .filter(binding => binding.permissions.includes('delete') && input.modules.includes(binding.module))
        .map(binding => binding.module)
    : [];
  const previousNonWritableModules = new Set(
    previous
      ? previous.manifest.bindings
          .filter(binding => !binding.permissions.includes('write'))
          .map(binding => binding.module)
      : [],
  );
  const newlyAddedModules = previous ? input.modules.filter(uri => !previousBindingsByModule.has(uri)) : input.modules;

  if (!previous) {
    return {
      baseWriteModules: input.writeModules ?? input.modules,
      baseDeleteModules: input.writeModules ?? input.modules,
      allowParentExpansion: true,
      protectPreviousNonWritableParents: false,
      previousNonWritableModules,
    };
  }

  if (input.revisionAccess === 'read-only' || input.writeModules?.length === 0) {
    return {
      baseWriteModules: [],
      baseDeleteModules: [],
      allowParentExpansion: false,
      protectPreviousNonWritableParents: false,
      previousNonWritableModules,
    };
  }
  if (input.revisionAccess === 'automatic') {
    const scope = input.writeModules ?? input.modules;
    return {
      baseWriteModules: scope,
      baseDeleteModules: scope,
      allowParentExpansion: true,
      protectPreviousNonWritableParents: false,
      previousNonWritableModules,
    };
  }
  if (input.revisionAccess === 'allow-added') {
    return {
      baseWriteModules: [...new Set([...previousExistingWrites, ...newlyAddedModules])],
      baseDeleteModules: [...new Set([...previousExistingDeletes, ...newlyAddedModules])],
      allowParentExpansion: true,
      protectPreviousNonWritableParents: true,
      previousNonWritableModules,
    };
  }
  if (input.revisionAccess === 'keep' || input.writeModules === undefined) {
    return {
      baseWriteModules: previousExistingWrites,
      baseDeleteModules: previousExistingDeletes,
      allowParentExpansion: false,
      protectPreviousNonWritableParents: true,
      previousNonWritableModules,
    };
  }

  // Explicit writeModules on a revision without revisionAccess: preserve existing delete permissions
  // independently (existing ['read', 'write'] never expands to 'delete', existing ['read', 'delete'] stays
  // delete-only unless explicitly listed), drop prior 'delete' on modules removed from writeModules that
  // previously had 'write', and allow write+delete on newly added or newly write-enabled collections.
  const explicitWriteSet = new Set(input.writeModules);
  const retainedPreviousDeletes = previousExistingDeletes.filter(uri => {
    if (explicitWriteSet.has(uri)) return true;
    const prior = previousBindingsByModule.get(uri);
    return prior ? !prior.includes('write') : false;
  });
  const newlyEnabledDeletes = input.writeModules.filter(uri => {
    const prior = previousBindingsByModule.get(uri);
    if (!prior) return true;
    return !prior.includes('write') && !prior.includes('delete');
  });
  return {
    baseWriteModules: input.writeModules,
    baseDeleteModules: [...new Set([...retainedPreviousDeletes, ...newlyEnabledDeletes])],
    allowParentExpansion: true,
    protectPreviousNonWritableParents: true,
    previousNonWritableModules,
  };
}

// Topic 10: on new apps (or when adding new child+parent collections or reconsidering all permissions),
// keep required cross-module parent modules eligible for write whenever a child module is writable so new
// users can create a parent when empty. Never silently expand an existing non-writable parent unless the
// owner explicitly selected revisionAccess: 'automatic'.
function expandParentWriteModules(access: BaseModuleAccess, selectedBundles: readonly ProtocolBundle[]): Set<string> {
  const expanded = new Set(access.baseWriteModules);
  if (expanded.size === 0 || !access.allowParentExpansion) return expanded;

  const selectedByUri = new Map(selectedBundles.map(b => [b.definition.module, b]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const uri of [...expanded]) {
      const childBundle = selectedByUri.get(uri);
      if (!childBundle) continue;
      for (const path of reachableAppPaths(childBundle, selectedBundles)) {
        const parent = appPathParent(childBundle, path);
        if (
          parent &&
          parent.module !== uri &&
          selectedByUri.has(parent.module) &&
          !expanded.has(parent.module) &&
          (!access.protectPreviousNonWritableParents || !access.previousNonWritableModules.has(parent.module))
        ) {
          expanded.add(parent.module);
          changed = true;
        }
      }
    }
  }
  return expanded;
}

export function resolveBuildAccess(
  input: AppBuildInput,
  previous: PersonalApp | undefined,
  selectedBundles: readonly ProtocolBundle[],
  eligibleWriteModules?: readonly string[],
): { allowedWrites: Set<string>; allowedDeletes: Set<string> } {
  const access = computeBaseModuleAccess(input, previous);
  const expandedWriteModules = expandParentWriteModules(access, selectedBundles);
  const allowedWrites = new Set(
    [...expandedWriteModules].filter(uri => !eligibleWriteModules || eligibleWriteModules.includes(uri)),
  );
  const allowedDeletes = new Set(
    [...access.baseDeleteModules].filter(uri => !eligibleWriteModules || eligibleWriteModules.includes(uri)),
  );
  return { allowedWrites, allowedDeletes };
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
  const modules: RuntimeModuleBundle[] = [];
  const addModule = (uri: string) => {
    if (modules.some(bundle => bundle.definition.module === uri)) return;
    const item = directory.find(entry => entry.bundle.definition.module === uri);
    if (!item) {
      throw new JobExecutionError(
        'APP_MODULE_DEPENDENCY',
        'A required module dependency is missing from the directory.',
        false,
      );
    }
    modules.push({ ...item.bundle, paths: protocolPaths(item.bundle) });
    for (const dependency of Object.values(item.bundle.definition.uses ?? {})) addModule(dependency);
  };
  inputModules.forEach(addModule);
  return { selected, selectedBundles, modules };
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
