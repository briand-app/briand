import { createExternalStore, readLocalStorage, writeLocalStorage } from './flag-store';

export type ModuleAuthoringMode = 'opt-in' | 'enabled' | 'disabled';

const MODULE_AUTHORING_KEY = 'briand:module-authoring';

export interface ModuleAuthoringState {
  optedIn: boolean;
  serverMode: ModuleAuthoringMode;
  active: boolean;
}

let optedIn = readLocalStorage(MODULE_AUTHORING_KEY) === '1';
let serverMode: ModuleAuthoringMode = 'opt-in';

const store = createExternalStore<ModuleAuthoringState>(() => {
  const active = serverMode === 'disabled' ? false : serverMode === 'enabled' ? true : optedIn;
  return { optedIn, serverMode, active };
});

export function applyModuleAuthoringQuery(search: string): void {
  const raw = new URLSearchParams(search).get('authoring')?.trim().toLowerCase();
  if (!raw) return;
  if (raw === '0' || raw === 'off' || raw === 'false') {
    optedIn = false;
    writeLocalStorage(MODULE_AUTHORING_KEY, null);
  } else if (raw === '1' || raw === 'on' || raw === 'true') {
    optedIn = true;
    writeLocalStorage(MODULE_AUTHORING_KEY, '1');
  } else {
    return;
  }
  store.notify();
}

if (typeof window !== 'undefined') {
  applyModuleAuthoringQuery(window.location.search);
}

export function setServerModuleAuthoringMode(mode: ModuleAuthoringMode): void {
  if (serverMode === mode) return;
  serverMode = mode;
  store.notify();
}

export function setModuleAuthoringOptIn(next: boolean): void {
  if (optedIn === next) return;
  optedIn = next;
  writeLocalStorage(MODULE_AUTHORING_KEY, next ? '1' : null);
  store.notify();
}

export function isModuleAuthoringEnabled(): boolean {
  return store.getSnapshot().active;
}

export function useModuleAuthoring(): ModuleAuthoringState {
  return store.useStore();
}
