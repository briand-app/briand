import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { hasSensitiveFields, moduleFingerprintSource, type DirectoryModule } from '@briand/shared/module-directory';
import type { CaptureCandidate, CaptureFileLink, CapturePolicy } from '@briand/shared/workspace-protocol';
import { isExcerptSupported } from './parsing.js';
import { hash, mergeAccessLevel, type AccessLevel, type CandidateExecutionContext } from './types.js';

export interface ReviewPolicyEvaluation {
  automatic: boolean;
  needsReview: boolean;
  reasons: string[];
}

/**
 * Single authoritative evaluation of whether a capture candidate requires owner review
 * before file promotion, safety precheck, or DWN write, plus human-readable review reasons.
 */
export function evaluateCandidateReviewPolicy(params: {
  exec: Pick<CandidateExecutionContext, 'options' | 'input'>;
  item: DirectoryModule;
  candidate: CaptureCandidate;
  policy: CapturePolicy | undefined;
  data?: Record<string, unknown>;
  valid?: boolean;
  accessMissing?: boolean;
  includeSourceAttachments?: boolean;
}): ReviewPolicyEvaluation {
  const {
    exec,
    item,
    candidate,
    policy,
    valid = true,
    accessMissing = false,
    includeSourceAttachments = false,
  } = params;
  const data = params.data ?? candidate.data;
  const evidenceSupported = isExcerptSupported(exec.input.text, candidate.evidence.excerpt);
  // A direct, explicit save request authorizes this one routine write; it does not opt the
  // module into future automatic extraction. Review/disabled policies and all sensitive,
  // uncertain, or ambiguous checks still apply.
  const automatic =
    !exec.options.requireReview &&
    !candidate.requireReview &&
    ((exec.options.directRequest === true && (!policy || policy.mode === 'requested')) ||
      (policy?.mode === 'automatic' && policy.moduleFingerprint === hash(moduleFingerprintSource(item.bundle))));
  const hasUncertainFields = Boolean(candidate.uncertainFields?.length);
  const sensitive = hasSensitiveFields(data, item.capture);
  const needsSourceConfirmation = Boolean(candidate.ambiguous || candidate.confidence < 0.9 || !evidenceSupported);
  const needsReview = Boolean(
    accessMissing ||
      !valid ||
      exec.options.requireReview ||
      candidate.requireReview ||
      hasUncertainFields ||
      (includeSourceAttachments && candidate.sourceAttachments?.length) ||
      !automatic ||
      needsSourceConfirmation ||
      sensitive,
  );
  const reasons = [
    ...(accessMissing ? [`Review these fields and enable wallet access to ${item.bundle.label} before saving.`] : []),
    ...(!valid ? ['Some fields do not match the module schema.'] : []),
    ...(hasUncertainFields
      ? ['Some extracted fields have low confidence — double-check the highlighted values before saving.']
      : []),
    ...(candidate.requireReview
      ? ['Confirm this edit against the latest record before saving.']
      : exec.options.requireReview
        ? ['Confirm these initial records for your new collection before saving.']
        : !automatic
          ? ['Automatic saving is not enabled for this module version.']
          : []),
    ...(needsSourceConfirmation ? ['The source or interpretation needs confirmation.'] : []),
    ...(sensitive ? ['This change contains sensitive data.'] : []),
  ];
  return { automatic, needsReview, reasons };
}

/**
 * Computes missing wallet module permissions needed to verify or promote a candidate's
 * file links or `keepOriginalFiles` chat attachments into portable Enbox Files (`files/v1`).
 */
export function requiredFileAccess(
  fileLinks: readonly CaptureFileLink[] | undefined,
  grantedModules: readonly string[] | undefined,
  options?: { includeFileRead?: boolean; keepOriginalFiles?: boolean },
): Record<string, AccessLevel> {
  const required: Record<string, AccessLevel> = {};
  const hasModule = (uri: string) => Boolean(grantedModules?.includes(uri));
  const needsAttachmentPromotion = Boolean(
    options?.keepOriginalFiles || fileLinks?.some(link => link.kind === 'attachment'),
  );
  if (needsAttachmentPromotion) {
    if (!hasModule(BRIAND_PROTOCOL_URI)) mergeAccessLevel(required, BRIAND_PROTOCOL_URI, 'read');
    if (!hasModule(FILES_PROTOCOL_URI)) mergeAccessLevel(required, FILES_PROTOCOL_URI, 'write');
  } else if (fileLinks?.length && options?.includeFileRead !== false && !hasModule(FILES_PROTOCOL_URI)) {
    mergeAccessLevel(required, FILES_PROTOCOL_URI, 'read');
  }
  return required;
}
