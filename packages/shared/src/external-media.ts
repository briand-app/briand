import { sha256Hex } from './capability-contract.js';
import rawCatalog from './external-media-catalog.v1.json' with { type: 'json' };

export type ExternalMediaKind = 'image' | 'video';
export type ExternalMediaDataCollection = 'deny';
export type ExternalMediaAspectRatio = '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '3:2' | '2:3';
export type ExternalImageResolution = '1K';
export type ExternalVideoResolution = '720p' | '1080p';
export type ExternalVideoDurationSeconds = 4 | 5 | 6 | 8;

export interface ExternalMediaQuotePrice {
  readonly estimatedMicroUsd: number;
  readonly ceilingMicroUsd: number;
}

export interface ExternalImageModelSpec {
  readonly id: string;
  readonly kind: 'image';
  readonly label: string;
  readonly badge: string;
  readonly providerOnly: readonly string[];
  readonly recipientLabel: string;
  readonly dataCollection: ExternalMediaDataCollection;
  readonly allowFallbacks: false;
  readonly responseFormat: 'b64_json';
  readonly n: 1;
  readonly resolution: ExternalImageResolution;
  readonly aspectRatios: readonly ExternalMediaAspectRatio[];
  readonly defaultAspectRatio: ExternalMediaAspectRatio;
  readonly estimatedMicroUsd: number;
  readonly ceilingMicroUsd: number;
  readonly pricingIsEstimate: boolean;
}

export interface ExternalVideoModelSpec {
  readonly id: string;
  readonly kind: 'video';
  readonly label: string;
  readonly badge: string;
  readonly providerOnly: readonly string[];
  readonly recipientLabel: string;
  readonly dataCollection: ExternalMediaDataCollection;
  readonly pinnedQuality?: 'low';
  readonly resolutions: readonly ExternalVideoResolution[];
  readonly defaultResolution: ExternalVideoResolution;
  readonly durationsSeconds: readonly ExternalVideoDurationSeconds[];
  readonly defaultDurationSeconds: ExternalVideoDurationSeconds;
  readonly aspectRatios: readonly ExternalMediaAspectRatio[];
  readonly defaultAspectRatio: ExternalMediaAspectRatio;
  readonly audioToggleSupported: boolean;
  readonly defaultGenerateAudio: boolean;
  readonly pricingIsEstimate: boolean;
  readonly quotes: Readonly<Record<string, ExternalMediaQuotePrice>>;
}

export interface ExternalMediaCatalog {
  readonly catalogVersion: string;
  readonly dataCollection: ExternalMediaDataCollection;
  readonly maxRequestSpendMicroUsd: number;
  readonly defaultImageModel: string;
  readonly defaultVideoModel: string;
  readonly images: readonly ExternalImageModelSpec[];
  readonly videos: readonly ExternalVideoModelSpec[];
}

export type ExternalMediaSelection =
  | {
      kind: 'image';
      model: string;
      aspectRatio: string;
      resolution?: string;
    }
  | {
      kind: 'video';
      model: string;
      aspectRatio: string;
      durationSeconds: number;
      resolution: string;
      generateAudio?: boolean;
    };

export type NormalizedExternalMediaSelection =
  | {
      kind: 'image';
      model: string;
      aspectRatio: ExternalMediaAspectRatio;
      resolution: ExternalImageResolution;
    }
  | {
      kind: 'video';
      model: string;
      aspectRatio: ExternalMediaAspectRatio;
      durationSeconds: ExternalVideoDurationSeconds;
      resolution: ExternalVideoResolution;
      generateAudio: boolean;
    };

export interface ExternalMediaQuote {
  catalogVersion: string;
  kind: ExternalMediaKind;
  model: string;
  recipientLabel: string;
  providerOnly: string[];
  dataCollection: ExternalMediaDataCollection;
  allowFallbacks?: false;
  responseFormat?: 'b64_json';
  n?: 1;
  aspectRatio: ExternalMediaAspectRatio;
  resolution: ExternalImageResolution | ExternalVideoResolution;
  durationSeconds?: ExternalVideoDurationSeconds;
  generateAudio?: boolean;
  pinnedQuality?: 'low';
  estimatedMicroUsd: number;
  ceilingMicroUsd: number;
  pricingIsEstimate: boolean;
}

