import { detectCredentialLeak, type MemoryCategory, type MemoryKind } from './memory';
import { sha256Hex } from './capability-contract';
import { extractHookMemoryMarkers } from './memory-extraction-rules.mjs';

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

/** Deterministic extractor for explicit `Decision:`, `Preference:`, `Constraint:`,
 * and `Correction:` lines. Reuses `extractHookMemoryMarkers` (excluding fenced code
 * blocks and injected memory context), screens through `detectCredentialLeak`, and
 * derives a stable SHA-256 idempotency key from `(conversationId, messageId, lineIndex)`. */
export async function extractSessionMarkers(
  text: string,
  context: { conversationId: string; messageId: string; maxMarkers?: number },
): Promise<SessionMarkerExtractionResult> {
  if (typeof text !== 'string' || !text.trim()) {
    return { markers: [], droppedCredentials: 0 };
  }
  const maxMarkers = Math.max(1, Math.min(100, Math.floor(context.maxMarkers ?? 10)));
  const extracted = extractHookMemoryMarkers(text, { includeNaturalLanguage: false });
  const pendingMarkers: Array<Omit<ExtractedSessionMarker, 'idempotencyKey'>> = [];
  let droppedCredentials = extracted.droppedCredentials;

  for (const item of extracted.markers) {
    if (!item.markerType) continue;
    if (detectCredentialLeak(item.content).leaked) {
      droppedCredentials++;
      continue;
    }
    pendingMarkers.push({
      markerType: item.markerType,
      content: item.content,
      category: item.category,
      kind: item.kind,
      ...(item.slotKey ? { slotKey: item.slotKey } : {}),
      lineIndex: item.lineIndex,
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
