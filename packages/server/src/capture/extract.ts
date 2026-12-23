import { canonicalJson } from '@briand/shared/record-schema';
import type { CaptureCandidate } from '@briand/shared/workspace-protocol';
import { hash, type CaptureInput } from './types.js';

export function buildCandidates(input: CaptureInput): CaptureCandidate[] {
  const extracted = input.candidates;
  if (!extracted?.length) return [];
  const candidates = extracted.map((item, index) => ({
    id: hash(
      `${input.actorId ?? 'owner'}:${input.source}:${input.sourceId}:${index}:${item.operation && item.operation !== 'save' ? `${item.operation}:` : ''}${item.module}:${item.path}:${item.recordId ?? ''}:${item.expectedDataCid ?? ''}:${canonicalJson(item.data)}:${canonicalJson(item.fileLinks ?? [])}:${canonicalJson(item.fileRequests ?? [])}${item.parentContextId ? ':' + item.parentContextId : ''}`,
    ),
    ...(item.operation && item.operation !== 'save' ? { operation: item.operation } : {}),
    ...(item.replaceData ? { replaceData: true } : {}),
    module: item.module,
    path: item.path,
    data: item.data,
    ...(item.recordId ? { recordId: item.recordId } : {}),
    ...(item.parentContextId ? { parentContextId: item.parentContextId } : {}),
    ...(item.parentCandidateId ? { parentCandidateId: item.parentCandidateId } : {}),
    ...(item.expectedDataCid ? { expectedDataCid: item.expectedDataCid } : {}),
    ...(item.requireReview ? { requireReview: true } : {}),
    ...(item.fileLinks?.length ? { fileLinks: item.fileLinks } : {}),
    ...(item.fileRequests?.length ? { fileRequests: item.fileRequests } : {}),
    ...(item.uncertainFields?.length
      ? {
          uncertainFields: item.uncertainFields.map(entry => ({
            field: entry.field.trim(),
            ...(entry.reason?.trim() ? { reason: entry.reason.trim().slice(0, 160) } : {}),
          })),
        }
      : {}),
    ...(item.sourceAttachments?.length
      ? {
          sourceAttachments: item.sourceAttachments.map(att => ({
            recordId: att.recordId.trim(),
            ...(att.filename ? { filename: att.filename.slice(0, 255) } : {}),
            ...(att.mimeType ? { mimeType: att.mimeType.slice(0, 120) } : {}),
          })),
        }
      : {}),
    ...(item.keepOriginalFiles !== undefined ? { keepOriginalFiles: item.keepOriginalFiles } : {}),
    confidence:
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.max(0, Math.min(1, item.confidence))
        : 0,
    ambiguous: Boolean(item.ambiguous),
    evidence: {
      source: input.source,
      sourceId: input.sourceId,
      excerpt: typeof item.excerpt === 'string' ? item.excerpt.slice(0, 4000) : '',
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
    },
  }));
  const keyed = new Map<string, string>();
  extracted.forEach((item, index) => {
    if (item.key) keyed.set(item.key, candidates[index].id);
  });
  return candidates.map((candidate, index) => {
    const parentKey = extracted[index]?.parentKey;
    if (parentKey && keyed.has(parentKey)) return { ...candidate, parentCandidateId: keyed.get(parentKey) };
    return candidate;
  });
}