export interface ExpectedMediaQuoteBinding {
  catalogVersion: string;
  ceilingMicroUsd: number;
  providerOnly: readonly string[];
  dataCollection: string;
}

export class ExternalMediaCatalogError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ExternalMediaCatalogError';
  }
}

export const EXTERNAL_MEDIA_CATALOG: ExternalMediaCatalog = rawCatalog as unknown as ExternalMediaCatalog;
export const EXTERNAL_MEDIA_CATALOG_VERSION = EXTERNAL_MEDIA_CATALOG.catalogVersion;
export const EXTERNAL_MEDIA_DATA_COLLECTION: ExternalMediaDataCollection = EXTERNAL_MEDIA_CATALOG.dataCollection;
export const MAX_MEDIA_REQUEST_SPEND_MICRO_USD = EXTERNAL_MEDIA_CATALOG.maxRequestSpendMicroUsd;
export const EXTERNAL_MEDIA_MAX_PROMPT_CHARS = 4_000;
export const EXTERNAL_MEDIA_SUBMIT_DEADLINE_TTL_MS = 5 * 60_000;
export const MAX_ACTIVE_MEDIA_ORDERS = 16;
export const EXTERNAL_MEDIA_OPERATION_PREFIX = 'generated-media:';

/**
 * Frozen SHA-256 over the canonical JSON serialization of the catalog metadata and
 * EVERY valid option tuple's deterministic quote (`computeCatalogCanonicalSha256()`).
 * Asserted identically in both `briand` and `briand-internal`.
 */
export const CATALOG_CANONICAL_SHA256 = '204c01d2114e4739d797dc99cb5e9cca08975f185189ca83d9d3dbc0277d141f';

const IMAGE_MODELS_BY_ID = new Map<string, ExternalImageModelSpec>(
  EXTERNAL_MEDIA_CATALOG.images.map(spec => [spec.id, spec]),
);
const VIDEO_MODELS_BY_ID = new Map<string, ExternalVideoModelSpec>(
  EXTERNAL_MEDIA_CATALOG.videos.map(spec => [spec.id, spec]),
);

/** Pure deterministic sorted-key JSON serializer (zero external deps, identical across browser/Node/Workers). */
export function stableExternalMediaJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableExternalMediaJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableExternalMediaJson(v)}`).join(',')}}`;
}

export function getExternalImageModel(modelId: string): ExternalImageModelSpec | undefined {
  return IMAGE_MODELS_BY_ID.get(modelId);
}

export function getExternalVideoModel(modelId: string): ExternalVideoModelSpec | undefined {
  return VIDEO_MODELS_BY_ID.get(modelId);
}

export function getExternalMediaModel(
  kind: ExternalMediaKind,
  modelId: string,
): ExternalImageModelSpec | ExternalVideoModelSpec | undefined {
  return kind === 'image' ? IMAGE_MODELS_BY_ID.get(modelId) : VIDEO_MODELS_BY_ID.get(modelId);
}

export function listExternalImageModels(): readonly ExternalImageModelSpec[] {
  return EXTERNAL_MEDIA_CATALOG.images;
}

export function listExternalVideoModels(): readonly ExternalVideoModelSpec[] {
  return EXTERNAL_MEDIA_CATALOG.videos;
}

export function externalMediaOperationId(purchaseId: string): string {
  return `${EXTERNAL_MEDIA_OPERATION_PREFIX}${purchaseId}`;
}

/** Deterministic attachment `uploadId` tag matching `writeAttachment` default derivation (`bg-${sha256(opId).slice(0, 32)}`). */
export async function externalMediaUploadId(purchaseId: string): Promise<string> {
  const digestHex = await sha256Hex(externalMediaOperationId(purchaseId));
  return `bg-${digestHex.slice(0, 32)}`;
}

/**
 * Clamps a draft/UI selection (e.g. from LLM tool args or switching video models in the picker)
 * into a guaranteed valid option tuple for the curated v1 catalog.
 */
