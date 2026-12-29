import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  REKOR_COOLING_OFF_SECONDS,
  type PinnedRekorLogKey,
  type PinnedRekorReleaseSigner,
  type RekorTransparencyProof,
  computeC2spKeyHint,
  derEcdsaSigToP1363,
  encodeEd25519XToRekorPemBase64,
  extractEd25519XFromRekorPublicKey,
  serializeRekorSetPayload,
  verifyRekorTransparencyProof,
  verifyRfc6962InclusionProof,
} from './rekor-proof.js';

const BASE_TIME = 1_766_900_000;

function sha256Buf(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Encodes raw IEEE P1363 `r || s` (64 bytes) to minimal ASN.1 DER ECDSA signature. */
function p1363ToDerEcdsa(raw: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    let slice = bytes.subarray(start);
    if ((slice[0]! & 0x80) !== 0) {
      slice = concat(new Uint8Array([0x00]), slice);
    }
    return concat(new Uint8Array([0x02, slice.byteLength]), slice);
  };
  const r = encodeInt(raw.subarray(0, 32));
  const s = encodeInt(raw.subarray(32, 64));
  const body = concat(r, s);
  return concat(new Uint8Array([0x30, body.byteLength]), body);
}

/** Builds an RFC 6962 Merkle tree over `leaves` and computes the exact audit path for `index`. */
function buildRfc6962Proof(leaves: Uint8Array[], index: number): { rootHex: string; hashes: string[] } {
  const hashLeaf = (b: Uint8Array) => sha256Buf(concat(new Uint8Array([0x00]), b));
  const hashNode = (l: Uint8Array, r: Uint8Array) => sha256Buf(concat(new Uint8Array([0x01]), l, r));

  function rootOf(slice: Uint8Array[]): Uint8Array {
    if (slice.length === 1) return hashLeaf(slice[0]!);
    let k = 1;
    while (k * 2 < slice.length) k *= 2;
    return hashNode(rootOf(slice.slice(0, k)), rootOf(slice.slice(k)));
  }

  function pathFor(m: number, slice: Uint8Array[]): Uint8Array[] {
    if (slice.length <= 1) return [];
    let k = 1;
    while (k * 2 < slice.length) k *= 2;
    if (m < k) {
      return [...pathFor(m, slice.slice(0, k)), rootOf(slice.slice(k))];
    }
    return [...pathFor(m - k, slice.slice(k)), rootOf(slice.slice(0, k))];
  }

  const root = rootOf(leaves);
  const hashes = pathFor(index, leaves).map(h => Buffer.from(h).toString('hex'));
  return { rootHex: Buffer.from(root).toString('hex'), hashes };
}

async function makeEd25519ReleaseSigner(keyId: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
  const pinned: PinnedRekorReleaseSigner = { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x } };
  return { privateKey: pair.privateKey, pinned };
}

