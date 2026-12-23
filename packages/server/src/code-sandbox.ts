import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_BACKGROUND_TEXT_MIMES,
  attachmentFilename,
  validateBackgroundTextAttachment,
} from '@briand/shared/attachments';
import { SANDBOX_RUNNER_SCRIPT } from './code-sandbox/vm-bootstrap.js';
import {
  detectBubblewrapAvailable,
  executeSandboxedCommand,
  normalizeUseBwrapOption,
  type UseBwrapMode,
  WorkerSandboxSecurityError,
} from './worker-sandbox.js';

const MAX_CODE_CHARS = 24_000;
const MAX_INPUT_DATA_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_FILES = 4;
const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_FILES_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_FILES = 4;
const MAX_OUTPUT_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CODE_TIMEOUT_MS = 8_000;
const MAX_CODE_TIMEOUT_MS = 15_000;
const MAX_RESULT_JSON_BYTES = 32_000;
const SAFE_SANDBOX_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

export interface CodeSandboxInput {
  code: string;
  data?: Record<string, unknown>;
  files?: Array<{ name: string; content: string }>;
  timeoutMs?: number;
}

export interface CodeSandboxOutputFile {
  filename: string;
  mimeType: string;
  /** Base64 encoded UTF-8 content for exported text/CSV/JSON/Markdown/ICS files. */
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

function validateSandboxFilename(name: unknown): string {
  if (typeof name !== 'string') throw new Error('Invalid sandbox filename.');
  const trimmed = name.trim();
  if (
    !SAFE_SANDBOX_FILENAME.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    trimmed.startsWith('_')
  ) {
    throw new Error(`Invalid sandbox filename: ${String(name).slice(0, 60)}`);
  }
  return attachmentFilename(trimmed);
}

export async function executeCodeLocally(
  input: CodeSandboxInput,
  options: { useBwrap?: UseBwrapMode; bwrapBinary?: string; signal?: AbortSignal } = {},
): Promise<CodeSandboxOutput> {
  const started = Date.now();
  if (!input || typeof input.code !== 'string' || !input.code.trim() || input.code.length > MAX_CODE_CHARS) {
    throw new Error(`Code must be a non-empty script of at most ${MAX_CODE_CHARS} characters.`);
  }
  const timeoutMs = Math.max(
    500,
    Math.min(MAX_CODE_TIMEOUT_MS, Math.floor(input.timeoutMs ?? DEFAULT_CODE_TIMEOUT_MS)),
  );
  const stagedData = {
    collections: input.data?.collections && typeof input.data.collections === 'object' ? input.data.collections : {},
    params: input.data?.params && typeof input.data.params === 'object' ? input.data.params : {},
    files: (input.files ?? []).map(file => ({
      name: validateSandboxFilename(file.name),
      size: Buffer.byteLength(file.content ?? '', 'utf8'),
    })),
    __timeoutMs: timeoutMs,
  };
  const dataJson = JSON.stringify(stagedData);
  if (Buffer.byteLength(dataJson, 'utf8') > MAX_INPUT_DATA_BYTES) {
    throw new Error('Input records and parameters exceed the 4 MiB sandbox limit.');
  }
  const files = input.files ?? [];
  if (files.length > MAX_INPUT_FILES) {
    throw new Error(`At most ${MAX_INPUT_FILES} input files may be staged per run.`);
  }
  let totalFileBytes = 0;
  for (const file of files) {
    validateSandboxFilename(file.name);
    if (typeof file.content !== 'string') throw new Error('Input file content must be UTF-8 text.');
    const size = Buffer.byteLength(file.content, 'utf8');
    if (size > MAX_INPUT_FILE_BYTES) throw new Error(`Input file ${file.name} exceeds 2 MiB.`);
    totalFileBytes += size;
  }
  if (totalFileBytes > MAX_INPUT_FILES_TOTAL_BYTES) {
    throw new Error('Combined input files exceed 4 MiB.');
  }

  const rawRootDir = await mkdtemp(join(tmpdir(), 'briand-code-'));
  const rootDir = await realpath(rawRootDir).catch(() => rawRootDir);
  try {
    const workDir = join(rootDir, 'work');
    await mkdir(join(workDir, 'inputs'), { recursive: true, mode: 0o700 });
    await mkdir(join(workDir, 'outputs'), { recursive: true, mode: 0o700 });
    await writeFile(join(workDir, '_data.json'), dataJson, 'utf8');
    await writeFile(join(workDir, '_user.js'), input.code, 'utf8');
    await writeFile(join(workDir, '_runner.mjs'), SANDBOX_RUNNER_SCRIPT, 'utf8');
    for (const file of files) {
      await writeFile(join(workDir, 'inputs', validateSandboxFilename(file.name)), file.content, 'utf8');
    }

    const bwrapMode = normalizeUseBwrapOption(options.useBwrap);
    const willUseBwrap =
      bwrapMode === 'required' || (bwrapMode === 'auto' && (await detectBubblewrapAvailable(options.bwrapBinary)));
    const sandboxWorkDir = willUseBwrap ? '/workspace' : workDir;

    let execResult;
    try {
      execResult = await executeSandboxedCommand(
        workDir,
        [
          process.execPath,
          '--permission',
          `--allow-fs-read=${sandboxWorkDir}`,
          `--allow-fs-write=${sandboxWorkDir}`,
          '--disallow-code-generation-from-strings',
          '--max-old-space-size=256',
          '--no-addons',
          '_runner.mjs',
        ],
        {
          timeoutMs,
          maxOutputBytes: 65_536,
          useBwrap: options.useBwrap,
          bwrapBinary: options.bwrapBinary,
          signal: options.signal,
        },
      );
    } catch (err) {
      if (err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_TIMEOUT') {
        return {
          ok: false,
          stdout: '',
          stderr: '',
          files: [],
          durationMs: Date.now() - started,
          error: `Script timed out after ${timeoutMs}ms.`,
        };
      }
      throw err;
    }

    const outputsDir = join(workDir, 'outputs');
    let parsedResult: { ok?: boolean; result?: unknown; error?: string } | undefined;
    try {
      parsedResult = JSON.parse(await readFile(join(outputsDir, '_result.json'), 'utf8')) as {
        ok?: boolean;
        result?: unknown;
        error?: string;
      };
    } catch {
      parsedResult = {
        ok: false,
        error: execResult.stderr.trim() || `Sandbox process exited with code ${execResult.exitCode}.`,
      };
    }

    let resultVal = parsedResult.result;
    if (resultVal !== undefined) {
      const serialized = JSON.stringify(resultVal);
      if (serialized && Buffer.byteLength(serialized, 'utf8') > MAX_RESULT_JSON_BYTES) {
        resultVal = {
          truncated: true,
          note: 'Result JSON exceeded 32 KiB; write large outputs using writeFile() instead.',
          preview: serialized.slice(0, 4000),
        };
      }
    }

    const outputFiles: CodeSandboxOutputFile[] = [];
    if (parsedResult.ok) {
      const names = (await readdir(outputsDir)).filter(name => name !== '_result.json').slice(0, MAX_OUTPUT_FILES);
      for (const name of names) {
        const bytes = await readFile(join(outputsDir, name));
        if (!bytes.byteLength || bytes.byteLength > MAX_OUTPUT_FILE_BYTES) continue;
        const validatedMime = validateBackgroundTextAttachment(bytes, 'application/octet-stream', name);
        if (!validatedMime || !(ALLOWED_BACKGROUND_TEXT_MIMES as readonly string[]).includes(validatedMime)) {
          throw new Error(`Unsupported generated file type: ${name}`);
        }
        outputFiles.push({
          filename: attachmentFilename(name),
          mimeType: validatedMime,
          data: bytes.toString('base64'),
          size: bytes.byteLength,
        });
      }
    }

    return {
      ok: Boolean(parsedResult.ok),
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      ...(parsedResult.ok ? { result: resultVal } : { error: parsedResult.error || 'Execution failed.' }),
      files: outputFiles,
      durationMs: Math.max(1, Date.now() - started),
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
}

export class LocalCodeSandboxRunner implements CodeSandboxRunner {
  constructor(private readonly options: { useBwrap?: UseBwrapMode; bwrapBinary?: string } = {}) {}
  run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput> {
    return executeCodeLocally(input, { ...this.options, signal });
  }
}

export class RemoteCodeSandboxRunner implements CodeSandboxRunner {
  constructor(private readonly options: { remoteUrl: string; fetch?: typeof fetch; timeoutMs?: number }) {}

  async run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput> {
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 25_000);
    const merged = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await (this.options.fetch ?? fetch)(this.options.remoteUrl, {
      method: 'POST',
      signal: merged,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    let parsed: { ok?: boolean; output?: CodeSandboxOutput; error?: string };
    try {
      parsed = JSON.parse(text) as { ok?: boolean; output?: CodeSandboxOutput; error?: string };
    } catch {
      throw new Error(`Remote code sandbox returned invalid response (${response.status}).`);
    }
    if (!response.ok || !parsed.ok || !parsed.output) {
      throw new Error(parsed.error || `Remote code sandbox failed (${response.status}).`);
    }
    return parsed.output;
  }
}