export function clampExternalMediaSelection(input: {
  kind: ExternalMediaKind;
  model?: string;
  aspectRatio?: string;
  durationSeconds?: number;
  resolution?: string;
  generateAudio?: boolean;
}): NormalizedExternalMediaSelection {
  if (input.kind === 'image') {
    const spec =
      (typeof input.model === 'string' ? IMAGE_MODELS_BY_ID.get(input.model) : undefined) ??
      IMAGE_MODELS_BY_ID.get(EXTERNAL_MEDIA_CATALOG.defaultImageModel)!;
    const aspectRatio =
      typeof input.aspectRatio === 'string' && (spec.aspectRatios as readonly string[]).includes(input.aspectRatio)
        ? (input.aspectRatio as ExternalMediaAspectRatio)
        : spec.defaultAspectRatio;
    return {
      kind: 'image',
      model: spec.id,
      aspectRatio,
      resolution: spec.resolution,
    };
  }
  const spec =
    (typeof input.model === 'string' ? VIDEO_MODELS_BY_ID.get(input.model) : undefined) ??
    VIDEO_MODELS_BY_ID.get(EXTERNAL_MEDIA_CATALOG.defaultVideoModel)!;
  const aspectRatio =
    typeof input.aspectRatio === 'string' && (spec.aspectRatios as readonly string[]).includes(input.aspectRatio)
      ? (input.aspectRatio as ExternalMediaAspectRatio)
      : spec.defaultAspectRatio;
  const resolution =
    typeof input.resolution === 'string' && (spec.resolutions as readonly string[]).includes(input.resolution)
      ? (input.resolution as ExternalVideoResolution)
      : spec.defaultResolution;
  let durationSeconds = spec.defaultDurationSeconds;
  if (typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds)) {
    if ((spec.durationsSeconds as readonly number[]).includes(input.durationSeconds)) {
      durationSeconds = input.durationSeconds as ExternalVideoDurationSeconds;
    } else {
      let best = spec.durationsSeconds[0];
      let bestDiff = Math.abs(input.durationSeconds - best);
      for (const candidate of spec.durationsSeconds) {
        const diff = Math.abs(input.durationSeconds - candidate);
        if (diff < bestDiff) {
          best = candidate;
          bestDiff = diff;
        }
      }
      durationSeconds = best;
    }
  }
  const generateAudio = spec.audioToggleSupported
    ? typeof input.generateAudio === 'boolean'
      ? input.generateAudio
      : spec.defaultGenerateAudio
    : true;
  return {
    kind: 'video',
    model: spec.id,
    aspectRatio,
    durationSeconds,
    resolution,
    generateAudio,
  };
}

/**
 * Strictly validates an option tuple against the curated v1 catalog and returns
 * its deterministic quote (pricing, ceiling, pinned `providerOnly`, and `dataCollection: 'deny'`).
 * Fails closed on any unsupported model, aspect ratio, resolution, duration, or audio setting.
 */
