/**
 * Fail-closed browser stub aliased in place of `@briand/tdx-verifier` for standard
 * `briand.app` builds so the ~541 KiB TDX WASM verifier is never bundled or precached
 * outside `private.briand.app`.
 */
export async function initTdxVerifier(): Promise<never> {
  throw new Error('Offline TDX WASM verifier is only bundled in confidential builds.');
}

export async function getTdxVerifierVersion(): Promise<never> {
  throw new Error('Offline TDX WASM verifier is only bundled in confidential builds.');
}

export function createWasmTdxVerifierBackend(): never {
  throw new Error('Offline TDX WASM verifier is only bundled in confidential builds.');
}