async function createFakeRekorLog(algorithm: 'ES256' | 'Ed25519', customOrigin?: string) {
  const pair = (
    algorithm === 'ES256'
      ? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      : await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  ) as CryptoKeyPair;
  const spkiDer = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const logId = Buffer.from(sha256Buf(spkiDer)).toString('hex');
  const origin =
    customOrigin ?? `rekor.test.invalid - ${algorithm === 'ES256' ? '1193050959916656506' : '2293050959916656507'}`;
  const pinned: PinnedRekorLogKey = {
    logId,
    origin,
    publicKeySpkiDerBase64: Buffer.from(spkiDer).toString('base64'),
    algorithm,
  };

  async function signRaw(msg: Uint8Array): Promise<Uint8Array> {
    if (algorithm === 'ES256') {
      const p1363 = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, msg as BufferSource),
      );
      return p1363ToDerEcdsa(p1363);
    }
    return new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, msg as BufferSource));
  }

  async function createProof(input: {
    manifestBytes: Uint8Array;
    integratedTime: number;
    signer: { privateKey: CryptoKey; pinned: PinnedRekorReleaseSigner };
    treeSize?: number;
    inclusionLogIndex?: number;
    globalLogIndex?: number;
    originOverride?: string;
  }): Promise<RekorTransparencyProof> {
    const activeOrigin = input.originOverride ?? origin;
    const treeSize = input.treeSize ?? 7;
    const inclusionLogIndex = input.inclusionLogIndex ?? 4;
    const globalLogIndex = input.globalLogIndex ?? 4_616_970_053;
    const manifestHashHex = Buffer.from(sha256Buf(input.manifestBytes)).toString('hex');
    const entrySig = new Uint8Array(
      await crypto.subtle.sign('Ed25519', input.signer.privateKey, input.manifestBytes as BufferSource),
    );
    const entryBodyObj = {
      apiVersion: '0.0.1',
      kind: 'hashedrekord',
      spec: {
        data: { hash: { algorithm: 'sha256', value: manifestHashHex } },
        signature: {
          content: Buffer.from(entrySig).toString('base64'),
          publicKey: { content: encodeEd25519XToRekorPemBase64(input.signer.pinned.publicKeyJwk.x) },
        },
      },
    };
    const entryBodyBytes = Buffer.from(JSON.stringify(entryBodyObj), 'utf8');
    const entryBodyBase64 = entryBodyBytes.toString('base64');

    const leaves: Uint8Array[] = [];
    for (let i = 0; i < treeSize; i += 1) {
      leaves.push(i === inclusionLogIndex ? entryBodyBytes : Buffer.from(`dummy-leaf-${i}`, 'utf8'));
    }
    const { rootHex, hashes } = buildRfc6962Proof(leaves, inclusionLogIndex);
    const rootB64 = Buffer.from(rootHex, 'hex').toString('base64');
    const noteBody = `${activeOrigin}\n${treeSize}\n${rootB64}`;
    const noteSig = await signRaw(Buffer.from(`${noteBody}\n`, 'utf8'));
    const keyHint = await computeC2spKeyHint(spkiDer, algorithm, activeOrigin);
    const checkpoint = `${noteBody}\n\n\u2014 ${activeOrigin} ${Buffer.from(concat(keyHint, noteSig)).toString('base64')}\n`;

    const setPayload = serializeRekorSetPayload({
      entryBodyBase64,
      integratedTime: input.integratedTime,
      logId,
      logIndex: globalLogIndex,
    });
    const setSig = await signRaw(setPayload);

    return {
      entryBodyBase64,
      logId,
      logIndex: globalLogIndex,
      inclusionLogIndex,
      treeSize,
      rootHash: rootHex,
      hashes,
      checkpoint,
      integratedTime: input.integratedTime,
      signedEntryTimestamp: Buffer.from(setSig).toString('base64'),
    };
  }

  return { pinned, createProof, signRaw, spkiDer, logId };
}

test('verifyRfc6962InclusionProof verifies every leaf position across non-power-of-two trees and rejects tampering', async () => {
  for (const treeSize of [1, 2, 3, 5, 7, 8, 13]) {
    const leaves = Array.from({ length: treeSize }, (_, i) => Buffer.from(`entry-${treeSize}-${i}`, 'utf8'));
    for (let idx = 0; idx < treeSize; idx += 1) {
      const { rootHex, hashes } = buildRfc6962Proof(leaves, idx);
      assert.equal(await verifyRfc6962InclusionProof(leaves[idx]!, idx, treeSize, hashes, rootHex), true);
      assert.equal(
        await verifyRfc6962InclusionProof(Buffer.from('wrong-leaf', 'utf8'), idx, treeSize, hashes, rootHex),
        false,
      );
      if (treeSize > 1) {
        const wrongIdx = (idx + 1) % treeSize;
        assert.equal(await verifyRfc6962InclusionProof(leaves[idx]!, wrongIdx, treeSize, hashes, rootHex), false);
      }
    }
  }
});

test('derEcdsaSigToP1363 rejects malformed or non-minimal DER encodings and round-trips Ed25519 Rekor PEM keys', async () => {
  const validRaw = new Uint8Array(64);
  validRaw[0] = 0x81;
  validRaw[31] = 0x01;
  validRaw[32] = 0x05;
  validRaw[63] = 0x99;
  const der = p1363ToDerEcdsa(validRaw);
  const parsed = derEcdsaSigToP1363(der);
  assert.ok(parsed);
  assert.deepEqual(parsed, validRaw);

  const nonMinimal = Uint8Array.from([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x02]);
  assert.equal(derEcdsaSigToP1363(nonMinimal), null);
  const negative = Uint8Array.from([0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x02]);
  assert.equal(derEcdsaSigToP1363(negative), null);

  const signer = await makeEd25519ReleaseSigner('ed-key-1');
  const pemB64 = encodeEd25519XToRekorPemBase64(signer.pinned.publicKeyJwk.x);
  assert.equal(extractEd25519XFromRekorPublicKey(pemB64), signer.pinned.publicKeyJwk.x);
});