export function quoteExternalMedia(selection: ExternalMediaSelection): ExternalMediaQuote {
  if (!selection || typeof selection !== 'object') {
    throw new ExternalMediaCatalogError('Media selection is required.', 'INVALID_MEDIA_SELECTION');
  }
  if (selection.kind === 'image') {
    const spec = IMAGE_MODELS_BY_ID.get(selection.model);
    if (!spec) {
      throw new ExternalMediaCatalogError(
        `Unsupported external image model "${String(selection.model)}".`,
        'UNSUPPORTED_MEDIA_MODEL',
      );
    }
    if (!(spec.aspectRatios as readonly string[]).includes(selection.aspectRatio)) {
      throw new ExternalMediaCatalogError(
        `Unsupported aspect ratio "${String(selection.aspectRatio)}" for model "${spec.id}".`,
        'INVALID_MEDIA_OPTION',
      );
    }
    if (selection.resolution !== undefined && selection.resolution !== spec.resolution) {
      throw new ExternalMediaCatalogError(
        `Unsupported image resolution "${String(selection.resolution)}" for model "${spec.id}".`,
        'INVALID_MEDIA_OPTION',
      );
    }
    const extra = selection as Record<string, unknown>;
    if (extra.durationSeconds !== undefined || extra.generateAudio !== undefined) {
      throw new ExternalMediaCatalogError(
        'Image generation does not accept video-only options (durationSeconds, generateAudio).',
        'INVALID_MEDIA_OPTION',
      );
    }
    if (
      !Number.isSafeInteger(spec.estimatedMicroUsd) ||
      !Number.isSafeInteger(spec.ceilingMicroUsd) ||
      spec.estimatedMicroUsd <= 0 ||
      spec.estimatedMicroUsd > spec.ceilingMicroUsd ||
      spec.ceilingMicroUsd > MAX_MEDIA_REQUEST_SPEND_MICRO_USD
    ) {
      throw new ExternalMediaCatalogError('Invalid image quote bounds in catalog.', 'CATALOG_QUOTE_UNAVAILABLE');
    }
    return {
      catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
      kind: 'image',
      model: spec.id,
      recipientLabel: spec.recipientLabel,
      providerOnly: [...spec.providerOnly],
      dataCollection: spec.dataCollection,
      allowFallbacks: spec.allowFallbacks,
      responseFormat: spec.responseFormat,
      n: spec.n,
      aspectRatio: selection.aspectRatio as ExternalMediaAspectRatio,
      resolution: spec.resolution,
      estimatedMicroUsd: spec.estimatedMicroUsd,
      ceilingMicroUsd: spec.ceilingMicroUsd,
      pricingIsEstimate: spec.pricingIsEstimate,
    };
  }
  if (selection.kind === 'video') {
    const spec = VIDEO_MODELS_BY_ID.get(selection.model);
    if (!spec) {
      throw new ExternalMediaCatalogError(
        `Unsupported external video model "${String(selection.model)}".`,
        'UNSUPPORTED_MEDIA_MODEL',
      );
    }
    if (!(spec.aspectRatios as readonly string[]).includes(selection.aspectRatio)) {
      throw new ExternalMediaCatalogError(
        `Unsupported aspect ratio "${String(selection.aspectRatio)}" for model "${spec.id}".`,
        'INVALID_MEDIA_OPTION',
      );
    }
    if (!(spec.resolutions as readonly string[]).includes(selection.resolution)) {
      throw new ExternalMediaCatalogError(
        `Unsupported video resolution "${String(selection.resolution)}" for model "${spec.id}".`,
        'INVALID_MEDIA_OPTION',
      );
    }
    if (
      typeof selection.durationSeconds !== 'number' ||
      !(spec.durationsSeconds as readonly number[]).includes(selection.durationSeconds)
    ) {
      throw new ExternalMediaCatalogError(
        `Unsupported video duration "${String(selection.durationSeconds)}" for model "${spec.id}".`,
        'INVALID_MEDIA_OPTION',
      );
    }
    let generateAudio: boolean;
    if (!spec.audioToggleSupported) {
      if (selection.generateAudio !== undefined && selection.generateAudio !== true) {
        throw new ExternalMediaCatalogError(
          `Model "${spec.id}" always includes audio and does not support disabling audio.`,
          'INVALID_MEDIA_OPTION',
        );
      }
      generateAudio = true;
    } else if (selection.generateAudio === undefined) {
      generateAudio = spec.defaultGenerateAudio;
    } else if (typeof selection.generateAudio === 'boolean') {
      generateAudio = selection.generateAudio;
    } else {
      throw new ExternalMediaCatalogError('generateAudio must be a boolean.', 'INVALID_MEDIA_OPTION');
    }
    const quoteKey = `${selection.resolution}:${selection.durationSeconds}:${generateAudio ? 'audio' : 'mute'}`;
    const price = spec.quotes[quoteKey];
    if (
      !price ||
      !Number.isSafeInteger(price.estimatedMicroUsd) ||
      !Number.isSafeInteger(price.ceilingMicroUsd) ||
      price.estimatedMicroUsd <= 0 ||
      price.estimatedMicroUsd > price.ceilingMicroUsd ||
      price.ceilingMicroUsd > MAX_MEDIA_REQUEST_SPEND_MICRO_USD
    ) {
      throw new ExternalMediaCatalogError(
        `No catalog quote found for "${spec.id}" (${quoteKey}).`,
        'CATALOG_QUOTE_UNAVAILABLE',
      );
    }
    return {
      catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
      kind: 'video',
      model: spec.id,
      recipientLabel: spec.recipientLabel,
      providerOnly: [...spec.providerOnly],
      dataCollection: spec.dataCollection,
      aspectRatio: selection.aspectRatio as ExternalMediaAspectRatio,
      resolution: selection.resolution as ExternalVideoResolution,
      durationSeconds: selection.durationSeconds as ExternalVideoDurationSeconds,
      generateAudio,
      ...(spec.pinnedQuality ? { pinnedQuality: spec.pinnedQuality } : {}),
      estimatedMicroUsd: price.estimatedMicroUsd,
      ceilingMicroUsd: price.ceilingMicroUsd,
      pricingIsEstimate: spec.pricingIsEstimate,
    };
  }
  throw new ExternalMediaCatalogError('Unsupported external media kind.', 'INVALID_MEDIA_KIND');
}

