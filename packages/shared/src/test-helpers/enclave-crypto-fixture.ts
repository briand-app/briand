import {
  computeGcpMrOwner,
  cosignReleaseManifest,
  serializeReleaseManifestPayload,
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type ReleaseManifestRole,
  type SignedReleaseManifest,
  type TdxQuoteCollateralBundle,
  type TdxVerifierBackend,
} from '../confidential-attestation.js';
import { computeReportDataCommitment, encodeBase64Url } from '../confidential-channel.js';
import {
  computeC2spKeyHint,
  encodeSpkiDerToRekorPemBase64,
  REKOR_COOLING_OFF_SECONDS,
  serializeRekorSetPayload,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
} from '../rekor-proof.js';

function p1363ToDer(raw: Uint8Array): Uint8Array {
  const encInt = (b: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i += 1;
    const sl = b.subarray(i);
    const needsZero = (sl[0]! & 0x80) !== 0;
    const out = new Uint8Array(2 + sl.length + (needsZero ? 1 : 0));
    out[0] = 0x02;
    out[1] = sl.length + (needsZero ? 1 : 0);
    if (needsZero) {
      out[2] = 0x00;
      out.set(sl, 3);
    } else {
      out.set(sl, 2);
    }
    return out;
  };
  const r = encInt(raw.subarray(0, 32));
  const s = encInt(raw.subarray(32, 64));
  const out = new Uint8Array(2 + r.length + s.length);
  out[0] = 0x30;
  out[1] = r.length + s.length;
  out.set(r, 2);
  out.set(s, 2 + r.length);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i += 1) hex += bytes[i]!.toString(16).padStart(2, '0');
  return hex;
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

const textEncoder = new TextEncoder();

export const TEST_DUMMY_COLLATERAL: TdxQuoteCollateralBundle = {
  pckCrlIssuerChain: '',
  rootCaCrl: '',
  pckCrl: '',
  tcbInfoIssuerChain: '',
  tcbInfo: '{}',
  tcbInfoSignature: '',
  qeIdentityIssuerChain: '',
  qeIdentity: '{}',
  qeIdentitySignature: '',
};

export interface SyntheticRekorAuthority {
  pinnedLog: PinnedRekorLogKey;
  pinnedLoggingKey: PinnedRekorLoggingKey;
  pinnedRekorLogs: PinnedRekorLogKey[];
  pinnedRekorLoggingKeys: PinnedRekorLoggingKey[];
  buildRekorProof(payload: ReleaseManifestPayload, integratedTime: number): Promise<RekorTransparencyProof>;
}

/**
 * Generates an ephemeral synthetic Sigstore Rekor v1 authority (ECDSA P-256 log key + logging key)
 * capable of minting valid offline `hashedrekord` + RFC 6962 + C2SP checkpoint + SET proofs for tests.
 */
