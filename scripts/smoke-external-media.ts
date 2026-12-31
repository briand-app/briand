#!/usr/bin/env node
/**
 * Opt-in live OpenRouter smoke verification for Briand's curated v1 external media catalog.
 *
 * NEVER run in CI! Costs real OpenRouter credits.
 *
 * Usage:
 *   BRIAND_RUN_PAID_MEDIA_SMOKE=1 OPENROUTER_API_KEY=sk-or-... \
 *     node --import tsx scripts/smoke-external-media.ts [--kind image|video] [--model <id>]
 */
import { randomBytes } from 'node:crypto';
import {
  MAX_BACKGROUND_ATTACHMENT_BYTES,
  MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES,
  sniffImageMimeType,
  sniffVideoMimeType,
} from '@briand/shared/attachments';
import {
  EXTERNAL_MEDIA_CATALOG,
  quoteExternalMedia,
  type ExternalImageModelSpec,
  type ExternalVideoModelSpec,
} from '@briand/shared/external-media';

const POLL_TIMEOUT_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 10_000;

function parseArgs(argv: readonly string[]): { kind?: 'image' | 'video'; model?: string } {
  let kind: 'image' | 'video' | undefined;
  let model: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--kind') {
      const val = argv[i + 1];
      if (val !== 'image' && val !== 'video') {
        throw new Error(`Invalid --kind "${String(val)}"; expected "image" or "video".`);
      }
      kind = val;
      i += 1;
    } else if (arg === '--model') {
      model = argv[i + 1];
      if (!model) throw new Error('Missing value for --model.');
      i += 1;
    }
  }
  return { kind, model };
}

function resolveOpenRouterOrigin(): URL {
  const raw = (process.env.OPENROUTER_API_ORIGIN || 'https://openrouter.ai').trim();
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(`OPENROUTER_API_ORIGIN must be an exact HTTPS origin with no port/path; got "${raw}".`);
  }
  return parsed;
}

function assertExactOriginUrl(rawUrl: string, expectedOrigin: URL, providerJobId: string, label: string): URL {
  const resolved = rawUrl.startsWith('/') ? new URL(rawUrl, expectedOrigin.origin) : new URL(rawUrl);
  if (resolved.origin !== expectedOrigin.origin || resolved.port !== '') {
    throw new Error(`${label} origin mismatch: expected ${expectedOrigin.origin}, got ${resolved.origin}.`);
  }
  if (!resolved.pathname.includes(providerJobId)) {
    throw new Error(`${label} path "${resolved.pathname}" does not reference providerJobId "${providerJobId}".`);
  }
  return resolved;
}