export function providerOnlyArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((slug, idx) => slug === b[idx]);
}

/** Verifies caller-supplied expected catalog version, ceiling, provider allowlist, and data collection against the authoritative quote. */
export function verifyExternalMediaQuoteBinding(
  quote: ExternalMediaQuote,
  expected: ExpectedMediaQuoteBinding,
): { ok: true } | { ok: false; reason: string } {
  if (expected.catalogVersion !== quote.catalogVersion) {
    return { ok: false, reason: 'catalog_version_mismatch' };
  }
  if (expected.ceilingMicroUsd !== quote.ceilingMicroUsd) {
    return { ok: false, reason: 'ceiling_mismatch' };
  }
  if (!Array.isArray(expected.providerOnly) || !providerOnlyArraysEqual(expected.providerOnly, quote.providerOnly)) {
    return { ok: false, reason: 'provider_only_mismatch' };
  }
  if (expected.dataCollection !== quote.dataCollection) {
    return { ok: false, reason: 'data_collection_mismatch' };
  }
  return { ok: true };
}

/** Canonical deterministic JSON representation of a single `ExternalMediaQuote`. */
export function canonicalMediaQuotePayload(quote: ExternalMediaQuote): string {
  return stableExternalMediaJson(quote);
}

/** Lowercase 64-hex SHA-256 digest of a single deterministic `ExternalMediaQuote`. */
export async function canonicalMediaQuoteDigest(quote: ExternalMediaQuote): Promise<string> {
  return sha256Hex(canonicalMediaQuotePayload(quote));
}

/** Enumerates EVERY valid option tuple across the curated v1 catalog in canonical deterministic order. */
export function enumerateValidExternalMediaQuotes(): ExternalMediaQuote[] {
  const quotes: ExternalMediaQuote[] = [];
  for (const spec of EXTERNAL_MEDIA_CATALOG.images) {
    for (const aspectRatio of spec.aspectRatios) {
      quotes.push(quoteExternalMedia({ kind: 'image', model: spec.id, aspectRatio }));
    }
  }
  for (const spec of EXTERNAL_MEDIA_CATALOG.videos) {
    for (const resolution of spec.resolutions) {
      for (const durationSeconds of spec.durationsSeconds) {
        for (const aspectRatio of spec.aspectRatios) {
          const audioChoices = spec.audioToggleSupported ? ([false, true] as const) : ([true] as const);
          for (const generateAudio of audioChoices) {
            quotes.push(
              quoteExternalMedia({
                kind: 'video',
                model: spec.id,
                resolution,
                durationSeconds,
                aspectRatio,
                generateAudio,
              }),
            );
          }
        }
      }
    }
  }
  return quotes;
}

