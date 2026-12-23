import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { type AttachmentRef, MAX_ATTACHMENTS_TOTAL_BYTES, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI, type PortableFileRef } from '@briand/shared/files-protocol';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError, type JobExecutionContext, JobWaitError } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { errorOrigin } from '../error-origin.js';
import { cropNormalizedPortrait, portraitFilename } from '../image-crop.js';
import { type AttachmentContext, projectAttachmentContexts } from '../inference.js';
import { AttachmentAnalysisError, type DocumentPortraitDetection } from '../media-analysis.js';
import type {
  BackgroundChatInput,
  BackgroundChatServiceOptions,
  ChatCheckpoint,
  DerivedAttachmentEntry,
} from './types.js';

export const IDENTITY_DOCUMENT_MODULE = 'https://enbox.id/modules/identity-documents/v1';
export const MAX_ASSISTANT_ATTACHMENTS = 16;

/** Sanitizes assistant/message attachments up to `MAX_ASSISTANT_ATTACHMENTS` (16) without truncating files 5–16. */
export function sanitizeAssistantAttachmentRefs(value: unknown, maxCount = MAX_ASSISTANT_ATTACHMENTS): AttachmentRef[] {
  if (!Array.isArray(value) || !value.length) return [];
  const result: AttachmentRef[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of value) {
    if (result.length >= maxCount) break;
    const cleaned = sanitizeAttachmentRefs([item])[0];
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

const PORTRAIT_IMAGE_MIMES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];

const PORTRAIT_RETHROW_CODES = new Set([
  'NO_DELEGATED_SESSION',
  'REVOKED',
  'BACKGROUND_PERMISSION_REQUIRED',
  'BACKGROUND_MODULE_OUTDATED',
  'BACKGROUND_ENCRYPTION_REQUIRED',
]);

export function enrichIdentityDocumentSources(
  records: Record<string, unknown>[],
  derived: readonly DerivedAttachmentEntry[],
): Record<string, unknown>[] {
  if (!derived.length) return records;
  const linkedRefs: Array<{ recordId: string; moduleUri: string; modulePath: string; contextId?: string }> = [];
  const seenLink = new Set<string>();
  const addLink = (recordId: string, moduleUri: string, modulePath: string, contextId?: string) => {
    const key = `${moduleUri}\0${recordId}`;
    if (!recordId || seenLink.has(key)) return;
    seenLink.add(key);
    linkedRefs.push({ recordId, moduleUri, modulePath, ...(contextId ? { contextId } : {}) });
  };
  for (const item of derived) {
    if (item.portablePortraitRef) {
      addLink(item.portablePortraitRef.recordId, FILES_PROTOCOL_URI, 'file', item.portablePortraitRef.contextId);
    } else {
      addLink(item.ref.recordId, BRIAND_PROTOCOL_URI, 'attachment');
    }
    if (item.portableSourceRef) {
      addLink(item.portableSourceRef.recordId, FILES_PROTOCOL_URI, 'file', item.portableSourceRef.contextId);
    } else {
      addLink(item.sourceRecordId, BRIAND_PROTOCOL_URI, 'attachment');
    }
  }
  return records.map(record => {
    const existing = Array.isArray(record.sources)
      ? record.sources.filter(item => isRecord(item) && typeof item.recordId === 'string')
      : [];
    const seen = new Set(existing.map(item => String((item as { recordId: string }).recordId)));
    const additions = linkedRefs.filter(ref => !seen.has(ref.recordId));
    if (!additions.length) return record;
    return { ...record, sources: [...existing, ...additions].slice(0, 50) };
  });
}

async function extractIdentityPortrait(params: {
  workspace: BackgroundWorkspace;
  context: JobExecutionContext;
  ref: AttachmentRef;
  filename: string;
  dataBase64: string;
  portrait: DocumentPortraitDetection;
}): Promise<DerivedAttachmentEntry | undefined> {
  const { workspace, context, ref, filename, dataBase64, portrait } = params;
  try {
    const cropped = await cropNormalizedPortrait(Buffer.from(dataBase64, 'base64'), portrait.box);
    const writeResult = await workspace.data(
      context.lease.ownerDid,
      {
        operation: 'write-attachment',
        operationId: `id-portrait:${context.lease.job.id}:${ref.recordId}`,
        filename: portraitFilename(filename, portrait.documentType),
        mimeType: cropped.mimeType,
        data: Buffer.from(cropped.bytes).toString('base64'),
      },
      context,
    );
    if (!writeResult.attachmentRef) return undefined;
    const portraitRef: AttachmentRef = {
      recordId: writeResult.attachmentRef.recordId,
      filename: writeResult.attachmentRef.filename,
      mimeType: writeResult.attachmentRef.mimeType,
      size: writeResult.attachmentRef.size,
      sha256: writeResult.attachmentRef.sha256,
      analysis: {
        status: 'ready',
        text: 'Extracted holder portrait photo from identity document.',
        coverage: `Portrait (${cropped.width}x${cropped.height}) extracted and stored encrypted in your Enbox wallet.`,
      },
    };
    // When portable Files (`files/v1`) is authorized, store both the cropped portrait
    // and original ID scan portably so any Enbox app can read them without Briand.
    let portablePortraitRef: PortableFileRef | undefined;
    let portableSourceRef: PortableFileRef | undefined;
    const statusNow = await workspace
      .data(context.lease.ownerDid, { operation: 'status' }, context)
      .catch(() => undefined);
    if (statusNow?.modules?.includes(FILES_PROTOCOL_URI)) {
      try {
        const [pRes, sRes] = await Promise.all([
          workspace.data(
            context.lease.ownerDid,
            {
              operation: 'write-file',
              operationId: `id-portrait-file:${context.lease.job.id}:${ref.recordId}`,
              name: portraitFilename(filename, portrait.documentType),
              mediaType: cropped.mimeType,
              data: Buffer.from(cropped.bytes).toString('base64'),
              description: 'Extracted holder portrait from identity document.',
            },
            context,
          ),
          workspace.data(
            context.lease.ownerDid,
            {
              operation: 'promote-attachment-to-file',
              operationId: `id-source-file:${context.lease.job.id}:${ref.recordId}`,
              attachmentRecordId: ref.recordId,
              name: filename,
              description: 'Identity document source scan.',
            },
            context,
          ),
        ]);
        portablePortraitRef = pRes.fileRef;
        portableSourceRef = sRes.fileRef;
      } catch {
        // Fall back to chat attachment links if Files write is unavailable on this pass.
      }
    }
    return {
      sourceRecordId: ref.recordId,
      kind: 'id-portrait',
      ...(portrait.documentType ? { documentType: portrait.documentType } : {}),
      ref: portraitRef,
      ...(portablePortraitRef ? { portablePortraitRef } : {}),
      ...(portableSourceRef ? { portableSourceRef } : {}),
    };
  } catch (error) {
    if (error instanceof JobWaitError || error instanceof JobExecutionError) throw error;
    const code = (error as { code?: string; status?: number })?.code;
    const status = (error as { status?: number })?.status;
    if (PORTRAIT_RETHROW_CODES.has(code ?? '') || status === 401 || status === 403 || status === 402) {
      throw error;
    }
    console.warn(
      JSON.stringify({
        event: 'id_portrait_crop_failed',
        ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
      }),
    );
    return undefined;
  }
}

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
}: AnalyzeTurnAttachmentsParams): Promise<{
  attachments: AttachmentRef[];
  derivedAttachments: DerivedAttachmentEntry[];
}> {
  const analyzed: AttachmentRef[] = [];
  const derivedAttachments: DerivedAttachmentEntry[] = [];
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
      let derivedEntry: DerivedAttachmentEntry | undefined;
      if (
        result.status === 'ready' &&
        result.documentPortrait?.detected &&
        PORTRAIT_IMAGE_MIMES.includes(attachment.mimeType)
      ) {
        derivedEntry = await extractIdentityPortrait({
          workspace,
          context,
          ref,
          filename: attachment.filename,
          dataBase64: attachment.data,
          portrait: result.documentPortrait,
        });
        if (derivedEntry) derivedAttachments.push(derivedEntry);
      }
      const text =
        result.status === 'ready' && derivedEntry
          ? (derivedEntry.portablePortraitRef && derivedEntry.portableSourceRef
              ? `${result.text}\n\n[Extracted ID holder portrait and source document saved portably to Enbox Files (${FILES_PROTOCOL_URI}): portrait recordId="${derivedEntry.portablePortraitRef.recordId}", source recordId="${derivedEntry.portableSourceRef.recordId}", moduleUri="${FILES_PROTOCOL_URI}", modulePath="file". Include both references in identity-documents document.sources when saving.]`
              : `${result.text}\n\n[Extracted ID holder portrait saved encrypted to owner DWN attachment: recordId="${derivedEntry.ref.recordId}", sourceRecordId="${ref.recordId}", moduleUri="${BRIAND_PROTOCOL_URI}", modulePath="attachment". Include both references in identity-documents document.sources when saving.]`
            ).slice(0, 12_000)
          : result.text;
      analyzed.push({
        ...ref,
        analysis: {
          status: result.status,
          ...(result.status === 'ready' ? { text } : {}),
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
  return { attachments: analyzed, derivedAttachments };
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
  state: Pick<
    ChatCheckpoint,
    'attachments' | 'derivedAttachments' | 'generatedAttachments' | 'userMessage' | 'userCreatedAt'
  >;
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
  for (const entry of state.derivedAttachments ?? []) {
    registerAttachment(entry.ref, { turn: 'current', role: 'assistant', createdAt: state.userCreatedAt });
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
