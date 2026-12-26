import { X509Certificate } from 'node:crypto';
import { ConfidentialSecurityError, type TdxQuoteCollateralBundle } from './confidential-contracts.js';

const INTEL_PCS_TCB_URL = 'https://api.trustedservices.intel.com/tdx/certification/v4/tcb';
const INTEL_PCS_QE_IDENTITY_URL = 'https://api.trustedservices.intel.com/tdx/certification/v4/qe/identity';
const INTEL_PCS_PCK_CRL_URL = 'https://api.trustedservices.intel.com/sgx/certification/v4/pckcrl';
const INTEL_ROOT_CA_CRL_FALLBACK_URL = 'https://certificates.trustedservices.intel.com/IntelSGXRootCA.der';

/** DER encoding of OID 1.2.840.113741.1.13.1.4 (Intel SGX/TDX FMSPC). */
const FMSPC_OID_DER = Buffer.from('060a2a864886f84d010d0104', 'hex');

const DEFAULT_CACHE_TTL_MS = 30 * 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_COLLATERAL_BYTES = 128 * 1024;

export interface ParsedTdxQuotePckInfo {
  fmspc: string; // 12 uppercase hex chars (6 bytes)
  ca: 'platform' | 'processor';
  pckCertChainPem: string;
  rootCaCrlUrl: string;
}

/**
 * Extracts the embedded PCK certificate chain (type 5 inside QE Report Certification Data type 6),
 * the 6-byte FMSPC (OID `1.2.840.113741.1.13.1.4`), the PCK CA (`platform` vs `processor`),
 * and the Root CA CRL distribution point URI from a raw Intel TDX Quote v4 (or v5) buffer.
 */
export function parseTdxQuotePckInfo(quoteBytes: Uint8Array): ParsedTdxQuotePckInfo {
  const buf = Buffer.from(quoteBytes.buffer, quoteBytes.byteOffset, quoteBytes.byteLength);
  if (buf.byteLength < 636) {
    throw new ConfidentialSecurityError('TDX quote too short to contain certification data.', 'INVALID_QUOTE', 400);
  }
  const version = buf.readUInt16LE(0);
  const teeType = buf.readUInt32LE(4);
  if (teeType !== 0x81) {
    throw new ConfidentialSecurityError('Quote TEE type is not Intel TDX (0x81).', 'INVALID_QUOTE', 400);
  }

  let sigLenOffset: number;
  if (version === 4) {
    sigLenOffset = 48 + 584;
  } else if (version === 5) {
    const bodySize = buf.readUInt32LE(50);
    sigLenOffset = 48 + 6 + bodySize;
  } else {
    throw new ConfidentialSecurityError(`Unsupported TDX quote version: ${version}.`, 'INVALID_QUOTE', 400);
  }
  if (sigLenOffset + 4 > buf.byteLength) {
    throw new ConfidentialSecurityError('TDX quote signature header truncated.', 'INVALID_QUOTE', 400);
  }
  const sigLen = buf.readUInt32LE(sigLenOffset);
  const sigStart = sigLenOffset + 4;
  if (sigStart + sigLen > buf.byteLength || sigLen < 134) {
    throw new ConfidentialSecurityError('TDX quote signature buffer truncated.', 'INVALID_QUOTE', 400);
  }
  const sig = buf.subarray(sigStart, sigStart + sigLen);

  // Outer certification data: 64B isv_sig + 64B attest_pub + 2B cert_data_type + 4B cert_data_size
  let certType = sig.readUInt16LE(128);
  let certSize = sig.readUInt32LE(130);
  if (134 + certSize > sig.byteLength) {
    throw new ConfidentialSecurityError('TDX quote certification data truncated.', 'INVALID_QUOTE', 400);
  }
  let certData = sig.subarray(134, 134 + certSize);

  // Unwrap type 6 (QE Report Certification Data): 384B qe_report + 64B qe_report_sig + 2B auth_len + auth_data + inner cert_data
  if (certType === 6) {
    if (certData.byteLength < 384 + 64 + 2) {
      throw new ConfidentialSecurityError('TDX QE report cert data truncated.', 'INVALID_QUOTE', 400);
    }
    const authDataSize = certData.readUInt16LE(384 + 64);
    const innerTypeOff = 384 + 64 + 2 + authDataSize;
    if (innerTypeOff + 6 > certData.byteLength) {
      throw new ConfidentialSecurityError('TDX inner cert data header truncated.', 'INVALID_QUOTE', 400);
    }
    certType = certData.readUInt16LE(innerTypeOff);
    certSize = certData.readUInt32LE(innerTypeOff + 2);
    if (innerTypeOff + 6 + certSize > certData.byteLength) {
      throw new ConfidentialSecurityError('TDX inner cert data truncated.', 'INVALID_QUOTE', 400);
    }
    certData = certData.subarray(innerTypeOff + 6, innerTypeOff + 6 + certSize);
  }

  if (certType !== 5) {
    throw new ConfidentialSecurityError(
      `Unsupported TDX PCK certification data type: ${certType} (expected 5 PEM chain).`,
      'UNSUPPORTED_CERT_DATA_TYPE',
      400,
    );
  }

  const chainText = certData.toString('utf8');
  const pems = chainText.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (pems.length < 2) {
    throw new ConfidentialSecurityError('Embedded PCK certificate chain is incomplete.', 'INVALID_PCK_CHAIN', 400);
  }

  const leaf = new X509Certificate(pems[0]!);
  const issuerUpper = leaf.issuer.toUpperCase();
  const ca: 'platform' | 'processor' = issuerUpper.includes('PLATFORM CA')
    ? 'platform'
    : issuerUpper.includes('PROCESSOR CA')
      ? 'processor'
      : (() => {
          throw new ConfidentialSecurityError(
            'Unable to determine Intel PCK CA type (platform vs processor).',
            'INVALID_PCK_CHAIN',
            400,
          );
        })();

  const fmspc = extractFmspcFromPckCert(leaf.raw);
  const rootCaCrlUrl = extractCrlDistributionUrl(pems[1]!) ?? INTEL_ROOT_CA_CRL_FALLBACK_URL;

  return {
    fmspc,
    ca,
    pckCertChainPem: pems.join('\n'),
    rootCaCrlUrl,
  };
}