/** Canonical JSON payload hashed to produce `CATALOG_CANONICAL_SHA256`. */
export function canonicalCatalogPayload(): string {
  return stableExternalMediaJson({
    catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
    dataCollection: EXTERNAL_MEDIA_CATALOG.dataCollection,
    defaultImageModel: EXTERNAL_MEDIA_CATALOG.defaultImageModel,
    defaultVideoModel: EXTERNAL_MEDIA_CATALOG.defaultVideoModel,
    maxRequestSpendMicroUsd: EXTERNAL_MEDIA_CATALOG.maxRequestSpendMicroUsd,
    quotes: enumerateValidExternalMediaQuotes(),
  });
}

/** Computes the canonical SHA-256 across the catalog metadata and EVERY valid option tuple. */
export async function computeCatalogCanonicalSha256(): Promise<string> {
  return sha256Hex(canonicalCatalogPayload());
}

export const MEDIA_GENERATION_APPROVAL_WAIT_CODE = 'MEDIA_GENERATION_APPROVAL_REQUIRED' as const;
export const MAX_MEDIA_FILENAME_CHARS = 80;
export const MAX_MEDIA_RECONCILE_CANDIDATES = 20;
export const EXTERNAL_MEDIA_PURCHASE_ID_RE = /^mp_[a-f0-9]{32}$/;

export interface VisibleMediaReconcileCandidate {
  assistantMessageRecordId: string;
  purchaseId: string;
}

export type MediaOrderStatus = 'pending' | 'delivered' | 'failed' | 'abandoned';

export type MediaOrderFailureCode =
  | 'closed_unsubmitted'
  | 'rejected'
  | 'provider_cancelled'
  | 'provider_failed'
  | 'expired'
  | 'unresolved_no_receipt'
  | 'undelivered_not_charged'
  | 'undelivered_charged'
  | 'output_too_large';

export interface ActiveMediaPointer {
  purchaseId: string;
  kind: ExternalMediaKind;
  model: string;
  filename: string;
  conversationId: string;
  assistantMessageRecordId: string;
  submitDeadlineAtMs: number;
  createdAt: string;
}

export interface MessageMediaOrder {
  purchaseId: string;
  kind: ExternalMediaKind;
  model: string;
  filename: string;
  submitDeadlineAtMs: number;
  status: MediaOrderStatus;
  failureCode?: MediaOrderFailureCode;
}

export interface PendingMediaDraft {
  kind: ExternalMediaKind;
  prompt: string;
  model: string;
  filename: string;
  aspectRatio: ExternalMediaAspectRatio;
  resolution: ExternalImageResolution | ExternalVideoResolution;
  durationSeconds?: ExternalVideoDurationSeconds;
  generateAudio?: boolean;
  quote: ExternalMediaQuote;
}

export interface PendingMediaDecision {
  action: 'approve' | 'cancel';
  requestId: string;
  revision: number;
  decisionDigest: string;
  decidedAt: string;
  purchaseId?: string;
  approvedAtMs?: number;
  submitDeadlineAtMs?: number;
  approvalDigest?: string;
  prompt?: string;
  model?: string;
  filename?: string;
  aspectRatio?: ExternalMediaAspectRatio;
  resolution?: ExternalImageResolution | ExternalVideoResolution;
  durationSeconds?: ExternalVideoDurationSeconds;
  generateAudio?: boolean;
  quote?: ExternalMediaQuote;
}

export interface PendingMediaCheckpoint {
  requestId: string;
  revision: number;
  draft: PendingMediaDraft;
  decision?: PendingMediaDecision;
}

export interface PendingMediaProjection {
  requestId: string;
  revision: number;
  draft: PendingMediaDraft;
  status: 'pending' | 'approved' | 'cancelled';
  purchaseId?: string;
}

export interface MediaJobProgress {
  purchaseId: string;
  kind: ExternalMediaKind;
  model: string;
  filename: string;
  conversationId: string;
  assistantMessageRecordId: string;
  stage: string;
  mode: 'submit_and_deliver' | 'deliver_only';
}

export function isValidMediaPurchaseId(value: unknown): value is string {
  return typeof value === 'string' && EXTERNAL_MEDIA_PURCHASE_ID_RE.test(value);
}

