import { createHash } from 'node:crypto';
import { cidFromDigest32 } from '@briand/shared/record-schema';

export const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const demoCid = (seed: string) => cidFromDigest32(createHash('sha256').update(seed).digest());
export const SYNTHETIC_CID_PATTERN = /^bafyrei[a-z2-7]{52}$/;

// Shared synthetic Miami demo venues used for both fixture synthesis and offline geocoding mocks.
export const SAMPLE_DEMO_GEO_POINTS = [
  {
    lon: -80.1918,
    lat: 25.7743,
    name: 'Downtown Arts District',
    address: 'Downtown Arts District, 200 E Flagler St, Miami, FL',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1335,
    lat: 25.7955,
    name: 'Waterfront Pavilion',
    address: 'Waterfront Pavilion, 1901 Convention Center Dr, Miami Beach, FL',
    city: 'Miami Beach',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1993,
    lat: 25.8011,
    name: 'Wynwood Walls Plaza',
    address: 'Wynwood Walls Plaza, 2516 NW 2nd Ave, Miami, FL',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1929,
    lat: 25.8132,
    name: 'Design District Gallery',
    address: 'Design District Gallery, 140 NE 39th St, Miami, FL',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.2374,
    lat: 25.7271,
    name: 'Bayfront Terrace',
    address: 'Bayfront Terrace, 3385 Pan American Dr, Coconut Grove, FL',
    city: 'Coconut Grove',
    state: 'Florida',
    country: 'United States',
  },
] as const;

export const SAMPLE_DEMO_LOCATIONS = SAMPLE_DEMO_GEO_POINTS.slice(0, 3).map(point => point.address);

export const HISTORICAL_DATE_FIELD_RE =
  /(?:birth|born|created|updated|recorded|occurred|published|purchased|acquired|completed|finished|paid|signed|logged|observed|measured|issued|readAt|listenedAt|watchedAt)/i;
export const SCHEDULE_DATE_FIELD_RE =
  /^(?:starts|ends|due|scheduled|start|end|checkIn|checkOut|departure|arrival|date|remind|deadline)/i;

export function utcDateString(dayOffset = 0, nowMs = Date.now()): string {
  const dt = new Date(nowMs);
  const utc = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() + dayOffset));
  return utc.toISOString().slice(0, 10);
}

export function parseIsoCalendarDayMs(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value);
  if (!m) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : undefined;
}

export function resolveFixtureDateAnchor(
  fixtureDate?: string,
  nowMs = Date.now(),
): { fixtureDate: string; anchorMs: number } {
  if (typeof fixtureDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fixtureDate)) {
    const ms = parseIsoCalendarDayMs(fixtureDate);
    if (ms !== undefined && new Date(ms).toISOString().slice(0, 10) === fixtureDate) {
      return { fixtureDate, anchorMs: ms };
    }
  }
  const resolved = utcDateString(0, nowMs);
  return { fixtureDate: resolved, anchorMs: parseIsoCalendarDayMs(resolved)! };
}

export function shiftIsoCalendarString(value: string, dayOffset: number): string | undefined {
  if (dayOffset === 0) return value;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const dt = new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]) + dayOffset));
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.toISOString().slice(0, 10);
  }
  const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(.*)$/.exec(value);
  if (dateTime) {
    const dt = new Date(
      Date.UTC(
        Number(dateTime[1]),
        Number(dateTime[2]) - 1,
        Number(dateTime[3]) + dayOffset,
        (Number(dateTime[4]) + dayOffset * 2) % 24,
        Number(dateTime[5]),
        Number(dateTime[6]),
      ),
    );
    if (Number.isNaN(dt.getTime())) return undefined;
    return `${dt.toISOString().slice(0, 19)}${dateTime[7] || 'Z'}`;
  }
  return undefined;
}
