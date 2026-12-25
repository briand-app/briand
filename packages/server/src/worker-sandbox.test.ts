import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCKED_SECCOMP_SYSCALLS,
  WorkerSandboxSecurityError,
  buildWorkerBwrapArgs,
  executeSandboxedCommand,
  normalizeUseBwrapOption,
} from './worker-sandbox.js';

describe('Worker sandbox (used for personal-app builds and code execution)', () => {
  it('constructs air-gapped 5-layer bwrap arguments and mounts workDir at /workspace', () => {
    const workDir = '/tmp/briand-sandbox-work';
    const args = buildWorkerBwrapArgs(workDir, ['node', 'script.js']);

    assert.ok(args.includes('--unshare-all'), 'must unshare all namespaces');
    assert.ok(args.includes('--unshare-net'), 'must unshare network namespace');
    assert.ok(args.includes('--unshare-user'), 'must unshare user namespace');
    assert.ok(args.includes('--unshare-pid'), 'must unshare pid namespace');
    assert.ok(args.includes('--unshare-ipc'), 'must unshare ipc namespace');
    assert.ok(args.includes('--unshare-uts'), 'must unshare uts namespace');
    assert.ok(args.includes('--die-with-parent'), 'must die with parent');
    assert.ok(args.includes('--new-session'), 'must start new session');
    assert.ok(args.includes('--clearenv'), 'must clear host environment secrets');
    assert.ok(args.includes(workDir), 'must bind-mount work directory');
    assert.ok(args.includes('/workspace'), 'must mount work directory at /workspace');
    assert.ok(!args.includes('/run/lot'), 'must not mount legacy worker socket directory');
    assert.ok(!args.includes('ENBOX_WORKER_DID'), 'must not inject retired worker env');
    assert.ok(!args.includes('ENBOX_SLOT_INDEX'), 'must not inject retired slot env');

    assert.ok(BLOCKED_SECCOMP_SYSCALLS.includes('ptrace'));
  });

  it('fails closed when useBwrap === "required" and bubblewrap is unavailable', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-bwrap-req-'));
    try {
      const workDir = join(tempBase, 'work');
      await assert.rejects(
        () =>
          executeSandboxedCommand(workDir, [process.execPath, '-e', 'console.log("hi")'], {
            useBwrap: 'required',
            bwrapBinary: '/nonexistent/bwrap-binary-missing',
          }),
        (err: unknown) =>
          err instanceof WorkerSandboxSecurityError &&
          err.code === 'BWRAP_REQUIRED_UNAVAILABLE' &&
          /Bubblewrap namespace isolation is required but unavailable/.test(err.message),
      );
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('normalizeUseBwrapOption fails closed in production for gateway/unset roles while allowing app-builder and explicit local opt-outs', () => {
    const withEnv = (patch: Record<string, string | undefined>, fn: () => void) => {
      const prev: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(patch)) {
        prev[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        fn();
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };
    withEnv({ NODE_ENV: 'test', ENBOX_UNSAFE_NO_SANDBOX: undefined, ENBOX_RUNTIME_ROLE: undefined }, () => {
      assert.equal(normalizeUseBwrapOption(undefined), 'required');
      assert.equal(normalizeUseBwrapOption(false), false);
      assert.equal(normalizeUseBwrapOption('auto'), 'auto');
    });
    withEnv({ NODE_ENV: 'test', ENBOX_UNSAFE_NO_SANDBOX: '1', ENBOX_RUNTIME_ROLE: undefined }, () => {
      assert.equal(normalizeUseBwrapOption(undefined), 'auto');
    });
    withEnv({ NODE_ENV: 'production', ENBOX_UNSAFE_NO_SANDBOX: '1', ENBOX_RUNTIME_ROLE: undefined }, () => {
      assert.equal(normalizeUseBwrapOption(false), 'required');
      assert.equal(normalizeUseBwrapOption('auto'), 'required');
      assert.equal(normalizeUseBwrapOption(undefined), 'required');
    });
    withEnv({ NODE_ENV: 'production', ENBOX_RUNTIME_ROLE: 'gateway' }, () => {
      assert.equal(normalizeUseBwrapOption(false), 'required');
    });
    withEnv({ NODE_ENV: 'production', ENBOX_RUNTIME_ROLE: 'app-builder' }, () => {
      assert.equal(normalizeUseBwrapOption(false), false);
      assert.equal(normalizeUseBwrapOption('required'), 'required');
    });
  });
});
