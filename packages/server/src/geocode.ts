import { detectCredentialLeak } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';

export const PHOTON_GEOCODE_URL = 'https://photon.komoot.io/api/';
export const MAX_GEOCODE_QUERIES = 50;
export const MAX_GEOCODE_QUERY_CHARS = 256;
export const GEOCODE_ATTRIBUTION = '© OpenStreetMap contributors (ODbL) via Photon';

const MAX_CANDIDATE_VARIANTS = 5;
const DEFAULT_MAX_CONCURRENCY = 1;
const DEFAULT_PAUSE_MS = 250;
const DEFAULT_TIMEOUT_MS = 8_000;
const RATE_LIMIT_RETRY_DELAY_MS = 1_200;
const CACHE_MAX_ENTRIES = 1_000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const USER_AGENT = 'briand-geocode/1.0 (+https://briand.app)';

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

interface CacheEntry {
  expiresAt: number;
  result: Omit<GeocodePlaceResult, 'query'>;
}

const geocodeCache = new Map<string, CacheEntry>();

interface TransportQueueState {
  tail: Promise<void>;
  lastCompletedAt: number;
  inFlight: Map<string, Promise<Omit<GeocodePlaceResult, 'query'>>>;
}

/**
 * Per-transport serialized queue + in-flight deduplication so parallel geocode_places tool calls
 * (or concurrent user turns) sharing the same fetch transport never burst Photon concurrently
 * or issue duplicate network lookups for the same venue.
 */
const transportQueues = new WeakMap<typeof fetch, TransportQueueState>();

function getTransportState(fetchImpl: typeof fetch): TransportQueueState {
  let state = transportQueues.get(fetchImpl);
  if (!state) {
    state = { tail: Promise.resolve(), lastCompletedAt: 0, inFlight: new Map() };
    transportQueues.set(fetchImpl, state);
  }
  return state;
}

function enqueueTransportRequest<T>(
  fetchImpl: typeof fetch,
  pauseMs: number,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const state = getTransportState(fetchImpl);
  const prev = state.tail;
  let release!: () => void;
  state.tail = new Promise<void>(resolve => {
    release = resolve;
  });

  return (async () => {
    try {
      await prev;
      signal?.throwIfAborted();
      if (pauseMs > 0 && state.lastCompletedAt > 0) {
        const waitMs = state.lastCompletedAt + pauseMs - Date.now();
        if (waitMs > 0) await sleep(waitMs, signal);
      }
      signal?.throwIfAborted();
      try {
        return await work();
      } finally {
        state.lastCompletedAt = Date.now();
      }
    } finally {
      release();
    }
  })();
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function clearGeocodeCache(): void {
  geocodeCache.clear();
}

function getCached(key: string): Omit<GeocodePlaceResult, 'query'> | undefined {
  const entry = geocodeCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    geocodeCache.delete(key);
    return undefined;
  }
  // Refresh LRU recency.
  geocodeCache.delete(key);
  geocodeCache.set(key, entry);
  return entry.result;
}

function setCached(key: string, result: Omit<GeocodePlaceResult, 'query'>): void {
  if (geocodeCache.has(key)) geocodeCache.delete(key);
  while (geocodeCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = geocodeCache.keys().next().value;
    if (oldest === undefined) break;
    geocodeCache.delete(oldest);
  }
  geocodeCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result });
}

function cleanText(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/(?:,\s*){2,}/g, ', ')
    .replace(/^[,\s\-–—]+|[,\s\-–—]+$/g, '')
    .trim();
}

function normalizeCacheKey(query: string): string {
  return cleanText(query).toLowerCase();
}

const STREET_NUMBER_PATTERN = /\b\d{1,6}[A-Za-z]?\s+[A-Za-z0-9]/;
const ROAD_OR_INTERSECTION_PATTERN =
  /(?:&|\b(?:st|street|ave|avenue|blvd|boulevard|dr|drive|rd|road|way|pl|place|plaza|pkwy|parkway|ln|lane|ct|court|ter|terrace|hwy|highway|cir|circle|sq|square)\b\.?)/i;
