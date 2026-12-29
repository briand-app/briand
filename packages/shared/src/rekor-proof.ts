/**
 * Zero-dependency offline Sigstore Rekor v1 (`hashedrekord` v0.0.1) transparency-log verifier.
 *
 * Verifies four cryptographic invariants before a release manifest may be trusted by Key Locker:
 *   1. Entry payload binding: `entryBodyBase64` decodes to a `hashedrekord` v0.0.1 entry whose
 *      SHA-256 matches `SHA-256(manifestBytes)`.
 *   2. RFC 6962 Merkle inclusion proof: leaf hash (`0x00 || entryBodyBytes`) hashes through
 *      `hashes[]` at `(logIndex, treeSize)` to `rootHash`.
 *   3. C2SP Signed Note checkpoint: signed by a caller-pinned Rekor log key (`ES256` or `Ed25519`)
 *      with matching origin, key hint, `treeSize`, and `rootHash`.
 *   4. Signed Entry Timestamp (SET): signed by the same pinned Rekor log key over the canonical
 *      Rekor v1 SET payload, authenticating `integratedTime` against backdating.
 *
 * When `enforceCoolingOff` is enabled (the default and mandatory mode for Key Locker), enforces
 * a strict non-bypassable 48-hour (`172_800`s) cooling-off window after `integratedTime`.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Mandatory non-bypassable 48-hour public transparency-log cooling-off window. */
export const REKOR_COOLING_OFF_SECONDS = 48 * 60 * 60;
/** Maximum tolerated forward clock drift on a Rekor integratedTime (5 minutes). */
const REKOR_MAX_FUTURE_SKEW_SECONDS = 300;
const HEX_64_RE = /^[0-9a-f]{64}$/;

export interface PinnedRekorLogKey {
  /** 64-hex SHA-256 of the log public key's SubjectPublicKeyInfo (SPKI) DER bytes (Rekor `logID`). */
  logId: string;
  /** Expected C2SP checkpoint origin line (e.g. `rekor.sigstore.dev - 1193050959916656506`). */
  origin: string;
  /** Base64-encoded SubjectPublicKeyInfo (SPKI) DER public key bytes. */
  publicKeySpkiDerBase64: string;
  /** Signature algorithm of the Rekor log key. */
  algorithm: 'ES256' | 'Ed25519';
  /** Optional C2SP checkpoint signer key name (defaults to `origin`). */
  keyName?: string;
}

/**
 * Offline-verifiable Rekor v1 transparency proof embedded on a `SignedReleaseManifest`.
 * Note: uses `entryBodyBase64` (never `body`) so relay plaintext-key filters do not match it.
 */
export interface RekorTransparencyProof {
  /** Base64-encoded UTF-8 JSON of the Rekor `hashedrekord` v0.0.1 entry body. */
  entryBodyBase64: string;
  /** 64-hex Rekor log ID (`SHA-256(spkiDer)`). */
  logId: string;
  /** Zero-based leaf index in the Rekor Merkle tree. */
  logIndex: number;
  /** Tree size committed by `checkpoint` (`treeSize > logIndex`). */
  treeSize: number;
  /** 64-hex Merkle tree root hash. */
  rootHash: string;
  /** 64-hex RFC 6962 Merkle audit path hashes from leaf to root. */
  hashes: string[];
  /** C2SP signed note checkpoint committing to `(origin, treeSize, rootHash)`. */
  checkpoint: string;
  /** Rekor Unix epoch seconds timestamp authenticated by `signedEntryTimestamp`. */
  integratedTime: number;
  /** Base64-encoded signature over canonical Rekor v1 SET JSON. */
  signedEntryTimestamp: string;
}

export type RekorVerificationFailureCode =
  'TRANSPARENCY_PROOF_MISSING' | 'TRANSPARENCY_PROOF_INVALID' | 'COOLING_OFF_PERIOD_NOT_ELAPSED';

