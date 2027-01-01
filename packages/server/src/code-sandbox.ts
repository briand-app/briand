import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWED_BACKGROUND_TEXT_MIMES,
  attachmentFilename,
  validateBackgroundTextAttachment,
} from '@briand/shared/attachments';
import { SANDBOX_RUNNER_SCRIPT } from './code-sandbox/vm-bootstrap.js';
import {
  executeHardenedSandbox,
  executeSandboxedCommand,
  readdirInsideDirNoFollow,
  readRegularFileInsideDirNoFollow,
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
const GVISOR_GLOG_LINE_RE = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\S+\]\s/;
const RUNSC_STARTUP_PREFIX_RE = /^(?:running container: |creating container: |starting container: )/;
const RUNSC_SANDBOX_EXITED_MSG = 'the sandbox exited before the container started';

export const SANDBOX_UNAVAILABLE_MESSAGE = 'Code execution sandbox is temporarily unavailable. Please try again.';

export const RETRYABLE_SANDBOX_STARTUP_CODES: ReadonlySet<string> = new Set([
  'SANDBOX_EXEC_ERROR',
  'SANDBOX_PREPARE_FAILED',
  'SANDBOX_MOUNT_FAILED',
  'SANDBOX_BUSY',
  'SHUTTING_DOWN',
  'SANDBOX_ISOLATION_UNAVAILABLE',
]);

/** True only for confirmed sandbox runtime startup/infrastructure 503 unavailability errors. */
export function isRetryableSandboxStartupError(error: unknown): error is WorkerSandboxSecurityError {
  return (
    error instanceof WorkerSandboxSecurityError &&
    error.status === 503 &&
    RETRYABLE_SANDBOX_STARTUP_CODES.has(error.code)
  );
}

/** True when a sandbox error represents explicit cancellation rather than a startup or script failure. */
export function isSandboxAbortError(error: unknown): boolean {
  if (error instanceof WorkerSandboxSecurityError && error.code === 'SANDBOX_ABORTED') return true;
  if (error instanceof Error && (error.name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR')) {
    return true;
  }
  return false;
}

function isRunscStartupStderr(stderr: string): boolean {
  if (!stderr) return false;
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    if (GVISOR_GLOG_LINE_RE.test(line)) continue;
    return RUNSC_STARTUP_PREFIX_RE.test(line) || line.includes(RUNSC_SANDBOX_EXITED_MSG);
  }
  return false;
}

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
  options: { signal?: AbortSignal; sandboxExecutor?: typeof executeHardenedSandbox } = {},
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

  if (options.signal?.aborted) {
    throw new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499);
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

    let execResult;
    const requireStrong = process.env.BRIAND_REQUIRE_STRONG_SANDBOX === '1';
    const fsRoot = requireStrong ? '/work' : workDir;
    const sandboxCmd = [
      process.execPath,
      '--permission',
      `--allow-fs-read=${fsRoot}`,
      `--allow-fs-write=${fsRoot}`,
      '--disallow-code-generation-from-strings',
      '--max-old-space-size=256',
      '--no-addons',
      '_runner.mjs',
    ];
    const sandboxOpts = {
      timeoutMs,
      maxOutputBytes: 65_536,
      signal: options.signal,
    };
    const sandboxExecutor = options.sandboxExecutor ?? executeHardenedSandbox;
    try {
      execResult =
        requireStrong || options.sandboxExecutor
          ? await sandboxExecutor(workDir, sandboxCmd, {
              ...sandboxOpts,
              profile: 'run_code',
              requireStrongIsolation: true,
            })
          : await executeSandboxedCommand(workDir, sandboxCmd, sandboxOpts);
    } catch (err) {
      if (options.signal?.aborted || isSandboxAbortError(err)) {
        throw new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499);
      }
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
      if (
        err instanceof WorkerSandboxSecurityError &&
        (err.code === 'SANDBOX_EXEC_ERROR' ||
          err.code === 'SANDBOX_PREPARE_FAILED' ||
          err.code === 'SANDBOX_MOUNT_FAILED' ||
          err.code === 'SANDBOX_BUSY' ||
          err.code === 'SHUTTING_DOWN' ||
          (err.code === 'SANDBOX_ISOLATION_UNAVAILABLE' && err.status === 503))
      ) {
        throw new WorkerSandboxSecurityError(SANDBOX_UNAVAILABLE_MESSAGE, err.code, 503);
      }
      throw err;
    }

    if (options.signal?.aborted) {
      throw new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499);
    }

    if (execResult.exitCode === 128) {
      throw new WorkerSandboxSecurityError(SANDBOX_UNAVAILABLE_MESSAGE, 'SANDBOX_EXEC_ERROR', 503);
    }

    let parsedResult: { ok?: boolean; result?: unknown; error?: string } | undefined;
    try {
      const resultBytes = await readRegularFileInsideDirNoFollow(
        workDir,
        ['outputs', '_result.json'],
        MAX_OUTPUT_FILE_BYTES,
      );
      parsedResult = JSON.parse(resultBytes.toString('utf8')) as {
        ok?: boolean;
        result?: unknown;
        error?: string;
      };
    } catch {
      if (
        execResult.isolationMode === 'gvisor-runsc' &&
        execResult.exitCode === 1 &&
        execResult.stdout.length === 0 &&
        isRunscStartupStderr(execResult.stderr)
      ) {
        throw new WorkerSandboxSecurityError(SANDBOX_UNAVAILABLE_MESSAGE, 'SANDBOX_EXEC_ERROR', 503);
      }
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
      const names = (await readdirInsideDirNoFollow(workDir, ['outputs']))
        .filter(name => name !== '_result.json')
        .slice(0, MAX_OUTPUT_FILES);
      for (const name of names) {
        const bytes = await readRegularFileInsideDirNoFollow(workDir, ['outputs', name], MAX_OUTPUT_FILE_BYTES);
        if (!bytes.byteLength) continue;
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
  run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput> {
    return executeCodeLocally(input, { signal });
  }
}