export async function createSyntheticRekorAuthority(options?: {
  origin?: string;
  logIndex?: number;
  loggingKeyId?: string;
}): Promise<SyntheticRekorAuthority> {
  const origin = options?.origin ?? 'rekor.sigstore.dev - 123456';
  const globalLogIndex = options?.logIndex ?? 9_000_001;
  const loggingKeyId = options?.loggingKeyId ?? 'rekor-log-p256';
  const c2spKeyName = origin.split(/\s+/)[0]!;

  const rekorPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const rekorSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rekorPair.publicKey));
  const rekorLogId = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', rekorSpki as BufferSource)));
  const pinnedLog: PinnedRekorLogKey = {
    logId: rekorLogId,
    origin,
    publicKeySpkiDerBase64: toBase64(rekorSpki),
    algorithm: 'ES256',
  };

  const loggingPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const loggingSpki = new Uint8Array(await crypto.subtle.exportKey('spki', loggingPair.publicKey));
  const pinnedLoggingKey: PinnedRekorLoggingKey = {
    keyId: loggingKeyId,
    publicKeySpkiDerBase64: toBase64(loggingSpki),
    algorithm: 'ES256',
  };

  const signEcdsaDer = async (privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array> =>
    p1363ToDer(
      new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data as BufferSource)),
    );

  const buildRekorProof = async (
    payload: ReleaseManifestPayload,
    integratedTime: number,
  ): Promise<RekorTransparencyProof> => {
    const manifestBytes = serializeReleaseManifestPayload(payload);
    const manifestHash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', manifestBytes as BufferSource)));
    const entrySigDer = await signEcdsaDer(loggingPair.privateKey, manifestBytes);
    const entryBytes = textEncoder.encode(
      JSON.stringify({
        apiVersion: '0.0.1',
        kind: 'hashedrekord',
        spec: {
          data: { hash: { algorithm: 'sha256', value: manifestHash } },
          signature: {
            content: toBase64(entrySigDer),
            publicKey: { content: encodeSpkiDerToRekorPemBase64(loggingSpki) },
          },
        },
      }),
    );
    const entryBodyBase64 = toBase64(entryBytes);
    const leafHash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', concatBytes(new Uint8Array([0x00]), entryBytes) as BufferSource),
    );
    const noteBody = `${origin}\n1\n${toBase64(leafHash)}`;
    const noteSig = await signEcdsaDer(rekorPair.privateKey, textEncoder.encode(`${noteBody}\n`));
    const keyHint = await computeC2spKeyHint(rekorSpki);
    const checkpoint = `${noteBody}\n\n\u2014 ${c2spKeyName} ${toBase64(concatBytes(keyHint, noteSig))}\n`;
    const setPayload = serializeRekorSetPayload({
      entryBodyBase64,
      integratedTime,
      logId: rekorLogId,
      logIndex: globalLogIndex,
    });
    const setSig = await signEcdsaDer(rekorPair.privateKey, setPayload);
    return {
      entryBodyBase64,
      logId: rekorLogId,
      logIndex: globalLogIndex,
      inclusionLogIndex: 0,
      treeSize: 1,
      rootHash: toHex(leafHash),
      hashes: [],
      checkpoint,
      integratedTime,
      signedEntryTimestamp: toBase64(setSig),
    };
  };

  return {
    pinnedLog,
    pinnedLoggingKey,
    pinnedRekorLogs: [pinnedLog],
    pinnedRekorLoggingKeys: [pinnedLoggingKey],
    buildRekorProof,
  };
}

export interface EnclaveCryptoFixtureOptions {
  nowSec?: number;
  gcpProject?: string;
  gcpZone?: string;
  mrTd?: string;
  rtMr?: string;
  rootHash?: string;
  trustRootsSha256?: string;
  cosignerCount?: number;
}

/**
 * Full cryptographic TDX attestation + 2-of-N Ed25519 cosigning + Rekor transparency proof fixture
 * shared across `@briand/mcp-ingress`, `@briand/key-locker`, and `@briand/web` test suites.
 */
