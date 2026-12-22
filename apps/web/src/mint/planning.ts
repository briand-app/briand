import {
  KID_REGEX,
  MAX_EXCHANGE_INPUTS,
  STARTER_STORAGE_BLOCKS_MAX,
  type BlindToken,
  type BriandAllocationMode,
  type BriandAllocationPlan,
  type BriandAllocationTarget,
  type BriandUnit,
  type MintConfigDocument,
  type MintDenomination,
  type StarterPackPlan,
} from './types';

export function parseKeyId(kid: string): { kid: string; aud: string; unit: string; epoch: string } | null {
  if (typeof kid !== 'string') return null;
  const match = KID_REGEX.exec(kid);
  if (!match) return null;
  return { kid, aud: match[1]!, unit: match[2]!, epoch: match[3]! };
}

export function formatKeyId(aud: string, unit: string, epoch: string): string {
  const kid = `${aud}:${unit}:${epoch}`;
  if (!KID_REGEX.test(kid)) {
    throw new Error(`Invalid mint key ID components: ${kid}`);
  }
  return kid;
}

export function decomposeCredits(totalCredits: number, denominations: readonly MintDenomination[]): MintDenomination[] {
  if (!Number.isInteger(totalCredits) || totalCredits < 0) {
    throw new Error(`Credit total must be a non-negative integer, received ${totalCredits}.`);
  }
  if (totalCredits === 0) return [];
  const sorted = [...denominations]
    .filter(d => Number.isInteger(d.credits) && d.credits > 0)
    .sort((a, b) => b.credits - a.credits);
  if (sorted.length === 0) {
    throw new Error('Mint configuration has no valid denominations.');
  }
  const result: MintDenomination[] = [];
  let remaining = totalCredits;
  for (const denom of sorted) {
    while (remaining >= denom.credits) {
      result.push(denom);
      remaining -= denom.credits;
    }
  }
  if (remaining !== 0) {
    throw new Error(`Cannot split ${totalCredits} credits across Mint denominations.`);
  }
  return result;
}

export function resolveUnitCredits(config: MintConfigDocument, aud: string, unit: string): number {
  if (aud === 'mint') {
    const denom = config.mintDenominations.find(d => d.unit === unit);
    if (!denom) throw new Error(`Unknown Mint denomination unit: ${unit}.`);
    return denom.credits;
  }
  const tariff = config.tariffs.find(t => t.aud === aud && t.unit === unit);
  if (!tariff) throw new Error(`Unknown service tariff: ${aud}:${unit}.`);
  return tariff.credits;
}

function tariffCreditsOrDefault(config: MintConfigDocument | undefined, unit: BriandUnit, fallback: number): number {
  const entry = config?.tariffs.find(t => t.aud === 'briand' && t.unit === unit);
  return entry && Number.isInteger(entry.credits) && entry.credits > 0 ? entry.credits : fallback;
}

export function planBriandAllocation(
  totalCredits: number,
  mode: BriandAllocationMode,
  config?: MintConfigDocument,
): BriandAllocationPlan {
  const vmCredits = tariffCreditsOrDefault(config, 'vm-seat-30d', 4);
  const llm5Credits = tariffCreditsOrDefault(config, 'llm-usd5', 20);
  const llm1Credits = tariffCreditsOrDefault(config, 'llm-usd1', 4);

  let remaining = Math.max(0, Math.floor(totalCredits));
  const targets: BriandAllocationTarget[] = [];
  let vmDaysAdded = 0;
  let llmUsdAdded = 0;
  let creditsUsed = 0;

  if ((mode === 'starter' || mode === 'extend_vm') && remaining >= vmCredits) {
    targets.push({ aud: 'briand', unit: 'vm-seat-30d', count: 1, creditsPerUnit: vmCredits });
    remaining -= vmCredits;
    creditsUsed += vmCredits;
    vmDaysAdded = 30;
  }

  const usd5Count = Math.floor(remaining / llm5Credits);
  if (usd5Count > 0) {
    targets.push({ aud: 'briand', unit: 'llm-usd5', count: usd5Count, creditsPerUnit: llm5Credits });
    remaining -= usd5Count * llm5Credits;
    creditsUsed += usd5Count * llm5Credits;
    llmUsdAdded += usd5Count * 5;
  }

  const usd1Count = Math.floor(remaining / llm1Credits);
  if (usd1Count > 0) {
    targets.push({ aud: 'briand', unit: 'llm-usd1', count: usd1Count, creditsPerUnit: llm1Credits });
    remaining -= usd1Count * llm1Credits;
    creditsUsed += usd1Count * llm1Credits;
    llmUsdAdded += usd1Count * 1;
  }

  return {
    mode,
    targets,
    vmDaysAdded,
    llmUsdAdded,
    creditsUsed,
    changeCredits: remaining,
  };
}

