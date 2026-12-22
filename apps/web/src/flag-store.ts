import { useSyncExternalStore } from 'react';

export function readLocalStorage(key: string): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) ?? '') : '';
  } catch {
    return '';
  }
}

export function writeLocalStorage(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* ignore private mode / storage failures */
  }
}

export function createExternalStore<T>(buildSnapshot: () => T) {
  let snapshot = buildSnapshot();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = () => snapshot;
  return {
    getSnapshot,
    notify() {
      snapshot = buildSnapshot();
      for (const listener of listeners) listener();
    },
    useStore(): T {
      return useSyncExternalStore(subscribe, getSnapshot);
    },
  };
}
