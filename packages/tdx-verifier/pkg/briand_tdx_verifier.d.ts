/* tslint:disable */
/* eslint-disable */

export function verifier_version(): string;

/**
 * Verifies an Intel TDX Quote v4/v5 offline against Intel's embedded Root CA,
 * bundled PCS collateral (`TCB Info v3`, `QE Identity`, `Root CA CRL`, `PCK CRL`),
 * `TDATTRIBUTES`, `MR_OWNER`, and `CCEL` replay.
 *
 * Accepts and returns JSON matching `@briand/shared/confidential-attestation`'s
 * `TdxVerifyRequest` / `TdxVerifyBackendResult` contract.
 */
export function verify_tdx_quote_json(request_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly verifier_version: () => [number, number];
    readonly verify_tdx_quote_json: (a: number, b: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
