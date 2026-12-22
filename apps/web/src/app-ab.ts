import { APP_MODEL_VARIANT_ID_PATTERN, type AppModelVariant } from '@briand/shared/app-model-variants';
import { createExternalStore, readLocalStorage, writeLocalStorage } from './flag-store';

const AB_ENABLED_KEY = 'briand:app-ab-enabled';
const AB_VARIANT_KEY = 'briand:app-ab-variant';

export interface AppAbState {
  enabled: boolean;
  variantId: string;
  variants: readonly AppModelVariant[];
  activeVariant: AppModelVariant | undefined;
}

let enabled = readLocalStorage(AB_ENABLED_KEY) === '1';
let variantId = APP_MODEL_VARIANT_ID_PATTERN.test(readLocalStorage(AB_VARIANT_KEY))
  ? readLocalStorage(AB_VARIANT_KEY)
  : '';
let serverVariants: readonly AppModelVariant[] = [];

const store = createExternalStore<AppAbState>(() => {
  const activeVariant = enabled && variantId ? serverVariants.find(v => v.id === variantId) : undefined;
  return { enabled, variantId, variants: serverVariants, activeVariant };
});

export function applyAppAbQuery(search: string): void {
  const raw = new URLSearchParams(search).get('ab')?.trim().toLowerCase();
  if (!raw) return;
  if (raw === '0' || raw === 'off' || raw === 'false') {
    enabled = false;
    variantId = '';
    writeLocalStorage(AB_ENABLED_KEY, null);
    writeLocalStorage(AB_VARIANT_KEY, null);
  } else if (raw === '1' || raw === 'on' || raw === 'true') {
    enabled = true;
    writeLocalStorage(AB_ENABLED_KEY, '1');
  } else if (raw === 'default') {
    enabled = true;
    variantId = '';
    writeLocalStorage(AB_ENABLED_KEY, '1');
    writeLocalStorage(AB_VARIANT_KEY, null);
  } else if (APP_MODEL_VARIANT_ID_PATTERN.test(raw)) {
    enabled = true;
    variantId = raw;
    writeLocalStorage(AB_ENABLED_KEY, '1');
    writeLocalStorage(AB_VARIANT_KEY, raw);
  } else {
    return;
  }
  store.notify();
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
  store.notify();
}

export function setAppAbVariant(id: string): void {
  const next = id.trim();
  if (next && !APP_MODEL_VARIANT_ID_PATTERN.test(next)) return;
  enabled = true;
  variantId = next;
  writeLocalStorage(AB_ENABLED_KEY, '1');
  writeLocalStorage(AB_VARIANT_KEY, next || null);
  store.notify();
}

export function setAppAbEnabled(next: boolean): void {
  enabled = next;
  if (next) {
    writeLocalStorage(AB_ENABLED_KEY, '1');
  } else {
    variantId = '';
    writeLocalStorage(AB_ENABLED_KEY, null);
    writeLocalStorage(AB_VARIANT_KEY, null);
  }
  store.notify();
}

export function getActiveAppModelVariant(): string | undefined {
  return store.getSnapshot().activeVariant?.id;
}

export function useAppAb(): AppAbState {
  return store.useStore();
}
