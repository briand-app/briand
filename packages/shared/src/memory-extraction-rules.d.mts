import type { MemoryCategory, MemoryKind } from './memory';

export type HookMarkerType = 'decision' | 'preference' | 'constraint' | 'correction';

export interface ExtractedHookMarker {
  markerType?: HookMarkerType;
  content: string;
  category: MemoryCategory;
  kind: MemoryKind;
  slotKey?: string;
  lineIndex: number;
  digest: string;
}

export interface HookMarkerExtractionResult {
  markers: ExtractedHookMarker[];
  droppedCredentials: number;
}

export const MEMORY_CONTEXT_OPEN_TAG: string;
export const MEMORY_CONTEXT_CLOSE_TAG: string;
export const EXPLICIT_MARKER_LINE_RE: RegExp;

export function detectSecretLeak(text: string): boolean;
export function normalizeSlotKey(raw: string | undefined): string | undefined;
export function markerMapping(markerType: string): { category: MemoryCategory; kind: MemoryKind };
export function computeMarkerDigest(kind: string, content: string): string;
export function computeHookItemIdempotencyKey(sessionId: string, digest: string): string;
export function stripInjectedMemoryContext(text: string): { cleaned: string; removedDigests: string[] };
export function stripFencedCodeBlocks(text: string): string;
export function extractUserTextFromTranscriptEntry(entry: unknown): string | undefined;
export function extractUserTextFromInlineTranscript(text: string): string;
export function extractHookMemoryMarkers(
  rawUserText: string,
  options?: { maxMarkers?: number; includeNaturalLanguage?: boolean },
): HookMarkerExtractionResult;
export function classifyLargeLinePrefix(prefix: string): 'skip' | 'user' | 'unknown';
export function extractUserTextFromLargeJsonlLine(
  lineText: string,
  maxUserTextBytes?: number,
): { userText: string | undefined; clipped: boolean };
