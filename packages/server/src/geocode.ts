import { setTimeout as delay } from 'node:timers/promises';
import { detectCredentialLeak } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import { abortable } from './openrouter-http.js';

export const PHOTON_GEOCODE_URL = 'https://photon.komoot.io/api/';
export const MAX_GEOCODE_QUERIES = 50;
export const MAX_GEOCODE_QUERY_CHARS = 256;
export const GEOCODE_ATTRIBUTION = '© OpenStreetMap contributors (ODbL) via Photon';

const MAX_VARIANTS = 5;
const DEFAULT_PAUSE_MS = 250;
const DEFAULT_TIMEOUT_MS = 8_000;
const RATE_LIMIT_RETRY_MS = 1_200;
const CACHE_MAX = 1_000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const USER_AGENT = 'briand-geocode/1.0 (+https://briand.app)';
const STREET_NUM_RE = /\b\d{1,6}[A-Za-z]?\s+[A-Za-z0-9]/;
const ROAD_RE =
  /(?:&|\b(?:st|street|ave|avenue|blvd|boulevard|dr|drive|rd|road|way|pl|place|plaza|pkwy|parkway|ln|lane|ct|court|ter|terrace|hwy|highway|cir|circle|sq|square)\b\.?)/i;
const REGION_TAIL_RE =
  /^(?:[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?|\d{5}(?:-\d{4})?|[A-Z]{2,3}\s+[A-Z0-9]{3,10}|USA|United States|UK|United Kingdom|Canada|France|Germany|Italy|Spain|Japan|Australia)$/i;

export interface PlaceCoordinates {
  latitude: number;
  longitude: number;
}
export interface PlaceAddress {
  formatted?: string;
  street?: string;
  locality?: string;
  region?: string;
  postalCode?: string;
  countryCode?: string;
}
export interface GeocodePlaceResult {
  query: string;
  matched: boolean;
  matchedQuery?: string;
  placeName?: string;
  coordinates?: PlaceCoordinates;
  address?: PlaceAddress;
  error?: string;
}
export interface GeocodePublicPlacesOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  maxConcurrency?: number;
  pauseMs?: number;
  timeoutMs?: number;
  bypassCache?: boolean;
}

type Outcome = Omit<GeocodePlaceResult, 'query'>;
const cache = new Map<string, { expiresAt: number; result: Outcome }>();
let gate = Promise.resolve();
let lastRequestAt = 0;

export const clearGeocodeCache = () => {
  cache.clear();
};

function getCached(key: string): Outcome | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  cache.delete(key);
  if (entry.expiresAt <= Date.now()) return undefined;
  cache.set(key, entry);
  return entry.result;
}

function setCached(key: string, result: Outcome): void {
  cache.delete(key);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result });
}

const cleanText = (raw: string) =>
  raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/(?:,\s*){2,}/g, ', ')
    .replace(/^[,\s\-–—]+|[,\s\-–—]+$/g, '')
    .trim();

