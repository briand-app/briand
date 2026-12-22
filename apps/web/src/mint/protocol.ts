import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { fromBase64Url, toBase64Url } from '@briand/shared/capability-contract';
import {
  decomposeCredits,
  formatKeyId,
  parseKeyId,
  resolveUnitCredits,
  selectExactTokenSubset,
  tokenCreditValue,
} from './planning';
import { normalizeBaseUrl } from './storage';
import {
  CONFIG_CACHE_TTL_MS,
  DEFAULT_MINT_URL,
  MAX_EXCHANGE_INPUTS,
  RAW_TOKEN_BYTES,
  RSA_MODULUS_BYTES,
  type BlindIssuerJwk,
  type BlindToken,
  type InvitePreview,
  type MintConfigDocument,
} from './types';

interface PreparedSlot {
  kid: string;
  preparedMsg: Uint8Array;
  inv: Uint8Array;
  blindedMsgB64u: string;
  publicKey: CryptoKey;
}

const cachedConfigs = new Map<string, { config: MintConfigDocument; fetchedAt: number }>();

async function readErrorDetail(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as { detail?: string; message?: string; error?: string; code?: string };
    return parsed.detail || parsed.message || parsed.error || parsed.code || text || `HTTP ${res.status}`;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}

export function clearMintConfigCache(): void {
  cachedConfigs.clear();
}

export async function fetchMintConfig(
  mintUrl: string = DEFAULT_MINT_URL,
  fetchFn: typeof fetch = fetch,
  forceRefresh = false,
): Promise<MintConfigDocument> {
  const base = normalizeBaseUrl(mintUrl);
  const now = Date.now();
  const cached = cachedConfigs.get(base);
  if (!forceRefresh && cached && now - cached.fetchedAt < CONFIG_CACHE_TTL_MS) {
    return cached.config;
  }
  const res = await fetchFn(`${base}/.well-known/mint-config.json`);
  if (!res.ok) {
    throw new Error(`Could not load credit configuration (${res.status}): ${await readErrorDetail(res)}`);
  }
  const config = (await res.json()) as MintConfigDocument;
  cachedConfigs.set(base, { config, fetchedAt: now });
  return config;
}

export async function previewMintInvite(
  inviteCode: string,
  options: { mintUrl?: string; fetchFn?: typeof fetch } = {},
): Promise<InvitePreview> {
  const code = inviteCode.trim();
  if (!code) {
    throw new Error('Enter an invite code first.');
  }
  const base = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(`${base}/v1/invites/info`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: code }),
  });
  if (!res.ok) {
    throw new Error(`Could not check invite (${res.status}): ${await readErrorDetail(res)}`);
  }
  return (await res.json()) as InvitePreview;
}

function findActiveKey(config: MintConfigDocument, aud: string, unit: string, epoch: string): BlindIssuerJwk {
  const kid = formatKeyId(aud, unit, epoch);
  const jwk = config.keys.find(entry => entry.kid === kid && entry.active);
  if (!jwk) {
    throw new Error(`Credit issuer has no active signing key for ${kid}.`);
  }
  return jwk;
}

async function importPublicKey(jwk: BlindIssuerJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg, ext: true },
    { name: 'RSA-PSS', hash: 'SHA-384' },
    true,
    ['verify'],
  );
}

async function prepareOutputs(
  specs: ReadonlyArray<{ aud: string; unit: string }>,
  config: MintConfigDocument,
): Promise<PreparedSlot[]> {
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const keyCache = new Map<string, CryptoKey>();
  const slots: PreparedSlot[] = [];

  for (const spec of specs) {
    const kid = formatKeyId(spec.aud, spec.unit, config.currentEpoch);
    let publicKey = keyCache.get(kid);
    if (!publicKey) {
      const jwk = findActiveKey(config, spec.aud, spec.unit, config.currentEpoch);
      publicKey = await importPublicKey(jwk);
      keyCache.set(kid, publicKey);
    }
    const raw = crypto.getRandomValues(new Uint8Array(RAW_TOKEN_BYTES));
    const preparedMsg = suite.prepare(raw);
    const { blindedMsg, inv } = await suite.blind(publicKey, preparedMsg);
    slots.push({
      kid,
      preparedMsg,
      inv,
      blindedMsgB64u: toBase64Url(blindedMsg),
      publicKey,
    });
  }
  return slots;
}

