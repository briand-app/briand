import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

export class WorkerSandboxSecurityError extends Error {
  constructor(
    message: string,
    public readonly code = 'SANDBOX_POLICY_VIOLATION',
    public readonly status = 403,
  ) {
    super(message);
  }
}

export interface SandboxExecutionResult {
  command: string[];
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  isolationMode: 'process-sandbox';
}

function clampOutput(buffer: Buffer, maxBytes: number): string {
  if (buffer.byteLength <= maxBytes) return buffer.toString('utf8');
  return buffer.subarray(0, maxBytes).toString('utf8') + '\n...[truncated]';
}

export interface SandboxExecutionOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  strictMaxOutput?: boolean;
  stdin?: string | Buffer;
  activeChildrenSink?: Set<ChildProcess>;
  signal?: AbortSignal;
}

export function killProcessTree(child: ChildProcess): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* process group may have already exited */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* process may have already exited */
  }
}

/** Executes a command inside an isolated workspace directory.
 * Enforces sanitized environment (zero secrets), working directory isolation,
 * bounded stdout/stderr, process-group cleanup, and wall-clock timeout. */
export async function executeSandboxedCommand(
  workDir: string,
  command: readonly string[],
  options: SandboxExecutionOptions = {},
): Promise<SandboxExecutionResult> {
  if (!command.length || command.some(arg => typeof arg !== 'string' || !arg.length || arg.includes('\u0000'))) {
    throw new WorkerSandboxSecurityError('Provide a non-empty command array.', 'INVALID_COMMAND', 400);
  }
  const resolvedWorkDir = resolve(workDir);
  await mkdir(resolvedWorkDir, { recursive: true, mode: 0o700 });

  const timeoutMs = Math.max(100, Math.min(60_000, options.timeoutMs ?? 10_000));
  const maxOutputBytes = options.maxOutputBytes ?? 32_768;
  const started = Date.now();
  const executable = command[0];
  const args = command.slice(1);

  const env: NodeJS.ProcessEnv = {
    HOME: resolvedWorkDir,
    TMPDIR: tmpdir(),
    PATH: `/usr/local/bin:/usr/bin:/bin:${dirname(process.execPath)}`,
  };

  return new Promise<SandboxExecutionResult>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499));
      return;
    }
    const hasStdin = options.stdin !== undefined;
    const isPosix = process.platform !== 'win32';
    const child = spawn(executable, args, {
      cwd: resolvedWorkDir,
      env,
      detached: isPosix,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    options.activeChildrenSink?.add(child);

    let timedOut = false;
    let aborted = false;
    let outputOverflow = false;

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort);
      options.activeChildrenSink?.delete(child);
    };

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.stdin);
    }

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (options.strictMaxOutput && outLen + chunk.byteLength > maxOutputBytes) {
        outputOverflow = true;
        killProcessTree(child);
        return;
      }
      if (outLen < maxOutputBytes * 2) {
        outChunks.push(chunk);
        outLen += chunk.byteLength;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errLen < maxOutputBytes * 2) {
        errChunks.push(chunk);
        errLen += chunk.byteLength;
      }
    });
    child.on('exit', () => {
      killProcessTree(child);
    });
    child.on('error', err => {
      clearTimeout(timer);
      killProcessTree(child);
      cleanup();
      rejectPromise(
        new WorkerSandboxSecurityError(`Sandbox process failed to start: ${err.message}`, 'SANDBOX_EXEC_ERROR', 500),
      );
    });
    child.on('close', code => {
      clearTimeout(timer);
      killProcessTree(child);
      cleanup();
      if (timedOut) {
        rejectPromise(
          new WorkerSandboxSecurityError(`Sandbox command timed out after ${timeoutMs}ms.`, 'SANDBOX_TIMEOUT', 408),
        );
        return;
      }
      if (aborted) {
        rejectPromise(new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499));
        return;
      }
      if (outputOverflow) {
        rejectPromise(
          new WorkerSandboxSecurityError(
            `Sandbox stdout exceeded maximum cap of ${maxOutputBytes} bytes.`,
            'SANDBOX_OUTPUT_OVERFLOW',
            413,
          ),
        );
        return;
      }
      resolvePromise({
        command: [...command],
        cwd: resolvedWorkDir,
        exitCode: code ?? 1,
        stdout: clampOutput(Buffer.concat(outChunks), maxOutputBytes),
        stderr: clampOutput(Buffer.concat(errChunks), maxOutputBytes),
        durationMs: Math.max(1, Date.now() - started),
        isolationMode: 'process-sandbox',
      });
    });
  });
}