function extractFmspcFromPckCert(der: Buffer): string {
  const idx = der.indexOf(FMSPC_OID_DER);
  if (idx < 0) {
    throw new ConfidentialSecurityError('PCK certificate missing FMSPC extension.', 'FMSPC_MISSING', 400);
  }
  const valOff = idx + FMSPC_OID_DER.byteLength;
  if (valOff + 8 > der.byteLength || der[valOff] !== 0x04 || der[valOff + 1] !== 0x06) {
    throw new ConfidentialSecurityError('PCK certificate FMSPC OCTET STRING malformed.', 'FMSPC_INVALID', 400);
  }
  return der
    .subarray(valOff + 2, valOff + 8)
    .toString('hex')
    .toUpperCase();
}

function extractCrlDistributionUrl(certPem: string): string | undefined {
  try {
    const raw = new X509Certificate(certPem).raw.toString('latin1');
    const urls = raw.match(/https:\/\/certificates\.trustedservices\.intel\.com\/[A-Za-z0-9._/-]+\.der/g);
    return urls?.[0];
  } catch {
    return undefined;
  }
}

async function readBoundedBytes(res: Response, label: string): Promise<Uint8Array> {
  if (!res.ok) {
    await res.body?.cancel();
    throw new ConfidentialSecurityError(
      `Intel PCS collateral fetch failed for ${label} (HTTP ${res.status}).`,
      'PCS_FETCH_FAILED',
      502,
    );
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > MAX_COLLATERAL_BYTES) {
    throw new ConfidentialSecurityError(
      `Intel PCS collateral response invalid size for ${label}.`,
      'PCS_FETCH_INVALID',
      502,
    );
  }
  return buf;
}