const REGION_POSTAL_TAIL_PATTERN =
  /^(?:[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?|\d{5}(?:-\d{4})?|[A-Z]{2,3}\s+[A-Z0-9]{3,10}|USA|United States|UK|United Kingdom|Canada|France|Germany|Italy|Spain|Japan|Australia)$/i;

/**
 * Generates ordered, progressively simplified geocoding queries for a public venue or address.
 * Prioritizes concise street-address + locality queries first (highest single-shot hit rate on
 * OpenStreetMap/Photon, avoiding multi-request churn) while always retaining city/region context
 * so results never drift to another city or fall back to bare city centroids prematurely.
 */
export function buildGeocodeQueries(raw: string): string[] {
  const trimmed = cleanText(raw).slice(0, MAX_GEOCODE_QUERY_CHARS);
  if (!trimmed) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const cleaned = cleanText(candidate).slice(0, MAX_GEOCODE_QUERY_CHARS);
    if (cleaned.length < 2) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key) || out.length >= MAX_CANDIDATE_VARIANTS) return;
    seen.add(key);
    out.push(cleaned);
  };

  // Strip parenthetical commentary (e.g. "(between 8th & 10th Street)", "(PAMM)").
  const noParens = cleanText(trimmed.replace(/\([^)]*\)/g, ' ')) || trimmed;

  // Extract trailing venue after narrative dash prefix (e.g. "Dinner — Wine Bar George, Orlando, FL").
  const dashSplit = noParens.split(/\s+[—–-]\s+/);
  const effective =
    dashSplit.length >= 2 && dashSplit.slice(1).join(', ').length >= 4
      ? cleanText(dashSplit.slice(1).join(', '))
      : noParens;

  const parts = effective
    .split(',')
    .map(p => cleanText(p))
    .filter(Boolean);
  if (parts.length >= 3) {
    const last = parts[parts.length - 1]!;
    const hasRegionTail = REGION_POSTAL_TAIL_PATTERN.test(last);
    const localityCount = hasRegionTail ? 2 : 1;
    const locality = parts.slice(-localityCount).join(', ');
    const leadParts = parts.slice(0, parts.length - localityCount);

    // 1. If a numbered street segment is present (e.g. "1103 Biscayne Blvd"), try it with locality FIRST
    // so Photon resolves in 1 request instead of failing on verbose "Venue, District, Street, City, State ZIP".
    const numberedStreet = leadParts.find(part => STREET_NUMBER_PATTERN.test(part));
    if (numberedStreet) {
      push(`${numberedStreet}, ${locality}`);
    }

    // 2. If there is a concise road/intersection segment (e.g. "NE 14th Street & Biscayne Bay"), prioritize it.
    const roadSegment = leadParts.find(part => part !== numberedStreet && ROAD_OR_INTERSECTION_PATTERN.test(part));
    if (roadSegment) {
      push(`${roadSegment}, ${locality}`);
      if (roadSegment.includes('&')) {
        push(`${roadSegment.replace(/\s*&\s*/g, ' and ')}, ${locality}`);
        const firstRoad = cleanText(roadSegment.split('&')[0] ?? '');
        if (firstRoad.length >= 4) push(`${firstRoad}, ${locality}`);
      }
    }

    // 3. Cleaned full string (especially effective for 3-part "Street/Venue, City, State ZIP").
    push(effective);

    // 4. Venue name + locality (e.g. "Pérez Art Museum Miami, Miami, FL 33132").
    if (leadParts.length >= 1) {
      push(`${leadParts[0]}, ${locality}`);
    }

    // 5. Progressively drop leading segments while ALWAYS keeping at least one lead segment + locality
    // (never degenerate to bare "Miami, FL 33132").
    for (let i = 1; i < leadParts.length; i++) {
      push(`${leadParts.slice(i).join(', ')}, ${locality}`);
    }
  } else if (parts.length === 2) {
    const [first, second] = parts as [string, string];
    push(effective);
    if (first.includes('&')) {
      push(`${first.replace(/\s*&\s*/g, ' and ')}, ${second}`);
      const firstRoad = cleanText(first.split('&')[0] ?? '');
      if (firstRoad.length >= 4) push(`${firstRoad}, ${second}`);
    }
    const stateZip = /^[A-Z]{2}\s+(\d{5}(?:-\d{4})?)$/.exec(second);
    if (stateZip) {
      push(`${first}, ${stateZip[1]}`);
    }
  } else {
    push(effective);
    if (effective.includes('&')) {
      push(effective.replace(/\s*&\s*/g, ' and '));
    }
  }

  // If a narrative prefix was stripped, keep the full no-parens string as a last fallback.
  if (effective.toLowerCase() !== noParens.toLowerCase()) {
    push(noParens);
  }

  return out;
}

