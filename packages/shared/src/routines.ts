export const ROUTINE_KINDS = ['briefing', 'watch'] as const;
export type RoutineKind = (typeof ROUTINE_KINDS)[number];

export const ROUTINE_CADENCES = ['hourly', 'every_6h', 'daily', 'weekdays', 'weekly'] as const;
export type RoutineCadence = (typeof ROUTINE_CADENCES)[number];

export const MAX_ROUTINES_PER_OWNER = 10;
export const MAX_BRIEFINGS_PER_OWNER = 40;
export const MAX_PUSH_SUBSCRIPTIONS_PER_OWNER = 12;

export type RoutineLastStatus = 'succeeded' | 'skipped' | 'waiting_permission' | 'failed';

export interface RoutineDefinition {
  id: string;
  name: string;
  kind: RoutineKind;
  prompt: string;
  cadence: RoutineCadence;
  /** Optional local hour (0–23) for daily, weekdays, or weekly routines. */
  hourLocal?: number;
  /** Optional IANA time zone (e.g. "America/New_York"). Defaults to UTC. */
  timeZone?: string;
  /** Optional explicit list of collection module URIs to inspect. */
  modules?: string[];
  allowWebSearch: boolean;
  /** When true, proposed records are staged in Inbox with requireReview: true — never auto-written. */
  stageReviews: boolean;
  notifyPush: boolean;
  enabled: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
  lastTriggeredAt?: string;
  lastStatus?: RoutineLastStatus;
  lastSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRoutineInput {
  name: string;
  kind: RoutineKind;
  prompt: string;
  cadence: RoutineCadence;
  hourLocal?: number;
  timeZone?: string;
  modules?: string[];
  allowWebSearch?: boolean;
  stageReviews?: boolean;
  notifyPush?: boolean;
  enabled?: boolean;
}

export interface UpdateRoutineInput {
  name?: string;
  kind?: RoutineKind;
  prompt?: string;
  cadence?: RoutineCadence;
  hourLocal?: number | null;
  timeZone?: string | null;
  modules?: string[] | null;
  allowWebSearch?: boolean;
  stageReviews?: boolean;
  notifyPush?: boolean;
  enabled?: boolean;
}

export interface RoutineBriefingSource {
  title: string;
  url: string;
}

export interface RoutineBriefing {
  id: string;
  routineId: string;
  routineName: string;
  kind: RoutineKind;
  triggered: boolean;
  headline: string;
  summary: string;
  markdown: string;
  sources?: RoutineBriefingSource[];
  createdAt: string;
  readAt?: string;
}

export interface PushSubscriptionPublic {
  id: string;
  label: string;
  endpointHost: string;
  createdAt: string;
  lastDeliveredAt?: string;
  lastError?: string;
}

export interface NotificationPreferences {
  pushEnabled: boolean;
  notifyRoutineBriefing: boolean;
  notifyWatchAlert: boolean;
  notifyJobNeedsYou: boolean;
  notifyAppReady: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> = {
  pushEnabled: true,
  notifyRoutineBriefing: true,
  notifyWatchAlert: true,
  notifyJobNeedsYou: true,
  notifyAppReady: true,
};

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

export function cadenceIntervalMs(cadence: RoutineCadence): number {
  switch (cadence) {
    case 'hourly':
      return HOUR_MS;
    case 'every_6h':
      return 6 * HOUR_MS;
    case 'daily':
    case 'weekdays':
      return DAY_MS;
    case 'weekly':
      return 7 * DAY_MS;
  }
}

export function normalizeTimeZone(raw?: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 64) return 'UTC';
  const candidate = raw.trim();
  try {
    Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun ... 6 = Sat
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getLocalParts(ms: number, timeZone: string): LocalDateParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(ms));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour ?? 0);
  return {
    year: Number(map.year ?? 1970),
    month: Number(map.month ?? 1),
    day: Number(map.day ?? 1),
    hour: hour === 24 ? 0 : hour,
    minute: Number(map.minute ?? 0),
    weekday: WEEKDAY_MAP[map.weekday ?? 'Sun'] ?? 0,
  };
}

function localAsUtcMs(ms: number, timeZone: string): number {
  const p = getLocalParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
}

/** Converts a local wall-clock `(year, month, day, hour, minute)` in `timeZone` to UTC epoch ms.
 * Resolves non-existent spring-forward DST wall times forward across the gap instead of snapping backward. */
function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = naiveUtc;
  const candidates: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const local = localAsUtcMs(guess, timeZone);
    if (local === naiveUtc) return guess;
    const offset = local - guess;
    guess = naiveUtc - offset;
    candidates.push(guess);
  }
  if (localAsUtcMs(guess, timeZone) === naiveUtc) return guess;
  const forward = candidates.filter(ms => localAsUtcMs(ms, timeZone) > naiveUtc).sort((a, b) => a - b);
  return forward[0] ?? guess;
}

/**
 * Computes the next strictly-future epoch ms for a routine schedule,
 * honoring IANA time zones and skipping weekends on `weekdays` (Fri -> Mon).
 */
export function computeNextRoutineRunMs(input: {
  cadence: RoutineCadence;
  hourLocal?: number;
  timeZone?: string;
  nowMs?: number;
}): number {
  const nowMs = input.nowMs ?? Date.now();
  if (input.cadence === 'hourly') return nowMs + HOUR_MS;
  if (input.cadence === 'every_6h') return nowMs + 6 * HOUR_MS;

  const timeZone = normalizeTimeZone(input.timeZone);
  const hourLocal =
    typeof input.hourLocal === 'number' && Number.isInteger(input.hourLocal)
      ? Math.max(0, Math.min(23, input.hourLocal))
      : 8;

  const nowLocal = getLocalParts(nowMs, timeZone);

  for (let dayAdd = 0; dayAdd <= 14; dayAdd += 1) {
    const cal = new Date(Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day + dayAdd));
    const y = cal.getUTCFullYear();
    const m = cal.getUTCMonth() + 1;
    const d = cal.getUTCDate();
    const candidateMs = zonedWallClockToUtcMs(y, m, d, hourLocal, 0, timeZone);
    if (candidateMs <= nowMs + 30_000) continue;
    const localCheck = getLocalParts(candidateMs, timeZone);
    if (input.cadence === 'weekdays' && (localCheck.weekday === 0 || localCheck.weekday === 6)) {
      continue;
    }
    if (input.cadence === 'weekly' && dayAdd < 7) {
      // Weekly schedules land on the next occurrence of the same weekday; if today's hour already passed, +7 days.
      if (localCheck.weekday !== nowLocal.weekday) continue;
    }
    return candidateMs;
  }

  return nowMs + cadenceIntervalMs(input.cadence);
}