export type RekorVerificationResult =
  | {
      ok: true;
      logId: string;
      logIndex: number;
      treeSize: number;
      integratedTime: number;
      ageSeconds: number;
    }
  | {
      ok: false;
      code: RekorVerificationFailureCode;
      reason: string;
    };

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function decodeBase64Strict(raw: string): Uint8Array | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return null;
  try {
    const bin = atob(trimmed);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Strictly converts an ASN.1 DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`)
 * to raw IEEE P1363 `r || s` bytes required by WebCrypto `crypto.subtle.verify`.
 */
export function derEcdsaSigToP1363(der: Uint8Array, coordBytes = 32): Uint8Array | null {
  if (der.byteLength < 8 || der[0] !== 0x30) return null;
  let offset = 1;
  let seqLen = der[offset++]!;
  if ((seqLen & 0x80) !== 0) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > der.byteLength) return null;
    seqLen = 0;
    for (let i = 0; i < lenBytes; i += 1) seqLen = (seqLen << 8) | der[offset++]!;
  }
  if (offset + seqLen !== der.byteLength) return null;

  const readInt = (): Uint8Array | null => {
    if (offset + 2 > der.byteLength || der[offset++] !== 0x02) return null;
    const len = der[offset++]!;
    if (len === 0 || offset + len > der.byteLength) return null;
    let slice = der.subarray(offset, offset + len);
    offset += len;
    if ((slice[0]! & 0x80) !== 0) return null; // Negative integer forbidden
    if (slice.byteLength > 1 && slice[0] === 0x00 && (slice[1]! & 0x80) === 0) return null; // Non-minimal DER
    if (slice[0] === 0x00) slice = slice.subarray(1);
    if (slice.byteLength === 0 || slice.byteLength > coordBytes) return null;
    const padded = new Uint8Array(coordBytes);
    padded.set(slice, coordBytes - slice.byteLength);
    return padded;
  };

  const r = readInt();
  const s = readInt();
  if (!r || !s || offset !== der.byteLength) return null;
  return concatBytes(r, s);
}

/**
 * Verifies an RFC 6962 §2.1.3 SHA-256 Merkle tree inclusion proof.
 * Leaf hash = `SHA-256(0x00 || leafBytes)`; node hash = `SHA-256(0x01 || left || right)`.
 */
export async function verifyRfc6962InclusionProof(
  leafBytes: Uint8Array,
  logIndex: number,
  treeSize: number,
  hashes: readonly string[],
  expectedRootHex: string,
): Promise<boolean> {
  if (
    !Number.isSafeInteger(logIndex) ||
    !Number.isSafeInteger(treeSize) ||
    logIndex < 0 ||
    treeSize <= 0 ||
    logIndex >= treeSize ||
    !HEX_64_RE.test(expectedRootHex)
  ) {
    return false;
  }
  let fn = logIndex;
  let sn = treeSize - 1;
  let cur = await sha256(concatBytes(new Uint8Array([0x00]), leafBytes));
  let hashIdx = 0;

  while (sn > 0) {
    if (hashIdx >= hashes.length) return false;
    const sibHex = hashes[hashIdx++]!;
    if (!HEX_64_RE.test(sibHex)) return false;
    const sib = fromHex(sibHex);
    if (!sib || sib.byteLength !== 32) return false;

    if ((fn & 1) === 1 || fn === sn) {
      cur = await sha256(concatBytes(new Uint8Array([0x01]), sib, cur));
      while ((fn & 1) === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      cur = await sha256(concatBytes(new Uint8Array([0x01]), cur, sib));
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  if (hashIdx !== hashes.length) return false;
  return constantTimeEqualHex(toHex(cur), expectedRootHex.toLowerCase());
}

/** Computes a C2SP checkpoint 4-byte key hint from SPKI DER bytes. */
export async function computeC2spKeyHint(
  spkiDer: Uint8Array,
  algorithm: 'ES256' | 'Ed25519',
  keyName: string,
): Promise<Uint8Array> {
  if (algorithm === 'ES256') {
    return (await sha256(spkiDer)).subarray(0, 4);
  }
  // Ed25519 SPKI DER is a 12-byte header followed by 32-byte raw public key.
  const rawPub = spkiDer.byteLength === 44 ? spkiDer.subarray(12) : spkiDer;
  return (await sha256(concatBytes(textEncoder.encode(`${keyName}\n`), new Uint8Array([0x01]), rawPub))).subarray(0, 4);
}

async function importRekorVerifyKey(spkiDer: Uint8Array, algorithm: 'ES256' | 'Ed25519'): Promise<CryptoKey> {
  if (algorithm === 'ES256') {
    return crypto.subtle.importKey('spki', spkiDer as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'verify',
    ]);
  }
  return crypto.subtle.importKey('spki', spkiDer as BufferSource, { name: 'Ed25519' }, false, ['verify']);
}

async function verifySignatureWithPinnedKey(
  verifyKey: CryptoKey,
  algorithm: 'ES256' | 'Ed25519',
  signatureBytes: Uint8Array,
  messageBytes: Uint8Array,
): Promise<boolean> {
  if (algorithm === 'ES256') {
    const p1363 = derEcdsaSigToP1363(signatureBytes, 32);
    if (!p1363) return false;
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      p1363 as BufferSource,
      messageBytes as BufferSource,
    );
  }
  if (signatureBytes.byteLength !== 64) return false;
  return crypto.subtle.verify('Ed25519', verifyKey, signatureBytes as BufferSource, messageBytes as BufferSource);
}

/**
 * Verifies a C2SP Signed Note checkpoint commits to `(origin, treeSize, rootHash)`
 * and carries a valid signature from `pinnedLog`.
 */
async function verifyC2spCheckpoint(
  checkpoint: string,
  pinnedLog: PinnedRekorLogKey,
  spkiDer: Uint8Array,
  verifyKey: CryptoKey,
  expectedTreeSize: number,
  expectedRootHex: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (typeof checkpoint !== 'string' || checkpoint.length < 32 || checkpoint.length > 8192) {
    return { ok: false, reason: 'Malformed C2SP checkpoint.' };
  }
  const splitIdx = checkpoint.indexOf('\n\n');
  if (splitIdx <= 0) {
    return { ok: false, reason: 'Checkpoint missing signature separator.' };
  }
  const noteBody = checkpoint.slice(0, splitIdx);
  const sigSection = checkpoint.slice(splitIdx + 2);
  const bodyLines = noteBody.split('\n');
  if (bodyLines.length < 3) {
    return { ok: false, reason: 'Checkpoint body must have at least 3 lines.' };
  }
  const [originLine, sizeLine, rootB64] = bodyLines;
  if (originLine !== pinnedLog.origin) {
    return { ok: false, reason: `Checkpoint origin mismatch: expected "${pinnedLog.origin}".` };
  }
  if (!/^\d+$/.test(sizeLine!) || Number.parseInt(sizeLine!, 10) !== expectedTreeSize) {
    return { ok: false, reason: 'Checkpoint treeSize mismatch.' };
  }
  const rootBytes = decodeBase64Strict(rootB64!);
  if (!rootBytes || rootBytes.byteLength !== 32 || !constantTimeEqualHex(toHex(rootBytes), expectedRootHex)) {
    return { ok: false, reason: 'Checkpoint rootHash mismatch.' };
  }

  const expectedKeyName = pinnedLog.keyName ?? pinnedLog.origin;
  const expectedHint = await computeC2spKeyHint(spkiDer, pinnedLog.algorithm, expectedKeyName);
  const signedNoteBytes = textEncoder.encode(`${noteBody}\n`);

  const sigLines = sigSection.split('\n').filter(line => line.length > 0);
  for (const line of sigLines) {
    // C2SP note signature line: "— <keyName> <base64(4B keyHint || sig)>" (U+2014 em dash).
    if (!line.startsWith('\u2014 ')) continue;
    const rest = line.slice(2);
    const lastSpace = rest.lastIndexOf(' ');
    if (lastSpace <= 0) continue;
    const keyName = rest.slice(0, lastSpace);
    const sigB64 = rest.slice(lastSpace + 1);
    if (keyName !== expectedKeyName) continue;
    const raw = decodeBase64Strict(sigB64);
    if (!raw || raw.byteLength <= 4) continue;
    if (!constantTimeEqualBytes(raw.subarray(0, 4), expectedHint)) continue;
    const sigBytes = raw.subarray(4);
    if (await verifySignatureWithPinnedKey(verifyKey, pinnedLog.algorithm, sigBytes, signedNoteBytes)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'No valid pinned Rekor checkpoint signature found.' };
}

/**
 * Constructs the exact canonical Rekor v1 SET signing payload authenticating `integratedTime`.
 * Keys are strictly sorted lexicographically with zero whitespace.
 */
export function serializeRekorSetPayload(input: {
  entryBodyBase64: string;
  integratedTime: number;
  logId: string;
  logIndex: number;
}): Uint8Array {
  return textEncoder.encode(
    JSON.stringify({
      body: input.entryBodyBase64,
      integratedTime: input.integratedTime,
      logID: input.logId,
      logIndex: input.logIndex,
    }),
  );
}

/**
 * Offline verifier for a Rekor v1 transparency-log proof bound to `manifestBytes`.
 * Enforces the non-bypassable 48-hour (`REKOR_COOLING_OFF_SECONDS`) delay when
 * `enforceCoolingOff` is true (default).
 */
export async function verifyRekorTransparencyProof(input: {
  manifestBytes: Uint8Array;
  proof: RekorTransparencyProof | undefined;
  pinnedLogs: readonly PinnedRekorLogKey[];
  referenceTimeSeconds: number;
  enforceCoolingOff?: boolean;
}): Promise<RekorVerificationResult> {
  const { proof } = input;
  if (!proof || typeof proof !== 'object') {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_MISSING',
      reason: 'Release manifest is missing a Rekor transparency-log proof.',
    };
  }
  if (!Number.isFinite(input.referenceTimeSeconds) || input.referenceTimeSeconds <= 0) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'Invalid reference time.' };
  }
  if (
    typeof proof.entryBodyBase64 !== 'string' ||
    typeof proof.logId !== 'string' ||
    !HEX_64_RE.test(proof.logId.toLowerCase()) ||
    !Number.isSafeInteger(proof.logIndex) ||
    proof.logIndex < 0 ||
    !Number.isSafeInteger(proof.treeSize) ||
    proof.treeSize <= proof.logIndex ||
    typeof proof.rootHash !== 'string' ||
    !HEX_64_RE.test(proof.rootHash.toLowerCase()) ||
    !Array.isArray(proof.hashes) ||
    typeof proof.checkpoint !== 'string' ||
    !Number.isSafeInteger(proof.integratedTime) ||
    proof.integratedTime <= 0 ||
    typeof proof.signedEntryTimestamp !== 'string'
  ) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'Malformed Rekor transparency proof structure.' };
  }

  const normalizedLogId = proof.logId.toLowerCase();
  const normalizedRoot = proof.rootHash.toLowerCase();
  const pinnedLog = input.pinnedLogs.find(entry => entry.logId.toLowerCase() === normalizedLogId);
  if (!pinnedLog) {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_INVALID',
      reason: `Untrusted Rekor logId: ${normalizedLogId}.`,
    };
  }

  const spkiDer = decodeBase64Strict(pinnedLog.publicKeySpkiDerBase64);
  if (!spkiDer) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'Malformed pinned Rekor public key.' };
  }
  const computedLogId = toHex(await sha256(spkiDer));
  if (!constantTimeEqualHex(computedLogId, normalizedLogId)) {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_INVALID',
      reason: 'Pinned Rekor logId does not match SHA-256 of pinned SPKI key.',
    };
  }

  // 1. Bind `entryBodyBase64` (`hashedrekord` v0.0.1) to `SHA-256(manifestBytes)`.
  const entryBodyBytes = decodeBase64Strict(proof.entryBodyBase64);
  if (!entryBodyBytes) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'Malformed entryBodyBase64.' };
  }
  let parsedBody: {
    kind?: unknown;
    apiVersion?: unknown;
    spec?: { data?: { hash?: { algorithm?: unknown; value?: unknown } } };
  };
  try {
    parsedBody = JSON.parse(textDecoder.decode(entryBodyBytes)) as typeof parsedBody;
  } catch {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'entryBodyBase64 is not valid JSON.' };
  }
  if (
    parsedBody?.kind !== 'hashedrekord' ||
    parsedBody?.apiVersion !== '0.0.1' ||
    parsedBody?.spec?.data?.hash?.algorithm !== 'sha256' ||
    typeof parsedBody?.spec?.data?.hash?.value !== 'string' ||
    !HEX_64_RE.test(parsedBody.spec.data.hash.value.toLowerCase())
  ) {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_INVALID',
      reason: 'Rekor entry must be hashedrekord v0.0.1 with sha256 data hash.',
    };
  }
  const expectedManifestHash = toHex(await sha256(input.manifestBytes));
  if (!constantTimeEqualHex(parsedBody.spec.data.hash.value.toLowerCase(), expectedManifestHash)) {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_INVALID',
      reason: 'Rekor hashedrekord digest does not match canonical release manifest payload.',
    };
  }

  // 2. Verify RFC 6962 Merkle tree inclusion proof.
  const merkleOk = await verifyRfc6962InclusionProof(
    entryBodyBytes,
    proof.logIndex,
    proof.treeSize,
    proof.hashes,
    normalizedRoot,
  );
  if (!merkleOk) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'RFC 6962 Merkle inclusion proof failed.' };
  }

  // 3. Import pinned Rekor key and verify C2SP signed checkpoint.
  let verifyKey: CryptoKey;
  try {
    verifyKey = await importRekorVerifyKey(spkiDer, pinnedLog.algorithm);
  } catch {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'Failed to import pinned Rekor public key.' };
  }
  const checkpointRes = await verifyC2spCheckpoint(
    proof.checkpoint,
    pinnedLog,
    spkiDer,
    verifyKey,
    proof.treeSize,
    normalizedRoot,
  );
  if (!checkpointRes.ok) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: checkpointRes.reason };
  }

  // 4. Verify Rekor Signed Entry Timestamp (SET) to cryptographically bind `integratedTime`.
  const setSigBytes = decodeBase64Strict(proof.signedEntryTimestamp);
  if (!setSigBytes) {
    return { ok: false, code: 'TRANSPARENCY_PROOF_INVALID', reason: 'Malformed signedEntryTimestamp.' };
  }
  const setPayload = serializeRekorSetPayload({
    entryBodyBase64: proof.entryBodyBase64,
    integratedTime: proof.integratedTime,
    logId: normalizedLogId,
    logIndex: proof.logIndex,
  });
  const setOk = await verifySignatureWithPinnedKey(verifyKey, pinnedLog.algorithm, setSigBytes, setPayload);
  if (!setOk) {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_INVALID',
      reason: 'Rekor Signed Entry Timestamp (SET) verification failed.',
    };
  }

  // 5. Enforce timestamp sanity & mandatory 48-hour cooling-off delay (zero emergency bypass).
  if (proof.integratedTime > input.referenceTimeSeconds + REKOR_MAX_FUTURE_SKEW_SECONDS) {
    return {
      ok: false,
      code: 'TRANSPARENCY_PROOF_INVALID',
      reason: 'Rekor integratedTime is in the future relative to reference clock.',
    };
  }
  const ageSeconds = input.referenceTimeSeconds - proof.integratedTime;
  if (input.enforceCoolingOff !== false && ageSeconds < REKOR_COOLING_OFF_SECONDS) {
    return {
      ok: false,
      code: 'COOLING_OFF_PERIOD_NOT_ELAPSED',
      reason: `Release manifest transparency proof is only ${Math.max(0, Math.floor(ageSeconds))}s old; mandatory cooling-off period is ${REKOR_COOLING_OFF_SECONDS}s (48h).`,
    };
  }

  return {
    ok: true,
    logId: normalizedLogId,
    logIndex: proof.logIndex,
    treeSize: proof.treeSize,
    integratedTime: proof.integratedTime,
    ageSeconds,
  };
}
