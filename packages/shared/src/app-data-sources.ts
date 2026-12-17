export interface AppDataSourceParameter {
  /** Lookup field path sourced from an authorized module record (supports dot notation like `instrument.symbol`). */
  module: string;
  path: string;
  field: string;
  /** A public documentation example used to verify the integration at build time. */
  sample: string;
}
export interface AppDataSource {
  id: string;
  label: string;
  /** Short plain-English explanation of what this service is used for in the app. */
  purpose?: string;
  /** HTTPS URL with optional {parameter} placeholders outside the authority. */
  url: string;
  format: 'json' | 'text';
  parameters?: Record<string, AppDataSourceParameter>;
  /** Public response example, shown only in an explicitly labelled preview. */
  sampleData?: unknown;
  /** Explicit sharing approval is required again for each wallet using the app. */
  requiresConsent?: boolean;
  /** True when build-time probe confirmed `Access-Control-Allow-Origin: *`, allowing direct browser `fetch()`. */
  corsDirect?: boolean;
}
export interface AppDataSourceResult {
  data: unknown;
  fetchedAt: string;
  sourceUrl: string;
  stale?: boolean;
  demo?: boolean;
  corsDirect?: boolean;
}

const BLOCKED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** Safely read a flat or dot-separated nested field from a record payload (e.g. `instrument.symbol`). */
export function readFieldByPath(data: unknown, fieldPath: string): unknown {
  if (!data || typeof data !== 'object' || typeof fieldPath !== 'string' || !fieldPath.trim()) return undefined;
  const segments = fieldPath.split('.');
  if (segments.length > 8 || segments.some(seg => !seg || BLOCKED_PATH_SEGMENTS.has(seg))) return undefined;
  let current: unknown = data;
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