/** Sanitizes a generated media filename to a safe basename bounded to `<= 80` chars. */
export function sanitizeMediaFilename(raw: unknown, kind: ExternalMediaKind, forcedExt?: string): string {
  const defaultExt = forcedExt ?? (kind === 'image' ? 'png' : 'mp4');
  const rawBase = typeof raw === 'string' ? (raw.split(/[/\\]/).at(-1) ?? '') : '';
  const cleaned = rawBase
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/\s+/g, '-');
  const stripped = cleaned
    .replace(/\.(?:png|jpe?g|webp|gif|mp4|webm)$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/^[._-]+|[._-]+$/g, '');
  const maxStem = MAX_MEDIA_FILENAME_CHARS - (defaultExt.length + 1);
  const stem = (stripped || (kind === 'image' ? 'briand-image' : 'briand-video')).slice(0, maxStem);
  return `${stem}.${defaultExt}`;
}

export function projectPendingMedia(pending: PendingMediaCheckpoint): PendingMediaProjection {
  return {
    requestId: pending.requestId,
    revision: pending.revision,
    draft: pending.draft,
    status: pending.decision ? (pending.decision.action === 'approve' ? 'approved' : 'cancelled') : 'pending',
    ...(pending.decision?.purchaseId ? { purchaseId: pending.decision.purchaseId } : {}),
  };
}

/**
 * Deterministic lookup key matching `AccountOverviewResponse.plan.mediaImpactPct`:
 * - Images: `image:${model}`
 * - Videos: `video:${model}:${resolution}:${durationSeconds}:${audio|mute}`
 */
export function mediaQuoteImpactKey(
  kind: ExternalMediaKind,
  model: string,
  resolution?: ExternalImageResolution | ExternalVideoResolution | string,
  durationSeconds?: ExternalVideoDurationSeconds | number,
  generateAudio?: boolean,
): string {
  if (kind === 'image') {
    return `image:${model}`;
  }
  const spec = VIDEO_MODELS_BY_ID.get(model);
  const resolvedRes = resolution ?? spec?.defaultResolution ?? '720p';
  const resolvedDur = durationSeconds ?? spec?.defaultDurationSeconds ?? 6;
  const resolvedAudio =
    spec && !spec.audioToggleSupported
      ? true
      : typeof generateAudio === 'boolean'
        ? generateAudio
        : (spec?.defaultGenerateAudio ?? true);
  return `video:${model}:${resolvedRes}:${resolvedDur}:${resolvedAudio ? 'audio' : 'mute'}`;
}

/**
 * Computes percentage impact of a media quote against its weekly allowance bucket.
 * `estPct` is rounded cleanly (`>= 1` for positive estimates) and `maxPct` uses `Math.ceil`
 * (using exact integer ceiling arithmetic to avoid float-rounding overshoot), so default
 * Veo 6s (`$0.30` est / `$0.40` ceil on `$7.50` weekly limit = `4%` / `5.33%`) yields `{ estPct: 4, maxPct: 6 }`.
 */
export function computeMediaImpactPct(
  estMicroUsd: number,
  ceilingMicroUsd: number,
  weeklyLimitMicroUsd: number,
): { estPct: number; maxPct: number } {
  if (!Number.isFinite(weeklyLimitMicroUsd) || weeklyLimitMicroUsd <= 0) {
    return { estPct: 100, maxPct: 100 };
  }
  const safeEst = Number.isFinite(estMicroUsd) && estMicroUsd > 0 ? estMicroUsd : 0;
  const safeCeil =
    Number.isFinite(ceilingMicroUsd) && ceilingMicroUsd > 0 ? Math.max(safeEst, ceilingMicroUsd) : safeEst;
  const estPct = safeEst > 0 ? Math.min(100, Math.max(1, Math.round((safeEst * 100) / weeklyLimitMicroUsd))) : 0;
  const rawMax =
    Number.isSafeInteger(safeCeil) && Number.isSafeInteger(weeklyLimitMicroUsd)
      ? Math.floor((safeCeil * 100 + weeklyLimitMicroUsd - 1) / weeklyLimitMicroUsd)
      : Math.ceil((safeCeil * 100) / weeklyLimitMicroUsd);
  const maxPct = safeCeil > 0 ? Math.min(100, Math.max(estPct, rawMax)) : 0;
  return { estPct, maxPct };
}
