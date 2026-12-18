import {
  detectCredentialLeak,
  normalizeSlotKey,
  resolveMemorySet,
  type MemoryCategory,
  type MemoryKind,
  type MemoryRecord,
  type NormalizedMemoryRecord,
} from './memory';
import { sha256Hex } from './capability-contract';

export type SessionMarkerType = 'decision' | 'preference' | 'constraint' | 'correction';

export interface ExtractedSessionMarker {
  markerType: SessionMarkerType;
  content: string;
  category: MemoryCategory;
  kind: MemoryKind;
  slotKey?: string;
  lineIndex: number;
  idempotencyKey: string;
}

export interface SessionMarkerExtractionResult {
  markers: ExtractedSessionMarker[];
  droppedCredentials: number;
}

const MARKER_LINE_RE =
  /^\s*(?:[-*•]\s*)?(decision|preference|constraint|correction)\s*(?:\[\s*slot\s*:\s*([^\]]+)\s*\]|\(\s*slot\s*:\s*([^)]+)\s*\))?\s*:\s*(.+?)\s*$/i;

function markerMapping(markerType: SessionMarkerType): { category: MemoryCategory; kind: MemoryKind } {
  switch (markerType) {
    case 'decision':
      return { category: 'project', kind: 'decision' };
    case 'constraint':
      return { category: 'project', kind: 'constraint' };
    case 'preference':
      return { category: 'preference', kind: 'preference' };
    case 'correction':
      return { category: 'fact', kind: 'fact' };
  }
}

/** Deterministic extractor for explicit `Decision:`, `Preference:`, `Constraint:`,
 * and `Correction:` lines. Screens every line through `detectCredentialLeak` and
 * derives a stable SHA-256 idempotency key from `(conversationId, messageId, lineIndex)`. */
export async function extractSessionMarkers(
  text: string,
  context: { conversationId: string; messageId: string; maxMarkers?: number },
): Promise<SessionMarkerExtractionResult> {
  if (typeof text !== 'string' || !text.trim()) {
    return { markers: [], droppedCredentials: 0 };
  }
  const maxMarkers = Math.max(1, Math.min(100, Math.floor(context.maxMarkers ?? 10)));
  const lines = text.split(/\r?\n/);
  const pendingMarkers: Array<Omit<ExtractedSessionMarker, 'idempotencyKey'>> = [];
  let droppedCredentials = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const match = MARKER_LINE_RE.exec(lines[lineIndex]);
    if (!match) continue;
    const markerType = match[1].toLowerCase() as SessionMarkerType;
    const rawSlot = match[2] ?? match[3];
    const body = match[4].trim();
    if (body.length < 4 || body.length > 1500) continue;

    if (detectCredentialLeak(body).leaked) {
      droppedCredentials++;
      continue;
    }

    const { category, kind } = markerMapping(markerType);
    const slotKey = normalizeSlotKey(rawSlot);
    pendingMarkers.push({
      markerType,
      content: body,
      category,
      kind,
      ...(slotKey ? { slotKey } : {}),
      lineIndex,
    });
    if (pendingMarkers.length >= maxMarkers) break;
  }

  const markers = await Promise.all(
    pendingMarkers.map(async item => ({
      ...item,
      idempotencyKey: await sha256Hex(
        `enbox:session-marker:v1\0${context.conversationId}\0${context.messageId}\0${item.lineIndex}`,
      ),
    })),
  );

  return { markers, droppedCredentials };
}

function isWorkerEligibleMemory(item: NormalizedMemoryRecord): boolean {
  if (item.status !== 'confirmed' && !(item.status === 'unreviewed' && item.originClass === 'user')) {
    return false;
  }
  return !detectCredentialLeak(item.content).leaked;
}

/** Selects active `decision` and `constraint` memories eligible for private-context worker runs:
 * - `status === 'confirmed'` (including owner-confirmed connector/agent items), OR
 * - `status === 'unreviewed'` AND `originClass === 'user'`
 * Excludes `superseded`, `hidden`, unreviewed external/agent items, and raw credentials. */
export function selectWorkerConstraintMemories<T extends MemoryRecord>(
  memories: readonly T[],
  options?: { alreadyResolved?: boolean },
): NormalizedMemoryRecord<T>[] {
  const resolved = options?.alreadyResolved
    ? (memories as readonly NormalizedMemoryRecord<T>[])
    : resolveMemorySet(memories);
  const eligible = resolved.filter(
    item => (item.kind === 'decision' || item.kind === 'constraint') && isWorkerEligibleMemory(item),
  );
  const supersededByEligible = new Set<string>();
  for (const item of eligible) {
    if (typeof item.supersedesId === 'string' && item.supersedesId && item.supersedesId !== item.id) {
      supersededByEligible.add(item.supersedesId);
    }
  }
  return eligible.filter(item => !supersededByEligible.has(item.id));
}
