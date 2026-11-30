import type { InferenceProvider, Usage } from './inference.js';
import { buildMemoryExtractionRequest, parseMemoryCandidates, type MemoryCandidate, type MemoryRecord } from '@briand/shared/memory';
export {
  confirmMemoryStatus,
  detectCredentialLeak,
  detectSlotConflicts,
  isActiveMemory,
  isMemoryRecord,
  normalizeMemoryRecord,
  normalizeSlotKey,
  parseMemoryCandidates,
  recallMemories,
  recallMemoriesDetailed,
  resolveMemorySet,
} from '@briand/shared/memory';
export type {
  CredentialLeakKind,
  MemoryCandidate,
  MemoryCategory,
  MemoryEvidence,
  MemoryKind,
  MemoryOriginClass,
  MemoryRecord,
  MemorySlotConflict,
  MemoryStatus,
  NormalizedMemoryRecord,
  RecallMemoriesResult,
} from '@briand/shared/memory';

export class MemoryExtractionError extends Error {
  constructor(public telemetry: { usage: Usage; reasoningDetails: unknown[]; generationId?: string }) {
    super('Memory extraction returned an invalid catalogue.'); this.name = 'MemoryExtractionError';
  }
}
/** Only grounded, durable user facts are eligible for automatic storage. */
export async function extractMemories(client: InferenceProvider, input: {
  userMessage: string; assistantMessage: string; existing: MemoryRecord[]; signal?: AbortSignal;
}): Promise<{ memories: MemoryCandidate[]; usage: Usage; reasoningDetails: unknown[]; generationId?: string }> {
  const result = await client.generate({ ...buildMemoryExtractionRequest(input), signal: input.signal });
  const telemetry = { usage: result.usage, reasoningDetails: result.reasoningDetails, generationId: result.generationId };
  try { return { memories: parseMemoryCandidates(result.content, input.existing), ...telemetry }; }
  catch { throw new MemoryExtractionError(telemetry); }
}
