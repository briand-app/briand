import { MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';
import { detectCredentialLeak, hasSecretFieldKey } from '@briand/shared/memory';
import { captureDescriptors, captureReadablePaths } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { isRecord, type ProtocolBundle, validRecordParent } from '@briand/shared/record-schema';
import { JobExecutionError } from '../background-job-runner.js';
import { knownTimeZone } from '../record-repair.js';
import { MAX_CAPTURE_CANDIDATES, type CaptureInput } from './types.js';

type RawCapturePathDescriptor = ReturnType<typeof captureDescriptors>[number];
export type CapturePathDescriptor = RawCapturePathDescriptor & {
  schema: NonNullable<RawCapturePathDescriptor['schema']>;
};

export function findWritableDescriptor(bundle: ProtocolBundle, pathName: string): CapturePathDescriptor | undefined {
  const desc = captureDescriptors(bundle).find(entry => entry.path === pathName);
  return desc?.supported && !desc.role && desc.encrypted && desc.schema ? { ...desc, schema: desc.schema } : undefined;
}

export function findDeletableDescriptor(bundle: ProtocolBundle, pathName: string) {
  const desc =
    captureDescriptors(bundle).find(entry => entry.path === pathName) ??
    captureReadablePaths(bundle).find(entry => entry.path === pathName);
  return desc && !desc.role && desc.encrypted ? desc : undefined;
}

export function assertNoSecretData(data: Record<string, unknown>): void {
  if (hasSecretFieldKey(data) || detectCredentialLeak(JSON.stringify(data)).leaked) {
    throw new JobExecutionError(
      'CREDENTIAL_BLOCKED',
      'Authentication secrets cannot be saved or staged in module records.',
      false,
    );
  }
}

function validateCandidateFileSpec(candidate: Record<string, unknown>): void {
  if (candidate.fileLinks !== undefined) {
    if (!Array.isArray(candidate.fileLinks) || candidate.fileLinks.length > 8) {
      throw new JobExecutionError('INVALID_CAPTURE', 'Provide at most 8 file links per candidate.', false);
    }
    for (const link of candidate.fileLinks) {
      if (
        !isRecord(link) ||
        typeof link.field !== 'string' ||
        !link.field.trim() ||
        link.field.length > 80 ||
        (link.kind !== 'file' && link.kind !== 'attachment') ||
        typeof link.targetRecordId !== 'string' ||
        !link.targetRecordId.trim() ||
        link.targetRecordId.length > 256 ||
        (link.byteLength !== undefined &&
          (!Number.isInteger(link.byteLength) || link.byteLength <= 0 || link.byteLength > MAX_BACKGROUND_FILE_BYTES))
      ) {
        throw new JobExecutionError('INVALID_CAPTURE', 'Invalid file link specification.', false);
      }
    }
  }
  if (candidate.fileRequests !== undefined) {
    if (!Array.isArray(candidate.fileRequests) || candidate.fileRequests.length > 8) {
      throw new JobExecutionError('INVALID_CAPTURE', 'Provide at most 8 file requests per candidate.', false);
    }
    for (const req of candidate.fileRequests) {
      if (
        !isRecord(req) ||
        typeof req.field !== 'string' ||
        !req.field.trim() ||
        req.field.length > 80 ||
        (req.label !== undefined && (typeof req.label !== 'string' || req.label.length > 120)) ||
        (req.accept !== undefined &&
          (!Array.isArray(req.accept) ||
            req.accept.length > 10 ||
            req.accept.some(a => typeof a !== 'string' || !a.trim() || a.length > 80)))
      ) {
        throw new JobExecutionError('INVALID_CAPTURE', 'Invalid file request specification.', false);
      }
    }
  }
  if (candidate.uncertainFields !== undefined) {
    if (!Array.isArray(candidate.uncertainFields) || candidate.uncertainFields.length > 12) {
      throw new JobExecutionError('INVALID_CAPTURE', 'Provide at most 12 uncertain fields per candidate.', false);
    }
    for (const entry of candidate.uncertainFields) {
      if (
        !isRecord(entry) ||
        typeof entry.field !== 'string' ||
        !entry.field.trim() ||
        entry.field.length > 100 ||
        (entry.reason !== undefined && (typeof entry.reason !== 'string' || entry.reason.length > 160))
      ) {
        throw new JobExecutionError('INVALID_CAPTURE', 'Invalid uncertain field highlight.', false);
      }
    }
  }
  if (candidate.sourceAttachments !== undefined) {
    if (!Array.isArray(candidate.sourceAttachments) || candidate.sourceAttachments.length > 4) {
      throw new JobExecutionError('INVALID_CAPTURE', 'Provide at most 4 source attachments per candidate.', false);
    }
    for (const att of candidate.sourceAttachments) {
      if (
        !isRecord(att) ||
        typeof att.recordId !== 'string' ||
        !att.recordId.trim() ||
        att.recordId.length > 256 ||
        (att.filename !== undefined && (typeof att.filename !== 'string' || att.filename.length > 255)) ||
        (att.mimeType !== undefined && (typeof att.mimeType !== 'string' || att.mimeType.length > 120))
      ) {
        throw new JobExecutionError('INVALID_CAPTURE', 'Invalid source attachment reference.', false);
      }
    }
  }
  if (candidate.keepOriginalFiles !== undefined && typeof candidate.keepOriginalFiles !== 'boolean') {
    throw new JobExecutionError('INVALID_CAPTURE', 'Invalid keepOriginalFiles flag.', false);
  }
}

function validateCandidate(candidate: unknown): void {
  if (
    !isRecord(candidate) ||
    typeof candidate.module !== 'string' ||
    typeof candidate.path !== 'string' ||
    !isRecord(candidate.data) ||
    JSON.stringify(candidate.data).length > 32768
  )
    throw new JobExecutionError(
      'INVALID_CAPTURE',
      'A candidate must name a module and record path with bounded fields.',
      false,
    );
  if (candidate.operation !== undefined && !['save', 'update', 'delete'].includes(String(candidate.operation)))
    throw new JobExecutionError('INVALID_CAPTURE', 'Unsupported capture candidate operation.', false);
  if (candidate.replaceData !== undefined && typeof candidate.replaceData !== 'boolean')
    throw new JobExecutionError('INVALID_CAPTURE', 'Invalid capture replacement flag.', false);
  if (
    candidate.recordId !== undefined &&
    (typeof candidate.recordId !== 'string' || !candidate.recordId.trim() || candidate.recordId.length > 256)
  )
    throw new JobExecutionError('INVALID_CAPTURE', 'Provide a valid record ID.', false);
  if (candidate.operation === 'delete' && !candidate.recordId)
    throw new JobExecutionError('INVALID_CAPTURE', 'Choose the record to delete.', false);
  if (candidate.parentContextId !== undefined && !validRecordParent(candidate.path, candidate.parentContextId))
    throw new JobExecutionError('INVALID_PARENT', 'Choose the direct parent record for this collection.', false);
  if (
    candidate.parentCandidateId !== undefined &&
    (typeof candidate.parentCandidateId !== 'string' ||
      !candidate.parentCandidateId ||
      candidate.parentCandidateId.length > 240)
  )
    throw new JobExecutionError('INVALID_PARENT', 'Choose the direct parent record for this collection.', false);
  if (
    candidate.key !== undefined &&
    (typeof candidate.key !== 'string' || !candidate.key || candidate.key.length > 120)
  )
    throw new JobExecutionError('INVALID_CAPTURE', 'Invalid candidate key.', false);
  if (
    candidate.parentKey !== undefined &&
    (typeof candidate.parentKey !== 'string' || !candidate.parentKey || candidate.parentKey.length > 120)
  )
    throw new JobExecutionError('INVALID_PARENT', 'Invalid candidate parent key.', false);
  assertNoSecretData(candidate.data);
  if (
    candidate.expectedDataCid !== undefined &&
    (typeof candidate.expectedDataCid !== 'string' ||
      !candidate.expectedDataCid.trim() ||
      candidate.expectedDataCid.length > 160)
  )
    throw new JobExecutionError('INVALID_CAPTURE', 'Invalid expected record revision.', false);
  if (candidate.requireReview !== undefined && typeof candidate.requireReview !== 'boolean')
    throw new JobExecutionError('INVALID_CAPTURE', 'Invalid review requirement flag.', false);
  validateCandidateFileSpec(candidate);
  if (candidate.module === NOTEBOOK_PROTOCOL_URI) {
    if (candidate.path === 'delta' || candidate.path.endsWith('/delta')) {
      throw new JobExecutionError(
        'SPECIALIZED_MODULE_REQUIRED',
        'Notebook collaborative deltas cannot be edited as structured records.',
        false,
      );
    }
    const forbiddenNotebookFields = ['body', 'text', 'content', 'markdown', 'deltas'];
    if (forbiddenNotebookFields.some(field => Object.hasOwn(candidate.data, field))) {
      throw new JobExecutionError(
        'SPECIALIZED_MODULE_REQUIRED',
        'Edit Notebook page text through the Notebook editor; structured metadata updates cannot replace collaborative text.',
        false,
      );
    }
  }
}

export function validateCaptureInput(value: unknown): CaptureInput {
  if (
    !isRecord(value) ||
    !['site', 'mcp', 'attachment'].includes(value.source) ||
    typeof value.sourceId !== 'string' ||
    !value.sourceId ||
    value.sourceId.length > 240 ||
    typeof value.text !== 'string' ||
    value.text.length > 64_000
  )
    throw new JobExecutionError('INVALID_CAPTURE', 'Provide bounded conversation evidence for capture.', false);
  if (
    value.candidates !== undefined &&
    (!Array.isArray(value.candidates) || value.candidates.length > MAX_CAPTURE_CANDIDATES)
  )
    throw new JobExecutionError(
      'INVALID_CAPTURE',
      `Provide at most ${MAX_CAPTURE_CANDIDATES} candidate records.`,
      false,
    );
  for (const candidate of value.candidates ?? []) {
    validateCandidate(candidate);
  }
  let recentContext: CaptureInput['recentContext'];
  if (value.recentContext !== undefined) {
    if (
      !Array.isArray(value.recentContext) ||
      value.recentContext.length > 6 ||
      value.recentContext.some(
        item =>
          !isRecord(item) || !['user', 'assistant'].includes(String(item.role)) || typeof item.content !== 'string',
      )
    ) {
      throw new JobExecutionError('INVALID_CAPTURE', 'Provide bounded recent context for capture.', false);
    }
    recentContext = value.recentContext.slice(-4).map(item => ({
      role: item.role as 'user' | 'assistant',
      content: String(item.content).slice(0, 2000),
    }));
  }
  const timeZone = knownTimeZone(value.timeZone);
  return {
    ...(value as CaptureInput),
    ...(timeZone ? { timeZone } : { timeZone: undefined }),
    ...(recentContext?.length ? { recentContext } : { recentContext: undefined }),
  };
}