function parseCostMicroUsd(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const cost = (usage as { cost?: unknown }).cost;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return undefined;
  return Math.round(cost * 1_000_000);
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function smokeImageModel(
  spec: ExternalImageModelSpec,
  origin: URL,
  apiKey: string,
): Promise<Record<string, unknown>> {
  const quote = quoteExternalMedia({
    kind: 'image',
    model: spec.id,
    aspectRatio: spec.defaultAspectRatio,
    resolution: spec.resolution,
  });
  const body = {
    model: spec.id,
    prompt: 'A minimalist ceramic teacup resting on a wooden windowsill in soft morning sunlight.',
    n: quote.n ?? 1,
    response_format: 'b64_json',
    aspect_ratio: quote.aspectRatio,
    resolution: quote.resolution,
    provider: {
      only: quote.providerOnly,
      data_collection: quote.dataCollection,
      allow_fallbacks: false,
    },
  };
  const res = await fetch(`${origin.origin}/api/v1/images`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Image smoke failed for ${spec.id}: HTTP ${res.status} ${errText.slice(0, 400)}`);
  }
  const json = (await res.json()) as {
    data?: Array<{ b64_json?: string }>;
    usage?: { cost?: number };
  };
  const b64 = json.data?.[0]?.b64_json;
  if (typeof b64 !== 'string' || !b64.length) {
    throw new Error(`Image smoke for ${spec.id} did not return data[0].b64_json.`);
  }
  const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES) {
    throw new Error(`Image smoke for ${spec.id} returned invalid byte length ${bytes.byteLength}.`);
  }
  const mimeType = sniffImageMimeType(bytes);
  if (!mimeType) {
    throw new Error(`Image smoke for ${spec.id} failed sniffImageMimeType.`);
  }
  const costMicroUsd = parseCostMicroUsd(json.usage);
  if (costMicroUsd !== undefined && costMicroUsd > quote.ceilingMicroUsd) {
    throw new Error(
      `Image smoke for ${spec.id} exceeded ceiling: actual ${costMicroUsd} > ceiling ${quote.ceilingMicroUsd} micro-USD.`,
    );
  }
  return {
    kind: 'image',
    model: spec.id,
    providerOnly: quote.providerOnly,
    mimeType,
    bytes: bytes.byteLength,
    actualCostMicroUsd: costMicroUsd ?? null,
    ceilingMicroUsd: quote.ceilingMicroUsd,
  };
}

async function smokeVideoModel(
  spec: ExternalVideoModelSpec,
  origin: URL,
  apiKey: string,
): Promise<Record<string, unknown>> {
  const durationSeconds = spec.durationsSeconds[0]!;
  const resolution = spec.resolutions[0]!;
  const quote = quoteExternalMedia({
    kind: 'video',
    model: spec.id,
    aspectRatio: spec.defaultAspectRatio,
    resolution,
    durationSeconds,
    generateAudio: spec.defaultGenerateAudio,
  });
  const purchaseId = `mp_${randomBytes(16).toString('hex')}`;
  const body: Record<string, unknown> = {
    model: spec.id,
    prompt: 'Gentle ocean waves rolling onto a quiet sandy beach at sunrise, steady camera.',
    aspect_ratio: quote.aspectRatio,
    resolution: quote.resolution,
    duration: quote.durationSeconds,
    ...(spec.audioToggleSupported ? { generate_audio: quote.generateAudio } : {}),
    ...(spec.pinnedQuality ? { quality: spec.pinnedQuality } : {}),
    provider: {
      only: quote.providerOnly,
      data_collection: quote.dataCollection,
      // Explicitly omit zdr: true — OpenRouter rejects video under enforced ZDR.
    },
  };
  const submitRes = await fetch(`${origin.origin}/api/v1/videos`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': purchaseId,
    },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(45_000),
  });
  if (!submitRes.ok) {
    const errText = await submitRes.text().catch(() => '');
    throw new Error(`Video submit failed for ${spec.id}: HTTP ${submitRes.status} ${errText.slice(0, 400)}`);
  }
  const submitJson = (await submitRes.json()) as {
    id?: string;
    polling_url?: string;
    status?: string;
  };
  const providerJobId = submitJson.id;
  if (typeof providerJobId !== 'string' || !providerJobId.trim()) {
    throw new Error(`Video submit for ${spec.id} omitted provider job id.`);
  }
  const pollUrl = assertExactOriginUrl(
    submitJson.polling_url || `/api/v1/videos/${encodeURIComponent(providerJobId)}`,
    origin,
    providerJobId,
    'polling_url',
  );

  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let completedPayload:
    | {
        status?: string;
        unsigned_urls?: string[];
        expires_at?: number;
        usage?: { cost?: number };
      }
    | undefined;

  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const pollRes = await fetch(pollUrl.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    if (pollRes.status === 429) {
      const retrySec = Number.parseInt(pollRes.headers.get('retry-after') || '15', 10);
      await sleep(Math.max(5, Math.min(60, Number.isFinite(retrySec) ? retrySec : 15)) * 1000);
      continue;
    }
    if (!pollRes.ok) {
      const errText = await pollRes.text().catch(() => '');
      throw new Error(`Video poll failed for ${spec.id}: HTTP ${pollRes.status} ${errText.slice(0, 400)}`);
    }
    const payload = (await pollRes.json()) as {
      status?: string;
      unsigned_urls?: string[];
      expires_at?: number;
      usage?: { cost?: number };
    };
    if (payload.status === 'completed') {
      completedPayload = payload;
      break;
    }
    if (payload.status === 'failed' || payload.status === 'cancelled' || payload.status === 'expired') {
      throw new Error(`Video generation ended with status "${payload.status}" for ${spec.id}.`);
    }
  }

  if (!completedPayload) {
    throw new Error(`Video generation timed out after ${POLL_TIMEOUT_MS / 1000}s for ${spec.id}.`);
  }
  const rawContentUrl = completedPayload.unsigned_urls?.[0];
  if (typeof rawContentUrl !== 'string' || !rawContentUrl.length) {
    throw new Error(`Completed video for ${spec.id} omitted unsigned_urls[0].`);
  }
  const contentUrl = assertExactOriginUrl(rawContentUrl, origin, providerJobId, 'unsigned_urls[0]');
  const costMicroUsd = parseCostMicroUsd(completedPayload.usage);
  if (costMicroUsd !== undefined && costMicroUsd > quote.ceilingMicroUsd) {
    throw new Error(
      `Video smoke for ${spec.id} exceeded ceiling: actual ${costMicroUsd} > ceiling ${quote.ceilingMicroUsd} micro-USD.`,
    );
  }

  const dlRes = await fetch(contentUrl.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(90_000),
  });
  if (!dlRes.ok) {
    throw new Error(`Video content download failed for ${spec.id}: HTTP ${dlRes.status}.`);
  }
  const bytes = new Uint8Array(await dlRes.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES) {
    throw new Error(`Video content for ${spec.id} has invalid byte length ${bytes.byteLength}.`);
  }
  const mimeType = sniffVideoMimeType(bytes);
  if (!mimeType) {
    throw new Error(`Video content for ${spec.id} failed sniffVideoMimeType.`);
  }
  return {
    kind: 'video',
    model: spec.id,
    providerOnly: quote.providerOnly,
    providerJobId,
    mimeType,
    bytes: bytes.byteLength,
    actualCostMicroUsd: costMicroUsd ?? null,
    ceilingMicroUsd: quote.ceilingMicroUsd,
    expiresAt: completedPayload.expires_at ?? null,
  };
}

async function main(): Promise<void> {
  if (process.env.BRIAND_RUN_PAID_MEDIA_SMOKE !== '1') {
    console.error(
      'Refusing to run paid OpenRouter media smoke test without BRIAND_RUN_PAID_MEDIA_SMOKE=1 and OPENROUTER_API_KEY.',
    );
    process.exit(1);
  }
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    console.error('OPENROUTER_API_KEY is required when BRIAND_RUN_PAID_MEDIA_SMOKE=1.');
    process.exit(1);
  }
  const args = parseArgs(process.argv.slice(2));
  const origin = resolveOpenRouterOrigin();

  const results: Array<Record<string, unknown>> = [];
  if (!args.kind || args.kind === 'image') {
    for (const spec of EXTERNAL_MEDIA_CATALOG.images) {
      if (args.model && spec.id !== args.model) continue;
      console.log(`Testing image model ${spec.id}...`);
      results.push(await smokeImageModel(spec, origin, apiKey));
    }
  }
  if (!args.kind || args.kind === 'video') {
    for (const spec of EXTERNAL_MEDIA_CATALOG.videos) {
      if (args.model && spec.id !== args.model) continue;
      console.log(`Testing video model ${spec.id}...`);
      results.push(await smokeVideoModel(spec, origin, apiKey));
    }
  }
  if (results.length === 0) {
    throw new Error(`No curated catalog models matched filter ${JSON.stringify(args)}.`);
  }
  console.log('\nPaid external media smoke summary:');
  console.log(JSON.stringify({ catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion, results }, null, 2));
}

void main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