export async function createEnclaveCryptoFixture(options?: EnclaveCryptoFixtureOptions) {
  const nowSec = options?.nowSec ?? 1_767_000_000;
  const gcpProject = options?.gcpProject ?? '1018323314383';
  const gcpZone = options?.gcpZone ?? 'us-central1-a';
  const mrTd = options?.mrTd ?? 'aa'.repeat(48);
  const rtMr = options?.rtMr ?? 'bb'.repeat(48);
  const rootHash = options?.rootHash ?? 'cc'.repeat(32);
  const trustRootsSha256 =
    options?.trustRootsSha256 ?? '1e133afd1a2ece1474f7676566035752a10d597868731ba13c7f4c9bb6406dc6';
  const cosignerCount = Math.max(2, options?.cosignerCount ?? 2);

  const cosigners: Array<{ keyId: string; privateKey: CryptoKey; pinned: PinnedManifestPublicKey }> = [];
  for (let i = 1; i <= cosignerCount; i += 1) {
    const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const pub = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
    const keyId = `cosign-${i}`;
    cosigners.push({
      keyId,
      privateKey: kp.privateKey,
      pinned: { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pub.x } },
    });
  }
  const pinnedManifestKeys = cosigners.map(c => c.pinned);
  const rekor = await createSyntheticRekorAuthority();

  async function buildEvidence(input: {
    role: ReleaseManifestRole;
    sessionId: string;
    instanceId: string;
    pkW: string;
    pkB: string;
    challengeB: string;
    rekorAgeSeconds?: number;
    manifestOverride?: SignedReleaseManifest;
  }): Promise<AttestationEvidenceBundle> {
    const mrOwner = await computeGcpMrOwner({
      projectNumber: gcpProject,
      zone: gcpZone,
      instanceId: input.instanceId,
    });
    let manifest = input.manifestOverride;
    if (!manifest) {
      const payload: ReleaseManifestPayload = {
        schemaVersion: 1,
        releaseId: `2026.12.29-${input.role}`,
        channel: 'private-experimental',
        role: input.role,
        imageBuildTimeSeconds: nowSec - REKOR_COOLING_OFF_SECONDS - 3_600,
        expiresAtSeconds: nowSec + 30 * 86_400,
        measurements: {
          mrTd,
          rtMr0: rtMr,
          rtMr1: rtMr,
          rtMr2: rtMr,
          expectedCmdline: `quiet roothash=${rootHash} briand.role=${input.role}`,
          expectedDmVerityRootHash: rootHash,
          allowedMrOwners: [mrOwner],
          allowedGcpProjects: [gcpProject],
          allowedGcpZones: [gcpZone],
        },
        tdAttributesPolicy: {
          requireDebugOff: true,
          requirePerfmonOff: true,
          requireSeptVeDisable: true,
          rejectMigratable: true,
        },
        trustRootsSha256,
        secureBootMode: 'custom-uefi',
        buildFingerprint: `sha256:${input.role}`,
      };
      const ageSec = input.rekorAgeSeconds ?? REKOR_COOLING_OFF_SECONDS + 120;
      const proof = await rekor.buildRekorProof(payload, nowSec - ageSec);
      manifest = await cosignReleaseManifest(
        payload,
        cosigners.slice(0, 2).map(c => ({ keyId: c.keyId, privateKey: c.privateKey })),
        { transparencyProof: proof },
      );
    }
    const reportData = await computeReportDataCommitment({
      challengeB: input.challengeB,
      pkW: input.pkW,
      pkB: input.pkB,
      sessionId: input.sessionId,
      role: input.role,
    });
    const quoteBytes = concatBytes(reportData, fromHex(mrOwner));
    return {
      schemaVersion: 1,
      quote: encodeBase64Url(quoteBytes),
      ccel: encodeBase64Url(textEncoder.encode('ccel-event-log')),
      collateral: TEST_DUMMY_COLLATERAL,
      guestTimeSeconds: nowSec,
      gcpPzid: { projectNumber: gcpProject, zone: gcpZone, instanceId: input.instanceId },
      pkW: input.pkW,
      sessionId: input.sessionId,
      role: input.role,
      manifest,
      source: 'configfs-tsm',
    };
  }

  const strictBackend: TdxVerifierBackend = {
    verify(req) {
      if (req.quoteBytes.byteLength !== 64 + 48) {
        return { ok: false, code: 'QUOTE_VERIFICATION_FAILED', reason: 'Malformed test quote.' };
      }
      const quoteRd = req.quoteBytes.subarray(0, 64);
      const quoteMrOwner = toHex(req.quoteBytes.subarray(64, 112));
      if (quoteRd.byteLength !== req.expectedReportData.byteLength) {
        return { ok: false, code: 'QUOTE_VERIFICATION_FAILED', reason: 'TDX report_data commitment mismatch.' };
      }
      for (let i = 0; i < 64; i += 1) {
        if (quoteRd[i] !== req.expectedReportData[i]) {
          return { ok: false, code: 'QUOTE_VERIFICATION_FAILED', reason: 'TDX report_data commitment mismatch.' };
        }
      }
      return {
        ok: true,
        tcbStatus: 'UpToDate',
        advisoryIds: [],
        mrTd,
        mrOwner: quoteMrOwner,
        rtMrs: { rtMr0: rtMr, rtMr1: rtMr, rtMr2: rtMr, rtMr3: '00'.repeat(48) },
        quoteVersion: 4,
        ccelVerified: true,
      };
    },
  };

  return {
    cosigners,
    pinnedManifestKeys,
    pinnedRekorLogs: rekor.pinnedRekorLogs,
    pinnedRekorLoggingKeys: rekor.pinnedRekorLoggingKeys,
    buildRekorProof: rekor.buildRekorProof,
    buildEvidence,
    strictBackend,
    trustRootsSha256,
    gcpProject,
    gcpZone,
    mrTd,
    rtMr,
    rootHash,
    nowSec,
  };
}