async function finalizeSlots(
  slots: readonly PreparedSlot[],
  signatures: ReadonlyArray<{ kid: string; blindSig: string }>,
): Promise<BlindToken[]> {
  if (!Array.isArray(signatures) || signatures.length !== slots.length) {
    throw new Error(`Expected ${slots.length} blind signature(s), received ${signatures?.length ?? 0}.`);
  }
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const tokens: BlindToken[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const sigItem = signatures[i]!;
    if (sigItem.kid !== slot.kid) {
      throw new Error(`Signature key mismatch at slot ${i}: expected ${slot.kid}, got ${sigItem.kid}.`);
    }
    const blindSig = fromBase64Url(sigItem.blindSig);
    if (blindSig.byteLength !== RSA_MODULUS_BYTES) {
      throw new Error(`Invalid blind signature length (${blindSig.byteLength} bytes).`);
    }
    const sig = await suite.finalize(slot.publicKey, slot.preparedMsg, blindSig, slot.inv);
    tokens.push({
      kid: slot.kid,
      msg: toBase64Url(slot.preparedMsg),
      sig: toBase64Url(sig),
    });
  }
  return tokens;
}

export async function claimMintInvite(params: {
  inviteCode: string;
  credits?: number;
  mintUrl?: string;
  config?: MintConfigDocument;
  fetchFn?: typeof fetch;
}): Promise<{ tokens: BlindToken[]; credits: number }> {
  const code = params.inviteCode.trim();
  if (!code) throw new Error('Enter an invite code first.');
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = params.fetchFn ?? fetch;
  const config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn));

  let credits = params.credits;
  if (credits === undefined) {
    const preview = await previewMintInvite(code, { mintUrl, fetchFn });
    if (!preview.valid || preview.remainingUses <= 0) {
      throw new Error('This invite code is invalid, already used, or expired.');
    }
    credits = preview.credits;
  }

  const denominations = decomposeCredits(credits, config.mintDenominations);
  const slots = await prepareOutputs(
    denominations.map(denom => ({ aud: 'mint', unit: denom.unit })),
    config,
  );

  const res = await fetchFn(`${mintUrl}/v1/invites/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      inviteCode: code,
      outputs: slots.map(slot => ({ kid: slot.kid, blindedMsg: slot.blindedMsgB64u })),
    }),
  });
  if (!res.ok) {
    throw new Error(`Could not claim invite (${res.status}): ${await readErrorDetail(res)}`);
  }

  const body = (await res.json()) as { signatures: Array<{ kid: string; blindSig: string }> };
  const tokens = await finalizeSlots(slots, body.signatures);
  return { tokens, credits };
}

export async function exchangeMintTokens(params: {
  inputs: readonly BlindToken[];
  targetOutputs: ReadonlyArray<{ aud: string; unit: string; count?: number }>;
  mintUrl?: string;
  config?: MintConfigDocument;
  fetchFn?: typeof fetch;
}): Promise<{ tokens: BlindToken[]; change: BlindToken[] }> {
  if (params.inputs.length === 0) {
    throw new Error('At least one Mint token is required for exchange.');
  }
  if (params.inputs.length > MAX_EXCHANGE_INPUTS) {
    throw new Error(`Cannot exchange more than ${MAX_EXCHANGE_INPUTS} tokens at once.`);
  }
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = params.fetchFn ?? fetch;
  const config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn));

  let inputCredits = 0;
  for (const input of params.inputs) {
    const parsed = parseKeyId(input.kid);
    if (!parsed || parsed.aud !== 'mint') {
      throw new Error(`Expected a Mint token, got ${input.kid}.`);
    }
    inputCredits += resolveUnitCredits(config, 'mint', parsed.unit);
  }

  const targetSpecs: Array<{ aud: string; unit: string }> = [];
  let targetCredits = 0;
  for (const target of params.targetOutputs) {
    const count = target.count ?? 1;
    if (!Number.isInteger(count) || count <= 0) continue;
    targetCredits += resolveUnitCredits(config, target.aud, target.unit) * count;
    for (let i = 0; i < count; i++) {
      targetSpecs.push({ aud: target.aud, unit: target.unit });
    }
  }

  const changeCredits = inputCredits - targetCredits;
  if (changeCredits < 0) {
    throw new Error(`Not enough credits (${inputCredits}) for selected pack (${targetCredits}).`);
  }

  const changeSpecs = decomposeCredits(changeCredits, config.mintDenominations).map(denom => ({
    aud: 'mint',
    unit: denom.unit,
  }));

  const targetSlots = await prepareOutputs(targetSpecs, config);
  const changeSlots = await prepareOutputs(changeSpecs, config);
  const allSlots = [...targetSlots, ...changeSlots];

  if (allSlots.length === 0) {
    throw new Error('Exchange must request at least one output token.');
  }

  const res = await fetchFn(`${mintUrl}/v1/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      inputs: params.inputs,
      outputs: allSlots.map(slot => ({ kid: slot.kid, blindedMsg: slot.blindedMsgB64u })),
    }),
  });
  if (!res.ok) {
    throw new Error(`Credit exchange failed (${res.status}): ${await readErrorDetail(res)}`);
  }

  const body = (await res.json()) as { signatures: Array<{ kid: string; blindSig: string }> };
  const allTokens = await finalizeSlots(allSlots, body.signatures);
  return {
    tokens: allTokens.slice(0, targetSlots.length),
    change: allTokens.slice(targetSlots.length),
  };
}