function decodeIssuerChainHeader(value: string | null, label: string): string {
  if (!value) {
    throw new ConfidentialSecurityError(
      `Intel PCS response missing issuer chain header for ${label}.`,
      'PCS_HEADER_MISSING',
      502,
    );
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeDerToBase64(bytes: Uint8Array): string {
  const asText = Buffer.from(bytes).toString('utf8');
  if (asText.includes('-----BEGIN X509 CRL-----')) {
    const stripped = asText
      .replace(/-----BEGIN X509 CRL-----/g, '')
      .replace(/-----END X509 CRL-----/g, '')
      .replace(/\s+/g, '');
    return stripped;
  }
  // Intel PCS returns ASCII-hex or raw DER for CRLs depending on endpoint/encoding.
  if (bytes.byteLength > 0 && bytes[0] === 0x30) {
    return Buffer.from(bytes).toString('base64');
  }
  const trimmed = asText.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, 'hex').toString('base64');
  }
  return Buffer.from(bytes).toString('base64');
}

export interface FetchIntelPcsCollateralOptions {
  fetch?: typeof fetch;
  nowMs?: () => number;
  cacheTtlMs?: number;
  timeoutMs?: number;
  retryDelayMs?: number;
  bypassCache?: boolean;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function fetchPcsWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  reqInit: () => RequestInit,
  retryDelayMs: number,
): Promise<Response> {
  try {
    const res = await fetchImpl(url, reqInit());
    if (res.status >= 500 && res.status <= 599) {
      await res.body?.cancel();
      if (retryDelayMs > 0) await delay(retryDelayMs);
      return await fetchImpl(url, reqInit());
    }
    return res;
  } catch (err) {
    if (err instanceof ConfidentialSecurityError) throw err;
    if (retryDelayMs > 0) await delay(retryDelayMs);
    return await fetchImpl(url, reqInit());
  }
}

const collateralCache = new Map<string, { expiresAtMs: number; bundle: TdxQuoteCollateralBundle }>();

export function clearIntelPcsCollateralCache(): void {
  collateralCache.clear();
}

/**
 * Fetches live signed Intel PCS v4 collateral (`TCB Info v3`, `QE Identity`, `PCK CRL`, `Root CA CRL`)
 * for an Intel TDX Quote v4/v5 and caches it in RAM for 30 minutes per `(fmspc, ca)`.
 * Fails closed on redirects, non-2xx responses, missing issuer chains, or malformed signatures.
 */
