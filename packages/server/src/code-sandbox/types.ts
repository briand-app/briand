export const MAX_CODE_CHARS = 24_000;
export const MAX_INPUT_DATA_BYTES = 4 * 1024 * 1024;
export const MAX_INPUT_FILES = 4;
export const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_INPUT_FILES_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_OUTPUT_FILES = 4;
export const MAX_OUTPUT_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_SVG_BYTES = 512 * 1024;
export const MAX_CHART_DIMENSION = 2400;
export const DEFAULT_CODE_TIMEOUT_MS = 8_000;
export const MAX_CODE_TIMEOUT_MS = 15_000;
export const MAX_RESULT_JSON_BYTES = 32_000;

export interface CodeSandboxInput {
  code: string;
  data?: Record<string, unknown>;
  files?: Array<{ name: string; content: string }>;
  timeoutMs?: number;
}

export interface CodeSandboxOutputFile {
  filename: string;
  mimeType: string;
  /** Base64 encoded content (PNG bytes for rasterized charts, UTF-8 bytes for text/CSV/JSON/ICS). */
  data: string;
  size: number;
}

export interface CodeSandboxOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  result?: unknown;
  files: CodeSandboxOutputFile[];
  durationMs: number;
  error?: string;
}

export interface CodeSandboxRunner {
  run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput>;
}