export function planStarterPack(totalCredits: number, blindNodes = 2, config?: MintConfigDocument): StarterPackPlan {
  const normalizedCredits = Math.max(0, Math.floor(totalCredits));
  const nodes = Number.isInteger(blindNodes) && blindNodes > 0 ? blindNodes : 0;
  const vmCredits = tariffCreditsOrDefault(config, 'vm-seat-30d', 4);
  const llm5Credits = tariffCreditsOrDefault(config, 'llm-usd5', 20);

  let storageBlocksPerNode = 0;
  if (nodes > 0 && normalizedCredits >= nodes) {
    if (normalizedCredits >= nodes * STARTER_STORAGE_BLOCKS_MAX + vmCredits + 4 * llm5Credits) {
      storageBlocksPerNode = STARTER_STORAGE_BLOCKS_MAX;
    } else if (normalizedCredits >= nodes + vmCredits) {
      storageBlocksPerNode = Math.min(
        STARTER_STORAGE_BLOCKS_MAX,
        Math.max(1, Math.floor((normalizedCredits - vmCredits) / (nodes * 4))),
      );
    } else {
      storageBlocksPerNode = Math.min(STARTER_STORAGE_BLOCKS_MAX, Math.floor(normalizedCredits / nodes));
    }
  }

  const storageCredits = storageBlocksPerNode * nodes;
  const storageMbPerNode = storageBlocksPerNode * 50;
  const briandCredits = Math.max(0, normalizedCredits - storageCredits);
  const briand = planBriandAllocation(briandCredits, 'starter', config);

  return {
    storageBlocksPerNode,
    storageCredits,
    storageMbPerNode,
    blindNodes: nodes,
    briand,
  };
}

export function countMintTokenCredits(tokens: readonly BlindToken[], config?: MintConfigDocument): number {
  const denomCredits = new Map<string, number>();
  for (const d of config?.mintDenominations ?? [
    { unit: 'c1', credits: 1 },
    { unit: 'c4', credits: 4 },
    { unit: 'c16', credits: 16 },
  ]) {
    denomCredits.set(d.unit, d.credits);
  }
  let total = 0;
  for (const token of tokens) {
    const parsed = parseKeyId(token.kid);
    if (!parsed || parsed.aud !== 'mint') continue;
    total += denomCredits.get(parsed.unit) ?? 0;
  }
  return total;
}

export function tokenCreditValue(token: BlindToken, config: MintConfigDocument): number {
  const parsed = parseKeyId(token.kid);
  if (!parsed || parsed.aud !== 'mint') return 0;
  return config.mintDenominations.find(d => d.unit === parsed.unit)?.credits ?? 0;
}

export function selectBatchTokens(
  allTokens: readonly BlindToken[],
  config: MintConfigDocument,
): { selected: BlindToken[]; rest: BlindToken[]; credits: number } {
  if (allTokens.length <= MAX_EXCHANGE_INPUTS) {
    return {
      selected: [...allTokens],
      rest: [],
      credits: countMintTokenCredits(allTokens, config),
    };
  }
  const indexed = allTokens.map((token, idx) => ({ token, idx, credits: tokenCreditValue(token, config) }));
  indexed.sort((a, b) => b.credits - a.credits);
  const picked = indexed.slice(0, MAX_EXCHANGE_INPUTS);
  const pickedIndices = new Set(picked.map(p => p.idx));
  const selected = picked.map(p => p.token);
  const rest = allTokens.filter((_, idx) => !pickedIndices.has(idx));
  return {
    selected,
    rest,
    credits: picked.reduce((sum, p) => sum + p.credits, 0),
  };
}

export function selectExactTokenSubset(
  tokens: readonly BlindToken[],
  targetCredits: number,
  config: MintConfigDocument,
): { selected: BlindToken[]; remaining: BlindToken[] } | null {
  if (targetCredits === 0) {
    return { selected: [], remaining: [...tokens] };
  }
  const sums: Array<number[] | null> = new Array(targetCredits + 1).fill(null);
  sums[0] = [];
  for (let i = 0; i < tokens.length; i++) {
    const value = tokenCreditValue(tokens[i]!, config);
    if (value <= 0 || value > targetCredits) continue;
    for (let s = targetCredits; s >= value; s--) {
      const prev = sums[s - value];
      if (prev !== null && sums[s] === null) {
        sums[s] = [...prev, i];
      }
    }
    if (sums[targetCredits] !== null) break;
  }
  const pickedIndices = sums[targetCredits];
  if (!pickedIndices) return null;
  const chosenSet = new Set(pickedIndices);
  return {
    selected: tokens.filter((_, idx) => chosenSet.has(idx)),
    remaining: tokens.filter((_, idx) => !chosenSet.has(idx)),
  };
}

function fnv1a64Hex(input: string, seed: bigint): string {
  let hash = seed;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Deterministic opaque local identifier for a pending Briand token batch.
 * Distinguishes even same-size batches without exposing raw blind tokens.
 */
export function computePendingBriandBatchId(tokens: readonly BlindToken[]): string {
  if (tokens.length === 0) return '';
  const canonical = tokens
    .map(t => `${t.kid}\u0000${t.msg}\u0000${t.sig}`)
    .sort()
    .join('\u0001');
  const h1 = fnv1a64Hex(canonical, 0xcbf29ce484222325n);
  const h2 = fnv1a64Hex(`${tokens.length}:${canonical}`, 0x84222325cbf29ce4n);
  return `batch:v1:${tokens.length}:${h1}${h2}`;
}
