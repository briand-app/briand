import { useSyncExternalStore } from 'react';
import { APP_MODEL_VARIANT_ID_PATTERN, type AppModelVariant } from '@briand/shared/app-model-variants';

const AB_ENABLED_KEY = 'briand:app-ab-enabled';
const AB_VARIANT_KEY = 'briand:app-ab-variant';

export interface AppAbState {
  enabled: boolean;
  variantId: string;
  variants: readonly AppModelVariant[];
  activeVariant: AppModelVariant | undefined;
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

let enabled = readStorage(AB_ENABLED_KEY) === '1';
let variantId = APP_MODEL_VARIANT_ID_PATTERN.test(readStorage(AB_VARIANT_KEY)) ? readStorage(AB_VARIANT_KEY) : '';
let serverVariants: readonly AppModelVariant[] = [];

function buildSnapshot(): AppAbState {
  const activeVariant = enabled && variantId ? serverVariants.find(v => v.id === variantId) : undefined;
  return { enabled, variantId, variants: serverVariants, activeVariant };
}

let snapshot: AppAbState = buildSnapshot();
const listeners = new Set<() => void>();

function notify(): void {
  snapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

export function applyAppAbQuery(search: string): void {
  const raw = new URLSearchParams(search).get('ab')?.trim().toLowerCase();
  if (!raw) return;
  if (raw === '0' || raw === 'off' || raw === 'false') {
    enabled = false;
    variantId = '';
    writeStorage(AB_ENABLED_KEY, null);
    writeStorage(AB_VARIANT_KEY, null);
  } else if (raw === '1' || raw === 'on' || raw === 'true') {
    enabled = true;
    writeStorage(AB_ENABLED_KEY, '1');
  } else if (raw === 'default') {
    enabled = true;
    variantId = '';
    writeStorage(AB_ENABLED_KEY, '1');
    writeStorage(AB_VARIANT_KEY, null);
  } else if (APP_MODEL_VARIANT_ID_PATTERN.test(raw)) {
    enabled = true;
    variantId = raw;
    writeStorage(AB_ENABLED_KEY, '1');
    writeStorage(AB_VARIANT_KEY, raw);
  } else {
    return;
  }
  notify();
}

if (typeof window !== 'undefined') {
  applyAppAbQuery(window.location.search);
}

export function setServerAppModelVariants(variants: readonly AppModelVariant[]): void {
  const same =
    serverVariants.length === variants.length &&
    serverVariants.every(
      (item, idx) =>
        item.id === variants[idx]?.id &&
        item.appPlanning === variants[idx]?.appPlanning &&
        item.appCode === variants[idx]?.appCode,
    );
  if (same) return;
  serverVariants = variants;
  notify();
}

export function setAppAbVariant(id: string): void {
  const next = id.trim();
  if (next && !APP_MODEL_VARIANT_ID_PATTERN.test(next)) return;
  enabled = true;
  variantId = next;
  writeStorage(AB_ENABLED_KEY, '1');
  writeStorage(AB_VARIANT_KEY, next || null);
  notify();
}

export function setAppAbEnabled(next: boolean): void {
  enabled = next;
  if (next) {
    writeStorage(AB_ENABLED_KEY, '1');
  } else {
    variantId = '';
    writeStorage(AB_ENABLED_KEY, null);
    writeStorage(AB_VARIANT_KEY, null);
  }
  notify();
}

export function getActiveAppModelVariant(): string | undefined {
  return snapshot.activeVariant?.id;
}

export function useAppAb(): AppAbState {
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