test('verifyRekorTransparencyProof handles sharded global vs inclusionLogIndex, multi-shard same logId, pinned signers, and 48h cooling-off', async () => {
  const manifestBytes = Buffer.from('briand-release-manifest-v1\0{"releaseId":"2026.12.29"}', 'utf8');
  const releaseSigner = await makeEd25519ReleaseSigner('release-key-1');
  const throwawaySigner = await makeEd25519ReleaseSigner('attacker-throwaway');

  for (const alg of ['ES256', 'Ed25519'] as const) {
    const log = await createFakeRekorLog(alg, 'rekor.sigstore.dev - 1193050959916656506');
    const shard2Origin = 'rekor.sigstore.dev - 2605736670972794746';
    const pinnedShards: PinnedRekorLogKey[] = [
      log.pinned,
      { ...log.pinned, origin: shard2Origin }, // Same logId, different shard origin!
    ];
    const integratedTime = BASE_TIME - REKOR_COOLING_OFF_SECONDS;

    // Realistic sharded entry: global logIndex (4,616,970,053) >> shard treeSize (7), inclusionLogIndex = 4, on shard #2!
    const proof = await log.createProof({
      manifestBytes,
      integratedTime,
      signer: releaseSigner,
      treeSize: 7,
      inclusionLogIndex: 4,
      globalLogIndex: 4_616_970_053,
      originOverride: shard2Origin,
    });

    // Exactly 48h old on shard #2 passes and identifies pinned signer!
    const ok = await verifyRekorTransparencyProof({
      manifestBytes,
      proof,
      pinnedLogs: pinnedShards,
      pinnedSigners: [releaseSigner.pinned],
      referenceTimeSeconds: BASE_TIME,
      enforceCoolingOff: true,
    });
    assert.equal(ok.ok, true, `${alg} sharded proof on shard 2 must pass`);
    if (ok.ok) {
      assert.equal(ok.origin, shard2Origin);
      assert.equal(ok.logIndex, 4_616_970_053);
      assert.equal(ok.inclusionLogIndex, 4);
      assert.equal(ok.signerKeyId, 'release-key-1');
    }

    // Rekor entry signed by an unpinned throwaway key fails closed!
    const hiddenProof = await log.createProof({
      manifestBytes,
      integratedTime,
      signer: throwawaySigner,
      treeSize: 7,
      inclusionLogIndex: 4,
      globalLogIndex: 4_616_970_054,
      originOverride: shard2Origin,
    });
    const hiddenRes = await verifyRekorTransparencyProof({
      manifestBytes,
      proof: hiddenProof,
      pinnedLogs: pinnedShards,
      pinnedSigners: [releaseSigner.pinned],
      referenceTimeSeconds: BASE_TIME,
      enforceCoolingOff: true,
    });
    assert.equal(hiddenRes.ok, false);
    if (!hiddenRes.ok) assert.equal(hiddenRes.code, 'TRANSPARENCY_PROOF_INVALID');

    // Swapping global logIndex into SET fails SET verification
    const wrongGlobalIdx = await verifyRekorTransparencyProof({
      manifestBytes,
      proof: { ...proof, logIndex: proof.inclusionLogIndex },
      pinnedLogs: pinnedShards,
      pinnedSigners: [releaseSigner.pinned],
      referenceTimeSeconds: BASE_TIME,
      enforceCoolingOff: true,
    });
    assert.equal(wrongGlobalIdx.ok, false);
    if (!wrongGlobalIdx.ok) assert.equal(wrongGlobalIdx.code, 'TRANSPARENCY_PROOF_INVALID');

    // 47h 59m 59s old fails closed with COOLING_OFF_PERIOD_NOT_ELAPSED
    const tooYoung = await verifyRekorTransparencyProof({
      manifestBytes,
      proof,
      pinnedLogs: pinnedShards,
      pinnedSigners: [releaseSigner.pinned],
      referenceTimeSeconds: BASE_TIME - 1,
      enforceCoolingOff: true,
    });
    assert.equal(tooYoung.ok, false);
    if (!tooYoung.ok) assert.equal(tooYoung.code, 'COOLING_OFF_PERIOD_NOT_ELAPSED');

    // Backdating integratedTime without valid SET fails with TRANSPARENCY_PROOF_INVALID
    const backdated = await verifyRekorTransparencyProof({
      manifestBytes,
      proof: { ...proof, integratedTime: integratedTime - 3600 },
      pinnedLogs: pinnedShards,
      pinnedSigners: [releaseSigner.pinned],
      referenceTimeSeconds: BASE_TIME,
      enforceCoolingOff: true,
    });
    assert.equal(backdated.ok, false);
    if (!backdated.ok) assert.equal(backdated.code, 'TRANSPARENCY_PROOF_INVALID');

    // Missing proof fails with TRANSPARENCY_PROOF_MISSING
    const missing = await verifyRekorTransparencyProof({
      manifestBytes,
      proof: undefined,
      pinnedLogs: pinnedShards,
      pinnedSigners: [releaseSigner.pinned],
      referenceTimeSeconds: BASE_TIME,
      enforceCoolingOff: true,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, 'TRANSPARENCY_PROOF_MISSING');
  }
});