/** Generates ordered, progressively simplified geocoding queries for a public venue or address. */
export function buildGeocodeQueries(raw: string): string[] {
  const trimmed = cleanText(raw).slice(0, MAX_GEOCODE_QUERY_CHARS);
  if (!trimmed) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const cleaned = cleanText(candidate).slice(0, MAX_GEOCODE_QUERY_CHARS);
    const key = cleaned.toLowerCase();
    if (cleaned.length < 2 || out.length >= MAX_VARIANTS || seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };
  const pushAmp = (seg: string, tail?: string) => {
    if (!seg.includes('&')) return;
    const s = tail ? `, ${tail}` : '';
    push(`${seg.replace(/\s*&\s*/g, ' and ')}${s}`);
    if (tail) {
      const firstRoad = cleanText(seg.split('&')[0] ?? '');
      if (firstRoad.length >= 4) push(`${firstRoad}${s}`);
    }
  };

  const noParens = cleanText(trimmed.replace(/\([^)]*\)/g, ' ')) || trimmed;
  const dashSplit = noParens.split(/\s+[—–-]\s+/);
  const effective =
    dashSplit.length >= 2 && dashSplit.slice(1).join(', ').length >= 4
      ? cleanText(dashSplit.slice(1).join(', '))
      : noParens;

  const parts = effective.split(',').map(cleanText).filter(Boolean);
  if (parts.length >= 3) {
    const locN = REGION_TAIL_RE.test(parts.at(-1)!) ? 2 : 1;
    const locality = parts.slice(-locN).join(', ');
    const lead = parts.slice(0, -locN);
    const numbered = lead.find(p => STREET_NUM_RE.test(p));
    if (numbered) push(`${numbered}, ${locality}`);
    const road = lead.find(p => p !== numbered && ROAD_RE.test(p));
    if (road) push(`${road}, ${locality}`), pushAmp(road, locality);
    push(effective);
    if (lead.length) push(`${lead[0]}, ${locality}`);
    for (let i = 1; i < lead.length; i++) push(`${lead.slice(i).join(', ')}, ${locality}`);
  } else if (parts.length === 2) {
    const [first, second] = parts as [string, string];
    push(effective);
    pushAmp(first, second);
    const zip = /^[A-Z]{2}\s+(\d{5}(?:-\d{4})?)$/.exec(second);
    if (zip) push(`${first}, ${zip[1]}`);
  } else {
    push(effective);
    pushAmp(effective);
  }
  if (effective.toLowerCase() !== noParens.toLowerCase()) push(noParens);
  return out;
}

const textField = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : undefined;

function parsePhotonFeature(feature: unknown): Omit<Outcome, 'matched' | 'matchedQuery'> | undefined {
  if (!isRecord(feature) || !isRecord(feature.geometry) || !Array.isArray(feature.geometry.coordinates))
    return undefined;
  const [lon, lat] = feature.geometry.coordinates;
  if (
    typeof lat !== 'number' ||
    typeof lon !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  )
    return undefined;
  const p = isRecord(feature.properties) ? feature.properties : {};
  const placeName = textField(p.name, 256);
  const house = textField(p.housenumber, 64);
  const streetName = textField(p.street, 440);
  const street = streetName ? (house ? `${house} ${streetName}` : streetName).slice(0, 512) : undefined;
  const locality = (['city', 'town', 'village', 'locality', 'district', 'county'] as const)
    .map(k => textField(p[k], 256))
    .find(Boolean);
  const region = textField(p.state, 256);
  const postalCode = textField(p.postcode, 32);
  const rawCc = textField(p.countrycode, 8);
  const countryCode = rawCc && /^[A-Za-z]{2}$/.test(rawCc) ? rawCc.toUpperCase() : undefined;
  const country = textField(p.country, 128);
  const regionPostal = region && postalCode ? `${region} ${postalCode}` : (region ?? postalCode);
  const parts = [
    street ?? (!locality ? placeName : undefined),
    locality,
    regionPostal,
    country && (countryCode !== 'US' || !region) ? country : undefined,
  ].filter(Boolean);
  const formatted = (parts.length ? parts : [placeName, country].filter(Boolean)).join(', ').slice(0, 2048);
  const address: PlaceAddress = {
    ...(formatted ? { formatted } : {}),
    ...(street ? { street } : {}),
    ...(locality ? { locality } : {}),
    ...(region ? { region } : {}),
    ...(postalCode ? { postalCode } : {}),
    ...(countryCode ? { countryCode } : {}),
  };
  return {
    ...(placeName ? { placeName } : {}),
    coordinates: {
      latitude: Math.round(lat * 1_000_000) / 1_000_000,
      longitude: Math.round(lon * 1_000_000) / 1_000_000,
    },
    ...(Object.keys(address).length ? { address } : {}),
  };
}

