import { type AttachmentRef, MAX_ATTACHMENTS_TOTAL_BYTES, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { JobExecutionError, type JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { type AttachmentContext, projectAttachmentContexts } from '../inference.js';
import { AttachmentAnalysisError } from '../media-analysis.js';
import type { BackgroundChatInput, BackgroundChatServiceOptions, ChatCheckpoint } from './types.js';

export const MAX_ASSISTANT_ATTACHMENTS = 16;

/** Sanitizes assistant/message attachments up to `MAX_ASSISTANT_ATTACHMENTS` (16) without truncating files 5–16. */
export function sanitizeAssistantAttachmentRefs(value: unknown, maxCount = MAX_ASSISTANT_ATTACHMENTS): AttachmentRef[] {
  if (!Array.isArray(value) || !value.length) return [];
  const result: AttachmentRef[] = [];
  const seen = new Set<string>();
  for (let total = 0, i = 0; i < value.length && result.length < maxCount; i++) {
    const cleaned = sanitizeAttachmentRefs([value[i]])[0];
    if (!cleaned || seen.has(cleaned.recordId) || total + cleaned.size > MAX_ATTACHMENTS_TOTAL_BYTES) continue;
    seen.add(cleaned.recordId);
    total += cleaned.size;
    result.push(cleaned);
  }
  return result;
}

/** Media MIME types supported by the attachment analyzer (shared by initial analysis and `attachment_inspect`). */
export const ANALYZABLE_ATTACHMENT_MIMES: readonly string[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'video/mp4',
  'video/webm',
];

interface AnalyzeTurnAttachmentsParams {
  workspace: BackgroundWorkspace;
  attachmentAnalyzer?: BackgroundChatServiceOptions['attachmentAnalyzer'];
  input: BackgroundChatInput;
  context: JobExecutionContext;
}

export async function analyzeTurnAttachments({
  workspace,
  attachmentAnalyzer,
  input,
  context,
}: AnalyzeTurnAttachmentsParams): Promise<AttachmentRef[]> {
  const analyzed: AttachmentRef[] = [];
  for (const ref of input.attachments ?? []) {
    const { attachment } = await workspace.data(
      context.lease.ownerDid,
      { operation: 'attachment', recordId: ref.recordId },
      context,
    );
    if (!attachment)
      throw new JobExecutionError(
        'ATTACHMENT_UNAVAILABLE',
        'An uploaded attachment is not available to the background service.',
      );
    if (attachment.text !== undefined) {
      analyzed.push({ ...ref, analysis: { status: 'ready', text: attachment.text, coverage: attachment.coverage } });
    } else if (attachment.data && attachmentAnalyzer && ANALYZABLE_ATTACHMENT_MIMES.includes(attachment.mimeType)) {
      if (input.text.length > 8000) {
        analyzed.push({
          ...ref,
          analysis: {
            status: 'failed',
            coverage:
              'Use a question of 8,000 characters or fewer for attachment analysis. Your full message and original file are saved.',
          },
        });
        continue;
      }
      const quickCapturePrompt =
        input.quickCapture === true || (!input.text.trim() && (input.attachments?.length ?? 0) > 0)
          ? 'Transcribe all visible text and structured details accurately: document type, titles, merchant/venue names, dates, times, totals/amounts/currency, addresses, line items, confirmation or reference numbers, contact info, and note any blurry, cut-off, or uncertain fields.'
          : input.text || 'Review the attached document.';
      let result;
      try {
        result = await attachmentAnalyzer.analyze(
          {
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            data: attachment.data,
            question: quickCapturePrompt,
          },
          { signal: context.signal },
        );
      } catch (error) {
        if (error instanceof AttachmentAnalysisError && error.status === 400) {
          analyzed.push({
            ...ref,
            analysis: {
              status: error.code === 'unsupported-media' ? 'unsupported' : 'failed',
              coverage: error.message,
            },
          });
          continue;
        }
        throw error;
      }
      analyzed.push({
        ...ref,
        analysis: {
          status: result.status,
          ...(result.status === 'ready' ? { text: result.text } : {}),
          coverage: result.coverage,
          model: result.model,
        },
      });
    } else {
      analyzed.push({
        ...ref,
        analysis: {
          status: 'unsupported',
          coverage: attachment.coverage ?? 'Saved for download. This file cannot be analyzed automatically.',
        },
      });
    }
  }
  return analyzed;
}

export function withAttachmentNote(rawText: string, rawAttachments: unknown, maxLen = 32_000): string {
  const refs = sanitizeAssistantAttachmentRefs(rawAttachments);
  const text = rawText.slice(0, maxLen);
  if (!refs.length) return text;
  const note = `\n\n[Attached files: ${refs.map(r => `${r.filename} (${r.mimeType}, recordId: ${r.recordId})`).join('; ')}]`;
  if (note.length >= maxLen) return text;
  const headroom = maxLen - note.length;
  const body = text.length > headroom ? text.slice(0, headroom) : text;
  return `${body}${note}`;
}

interface CatalogEntry {
  ref: AttachmentRef;
  turn: 'current' | 'earlier';
  role: 'user' | 'assistant';
  messageId?: string;
  createdAt?: string;
}

interface BuildAttachmentCatalogInput {
  history: readonly Pick<BackgroundDataRecord, 'id' | 'data'>[];
  state: Pick<ChatCheckpoint, 'attachments' | 'generatedAttachments' | 'userMessage' | 'userCreatedAt'>;
}

/**
 * Builds both the unbounded `knownAttachments` lookup map (mutated in place by tools)
 * and the prompt-bounded `conversationAttachments` catalog (capped at 16 entries,
 * prioritizing current-turn attachments).
 */
export function buildAttachmentCatalog({ history, state }: BuildAttachmentCatalogInput): {
  knownAttachments: Map<string, AttachmentRef>;
  conversationAttachments: AttachmentContext[];
} {
  const knownAttachments = new Map<string, AttachmentRef>();
  const catalogMap = new Map<string, CatalogEntry>();
  const registerAttachment = (ref: AttachmentRef, meta: Omit<CatalogEntry, 'ref'>) => {
    knownAttachments.set(ref.recordId, ref);
    if (catalogMap.has(ref.recordId)) catalogMap.delete(ref.recordId);
    catalogMap.set(ref.recordId, { ref, ...meta });
  };
  for (const msg of history) {
    const role: 'user' | 'assistant' = msg.data.role === 'assistant' ? 'assistant' : 'user';
    const msgCreatedAt = typeof msg.data.createdAt === 'string' ? msg.data.createdAt : undefined;
    for (const ref of sanitizeAssistantAttachmentRefs(msg.data.attachments)) {
      registerAttachment(ref, { turn: 'earlier', role, messageId: msg.id, createdAt: msgCreatedAt });
    }
  }
  for (const ref of state.attachments ?? []) {
    registerAttachment(ref, {
      turn: 'current',
      role: 'user',
      messageId: state.userMessage?.id,
      createdAt: state.userCreatedAt,
    });
  }
  for (const ref of state.generatedAttachments ?? []) {
    registerAttachment(ref, { turn: 'current', role: 'assistant' });
  }
  const allContexts: AttachmentContext[] = [...catalogMap.values()].map(
    ({ ref, turn, role, messageId, createdAt }) => ({
      recordId: ref.recordId,
      filename: ref.filename,
      mimeType: ref.mimeType,
      size: ref.size,
      turn,
      role,
      ...(messageId ? { messageId } : {}),
      ...(createdAt ? { createdAt } : {}),
      status: ref.analysis?.status ?? 'unsupported',
      ...(ref.analysis?.status === 'ready' && ref.analysis.text ? { content: ref.analysis.text } : {}),
      ...(ref.analysis?.coverage ? { coverage: ref.analysis.coverage } : {}),
    }),
  );
  return { knownAttachments, conversationAttachments: projectAttachmentContexts(allContexts) };
}
