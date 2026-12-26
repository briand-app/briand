import type {
  TdxVerifierBackend,
  TdxVerifyBackendResult,
  TdxVerifyRequest,
} from '@briand/shared/confidential-attestation';
import initWasm, { type InitInput, verifier_version, verify_tdx_quote_json } from '../pkg/briand_tdx_verifier.js';

let initPromise: Promise<void> | undefined;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Initializes the offline Intel TDX WASM verifier (`dcap-qvl` 0.7.1 + RustCrypto).
 * Safe to call multiple times; subsequent calls reuse the initialized WASM instance.
 *
 * - In browsers, calling `initTdxVerifier()` with no argument loads the bundled
 *   `pkg/briand_tdx_verifier_bg.wasm`.
 * - In Node/Bun tests or custom CSP bundlers, pass raw WASM bytes (`Uint8Array` / `ArrayBuffer`)
 *   or a precompiled `WebAssembly.Module`.
 */
export function initTdxVerifier(input?: InitInput): Promise<void> {
  if (!initPromise) {
    initPromise = (input !== undefined ? initWasm({ module_or_path: input }) : initWasm())
      .then(() => undefined)
      .catch(err => {
        initPromise = undefined;
        throw err;
      });
  }
  return initPromise;
}

/** Returns the compiled WASM verifier version string. */
export async function getTdxVerifierVersion(input?: InitInput): Promise<string> {
  await initTdxVerifier(input);
  return verifier_version();
}

/**
 * Creates a `TdxVerifierBackend` backed by the offline Rust/WASM `dcap-qvl` verifier.
 * Hardcodes Intel's embedded Root CA inside WASM and enforces `TDATTRIBUTES`,
 * `MR_OWNER`, `TCB Info v3`, `QE Identity`, `PCK CRL` / `Root CA CRL` freshness, and `CCEL` replay.
 */
export function createWasmTdxVerifierBackend(input?: InitInput): TdxVerifierBackend {
  return {
    async verify(request: TdxVerifyRequest): Promise<TdxVerifyBackendResult> {
      await initTdxVerifier(input);
      const wireRequest = {
        quote: bytesToBase64(request.quoteBytes),
        collateral: request.collateral,
        nowSeconds: Math.floor(request.nowSeconds),
        expectedReportData: bytesToBase64(request.expectedReportData),
        expectedMrTd: request.expectedMrTd,
        expectedRtMrs: request.expectedRtMrs,
        allowedMrOwners: request.allowedMrOwners,
        expectedMrConfigId: request.expectedMrConfigId,
        ccel: request.ccelBytes ? bytesToBase64(request.ccelBytes) : undefined,
        requireCcel: request.requireCcel,
        expectedCmdline: request.expectedCmdline,
        expectedDmVerityRootHash: request.expectedDmVerityRootHash,
        rejectMigratable: request.rejectMigratable,
        allowedTcbStatuses: request.allowedTcbStatuses,
      };
      const raw = verify_tdx_quote_json(JSON.stringify(wireRequest));
      return JSON.parse(raw) as TdxVerifyBackendResult;
    },
  };
}
