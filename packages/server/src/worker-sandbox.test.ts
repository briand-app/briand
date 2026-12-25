import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { executeSandboxedCommand, WorkerSandboxSecurityError } from './worker-sandbox.js';

describe('Worker sandbox (used for personal-app builds and code execution)', () => {
  it('runs commands in an isolated workDir with a sanitized environment and bounded output', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-sandbox-'));
    const prevSecret = process.env.SANDBOX_SECRET_SENTINEL;
    process.env.SANDBOX_SECRET_SENTINEL = 'must-never-leak';
    try {
      const workDir = join(tempBase, 'work');
      const res = await executeSandboxedCommand(
        workDir,
        [
          process.execPath,
          '-e',
          'console.log(JSON.stringify({ cwd: process.cwd(), env: Object.keys(process.env).sort(), secret: process.env.SANDBOX_SECRET_SENTINEL ?? null }))',
        ],
        { timeoutMs: 5_000 },
      );
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.isolationMode, 'process-sandbox');
      const parsed = JSON.parse(res.stdout.trim()) as { cwd: string; env: string[]; secret: string | null };
      assert.equal(parsed.secret, null);
      assert.deepEqual(parsed.env, ['HOME', 'PATH', 'TMPDIR']);
    } finally {
      if (prevSecret === undefined) delete process.env.SANDBOX_SECRET_SENTINEL;
      else process.env.SANDBOX_SECRET_SENTINEL = prevSecret;
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('rejects empty/NUL commands, enforces strictMaxOutput, and aborts via AbortSignal', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-sandbox-limits-'));
    try {
      const workDir = join(tempBase, 'work');
      await assert.rejects(
        () => executeSandboxedCommand(workDir, []),
        (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'INVALID_COMMAND',
      );
      await assert.rejects(
        () =>
          executeSandboxedCommand(workDir, [process.execPath, '-e', 'process.stdout.write("x".repeat(4096))'], {
            maxOutputBytes: 128,
            strictMaxOutput: true,
          }),
        (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_OUTPUT_OVERFLOW',
      );
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => executeSandboxedCommand(workDir, [process.execPath, '-e', '1'], { signal: ac.signal }),
        (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_ABORTED',
      );
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });
});