async function queryPhoton(
  candidate: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  retryMs: number,
  signal?: AbortSignal,
): Promise<Omit<Outcome, 'matched' | 'matchedQuery'> | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(`${PHOTON_GEOCODE_URL}?q=${encodeURIComponent(candidate)}&limit=3`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status === 429 || res.status === 503) {
      if (attempt === 0 && retryMs > 0) {
        await delay(retryMs, undefined, { signal });
        continue;
      }
      throw Object.assign(new Error(`Geocoding service temporarily unavailable (HTTP ${res.status}).`), {
        rateLimited: true,
      });
    }
    if (!res.ok) throw new Error(`Photon returned HTTP ${res.status}.`);
    const body = (await res.json()) as unknown;
    const features = isRecord(body) && Array.isArray(body.features) ? body.features : [];
    for (const feature of features) {
      const parsed = parsePhotonFeature(feature);
      if (parsed) return parsed;
    }
    return undefined;
  }
  return undefined;
}

/** Resolves a bounded list of public venues/addresses via Photon, deduplicating within the batch and LRU cache. */
export async function geocodePublicPlaces(
  rawQueries: readonly string[],
  options: GeocodePublicPlacesOptions = {},
): Promise<GeocodePlaceResult[]> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const pauseMs = Math.max(0, Math.min(2_000, options.pauseMs ?? DEFAULT_PAUSE_MS));
  const timeoutMs = Math.max(1_000, Math.min(30_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const signal = options.signal;

  const queries = rawQueries
    .slice(0, MAX_GEOCODE_QUERIES)
    .map(raw => (typeof raw === 'string' ? raw.trim().slice(0, MAX_GEOCODE_QUERY_CHARS) : ''));
  const results = new Array<GeocodePlaceResult>(queries.length);
  const pending = new Map<string, { sample: string; indices: number[] }>();

  for (const [i, query] of queries.entries()) {
    const key = cleanText(query).toLowerCase();
    if (!query || !key) {
      results[i] = { query, matched: false, error: 'Empty query.' };
    } else if (detectCredentialLeak(query).leaked) {
      results[i] = { query, matched: false, error: 'Query rejected because it looks like a credential or secret.' };
    } else {
      const cached = !options.bypassCache ? getCached(key) : undefined;
      if (cached) results[i] = { query, ...structuredClone(cached) };
      else {
        const group = pending.get(key);
        if (group) group.indices.push(i);
        else pending.set(key, { sample: query, indices: [i] });
      }
    }
  }

  let rateLimitMessage: string | undefined;
  for (const [key, group] of pending) {
    signal?.throwIfAborted();
    let outcome: Outcome;
    if (rateLimitMessage) {
      outcome = { matched: false, error: rateLimitMessage };
    } else {
      const prev = gate;
      let release!: () => void;
      gate = new Promise<void>(r => {
        release = r;
      });
      try {
        await abortable(prev, signal);
        signal?.throwIfAborted();
        const cached = !options.bypassCache ? getCached(key) : undefined;
        if (cached) {
          outcome = structuredClone(cached);
        } else {
          outcome = { matched: false };
          let transient = false;
          for (const candidate of buildGeocodeQueries(group.sample)) {
            const wait = pauseMs > 0 && lastRequestAt > 0 ? lastRequestAt + pauseMs - Date.now() : 0;
            if (wait > 0) await delay(wait, undefined, { signal });
            signal?.throwIfAborted();
            try {
              const hit = await queryPhoton(
                candidate,
                fetchImpl,
                timeoutMs,
                pauseMs > 0 ? RATE_LIMIT_RETRY_MS : 0,
                signal,
              );
              lastRequestAt = Date.now();
              if (hit) {
                outcome = { matched: true, matchedQuery: candidate, ...hit };
                break;
              }
            } catch (error) {
              lastRequestAt = Date.now();
              if (signal?.aborted) throw error;
              const message = error instanceof Error ? error.message : 'Geocoding lookup failed.';
              if ((error as { rateLimited?: boolean })?.rateLimited) rateLimitMessage = message;
              outcome = { matched: false, error: message };
              transient = true;
              break;
            }
          }
          if (!transient && !options.bypassCache) setCached(key, outcome);
        }
      } finally {
        release();
      }
    }
    for (const i of group.indices) results[i] = { query: queries[i]!, ...structuredClone(outcome) };
  }

  return results;
}
