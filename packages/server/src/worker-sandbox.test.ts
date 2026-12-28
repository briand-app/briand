import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  ALWAYS_BLOCKED_SYSCALLS,
  WorkerSandboxSecurityError,
  assertWorkDirIsolated,
  buildSeccompBpfPolicy,
  checkUserNamespacesDisabled,
  executeHardenedSandbox,
  executeSandboxedCommand,
  readdirInsideDirNoFollow,
  readRegularFileInsideDirNoFollow,
  readRegularFileNoFollow,
  verifyToolAllowed,
  type HardenedSandboxLaunchPlan,
} from './worker-sandbox.js';

describe('Worker sandbox (legacy process-sandbox compatibility)', () => {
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

describe('Step 3 hardened in-VM sandbox (namespaces+seccomp & gVisor runsc systrap)', () => {
  it('verifies unprivileged user namespace disablement, tool profile allowlists, and workDir isolation', async () => {
    assert.equal(
      checkUserNamespacesDisabled(p => (p.endsWith('unprivileged_userns_clone') ? '0\n' : '64\n')),
      true,
    );
    assert.equal(
      checkUserNamespacesDisabled(p => {
        if (p.endsWith('unprivileged_userns_clone')) throw new Error('missing');
        return '0\n';
      }),
      true,
    );
    assert.equal(
      checkUserNamespacesDisabled(p => (p.endsWith('unprivileged_userns_clone') ? '1\n' : '64\n')),
      false,
    );
    assert.equal(
      checkUserNamespacesDisabled(() => '31337\n'),
      false,
    );
    assert.equal(
      checkUserNamespacesDisabled(() => {
        throw new Error('missing');
      }),
      false,
    );

    verifyToolAllowed('run_code', 'node');
    verifyToolAllowed('run_code', process.execPath);
    verifyToolAllowed('build_mjs', '/usr/bin/node');
    verifyToolAllowed('build_mjs', '/usr/local/bin/node');
    verifyToolAllowed('pdftoppm', '/usr/bin/pdftoppm');
    verifyToolAllowed('ffmpeg', '/usr/bin/ffmpeg');
    verifyToolAllowed('ffmpeg', '/opt/homebrew/bin/ffmpeg');
    verifyToolAllowed('sharp', 'node');
    assert.throws(() => verifyToolAllowed('pdftoppm', '/bin/sh'), { code: 'SHELL_FORBIDDEN' });
    assert.throws(() => verifyToolAllowed('run_code', '/work/sh'), { code: 'SHELL_FORBIDDEN' });
    assert.throws(() => verifyToolAllowed('pdftoppm', 'ffmpeg'), { code: 'TOOL_PROFILE_DENIED' });
    for (const badExe of [
      '/work/node',
      '/tmp/node',
      './node',
      '/usr/bin/../tmp/node',
      '/usr/bin/./node',
      '/usr/bin/node/',
      '/var/lib/briand/node',
    ]) {
      assert.throws(() => verifyToolAllowed('run_code', badExe), { code: 'TOOL_PROFILE_DENIED' }, badExe);
    }

    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-sbx-iso-'));
    try {
      const keyDir = join(tempBase, 'worker-keys');
      const workDir = join(tempBase, 'work');
      assertWorkDirIsolated(workDir, [keyDir]);
      assert.throws(() => assertWorkDirIsolated(keyDir, [keyDir]), { code: 'WORKDIR_NOT_ISOLATED' });
      assert.throws(() => assertWorkDirIsolated(join(keyDir, 'sub'), [keyDir]), { code: 'WORKDIR_NOT_ISOLATED' });
      assert.throws(() => assertWorkDirIsolated('/sys/kernel/config/tsm/report'), { code: 'WORKDIR_NOT_ISOLATED' });
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('builds default-deny seccomp-bpf policies blocking key-inspection, namespace, and network syscalls', () => {
    for (const profile of ['run_code', 'build_mjs', 'pdftoppm', 'ffmpeg', 'sharp'] as const) {
      const policy = buildSeccompBpfPolicy(profile);
      assert.equal(policy.defaultAction, 'SCMP_ACT_ERRNO');
      assert.equal(policy.blockNetworkSockets, true);
      assert.equal(policy.noNewPrivs, true);
      for (const allowed of ['getsockopt', 'getsockname', 'socketpair']) {
        assert.equal(policy.allowedSyscalls.includes(allowed), true, `${profile} must allow ${allowed}`);
      }
      for (const denied of [
        'ptrace',
        'process_vm_readv',
        'memfd_secret',
        'keyctl',
        'unshare',
        'mount',
        'socket',
        'bpf',
      ]) {
        assert.ok(ALWAYS_BLOCKED_SYSCALLS.includes(denied));
        assert.equal(policy.allowedSyscalls.includes(denied), false, `${profile} must block ${denied}`);
      }
    }
  });

  it('refuses downgrade when user namespaces are enabled or strong backend is unavailable', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-sbx-refuse-'));
    try {
      const workDir = join(tempBase, 'work');
      await assert.rejects(
        () =>
          executeHardenedSandbox(workDir, [process.execPath, '-e', '1'], {
            profile: 'run_code',
            readSysctl: () => '1024\n',
            binaryExists: () => true,
          }),
        { code: 'USER_NAMESPACES_ENABLED' },
      );
      await assert.rejects(
        () =>
          executeHardenedSandbox(workDir, [process.execPath, '-e', '1'], {
            profile: 'run_code',
            backend: 'process-sandbox',
            requireStrongIsolation: true,
            readSysctl: () => '0\n',
          }),
        { code: 'SANDBOX_ISOLATION_UNAVAILABLE' },
      );
      await assert.rejects(
        () =>
          executeHardenedSandbox(workDir, [process.execPath, '-e', '1'], {
            profile: 'build_mjs',
            requireStrongIsolation: true,
            readSysctl: () => '0\n',
            binaryExists: () => false,
          }),
        { code: 'SANDBOX_ISOLATION_UNAVAILABLE' },
      );
      await assert.rejects(
        () =>
          executeHardenedSandbox(workDir, [process.execPath, '-e', '1'], {
            profile: 'run_code',
            backend: 'ns-seccomp',
            requireStrongIsolation: true,
            readSysctl: () => '0\n',
            binaryExists: p => p === '/usr/bin/unshare',
          }),
        { code: 'SANDBOX_ISOLATION_UNAVAILABLE' },
      );
      await assert.rejects(
        () =>
          executeHardenedSandbox(workDir, [process.execPath, '-e', '1'], {
            profile: 'run_code',
            backend: 'auto',
            requireStrongIsolation: true,
            readSysctl: () => '0\n',
            binaryExists: p => p === '/usr/bin/unshare',
          }),
        { code: 'SANDBOX_ISOLATION_UNAVAILABLE' },
      );
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('produces hardened gVisor runsc systrap OCI plans and ns-seccomp plans with UID drop and masked paths', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-sbx-plan-'));
    const keyDir = join(tempBase, 'ram-keys');
    const stagingDir = join(tempBase, 'staging');
    const workDir = join(tempBase, 'work');
    try {
      let capturedRunsc: HardenedSandboxLaunchPlan | undefined;
      const runscRes = await executeHardenedSandbox(workDir, [process.execPath, '-e', 'console.log("ok")'], {
        profile: 'sharp',
        backend: 'gvisor-runsc',
        forbiddenPaths: [keyDir],
        stagingDir: join(stagingDir, 'gvisor'),
        readSysctl: () => '0\n',
        binaryExists: p => p === '/usr/bin/runsc',
        launcher: plan => {
          capturedRunsc = plan;
          return { executable: process.execPath, args: ['-e', 'console.log("mock-runsc")'], env: plan.env };
        },
      });
      assert.equal(runscRes.isolationMode, 'gvisor-runsc');
      assert.ok(capturedRunsc);
      assert.ok(capturedRunsc!.args.includes('--platform=systrap'));
      assert.ok(capturedRunsc!.args.includes('--network=none'));
      assert.ok(capturedRunsc!.maskedPaths.includes(keyDir));
      assert.equal((capturedRunsc!.ociConfig as { root: { readonly: boolean } }).root.readonly, true);
      assert.equal(
        (capturedRunsc!.ociConfig as { process: { noNewPrivileges: boolean } }).process.noNewPrivileges,
        true,
      );

      let capturedNs: HardenedSandboxLaunchPlan | undefined;
      const nsRes = await executeHardenedSandbox(workDir, [process.execPath, '-e', 'console.log("ok")'], {
        profile: 'run_code',
        backend: 'ns-seccomp',
        requireStrongIsolation: false,
        forbiddenPaths: [keyDir],
        stagingDir: join(stagingDir, 'ns'),
        readSysctl: () => '0\n',
        binaryExists: p => p === '/usr/bin/unshare',
        launcher: plan => {
          capturedNs = plan;
          return { executable: process.execPath, args: ['-e', 'console.log("mock-ns")'], env: plan.env };
        },
      });
      assert.equal(nsRes.isolationMode, 'ns-seccomp');
      assert.ok(capturedNs);
      assert.ok(capturedNs!.args.includes('--net'));
      assert.ok(capturedNs!.args.includes('--no-new-privs'));
      assert.ok(capturedNs!.args.includes('--reuid=65534'));
      assert.ok(capturedNs!.args.includes('--bounding-set=-all'));
      assert.equal(
        capturedNs!.args.some(arg => arg.startsWith('--seccomp-filter=')),
        false,
      );
      assert.equal(existsSync(join(stagingDir, 'gvisor')), false);
      assert.equal(existsSync(join(stagingDir, 'ns')), false);
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('readRegularFileNoFollow rejects symlinks, directories, and oversized files', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'enbox-nofollow-'));
    try {
      const regular = join(tempBase, 'ok.txt');
      const link = join(tempBase, 'link.txt');
      await writeFile(regular, 'hello');
      await symlink(regular, link);

      assert.equal((await readRegularFileNoFollow(regular, 10)).toString('utf8'), 'hello');
      await assert.rejects(
        () => readRegularFileNoFollow(regular, 4),
        err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_OUTPUT_OVERFLOW',
      );
      await assert.rejects(
        () => readRegularFileNoFollow(link),
        err => (err as NodeJS.ErrnoException).code === 'ELOOP',
      );
      await assert.rejects(
        () => readRegularFileNoFollow(tempBase),
        err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_OUTPUT_NOT_REGULAR',
      );
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('readRegularFileInsideDirNoFollow and readdirInsideDirNoFollow block symlinked ancestor dirs and traversal', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'enbox-anc-work-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'enbox-anc-out-'));
    try {
      await mkdir(join(workDir, 'outputs'), { recursive: true });
      await writeFile(join(workDir, 'outputs', 'ok.txt'), 'safe');
      await symlink(outsideDir, join(workDir, 'outputs', 'link.txt'));
      await writeFile(join(outsideDir, 'secret.txt'), 'HOST_SECRET');
      await symlink(outsideDir, join(workDir, 'dist'));

      assert.equal(
        (await readRegularFileInsideDirNoFollow(workDir, ['outputs', 'ok.txt'], 10)).toString('utf8'),
        'safe',
      );
      assert.ok((await readdirInsideDirNoFollow(workDir, ['outputs'])).includes('ok.txt'));
      await assert.rejects(
        () => readRegularFileInsideDirNoFollow(workDir, ['outputs', 'ok.txt'], 2),
        err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_OUTPUT_OVERFLOW',
      );
      await assert.rejects(
        () => readRegularFileInsideDirNoFollow(workDir, ['dist', 'secret.txt']),
        err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_SYMLINK_ESCAPE',
      );
      await assert.rejects(
        () => readdirInsideDirNoFollow(workDir, ['dist']),
        err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_SYMLINK_ESCAPE',
      );
      await assert.rejects(
        () => readRegularFileInsideDirNoFollow(workDir, ['outputs', '..', 'outputs', 'ok.txt']),
        err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_SYMLINK_ESCAPE',
      );
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});
