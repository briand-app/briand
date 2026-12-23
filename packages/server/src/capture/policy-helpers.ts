import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { hasSensitiveFields, moduleFingerprintSource, type DirectoryModule } from '@briand/shared/module-directory';
import type { CaptureCandidate, CaptureFileLink, CapturePolicy } from '@briand/shared/workspace-protocol';
import { isExcerptSupported } from './parsing.js';
import { hash, mergeAccessLevel, type AccessLevel, type CandidateExecutionContext } from './types.js';

/** Evaluates whether a capture candidate requires owner review and explains why. */
export function evaluateCandidateReviewPolicy(params: {
  exec: Pick<CandidateExecutionContext, 'options' | 'input'>;
  item: DirectoryModule;
  candidate: CaptureCandidate;
  policy: CapturePolicy | undefined;
  data?: Record<string, unknown>;
  valid?: boolean;
  accessMissing?: boolean;
  includeSourceAttachments?: boolean;
}): { automatic: boolean; needsReview: boolean; reasons: string[] } {
  const {
    exec,
    item,
    candidate,
    policy,
    valid = true,
    accessMissing = false,
    includeSourceAttachments = false,
  } = params;
  const automatic =
    !exec.options.requireReview &&
    !candidate.requireReview &&
    ((exec.options.directRequest === true && (!policy || policy.mode === 'requested')) ||
      (policy?.mode === 'automatic' && policy.moduleFingerprint === hash(moduleFingerprintSource(item.bundle))));
  const hasUncertain = Boolean(candidate.uncertainFields?.length);
  const sensitive = hasSensitiveFields(params.data ?? candidate.data, item.capture);
  const needsSource = Boolean(
    candidate.ambiguous ||
      candidate.confidence < 0.9 ||
      !isExcerptSupported(exec.input.text, candidate.evidence.excerpt),
  );
  const needsReview = Boolean(
    accessMissing ||
      !valid ||
      !automatic ||
      hasUncertain ||
      (includeSourceAttachments && candidate.sourceAttachments?.length) ||
      needsSource ||
      sensitive,
  );
  const reasons = [
    ...(accessMissing ? [`Review these fields and enable wallet access to ${item.bundle.label} before saving.`] : []),
    ...(!valid ? ['Some fields do not match the module schema.'] : []),
    ...(hasUncertain
      ? ['Some extracted fields have low confidence — double-check the highlighted values before saving.']
      : []),
    ...(candidate.requireReview
      ? ['Confirm this edit against the latest record before saving.']
      : exec.options.requireReview
        ? ['Confirm these initial records for your new collection before saving.']
        : !automatic
          ? ['Automatic saving is not enabled for this module version.']
          : []),
    ...(needsSource ? ['The source or interpretation needs confirmation.'] : []),
    ...(sensitive ? ['This change contains sensitive data.'] : []),
  ];
  return { automatic, needsReview, reasons };
}

/** Computes missing wallet permissions needed to verify or promote file links / original attachments into `files/v1`. */
export function requiredFileAccess(
  fileLinks: readonly CaptureFileLink[] | undefined,
  grantedModules: readonly string[] | undefined,
  options?: { includeFileRead?: boolean; keepOriginalFiles?: boolean },
): Record<string, AccessLevel> {
  const required: Record<string, AccessLevel> = {};
  const has = (uri: string) => Boolean(grantedModules?.includes(uri));
  if (options?.keepOriginalFiles || fileLinks?.some(link => link.kind === 'attachment')) {
    if (!has(BRIAND_PROTOCOL_URI)) mergeAccessLevel(required, BRIAND_PROTOCOL_URI, 'read');
    if (!has(FILES_PROTOCOL_URI)) mergeAccessLevel(required, FILES_PROTOCOL_URI, 'write');
  } else if (fileLinks?.length && options?.includeFileRead !== false && !has(FILES_PROTOCOL_URI)) {
    mergeAccessLevel(required, FILES_PROTOCOL_URI, 'read');
  }
  return required;
}