export async function splitMintTokensForAmount(params: {
  tokens: readonly BlindToken[];
  targetCredits: number;
  config: MintConfigDocument;
  mintUrl: string;
  fetchFn?: typeof fetch;
}): Promise<{ selected: BlindToken[]; remaining: BlindToken[] }> {
  const { tokens, targetCredits, config, mintUrl, fetchFn } = params;
  if (targetCredits <= 0) {
    return { selected: [], remaining: [...tokens] };
  }
  const exact = selectExactTokenSubset(tokens, targetCredits, config);
  if (exact) {
    return exact;
  }

  // No exact subset exists: exchange a minimal covering set (<= MAX_EXCHANGE_INPUTS)
  // into exact aud=mint tokens summing to targetCredits plus Mint change.
  const ranked = tokens
    .map((token, idx) => ({ token, idx, credits: tokenCreditValue(token, config) }))
    .filter(item => item.credits > 0)
    .sort((a, b) => b.credits - a.credits);

  const pickedIndices = new Set<number>();
  let sum = 0;
  for (const item of ranked) {
    if (sum >= targetCredits) break;
    if (pickedIndices.size >= MAX_EXCHANGE_INPUTS) {
      throw new Error(`Needs smaller or fewer Mint notes to peel ${targetCredits} storage credits.`);
    }
    pickedIndices.add(item.idx);
    sum += item.credits;
  }
  if (sum < targetCredits) {
    throw new Error(`Invite credits (${sum}) are below the ${targetCredits} needed.`);
  }

  const inputs = tokens.filter((_, idx) => pickedIndices.has(idx));
  const rest = tokens.filter((_, idx) => !pickedIndices.has(idx));
  const denoms = decomposeCredits(targetCredits, config.mintDenominations);
  const exchanged = await exchangeMintTokens({
    inputs,
    targetOutputs: denoms.map(d => ({ aud: 'mint', unit: d.unit })),
    mintUrl,
    config,
    fetchFn,
  });
  return {
    selected: exchanged.tokens,
    remaining: [...rest, ...exchanged.change],
  };
}