export async function fetchIntelPcsCollateralForQuote(
  quoteBytes: Uint8Array,
  options: FetchIntelPcsCollateralOptions = {},
): Promise<{ collateral: TdxQuoteCollateralBundle; fmspc: string; ca: 'platform' | 'processor'; cached: boolean }> {
  const info = parseTdxQuotePckInfo(quoteBytes);
  const nowMs = (options.nowMs ?? (() => Date.now()))();
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cacheKey = `${info.fmspc}:${info.ca}:${info.rootCaCrlUrl}`;

  if (!options.bypassCache) {
    const hit = collateralCache.get(cacheKey);
    if (hit && hit.expiresAtMs > nowMs) {
      return {
        collateral: { ...hit.bundle, pckCertificateChain: info.pckCertChainPem },
        fmspc: info.fmspc,
        ca: info.ca,
        cached: true,
      };
    }
  }

  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const reqInit = (): RequestInit => ({
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json, application/pkix-crl, application/octet-stream' },
  });

  const [tcbRes, qeRes, pckCrlRes, rootCrlRes] = await Promise.all([
    fetchPcsWithRetry(fetchImpl, `${INTEL_PCS_TCB_URL}?fmspc=${encodeURIComponent(info.fmspc)}`, reqInit, retryDelayMs),
    fetchPcsWithRetry(fetchImpl, INTEL_PCS_QE_IDENTITY_URL, reqInit, retryDelayMs),
    fetchPcsWithRetry(
      fetchImpl,
      `${INTEL_PCS_PCK_CRL_URL}?ca=${encodeURIComponent(info.ca)}&encoding=der`,
      reqInit,
      retryDelayMs,
    ),
    fetchPcsWithRetry(fetchImpl, info.rootCaCrlUrl, reqInit, retryDelayMs),
  ]);

  const [tcbBytes, qeBytes, pckCrlBytes, rootCrlBytes] = await Promise.all([
    readBoundedBytes(tcbRes, 'tcb'),
    readBoundedBytes(qeRes, 'qe_identity'),
    readBoundedBytes(pckCrlRes, 'pck_crl'),
    readBoundedBytes(rootCrlRes, 'root_ca_crl'),
  ]);

  const tcbInfoIssuerChain = decodeIssuerChainHeader(
    tcbRes.headers.get('tcb-info-issuer-chain') ?? tcbRes.headers.get('sgx-tcb-info-issuer-chain'),
    'tcb',
  );
  const qeIdentityIssuerChain = decodeIssuerChainHeader(
    qeRes.headers.get('sgx-enclave-identity-issuer-chain'),
    'qe_identity',
  );
  const pckCrlIssuerChain = decodeIssuerChainHeader(pckCrlRes.headers.get('sgx-pck-crl-issuer-chain'), 'pck_crl');

  const tcbEnvelope = JSON.parse(Buffer.from(tcbBytes).toString('utf8')) as {
    tcbInfo?: unknown;
    signature?: string;
  };
  const qeEnvelope = JSON.parse(Buffer.from(qeBytes).toString('utf8')) as {
    enclaveIdentity?: unknown;
    signature?: string;
  };
  if (
    !tcbEnvelope.tcbInfo ||
    typeof tcbEnvelope.signature !== 'string' ||
    !qeEnvelope.enclaveIdentity ||
    typeof qeEnvelope.signature !== 'string'
  ) {
    throw new ConfidentialSecurityError(
      'Intel PCS JSON envelope missing body or signature.',
      'PCS_ENVELOPE_INVALID',
      502,
    );
  }

  // Extract raw JSON substrings preserving exact byte-for-byte signature coverage from Intel PCS.
  const tcbInfoRaw = extractJsonObjectProperty(Buffer.from(tcbBytes).toString('utf8'), 'tcbInfo');
  const qeIdentityRaw = extractJsonObjectProperty(Buffer.from(qeBytes).toString('utf8'), 'enclaveIdentity');

  const tcbSigBase64 = Buffer.from(tcbEnvelope.signature, 'hex').toString('base64');
  const qeSigBase64 = Buffer.from(qeEnvelope.signature, 'hex').toString('base64');

  const bundle: TdxQuoteCollateralBundle = {
    pckCrlIssuerChain,
    rootCaCrl: normalizeDerToBase64(rootCrlBytes),
    pckCrl: normalizeDerToBase64(pckCrlBytes),
    tcbInfoIssuerChain,
    tcbInfo: tcbInfoRaw,
    tcbInfoSignature: tcbSigBase64,
    qeIdentityIssuerChain,
    qeIdentity: qeIdentityRaw,
    qeIdentitySignature: qeSigBase64,
    pckCertificateChain: info.pckCertChainPem,
  };

  collateralCache.set(cacheKey, { expiresAtMs: nowMs + cacheTtlMs, bundle });
  return { collateral: bundle, fmspc: info.fmspc, ca: info.ca, cached: false };
}

/**
 * Extracts the exact raw JSON slice of a top-level object property so Intel's ECDSA signature
 * over `tcbInfo` / `enclaveIdentity` remains valid byte-for-byte without re-serialization drift.
 */
function extractJsonObjectProperty(jsonText: string, propName: string): string {
  const keyMatch = new RegExp(`"${propName}"\\s*:\\s*\\{`).exec(jsonText);
  if (!keyMatch) {
    throw new ConfidentialSecurityError(`Intel PCS payload missing "${propName}" object.`, 'PCS_ENVELOPE_INVALID', 502);
  }
  const start = keyMatch.index + keyMatch[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < jsonText.length; i++) {
    const ch = jsonText[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return jsonText.slice(start, i + 1);
      }
    }
  }
  throw new ConfidentialSecurityError(
    `Intel PCS payload "${propName}" object unterminated.`,
    'PCS_ENVELOPE_INVALID',
    502,
  );
}
