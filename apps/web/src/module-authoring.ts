import { useSyncExternalStore } from 'react';

export type ModuleAuthoringMode = 'opt-in' | 'enabled' | 'disabled';

const MODULE_AUTHORING_KEY = 'briand:module-authoring';

export interface ModuleAuthoringState {
  optedIn: boolean;
  serverMode: ModuleAuthoringMode;
  active: boolean;
}

function readStorage(key: string): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) ?? '') : '';
  } catch {
    return '';
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* ignore private mode / storage failures */
  }
}

let optedIn = readStorage(MODULE_AUTHORING_KEY) === '1';
let serverMode: ModuleAuthoringMode = 'opt-in';

function buildSnapshot(): ModuleAuthoringState {
  const active = serverMode === 'disabled' ? false : serverMode === 'enabled' ? true : optedIn;
  return { optedIn, serverMode, active };
}

let snapshot: ModuleAuthoringState = buildSnapshot();
const listeners = new Set<() => void>();

function notify(): void {
  snapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

export function applyModuleAuthoringQuery(search: string): void {
  const raw = new URLSearchParams(search).get('authoring')?.trim().toLowerCase();
  if (!raw) return;
  if (raw === '0' || raw === 'off' || raw === 'false') {
    optedIn = false;
    writeStorage(MODULE_AUTHORING_KEY, null);
  } else if (raw === '1' || raw === 'on' || raw === 'true') {
    optedIn = true;
    writeStorage(MODULE_AUTHORING_KEY, '1');
  } else {
    return;
  }
  notify();
}

if (typeof window !== 'undefined') {
  applyModuleAuthoringQuery(window.location.search);
}

export function setServerModuleAuthoringMode(mode: ModuleAuthoringMode): void {
  if (serverMode === mode) return;
  serverMode = mode;
  notify();
}

export function setModuleAuthoringOptIn(next: boolean): void {
  if (optedIn === next) return;
  optedIn = next;
  writeStorage(MODULE_AUTHORING_KEY, next ? '1' : null);
  notify();
}

export function isModuleAuthoringEnabled(): boolean {
  return snapshot.active;
}

export function useModuleAuthoring(): ModuleAuthoringState {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => snapshot,
  );
}
