import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { executeHardenedSandbox, executeViaSandboxDaemon, WorkerSandboxSecurityError } from './worker-sandbox.js';

const require = createRequire(import.meta.url);
const daemonPath = resolve(import.meta.dirname, '../../../infra/tdx-image/guest/briand-sandbox-daemon');
const daemonSrc = readFileSync(daemonPath, 'utf8').replace(/^#![^\n]*\n/, '');
const daemonMod: { exports: Record<string, unknown> } = { exports: {} };
new Function('require', 'module', 'exports', daemonSrc)(require, daemonMod, daemonMod.exports);
const daemon = daemonMod.exports as {
  validateRequest: (
    raw: unknown,
    options?: {
      enforceUserNs?: boolean;
      allowedWorkDirRoots?: string[];
      allowedRoBindRoots?: string[];
    },
  ) => { ok: true; value: Record<string, unknown> } | { ok: false; code: string; error: string };
  buildOciConfig: (
    req: Record<string, unknown>,
    rootfsDir: string,
  ) => {
    process: {
      user: { uid: number; gid: number };
      noNewPrivileges: boolean;
      capabilities: { effective: string[] };
    };
    root: { path: string; readonly: boolean };
    mounts: Array<{ destination: string; source: string; options: string[] }>;
    linux: {
      maskedPaths: string[];
      seccomp: { defaultAction: string; syscalls: Array<{ names: string[]; action: string }> };
    };
  };
  chownWorkTree: (rootDir: string, uid: number, gid: number, strict?: boolean) => void;
};

test('briand-sandbox-daemon validates profiles, workDir roots, shells, and roBinds fail-closed', async () => {
  const base = await mkdtemp(join(tmpdir(), 'briand-sbx-test-'));
  const workDir = join(base, 'work');
  const roRoot = join(base, 'deps');
  const roSub = join(roRoot, 'node_modules');
  const outside = await mkdtemp(join(tmpdir(), 'briand-sbx-out-'));
  await mkdir(workDir, { recursive: true });
  await mkdir(roSub, { recursive: true });
  try {
    const opts = { enforceUserNs: false, allowedWorkDirRoots: [base], allowedRoBindRoots: [roRoot] };

    // Valid run_code request
    const okRun = daemon.validateRequest(
      { profile: 'run_code', workDir, command: ['/usr/bin/node', '--permission', '_runner.mjs'] },
      opts,
    );
    assert.equal(okRun.ok, true);

    // Shells forbidden
    const shell = daemon.validateRequest({ profile: 'run_code', workDir, command: ['/bin/sh', '-c', 'id'] }, opts);
    assert.equal(shell.ok, false);
    if (!shell.ok) assert.equal(shell.code, 'SHELL_FORBIDDEN');

    // workDir outside allowed roots rejected
    const esc = daemon.validateRequest({ profile: 'run_code', workDir: outside, command: ['/usr/bin/node'] }, opts);
    assert.equal(esc.ok, false);
    if (!esc.ok) assert.equal(esc.code, 'WORKDIR_NOT_ISOLATED');

    // roBinds forbidden on run_code
    const badProfileBind = daemon.validateRequest(
      {
        profile: 'run_code',
        workDir,
        command: ['/usr/bin/node'],
        roBinds: [{ source: roSub, destination: '/deps/node_modules' }],
      },
      opts,
    );
    assert.equal(badProfileBind.ok, false);
    if (!badProfileBind.ok) assert.equal(badProfileBind.code, 'RO_BINDS_DENIED');

    // roBinds allowed on build_mjs inside allowed root, rejected outside
    const okBuild = daemon.validateRequest(
      {
        profile: 'build_mjs',
        workDir,
        command: ['/usr/bin/node', 'build.mjs'],
        roBinds: [{ source: roSub, destination: '/deps/node_modules' }],
      },
      opts,
    );
    assert.equal(okBuild.ok, true);

    const badBindSrc = daemon.validateRequest(
      {
        profile: 'build_mjs',
        workDir,
        command: ['/usr/bin/node', 'build.mjs'],
        roBinds: [{ source: outside, destination: '/deps/node_modules' }],
      },
      opts,
    );
    assert.equal(badBindSrc.ok, false);
    if (!badBindSrc.ok) assert.equal(badBindSrc.code, 'RO_BINDS_DENIED');

    // OCI config prepares minimal read-only rootfs, usrmerge symlinks, and masks worker secrets.
    assert.equal(okBuild.ok, true);
    if (okBuild.ok) {
      const rootfs = join(base, 'rootfs');
      await mkdir(rootfs, { recursive: true });
      const oci = daemon.buildOciConfig(okBuild.value, rootfs);
      assert.equal(oci.root.readonly, true);
      assert.equal(oci.process.user.uid, 65_534);
      assert.equal(oci.process.noNewPrivileges, true);
      assert.deepEqual(oci.process.capabilities.effective, []);
      assert.equal(oci.linux.seccomp.defaultAction, 'SCMP_ACT_ERRNO');
      assert.ok(oci.linux.maskedPaths.includes('/run/briand-tdx-quote.sock'));
      assert.ok(oci.linux.maskedPaths.includes('/run/briand-sandbox.sock'));
      assert.ok(oci.linux.maskedPaths.includes('/run/briand-worker'));
      const roBind = oci.mounts.find(m => m.destination === '/deps/node_modules');
      assert.ok(roBind?.options.includes('ro'));
      // On usrmerge hosts, /bin -> usr/bin symlink is created instead of a duplicate mount.
      const binStat = await readlink(join(rootfs, 'bin')).catch(() => null);
      if (binStat !== null) {
        assert.ok(binStat.length > 0);
      }
    }

    // Symlink escape rejected pre-run (strict=true), skipped on post-run restore (strict=false).
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    await writeFile(join(workDir, 'ok.txt'), 'hi');
    await symlink('/deps/node_modules', join(workDir, 'node_modules'));
    await symlink('/etc/passwd', join(workDir, 'escape'));
    assert.throws(() => daemon.chownWorkTree(workDir, uid, gid), {
      message: 'SYMLINK_ESCAPE_REJECTED',
    });
    assert.doesNotThrow(() => daemon.chownWorkTree(workDir, uid, gid, false));
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('executeViaSandboxDaemon and executeHardenedSandbox communicate over Unix socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-sock-'));
  const workDir = join(dir, 'work');
  const sockPath = join(dir, 'sandbox.sock');
  await mkdir(workDir, { recursive: true });

  let mode: 'ok' | 'deny' | 'large' = 'ok';
  const server = createServer({ allowHalfOpen: true }, socket => {
    const chunks: Buffer[] = [];
    socket.on('data', c => chunks.push(c));
    socket.on('end', () => {
      const req = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { profile: string; workDir: string };
      if (mode === 'deny') {
        socket.end(JSON.stringify({ ok: false, code: 'TOOL_PROFILE_DENIED', error: 'denied' }));
        return;
      }
      if (mode === 'large') {
        socket.end(
          JSON.stringify({
            ok: true,
            exitCode: 0,
            stdout: '\u0000'.repeat(100_000),
            stderr: '',
            durationMs: 7,
            isolationMode: 'gvisor-runsc',
            profile: req.profile,
          }),
        );
        return;
      }
      socket.end(
        JSON.stringify({
          ok: true,
          exitCode: 0,
          stdout: `ran:${req.profile}`,
          stderr: '',
          durationMs: 7,
          isolationMode: 'gvisor-runsc',
          profile: req.profile,
        }),
      );
    });
  });

  await new Promise<void>(resolve => server.listen(sockPath, resolve));
  try {
    const direct = await executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
    });
    assert.equal(direct.exitCode, 0);
    assert.equal(direct.stdout, 'ran:run_code');
    assert.equal(direct.isolationMode, 'gvisor-runsc');

    const routed = await executeHardenedSandbox(workDir, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
      requireStrongIsolation: true,
      readSysctl: () => '0\n',
      sandboxSocketPath: sockPath,
    });
    assert.equal(routed.stdout, 'ran:run_code');

    mode = 'large';
    const large = await executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
      maxOutputBytes: 131_072,
    });
    assert.equal(large.exitCode, 0);
    assert.equal(large.stdout.length, 100_000);

    mode = 'deny';
    await assert.rejects(
      () => executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], { profile: 'run_code' }),
      err => err instanceof WorkerSandboxSecurityError && err.code === 'TOOL_PROFILE_DENIED',
    );
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
