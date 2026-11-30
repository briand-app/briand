import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCKED_SECCOMP_SYSCALLS,
  WorkerSandboxSecurityError,
  buildWorkerBwrapArgs,
  executeWorkerLotCommand,
  resolveWorkerLotLayout,
} from './worker-sandbox.js';

describe('Worker lot sandbox (used for personal-app builds)', () => {
  it('constructs air-gapped 5-layer bwrap arguments, /workspace & /run/lot mounts, and excludes the worker key vault', () => {
    const layout = resolveWorkerLotLayout('/lots', 3, 'did:dht:worker03');
    const args = buildWorkerBwrapArgs(layout, ['node', 'script.js'], { ipcToken: 'tok-test-123' });

    assert.ok(args.includes('--unshare-all'), 'must unshare all namespaces');
    assert.ok(args.includes('--unshare-net'), 'must unshare network namespace');
    assert.ok(args.includes('--unshare-user'), 'must unshare user namespace');
    assert.ok(args.includes('--unshare-pid'), 'must unshare pid namespace');
    assert.ok(args.includes('--unshare-ipc'), 'must unshare ipc namespace');
    assert.ok(args.includes('--unshare-uts'), 'must unshare uts namespace');
    assert.ok(args.includes('--die-with-parent'), 'must die with parent');
    assert.ok(args.includes('--new-session'), 'must start new session');
    assert.ok(args.includes('--clearenv'), 'must clear host environment secrets');
    assert.ok(args.includes(layout.workDir), 'must bind-mount worker work directory');
    assert.ok(args.includes('/workspace'), 'must mount work directory at /workspace');
    assert.ok(args.includes(layout.socketDir), 'must bind-mount per-lot 0700 socket directory');
    assert.ok(args.includes('/run/lot'), 'must mount per-lot socket directory at /run/lot');
    assert.ok(!args.includes(layout.vaultDir), 'must NEVER mount worker vault directory inside sandbox');
    assert.equal(layout.coordinatorSocketPath, '/lots/slot-03/run/coordinator.sock');
    assert.equal(layout.capabilitySocketPath, '/lots/slot-03/run/capability.sock');
    assert.equal(layout.dwnSocketPath, '/lots/slot-03/run/dwn.sock');
    assert.equal(layout.cgroupPath, '/lots/slot-03');

    assert.ok(BLOCKED_SECCOMP_SYSCALLS.includes('ptrace'));
  });

  it('fails closed when useBwrap === "required" and bubblewrap is unavailable', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-bwrap-req-'));
    try {
      const layout = resolveWorkerLotLayout(tempBase, 1, 'did:dht:worker-failclosed');
      await assert.rejects(
        () =>
          executeWorkerLotCommand(layout, [process.execPath, '-e', 'console.log("hi")'], {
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
});