function nonEmptyString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function roundCoord(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parsePhotonFeature(
  feature: unknown,
): Omit<GeocodePlaceResult, 'query' | 'matched' | 'matchedQuery'> | undefined {
  if (!isRecord(feature)) return undefined;
  const geometry = isRecord(feature.geometry) ? feature.geometry : undefined;
  const coords = Array.isArray(geometry?.coordinates) ? geometry.coordinates : undefined;
  if (!coords || coords.length < 2) return undefined;
  const rawLon = coords[0];
  const rawLat = coords[1];
  if (
    typeof rawLat !== 'number' ||
    typeof rawLon !== 'number' ||
    !Number.isFinite(rawLat) ||
    !Number.isFinite(rawLon) ||
    rawLat < -90 ||
    rawLat > 90 ||
    rawLon < -180 ||
    rawLon > 180
  ) {
    return undefined;
  }

  const coordinates: PlaceCoordinates = {
    latitude: roundCoord(rawLat),
    longitude: roundCoord(rawLon),
  };

  const props = isRecord(feature.properties) ? feature.properties : {};
  const placeName = nonEmptyString(props.name, 256);
  const houseNumber = nonEmptyString(props.housenumber, 64);
  const streetName = nonEmptyString(props.street, 440);
  const street = streetName ? (houseNumber ? `${houseNumber} ${streetName}` : streetName).slice(0, 512) : undefined;
  const locality =
    nonEmptyString(props.city, 256) ??
    nonEmptyString(props.town, 256) ??
    nonEmptyString(props.village, 256) ??
    nonEmptyString(props.locality, 256) ??
    nonEmptyString(props.district, 256) ??
    nonEmptyString(props.county, 256);
  const region = nonEmptyString(props.state, 256);
  const postalCode = nonEmptyString(props.postcode, 32);
  const rawCountryCode = nonEmptyString(props.countrycode, 8);
  const countryCode = rawCountryCode && /^[A-Za-z]{2}$/.test(rawCountryCode) ? rawCountryCode.toUpperCase() : undefined;
  const country = nonEmptyString(props.country, 128);

  const regionPostal = region && postalCode ? `${region} ${postalCode}` : (region ?? postalCode);
  const includeCountry = Boolean(country && (countryCode !== 'US' || !region));
  const formattedParts = [
    street ?? (!locality ? placeName : undefined),
    locality,
    regionPostal,
    includeCountry ? country : undefined,
  ].filter((part): part is string => Boolean(part));
  const formatted = formattedParts.length
    ? formattedParts.join(', ').slice(0, 2048)
    : [placeName, country].filter(Boolean).join(', ').slice(0, 2048) || undefined;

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
    coordinates,
    ...(Object.keys(address).length > 0 ? { address } : {}),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

class RateLimitError extends Error {
  constructor(readonly status: number) {
    super(`Geocoding service temporarily unavailable (HTTP ${status}).`);
  }
}

async function queryPhotonOnce(
  candidate: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  retryDelayMs: number,
  signal?: AbortSignal,
): Promise<Omit<GeocodePlaceResult, 'query' | 'matched' | 'matchedQuery'> | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const url = `${PHOTON_GEOCODE_URL}?q=${encodeURIComponent(candidate)}&limit=3`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: combinedSignal,
    });
    if (response.status === 429 || response.status === 503) {
      if (attempt === 0 && retryDelayMs > 0) {
        await sleep(retryDelayMs, signal);
        continue;
      }
      throw new RateLimitError(response.status);
    }
    if (!response.ok) {
      throw new Error(`Photon returned HTTP ${response.status}.`);
    }
    const body = (await response.json()) as unknown;
    const features = isRecord(body) && Array.isArray(body.features) ? body.features : [];
    for (const feature of features) {
      const parsed = parsePhotonFeature(feature);
      if (parsed) return parsed;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Resolves a bounded list of public venue names or public street addresses into
 * OpenStreetMap/Photon (ODbL) coordinates and structured `places/v1`-compatible addresses.
 * Deduplicates queries within the batch, uses a bounded LRU cache, and paces requests politely.
 */
export async function geocodePublicPlaces(
  rawQueries: readonly string[],
  options: GeocodePublicPlacesOptions = {},
): Promise<GeocodePlaceResult[]> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const maxConcurrency = Math.max(1, Math.min(4, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  const pauseMs = Math.max(0, Math.min(2_000, options.pauseMs ?? DEFAULT_PAUSE_MS));
  const timeoutMs = Math.max(1_000, Math.min(30_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const signal = options.signal;

  const queries = rawQueries.slice(0, MAX_GEOCODE_QUERIES);
  const results = new Array<GeocodePlaceResult>(queries.length);
  const pendingIndicesByKey = new Map<string, { sampleQuery: string; indices: number[] }>();

  for (const [index, raw] of queries.entries()) {
    const query = typeof raw === 'string' ? raw.trim().slice(0, MAX_GEOCODE_QUERY_CHARS) : '';
    if (!query) {
      results[index] = { query: '', matched: false, error: 'Empty query.' };
      continue;
    }
    if (detectCredentialLeak(query).leaked) {
      results[index] = { query, matched: false, error: 'Query rejected because it looks like a credential or secret.' };
      continue;
    }
    const key = normalizeCacheKey(query);
    if (!key) {
      results[index] = { query, matched: false, error: 'Empty query.' };
      continue;
    }
    if (!options.bypassCache) {
      const cached = getCached(key);
      if (cached) {
        results[index] = { query, ...structuredClone(cached) };
        continue;
      }
    }
    const existing = pendingIndicesByKey.get(key);
    if (existing) {
      existing.indices.push(index);
    } else {
      pendingIndicesByKey.set(key, { sampleQuery: query, indices: [index] });
    }
  }

  const queue = [...pendingIndicesByKey.entries()];
  let cursor = 0;
  let rateLimitedError: RateLimitError | undefined;
  const getRateLimitedError = (): RateLimitError | undefined => rateLimitedError;

  const transportState = getTransportState(fetchImpl);

  const worker = async () => {
    while (true) {
      signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= queue.length) return;
      const [key, group] = queue[idx]!;

      // Another concurrent geocodePublicPlaces() call may have populated the cache or started this lookup.
      if (!options.bypassCache) {
        const freshlyCached = getCached(key);
        if (freshlyCached) {
          for (const resultIndex of group.indices) {
            results[resultIndex] = {
              query: queries[resultIndex]!.trim().slice(0, MAX_GEOCODE_QUERY_CHARS),
              ...structuredClone(freshlyCached),
            };
          }
          continue;
        }
        const sharedInFlight = transportState.inFlight.get(key);
        if (sharedInFlight) {
          try {
            const sharedOutcome = await awaitWithSignal(sharedInFlight, signal);
            for (const resultIndex of group.indices) {
              results[resultIndex] = {
                query: queries[resultIndex]!.trim().slice(0, MAX_GEOCODE_QUERY_CHARS),
                ...structuredClone(sharedOutcome),
              };
            }
            continue;
          } catch (error) {
            if (signal?.aborted) throw error;
            // If the leader aborted or failed unexpectedly, fall through and run our own lookup.
          }
        }
      }

      const existingRateLimit = getRateLimitedError();
      if (existingRateLimit) {
        const outcome: Omit<GeocodePlaceResult, 'query'> = { matched: false, error: existingRateLimit.message };
        for (const resultIndex of group.indices) {
          results[resultIndex] = { query: queries[resultIndex]!.trim().slice(0, MAX_GEOCODE_QUERY_CHARS), ...outcome };
        }
        continue;
      }

      const runLookup = async (): Promise<Omit<GeocodePlaceResult, 'query'>> => {
        const candidates = buildGeocodeQueries(group.sampleQuery);
        let outcome: Omit<GeocodePlaceResult, 'query'> = { matched: false };
        let transientError = false;

        for (const candidate of candidates) {
          if (!options.bypassCache) {
            const midCallCached = getCached(key);
            if (midCallCached) {
              return structuredClone(midCallCached);
            }
          }
          const activeRateLimit = getRateLimitedError();
          if (activeRateLimit) {
            outcome = { matched: false, error: activeRateLimit.message };
            transientError = true;
            break;
          }
          try {
            const hit = await enqueueTransportRequest(fetchImpl, pauseMs, signal, () =>
              queryPhotonOnce(candidate, fetchImpl, timeoutMs, pauseMs > 0 ? RATE_LIMIT_RETRY_DELAY_MS : 0, signal),
            );
            if (hit) {
              outcome = {
                matched: true,
                matchedQuery: candidate,
                ...hit,
              };
              break;
            }
          } catch (error) {
            if (signal?.aborted) throw error;
            if (error instanceof RateLimitError) {
              rateLimitedError = error;
              outcome = { matched: false, error: error.message };
              transientError = true;
              break;
            }
            outcome = {
              matched: false,
              error: error instanceof Error ? error.message : 'Geocoding lookup failed.',
            };
            transientError = true;
            break;
          }
        }

        if (!transientError && !options.bypassCache) {
          setCached(key, outcome);
        }
        return outcome;
      };

      const lookupPromise = runLookup();
      if (!options.bypassCache) {
        transportState.inFlight.set(key, lookupPromise);
      }
      let outcome: Omit<GeocodePlaceResult, 'query'>;
      try {
        outcome = await lookupPromise;
      } finally {
        if (transportState.inFlight.get(key) === lookupPromise) {
          transportState.inFlight.delete(key);
        }
      }
      for (const resultIndex of group.indices) {
        results[resultIndex] = {
          query: queries[resultIndex]!.trim().slice(0, MAX_GEOCODE_QUERY_CHARS),
          ...structuredClone(outcome),
        };
      }
    }
  };

  if (queue.length > 0) {
    const workerCount = Math.min(maxConcurrency, queue.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  return results;
}
