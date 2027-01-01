import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { resolveConfidentialArtifactRootDir } from './confidential-worker-main.js';
import { executeHardenedSandbox, executeViaSandboxDaemon, WorkerSandboxSecurityError } from './worker-sandbox.js';

const require = createRequire(import.meta.url);
const daemonPath = resolve(import.meta.dirname, '../../../infra/tdx-image/guest/briand-sandbox-daemon');
const daemonSrc = readFileSync(daemonPath, 'utf8').replace(/^#![^\n]*\n/, '');
const daemonMod: { exports: Record<string, unknown> } = { exports: {} };
new Function('require', 'module', 'exports', daemonSrc)(require, daemonMod, daemonMod.exports);
const daemon = daemonMod.exports as {
  STAGING_DIR: string;
  resolveStagingDir: (env?: Record<string, string | undefined>) => string;
  parseMountInfo: (content: string) => Array<{
    mountPoint: string;
    fsType: string;
    mountOptions: string[];
    superOptions: string[];
    noexec: boolean;
    readOnly: boolean;
  }>;
  findMountInfoForPath: (
    targetPath: string,
    options?: {
      realpath?: (path: string) => string;
      readMountInfo?: () => string;
    },
  ) => {
    resolvedPath: string;
    mountPoint: string;
    fsType: string;
    mountOptions: string[];
    superOptions: string[];
    noexec: boolean;
    readOnly: boolean;
  } | null;
  assertStagingDirExecutable: (
    stagingPath: string,
    options?: {
      realpath?: (path: string) => string;
      readMountInfo?: () => string;
    },
  ) => {
    resolvedPath: string;
    mountPoint: string;
    fsType: string;
    mountOptions: string[];
    superOptions: string[];
    noexec: boolean;
    readOnly: boolean;
  };
  validateStagingDir: (
    stagingPath: string,
    options?: {
      requireRootOwnership?: boolean;
      rejectLeafSymlink?: boolean;
      lstat?: (path: string) => {
        isSymbolicLink: () => boolean;
        isDirectory: () => boolean;
        uid: number;
        gid: number;
        mode: number;
      };
      stat?: (path: string) => { isDirectory: () => boolean };
      realpath?: (path: string) => string;
      readMountInfo?: () => string;
    },
  ) => {
    resolvedPath: string;
    mountPoint: string;
    noexec: boolean;
    readOnly: boolean;
  };
  isRunscStartupFailure: (exitCode: number, stderr: string, stdout?: string) => boolean;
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
      readonlyPaths: string[];
      seccomp: { defaultAction: string; syscalls: Array<{ names: string[]; action: string }> };
    };
  };
  chownWorkTreeFd: (dirFd: number, uid: number, gid: number, strict?: boolean) => void;
  allowedSyscallsFor: (profile: string) => string[];
  buildRunscArgs: (bundleDir: string, containerId: string) => string[];
  isUserNamespacesDisabled: (readSysctl?: (path: string) => string) => boolean;
  createDaemonServer: (options?: {
    runscPath?: string;
    maxConcurrent?: number;
    maxConnections?: number;
    postResponseTimeoutMs?: number;
    stagingParent?: string;
    bindMountWorkDir?: (fdPath: string, mountDir: string) => void;
    umountWorkDir?: (mountDir: string) => boolean | void;
    validateOptions?: {
      enforceUserNs?: boolean;
      allowedWorkDirRoots?: string[];
      allowedRoBindRoots?: string[];
    };
  }) => { server: Server; sockets: Set<Socket>; getActive: () => number };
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

    // Valid run_code requests (canonical system path and bare tool name)
    const okRun = daemon.validateRequest(
      { profile: 'run_code', workDir, command: ['/usr/bin/node', '--permission', '_runner.mjs'] },
      opts,
    );
    assert.equal(okRun.ok, true);
    const okBare = daemon.validateRequest({ profile: 'run_code', workDir, command: ['node', '_runner.mjs'] }, opts);
    assert.equal(okBare.ok, true);

    // Untrusted executable paths matching allowed basename must be rejected
    for (const badExe of ['/work/node', '/tmp/node', './node', '/usr/bin/../work/node', '/usr/bin/node/']) {
      const bad = daemon.validateRequest({ profile: 'run_code', workDir, command: [badExe, '_runner.mjs'] }, opts);
      assert.equal(bad.ok, false, `expected ${badExe} to be rejected`);
      if (!bad.ok) assert.equal(bad.code, 'TOOL_PROFILE_DENIED');
    }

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

    for (const badDest of ['/deps/..', '/deps/.', '/deps/.hidden', '/deps/a/../b']) {
      const badBindDst = daemon.validateRequest(
        {
          profile: 'build_mjs',
          workDir,
          command: ['/usr/bin/node', 'build.mjs'],
          roBinds: [{ source: roSub, destination: badDest }],
        },
        opts,
      );
      assert.equal(badBindDst.ok, false, `expected ${badDest} to be rejected`);
      if (!badBindDst.ok) assert.equal(badBindDst.code, 'INVALID_RO_BINDS');
    }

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
      assert.ok(oci.linux.maskedPaths.includes('/run/briand-sandbox-staging'));
      assert.ok(oci.linux.maskedPaths.includes('/run/briand-worker'));
      assert.ok(oci.linux.maskedPaths.includes('/proc/kcore'));
      assert.ok(oci.linux.maskedPaths.includes('/proc/kallsyms'));
      assert.ok(oci.linux.readonlyPaths.includes('/proc/sys'));
      const workMount = oci.mounts.find(m => m.destination === '/work');
      assert.ok(workMount?.options.includes('noexec'));
      const roBind = oci.mounts.find(m => m.destination === '/deps/node_modules');
      assert.ok(roBind?.options.includes('ro'));
      // On usrmerge hosts, /bin -> usr/bin symlink is created instead of a duplicate mount.
      const binStat = await readlink(join(rootfs, 'bin')).catch(() => null);
      if (binStat !== null) {
        assert.ok(binStat.length > 0);
      }
    }

    // Syscalls, cgroup enforcement, userns check, and raised build_mjs resource caps.
    for (const profile of ['run_code', 'build_mjs']) {
      const syscalls = daemon.allowedSyscallsFor(profile);
      for (const needed of ['getsockopt', 'getsockname', 'socketpair']) {
        assert.ok(syscalls.includes(needed), `${profile} must allow ${needed}`);
      }
      for (const blocked of ['socket', 'connect', 'bind']) {
        assert.equal(syscalls.includes(blocked), false, `${profile} must block ${blocked}`);
      }
    }
    const runscArgs = daemon.buildRunscArgs('/run/sbx', 'cid-1');
    assert.ok(runscArgs.includes('--ignore-cgroups=false'));
    assert.equal(runscArgs.includes('--ignore-cgroups=true'), false);
    assert.equal(
      daemon.isUserNamespacesDisabled(p => (p.endsWith('unprivileged_userns_clone') ? '0\n' : '64\n')),
      true,
    );
    assert.equal(
      daemon.isUserNamespacesDisabled(p => (p.endsWith('unprivileged_userns_clone') ? '1\n' : '64\n')),
      false,
    );
    const highBuild = daemon.validateRequest(
      {
        profile: 'build_mjs',
        workDir,
        command: ['/usr/bin/node', 'build.mjs'],
        memoryLimitMb: 1536,
        maxPids: 128,
        maxOpenFiles: 512,
      },
      opts,
    );
    assert.equal(highBuild.ok, true);
    if (highBuild.ok) {
      assert.equal(highBuild.value.memoryLimitMb, 1536);
      assert.equal(highBuild.value.maxPids, 128);
      assert.equal(highBuild.value.maxOpenFiles, 512);
    }

    // Symlink escape rejected pre-run (strict=true), skipped on post-run restore (strict=false).
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    await writeFile(join(workDir, 'ok.txt'), 'hi');
    await symlink('/deps/node_modules', join(workDir, 'node_modules'));
    await symlink('/etc/passwd', join(workDir, 'escape'));
    const workFd = openSync(workDir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try {
      assert.throws(() => daemon.chownWorkTreeFd(workFd, uid, gid), {
        message: 'SYMLINK_ESCAPE_REJECTED',
      });
      assert.doesNotThrow(() => daemon.chownWorkTreeFd(workFd, uid, gid, false));
    } finally {
      closeSync(workFd);
    }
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
    let handled = false;
    const handle = (buf: Buffer) => {
      if (handled) return;
      handled = true;
      const req = JSON.parse(buf.toString('utf8')) as { profile: string; workDir: string };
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
    };
    socket.on('data', c => {
      if (handled) return;
      const nl = c.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(c.subarray(0, nl));
        handle(Buffer.concat(chunks));
        return;
      }
      chunks.push(c);
    });
    socket.on('end', () => handle(Buffer.concat(chunks)));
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

test('briand-sandbox-daemon kills container, frees slot, and deletes workDir on client disconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-cancel-'));
  const sockPath = join(dir, 'sandbox.sock');
  const stagingParent = join(dir, 'staging');
  const logFile = join(dir, 'runsc.log');
  const mockRunsc = join(dir, 'mock-runsc');
  const work1 = join(dir, 'work-1');
  const work2 = join(dir, 'work-2');
  const work3 = join(dir, 'work-3');
  await mkdir(stagingParent, { recursive: true });
  await mkdir(work1, { recursive: true });
  await mkdir(work2, { recursive: true });
  await mkdir(work3, { recursive: true });
  await writeFile(join(work1, 'secret.txt'), 'input-1');
  await writeFile(join(work2, 'secret.txt'), 'input-2');
  await writeFile(
    mockRunsc,
    `#!/usr/bin/env bash
set -euo pipefail
LOG="${logFile}"
if [[ "\${1:-}" == "delete" ]]; then
  echo "DELETE:\${3:-}" >> "$LOG"
  exit 0
fi
echo "START:\${@: -1}" >> "$LOG"
if [[ -f "${dir}/fast" ]]; then
  echo "ok-after-cancel"
  exit 0
fi
sleep 30
`,
  );
  chmodSync(mockRunsc, 0o755);

  const daemonInst = daemon.createDaemonServer({
    runscPath: mockRunsc,
    maxConcurrent: 2,
    stagingParent,
    validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
  });
  await new Promise<void>(resolve => daemonInst.server.listen(sockPath, resolve));
  try {
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = executeViaSandboxDaemon(sockPath, work1, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
      timeoutMs: 30_000,
      signal: ac1.signal,
    });
    const p2 = executeViaSandboxDaemon(sockPath, work2, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
      timeoutMs: 30_000,
      signal: ac2.signal,
    });

    // Wait until both mock containers have started.
    const startedAt = Date.now();
    while (Date.now() - startedAt < 2_000) {
      const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
      if ((log.match(/^START:/gm) ?? []).length >= 2) break;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(daemonInst.getActive(), 2);

    ac1.abort();
    ac2.abort();
    await assert.rejects(() => p1, { code: 'SANDBOX_ABORTED' });
    await assert.rejects(() => p2, { code: 'SANDBOX_ABORTED' });

    // Both slots must be released, delete -force called, and workDirs removed promptly.
    const waitAt = Date.now();
    while (Date.now() - waitAt < 3_000 && daemonInst.getActive() > 0) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(daemonInst.getActive(), 0);
    const logAfter = readFileSync(logFile, 'utf8');
    assert.ok((logAfter.match(/^DELETE:/gm) ?? []).length >= 2, `expected >=2 DELETE calls, got:\n${logAfter}`);
    assert.equal(existsSync(work1), false);
    assert.equal(existsSync(work2), false);

    // A 3rd request succeeds immediately, proving slots were freed.
    await writeFile(join(dir, 'fast'), '1');
    const res3 = await executeViaSandboxDaemon(sockPath, work3, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
      timeoutMs: 5_000,
    });
    assert.equal(res3.exitCode, 0);
    assert.equal(res3.stdout.trim(), 'ok-after-cancel');
  } finally {
    daemonInst.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon pinned workDir fds resist mid-run parent symlink swaps on both restore and abort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-swap-'));
  const stagingParent = join(dir, 'staging');
  const sockPath = join(dir, 'sandbox.sock');
  const victimDir = join(dir, 'victim');
  const mockRunsc = join(dir, 'mock-runsc');
  await mkdir(stagingParent, { recursive: true });
  await mkdir(victimDir, { recursive: true });
  await writeFile(join(victimDir, 'precious.txt'), 'keep-me');
  await symlink(victimDir, join(victimDir, 'work'));

  const runScenario = async (mode: 'normal' | 'abort') => {
    const parent = join(dir, `parent-${mode}`);
    const moved = join(dir, `parent-${mode}-moved`);
    const work = join(parent, 'work');
    await mkdir(join(work, 'sub'), { recursive: true });
    await writeFile(join(work, 'sub', 'secret.txt'), `secret-${mode}`);
    const readyFile = join(dir, `ready-${mode}`);
    await writeFile(
      mockRunsc,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "delete" ]]; then exit 0; fi
mv "${parent}" "${moved}"
ln -s "${victimDir}" "${parent}"
touch "${readyFile}"
if [[ "${mode}" == "abort" ]]; then sleep 30; fi
echo "ok-${mode}"
`,
    );
    chmodSync(mockRunsc, 0o755);

    const daemonInst = daemon.createDaemonServer({
      runscPath: mockRunsc,
      maxConcurrent: 2,
      stagingParent,
      validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
    });
    await new Promise<void>(resolve => daemonInst.server.listen(sockPath, resolve));
    try {
      const ac = new AbortController();
      const promise = executeViaSandboxDaemon(sockPath, work, ['/usr/bin/node', '_runner.mjs'], {
        profile: 'run_code',
        timeoutMs: 10_000,
        signal: ac.signal,
      });
      if (mode === 'abort') {
        const start = Date.now();
        while (!existsSync(readyFile) && Date.now() - start < 2_000) {
          await new Promise(r => setTimeout(r, 15));
        }
        assert.equal(existsSync(readyFile), true);
        ac.abort();
        await assert.rejects(() => promise, { code: 'SANDBOX_ABORTED' });
        const wait = Date.now();
        while (daemonInst.getActive() > 0 && Date.now() - wait < 3_000) {
          await new Promise(r => setTimeout(r, 15));
        }
        assert.equal(daemonInst.getActive(), 0);
        // Pinned workDir was removed inside parent-abort-moved; victim is completely untouched.
        assert.equal(existsSync(join(moved, 'work')), false);
      } else {
        const res = await promise;
        assert.equal(res.exitCode, 0);
        assert.equal(res.stdout.trim(), 'ok-normal');
        assert.equal(existsSync(join(moved, 'work', 'sub', 'secret.txt')), true);
      }
      assert.equal(existsSync(join(victimDir, 'precious.txt')), true);
      assert.equal(readFileSync(join(victimDir, 'precious.txt'), 'utf8'), 'keep-me');
    } finally {
      daemonInst.server.close();
      await rm(sockPath, { force: true });
    }
  };

  try {
    await runScenario('normal');
    await runScenario('abort');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon bind-mounts pinned workDir fd onto stagingDir/work and refuses rmSync if umount fails', async () => {
  const { statSync } = await import('node:fs');
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-mount-'));
  const stagingParent = join(dir, 'staging');
  const sockPath = join(dir, 'sandbox.sock');
  const victimDir = join(dir, 'victim');
  const mockRunsc = join(dir, 'mock-runsc');
  await mkdir(stagingParent, { recursive: true });
  await mkdir(victimDir, { recursive: true });
  await writeFile(join(victimDir, 'precious.txt'), 'untouched');
  await writeFile(
    mockRunsc,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "delete" ]]; then exit 0; fi
BUNDLE=""
PREV=""
for arg in "$@"; do
  if [[ "$PREV" == "--bundle" ]]; then BUNDLE="$arg"; break; fi
  PREV="$arg"
done
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const cfg = JSON.parse(fs.readFileSync(path.join(process.argv[1], "config.json"), "utf8"));
  const work = cfg.mounts.find(m => m.destination === "/work");
  console.log(JSON.stringify({ source: work && work.source }));
' "$BUNDLE"
`,
  );
  chmodSync(mockRunsc, 0o755);

  const runCase = async (umountOk: boolean) => {
    const parent = join(dir, `p-${umountOk ? 'ok' : 'fail'}`);
    const moved = join(dir, `p-${umountOk ? 'ok' : 'fail'}-moved`);
    const work = join(parent, 'work');
    await mkdir(work, { recursive: true });
    const origIno = statSync(work).ino;
    let seenFdPath = '';
    let seenMountDir = '';
    let seenIno = -1;
    let umountCalled = false;

    const daemonInst = daemon.createDaemonServer({
      runscPath: mockRunsc,
      maxConcurrent: 1,
      stagingParent,
      validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
      bindMountWorkDir(fdPath, mountDir) {
        seenFdPath = fdPath;
        seenMountDir = mountDir;
        seenIno = statSync(fdPath).ino;
        // Simulate attacker swapping the parent path after validation and before runsc reads config.json.
        const { renameSync, symlinkSync } = require('node:fs') as typeof import('node:fs');
        renameSync(parent, moved);
        symlinkSync(victimDir, parent);
        if (!umountOk) {
          require('node:fs').writeFileSync(join(mountDir, 'still-mounted.txt'), 'keep');
        }
      },
      umountWorkDir(mountDir) {
        assert.equal(mountDir, seenMountDir);
        umountCalled = true;
        return umountOk;
      },
    });
    await new Promise<void>(resolve => daemonInst.server.listen(sockPath, resolve));
    try {
      const res = await executeViaSandboxDaemon(sockPath, work, ['/usr/bin/node', '_runner.mjs'], {
        profile: 'run_code',
        timeoutMs: 5_000,
      });
      assert.equal(res.exitCode, 0);
      assert.match(seenFdPath, new RegExp(`^/proc/${process.pid}/fd/\\d+$`));
      assert.equal(seenIno, origIno);
      assert.equal(umountCalled, true);
      const parsed = JSON.parse(res.stdout.trim()) as { source: string };
      assert.equal(parsed.source, seenMountDir);
      assert.notEqual(parsed.source, work);
      if (umountOk) {
        assert.equal(existsSync(seenMountDir), false);
      } else {
        assert.equal(existsSync(join(seenMountDir, 'still-mounted.txt')), true);
      }
      assert.equal(readFileSync(join(victimDir, 'precious.txt'), 'utf8'), 'untouched');
    } finally {
      daemonInst.server.close();
      await rm(sockPath, { force: true });
    }
  };

  try {
    await runCase(true);
    await runCase(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon terminates gVisor container on timeout and overflow, rejects /deps/.. symlinks, restores dir permissions, and maps SANDBOX_BUSY to 503', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-hardening-'));
  const stagingParent = join(dir, 'staging');
  const workDir = join(dir, 'work');
  const sockPath = join(dir, 'sbx.sock');
  const deleteLog = join(dir, 'deleted.log');
  const mockRunsc = join(dir, 'mock-runsc');
  await mkdir(stagingParent, { recursive: true });
  await mkdir(workDir, { recursive: true });

  // 1. /deps/.. symlink escape is rejected in strict chown walk, and chmod 0500 dir is restored to 0700 on non-strict walk.
  const badLink = join(workDir, 'escape');
  symlinkSync('/deps/../etc/passwd', badLink);
  const workFd = openSync(workDir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    assert.throws(
      () => daemon.chownWorkTreeFd(workFd, process.getuid!(), process.getgid!(), true),
      /SYMLINK_ESCAPE_REJECTED/,
    );
    unlinkSync(badLink);
    const lockedSub = join(workDir, 'locked');
    await mkdir(lockedSub, { recursive: true });
    chmodSync(lockedSub, 0o500);
    try {
      daemon.chownWorkTreeFd(workFd, process.getuid!(), process.getgid!(), false);
      assert.equal(statSync(lockedSub).mode & 0o700, 0o700);
    } finally {
      chmodSync(lockedSub, 0o700);
    }
  } finally {
    closeSync(workFd);
  }

  // 2. Mock runsc records `delete -force` invocations on timeout and strictMaxOutput overflow.
  writeFileSync(
    mockRunsc,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "delete" ]]; then
  echo "$*" >> "${deleteLog}"
  exit 0
fi
if [[ "$*" == *"build_mjs"* ]]; then
  head -c 65536 /dev/zero | tr '\\0' 'A'
  sleep 5
else
  sleep 5
fi
`,
  );
  chmodSync(mockRunsc, 0o755);

  const daemonInst = daemon.createDaemonServer({
    runscPath: mockRunsc,
    maxConcurrent: 1,
    stagingParent,
    validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
  });
  await new Promise<void>(resolve => daemonInst.server.listen(sockPath, resolve));
  try {
    // Trigger timeout + concurrent SANDBOX_BUSY (503).
    const first = executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], {
      profile: 'run_code',
      timeoutMs: 150,
    });
    await new Promise(r => setTimeout(r, 30));
    await assert.rejects(
      () =>
        executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], {
          profile: 'run_code',
          timeoutMs: 500,
        }),
      (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_BUSY' && err.status === 503,
    );
    await assert.rejects(
      () => first,
      (err: unknown) =>
        err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_TIMEOUT' && err.status === 408,
    );
    assert.match(readFileSync(deleteLog, 'utf8'), /delete -force briand-run_code-/);

    // Trigger strictMaxOutput overflow (413) and confirm runsc delete -force ran.
    await assert.rejects(
      () =>
        executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', 'build.mjs'], {
          profile: 'build_mjs',
          timeoutMs: 5_000,
          maxOutputBytes: 4096,
          strictMaxOutput: true,
        }),
      (err: unknown) =>
        err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_OUTPUT_OVERFLOW' && err.status === 413,
    );
    assert.match(readFileSync(deleteLog, 'utf8'), /delete -force briand-build_mjs-/);

    // Verify startDistServer and captureAppPreviewsWithReport refuse symlinks inside dist/.
    const { startDistServer } = await import('./microapps/screenshots/browser.js');
    const { captureAppPreviewsWithReport } = await import('./microapps/screenshots/capture.js');
    const distDir = join(dir, 'dist');
    const hostSecret = join(dir, 'host-secret.txt');
    const hostFixtureSecret = join(dir, 'host-fixtures.json');
    await mkdir(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<h1>ok</h1>');
    writeFileSync(hostSecret, 'TOP_SECRET');
    writeFileSync(hostFixtureSecret, JSON.stringify({ items: [{ data: { title: 'LEAKED_HOST_FIXTURE_SECRET' } }] }));
    symlinkSync(hostSecret, join(distDir, 'leak.txt'));
    symlinkSync(hostFixtureSecret, join(distDir, 'fixtures.json'));
    const { server, baseUrl } = await startDistServer(distDir);
    try {
      const okRes = await fetch(`${baseUrl}/index.html`);
      assert.equal(okRes.status, 200);
      const leakRes = await fetch(`${baseUrl}/leak.txt`);
      assert.equal(leakRes.status, 404);
      const fixRes = await fetch(`${baseUrl}/fixtures.json`);
      assert.equal(fixRes.status, 404);
    } finally {
      server.close();
    }

    // captureAppPreviewsWithReport must not follow symlinked fixtures.json or leak tokens into report issues.
    const fakePage = {
      setDefaultTimeout() {},
      on() {},
      async goto() {},
      async waitForFunction() {},
      async waitForTimeout() {},
      async setViewportSize() {},
      mouse: { async click() {} },
      async evaluate(fn: unknown) {
        const src = String(fn);
        if (src.includes('candidates')) return [];
        return {
          text: 'Rendered workspace content without secret token',
          nonCollapsedMaps: 0,
          collapsedMaps: [],
          markerCount: 0,
          blank: false,
          mobileOverflowPx: 0,
          scrollWidth: 390,
          innerWidth: 390,
          hasVisibleButton: true,
        };
      },
    };
    const fakeBrowser = {
      async newContext() {
        return {
          async route() {},
          async newPage() {
            return fakePage;
          },
          async close() {},
        };
      },
    };
    const report = await captureAppPreviewsWithReport(distDir, {
      browser: fakeBrowser as unknown as Parameters<typeof captureAppPreviewsWithReport>[1] extends {
        browser?: infer B;
      }
        ? B
        : never,
    });
    assert.equal(report.verification.status, 'verified');
    assert.equal(JSON.stringify(report).includes('LEAKED_HOST_FIXTURE_SECRET'), false);
  } finally {
    daemonInst.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon handles staging failure without leaking active slots, reaps half-open sockets, and retries failed runsc delete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-resilience-'));
  const workDir = join(dir, 'work');
  const sockPath = join(dir, 'sbx.sock');
  const missingStaging = join(dir, 'does-not-exist');
  await mkdir(workDir, { recursive: true });

  // 1. Missing stagingParent returns SANDBOX_PREPARE_FAILED cleanly with getActive() === 0 and maxConnections=32.
  const badStageDaemon = daemon.createDaemonServer({
    runscPath: '/bin/true',
    maxConcurrent: 1,
    postResponseTimeoutMs: 50,
    stagingParent: missingStaging,
    validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
  });
  assert.equal(badStageDaemon.server.maxConnections, 32);
  await new Promise<void>(resolve => badStageDaemon.server.listen(sockPath, resolve));
  try {
    await assert.rejects(
      () => executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], { profile: 'run_code' }),
      (err: unknown) =>
        err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_PREPARE_FAILED' && err.status === 500,
    );
    assert.equal(badStageDaemon.getActive(), 0);

    // 2. Half-open client that never sends FIN after response is forcefully reaped after postResponseTimeoutMs.
    const halfOpenClient = createConnection({ path: sockPath, allowHalfOpen: true });
    let reply = '';
    const clientClosed = new Promise<void>(resolve => halfOpenClient.once('close', resolve));
    halfOpenClient.on('data', chunk => {
      reply += chunk.toString('utf8');
    });
    await new Promise<void>(resolve => halfOpenClient.once('connect', resolve));
    halfOpenClient.write('not-json\n');
    await new Promise<void>(resolve => halfOpenClient.once('end', resolve));
    assert.match(reply, /"INVALID_JSON"/);
    // Do NOT close halfOpenClient's write side; daemon must reap it via postResponseTimeoutMs.
    const waitStart = Date.now();
    while (badStageDaemon.sockets.size > 0 && Date.now() - waitStart < 1_000) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(badStageDaemon.sockets.size, 0);
    halfOpenClient.destroy();
    await clientClosed;
  } finally {
    badStageDaemon.server.close();
    await rm(sockPath, { force: true });
  }

  // 3. Abnormal exit retries failed `runsc delete -force` instead of silently marking deleted on first failure.
  const stagingDir = join(dir, 'staging');
  const deleteLog = join(dir, 'delete-retry.log');
  const flakyRunsc = join(dir, 'flaky-runsc');
  await mkdir(stagingDir, { recursive: true });
  writeFileSync(
    flakyRunsc,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "delete" ]]; then
  echo "$*" >> "${deleteLog}"
  exit 1
fi
sleep 5
`,
  );
  chmodSync(flakyRunsc, 0o755);

  const retryDaemon = daemon.createDaemonServer({
    runscPath: flakyRunsc,
    maxConcurrent: 1,
    stagingParent: stagingDir,
    validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
  });
  await new Promise<void>(resolve => retryDaemon.server.listen(sockPath, resolve));
  try {
    await assert.rejects(
      () =>
        executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', '_runner.mjs'], {
          profile: 'run_code',
          timeoutMs: 120,
        }),
      (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_TIMEOUT',
    );
    const deleteLines = readFileSync(deleteLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(deleteLines.length >= 2, `expected failed delete -force to be retried, got ${deleteLines.length}`);
  } finally {
    retryDaemon.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon mounts /etc/fonts read-only for pdftoppm when present on host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-pdftoppm-fonts-'));
  const work = join(dir, 'work');
  const rootfs = join(dir, 'rootfs');
  await mkdir(work, { recursive: true });
  await mkdir(rootfs, { recursive: true });
  try {
    const oci = daemon.buildOciConfig(
      {
        profile: 'pdftoppm',
        workDir: work,
        command: ['/usr/bin/pdftoppm', '-jpeg', 'input.pdf', 'page'],
        timeoutMs: 10_000,
        memoryLimitMb: 512,
        maxPids: 64,
        maxOpenFiles: 128,
        maxFileSizeMb: 32,
        roBinds: [],
      },
      rootfs,
    );
    const hasEtcFontsHost = existsSync('/etc/fonts');
    const fontsMount = oci.mounts.find((m: { destination: string }) => m.destination === '/etc/fonts');
    if (hasEtcFontsHost) {
      assert.ok(fontsMount, 'pdftoppm OCI config must mount /etc/fonts when present');
      assert.ok(fontsMount.options.includes('ro'));
    }
    if (existsSync('/var/cache/fontconfig')) {
      const cacheMount = oci.mounts.find((m: { destination: string }) => m.destination === '/var/cache/fontconfig');
      assert.ok(cacheMount, 'pdftoppm OCI config must mount /var/cache/fontconfig RO when present');
      assert.ok(cacheMount.options.includes('ro'));
    }
    assert.ok((oci.process as { env?: string[] }).env?.includes('XDG_CACHE_HOME=/tmp'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon screenshot profile configures Chromium IPC syscalls (including capset), roBinds, /dev/shm, and 512m /tmp without loosening other profiles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-shot-profile-'));
  const workDir = join(dir, 'work');
  const roMods = join(dir, 'node_modules');
  const roPkgs = join(dir, 'packages');
  const rootfs = join(dir, 'rootfs');
  await mkdir(workDir, { recursive: true });
  await mkdir(roMods, { recursive: true });
  await mkdir(roPkgs, { recursive: true });
  await mkdir(rootfs, { recursive: true });
  try {
    const validated = daemon.validateRequest(
      {
        profile: 'screenshot',
        command: ['/usr/bin/node', '/deps/packages/server/src/microapps/screenshots/sandbox-runner.mjs'],
        workDir,
        roBinds: [
          { source: roMods, destination: '/deps/node_modules' },
          { source: roPkgs, destination: '/deps/packages' },
        ],
        timeoutMs: 90_000,
        memoryLimitMb: 1536,
        maxPids: 256,
        maxOpenFiles: 2048,
      },
      {
        enforceUserNs: false,
        allowedWorkDirRoots: [dir],
        allowedRoBindRoots: [roMods, roPkgs],
      },
    );
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.equal(validated.value.timeoutMs, 90_000);
      assert.equal(validated.value.maxOpenFiles, 2048);
      const oci = daemon.buildOciConfig(validated.value, rootfs);
      const tmpMount = oci.mounts.find(m => m.destination === '/tmp');
      const shmMount = oci.mounts.find(m => m.destination === '/dev/shm');
      assert.ok(tmpMount?.options.includes('size=512m'));
      assert.ok(shmMount?.options.includes('size=256m'));
      const shotSyscalls = new Set(oci.linux.seccomp.syscalls[0]!.names);
      assert.equal(shotSyscalls.has('socket'), true);
      assert.equal(shotSyscalls.has('capset'), true);
      assert.equal(shotSyscalls.has('memfd_create'), true);
      assert.equal(shotSyscalls.has('ptrace'), false);
    }

    // Other profiles remain strictly socket-free and capset-free.
    const runCodeSyscalls = new Set(daemon.allowedSyscallsFor('run_code'));
    const pdftoppmSyscalls = new Set(daemon.allowedSyscallsFor('pdftoppm'));
    assert.equal(runCodeSyscalls.has('socket'), false);
    assert.equal(runCodeSyscalls.has('capset'), false);
    assert.equal(pdftoppmSyscalls.has('socket'), false);
    assert.equal(pdftoppmSyscalls.has('capset'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveConfidentialArtifactRootDir places guest micro-app builds under /var/lib/briand (accepted by sandbox daemon) and keeps /run/briand-worker rejected', async () => {
  const prevEnv = process.env.BRIAND_SANDBOX_TMPFS_DIR;
  delete process.env.BRIAND_SANDBOX_TMPFS_DIR;
  try {
    assert.equal(resolveConfidentialArtifactRootDir('sess-guest-1'), '/var/lib/briand/microapps/sess-guest-1');
  } finally {
    if (prevEnv !== undefined) process.env.BRIAND_SANDBOX_TMPFS_DIR = prevEnv;
  }

  const fakeRoot = await mkdtemp(join(tmpdir(), 'briand-guest-fs-'));
  const varLibBriand = join(fakeRoot, 'var/lib/briand');
  const runBriandWorker = join(fakeRoot, 'run/briand-worker');
  const roMods = join(fakeRoot, 'opt/briand-worker/node_modules');
  const roPkgs = join(fakeRoot, 'opt/briand-worker/packages');
  try {
    process.env.BRIAND_SANDBOX_TMPFS_DIR = varLibBriand;
    const guestArtifactRoot = resolveConfidentialArtifactRootDir('sess-guest-1');
    const guestBuildWorkDir = join(guestArtifactRoot, 'app-1', 'v-1', 'build-1', 'work');
    const privateWorkerWorkDir = join(runBriandWorker, 'sess-guest-1', 'microapps', 'app-1', 'v-1', 'build-1', 'work');
    await mkdir(guestBuildWorkDir, { recursive: true });
    await mkdir(privateWorkerWorkDir, { recursive: true });
    await mkdir(roMods, { recursive: true });
    await mkdir(roPkgs, { recursive: true });

    const validateOpts = {
      enforceUserNs: false,
      allowedWorkDirRoots: [varLibBriand],
      allowedRoBindRoots: [roMods, roPkgs],
    };

    const buildOk = daemon.validateRequest(
      {
        profile: 'build_mjs',
        workDir: guestBuildWorkDir,
        command: ['/usr/bin/node', '--max-old-space-size=512', 'build.mjs'],
        roBinds: [{ source: roMods, destination: '/deps/node_modules' }],
      },
      validateOpts,
    );
    assert.equal(buildOk.ok, true);

    const shotOk = daemon.validateRequest(
      {
        profile: 'screenshot',
        workDir: guestBuildWorkDir,
        command: ['/usr/bin/node', '/deps/packages/server/src/microapps/screenshots/sandbox-runner.mjs'],
        roBinds: [
          { source: roMods, destination: '/deps/node_modules' },
          { source: roPkgs, destination: '/deps/packages' },
        ],
      },
      validateOpts,
    );
    assert.equal(shotOk.ok, true);

    const runDirRejected = daemon.validateRequest(
      {
        profile: 'build_mjs',
        workDir: privateWorkerWorkDir,
        command: ['/usr/bin/node', '--max-old-space-size=512', 'build.mjs'],
        roBinds: [{ source: roMods, destination: '/deps/node_modules' }],
      },
      validateOpts,
    );
    assert.equal(runDirRejected.ok, false);
    if (!runDirRejected.ok) assert.equal(runDirRejected.code, 'WORKDIR_NOT_ISOLATED');
  } finally {
    if (prevEnv === undefined) delete process.env.BRIAND_SANDBOX_TMPFS_DIR;
    else process.env.BRIAND_SANDBOX_TMPFS_DIR = prevEnv;
    await rm(fakeRoot, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon defaults staging to /run/briand-sandbox-staging, supports BRIAND_SANDBOX_STAGING_DIR override, and fails closed on noexec or bad staging mounts', async () => {
  assert.equal(daemon.STAGING_DIR, '/run/briand-sandbox-staging');
  assert.equal(daemon.resolveStagingDir({}), '/run/briand-sandbox-staging');
  assert.equal(daemon.resolveStagingDir({ BRIAND_SANDBOX_STAGING_DIR: '   ' }), '/run/briand-sandbox-staging');
  assert.equal(
    daemon.resolveStagingDir({ BRIAND_SANDBOX_STAGING_DIR: ' /run/custom-staging ' }),
    '/run/custom-staging',
  );

  const syntheticMountInfo = [
    '24 1 253:0 / / ro,relatime shared:1 - squashfs /dev/mapper/verityroot ro',
    '28 24 0:25 / /run rw,nosuid,nodev,noexec,relatime shared:5 - tmpfs tmpfs rw,size=102400k,mode=755',
    '42 28 0:40 / /run/briand-sandbox-staging rw,nosuid,nodev,relatime - tmpfs tmpfs rw,size=32768k,mode=700',
    '43 42 0:41 / /run/briand-sandbox-staging/nested-noexec rw,nosuid,nodev,noexec - tmpfs tmpfs rw,mode=700',
    '44 28 0:42 / /run/super-noexec rw,nosuid,nodev - tmpfs tmpfs rw,noexec,size=32768k,mode=700',
    '45 28 0:43 / /run/stacked rw,nosuid,nodev - tmpfs tmpfs rw,size=32768k,mode=700',
    '46 45 0:44 / /run/stacked rw,nosuid,nodev,noexec - tmpfs tmpfs rw,size=32768k,mode=700',
    '47 28 0:45 / /run/briand\\040stage rw,nosuid,nodev - tmpfs tmpfs rw,size=32768k,mode=700',
    '48 28 0:46 / /run/ro-vfs ro,nosuid,nodev - tmpfs tmpfs rw,size=32768k,mode=700',
    '49 28 0:47 / /run/ro-super rw,nosuid,nodev - tmpfs tmpfs ro,size=32768k,mode=700',
  ].join('\n');

  const mountOpts = {
    realpath: (p: string) => p,
    readMountInfo: () => syntheticMountInfo,
  };

  // Dedicated exec tmpfs nested beneath noexec /run succeeds via longest-prefix matching.
  const okMount = daemon.assertStagingDirExecutable('/run/briand-sandbox-staging', mountOpts);
  assert.equal(okMount.mountPoint, '/run/briand-sandbox-staging');
  assert.equal(okMount.noexec, false);
  assert.equal(okMount.readOnly, false);

  // Read-only staging mounts (either VFS mount options or superblock options) fail closed.
  assert.throws(() => daemon.assertStagingDirExecutable('/run/ro-vfs', mountOpts), /STAGING_MOUNT_READONLY/);
  assert.throws(() => daemon.assertStagingDirExecutable('/run/ro-super', mountOpts), /STAGING_MOUNT_READONLY/);

  // Prefix boundary check: /run/briand-sandbox-staging-other matches /run (noexec), NOT /run/briand-sandbox-staging.
  assert.throws(
    () => daemon.assertStagingDirExecutable('/run/briand-sandbox-staging-other', mountOpts),
    /STAGING_MOUNT_NOEXEC/,
  );

  // Direct /run staging fails closed (VFS mount option noexec).
  assert.throws(() => daemon.assertStagingDirExecutable('/run', mountOpts), /STAGING_MOUNT_NOEXEC/);

  // Nested noexec mount under an exec parent fails closed (longest prefix wins).
  assert.throws(
    () => daemon.assertStagingDirExecutable('/run/briand-sandbox-staging/nested-noexec/bundle', mountOpts),
    /STAGING_MOUNT_NOEXEC/,
  );

  // Superblock noexec option fails closed even when VFS mount options omit noexec.
  assert.throws(() => daemon.assertStagingDirExecutable('/run/super-noexec', mountOpts), /STAGING_MOUNT_NOEXEC/);

  // Stacked mount over the same mountpoint uses the latest (topmost) mount entry.
  assert.throws(() => daemon.assertStagingDirExecutable('/run/stacked', mountOpts), /STAGING_MOUNT_NOEXEC/);

  // Octal-escaped space in mountinfo path unescapes accurately.
  const spaceMount = daemon.assertStagingDirExecutable('/run/briand stage/sub', mountOpts);
  assert.equal(spaceMount.mountPoint, '/run/briand stage');
  assert.equal(spaceMount.noexec, false);

  // Unreadable or empty mountinfo fails closed.
  assert.throws(
    () =>
      daemon.assertStagingDirExecutable('/run/briand-sandbox-staging', {
        realpath: p => p,
        readMountInfo: () => '',
      }),
    /STAGING_MOUNT_UNKNOWN/,
  );

  // Symlinked path resolves via realpath before mountinfo lookup.
  const tmpBase = await mkdtemp(join(tmpdir(), 'briand-stage-link-'));
  const execDir = join(tmpBase, 'exec-dir');
  const noexecDir = join(tmpBase, 'noexec-dir');
  const linkToNoexec = join(tmpBase, 'link-to-noexec');
  const linkToExec = join(tmpBase, 'link-to-exec');
  await mkdir(execDir, { recursive: true });
  await mkdir(noexecDir, { recursive: true });
  await symlink(noexecDir, linkToNoexec);
  await symlink(execDir, linkToExec);
  try {
    const { realpathSync } = await import('node:fs');
    const realExecDir = realpathSync(execDir);
    const realNoexecDir = realpathSync(noexecDir);
    const symMountInfo = [
      `10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw`,
      `11 10 0:50 / ${realExecDir} rw,nosuid,nodev - tmpfs tmpfs rw,mode=700`,
      `12 10 0:51 / ${realNoexecDir} rw,nosuid,nodev,noexec - tmpfs tmpfs rw,mode=700`,
    ].join('\n');

    assert.throws(
      () => daemon.assertStagingDirExecutable(linkToNoexec, { readMountInfo: () => symMountInfo }),
      /STAGING_MOUNT_NOEXEC/,
    );
    const resolvedExec = daemon.assertStagingDirExecutable(linkToExec, { readMountInfo: () => symMountInfo });
    assert.equal(resolvedExec.resolvedPath, realExecDir);
    assert.equal(resolvedExec.noexec, false);

    // validateStagingDir rejects leaf symlinks (including trailing-slash bypasses) and checks root ownership/special mode bits.
    assert.throws(
      () => daemon.validateStagingDir(linkToExec, { readMountInfo: () => symMountInfo }),
      /STAGING_DIR_SYMLINK/,
    );
    assert.throws(
      () => daemon.validateStagingDir(`${linkToExec}/`, { readMountInfo: () => symMountInfo }),
      /STAGING_DIR_SYMLINK/,
    );
    assert.throws(
      () =>
        daemon.validateStagingDir('/run/briand-sandbox-staging', {
          requireRootOwnership: true,
          lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, gid: 1000, mode: 0o40700 }),
          ...mountOpts,
        }),
      /STAGING_DIR_OWNER_INVALID/,
    );
    for (const badMode of [0o40755, 0o44700, 0o42700, 0o41700]) {
      assert.throws(
        () =>
          daemon.validateStagingDir('/run/briand-sandbox-staging', {
            requireRootOwnership: true,
            lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 0, gid: 0, mode: badMode }),
            ...mountOpts,
          }),
        /STAGING_DIR_PERM_INVALID/,
        `expected mode ${badMode.toString(8)} to be rejected`,
      );
    }
    const validated = daemon.validateStagingDir('/run/briand-sandbox-staging', {
      requireRootOwnership: true,
      lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true, uid: 0, gid: 0, mode: 0o40700 }),
      ...mountOpts,
    });
    assert.equal(validated.mountPoint, '/run/briand-sandbox-staging');
    assert.equal(validated.noexec, false);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test('briand-sandbox-daemon allows read-only sched_getparam/sched_getscheduler and classifies runsc startup failures as SANDBOX_EXEC_ERROR', async () => {
  // 1. All profiles include read-only sched_getparam & sched_getscheduler, never mutating sched_setparam/sched_setscheduler.
  for (const profile of ['run_code', 'build_mjs', 'pdftoppm', 'ffmpeg', 'sharp', 'screenshot']) {
    const syscalls = new Set(daemon.allowedSyscallsFor(profile));
    assert.equal(syscalls.has('sched_getparam'), true, `${profile} must allow sched_getparam`);
    assert.equal(syscalls.has('sched_getscheduler'), true, `${profile} must allow sched_getscheduler`);
    assert.equal(syscalls.has('sched_setparam'), false, `${profile} must not allow sched_setparam`);
    assert.equal(syscalls.has('sched_setscheduler'), false, `${profile} must not allow sched_setscheduler`);
  }

  // 2. Unit assertions for isRunscStartupFailure (positive and negative).
  assert.equal(daemon.isRunscStartupFailure(128, ''), true);
  assert.equal(
    daemon.isRunscStartupFailure(
      128,
      'running container: starting container: setting up network: the sandbox exited before the container started',
    ),
    true,
  );
  for (const stderr of [
    'running container: starting container: EPERM',
    'creating container: mount failed',
    'starting container: gofer died',
    'W0101 05:00:00.000 1 foo.go:1] warn\ncreating container: rootfs EPERM',
    'urpc method "containerManager.SetNetworkArgs" failed: connection reset by peer: the sandbox exited before the container started',
  ]) {
    assert.equal(daemon.isRunscStartupFailure(1, stderr, ''), true, `expected startup failure for: ${stderr}`);
    assert.equal(daemon.isRunscStartupFailure(0, stderr, ''), false, `exit 0 must not be startup failure: ${stderr}`);
    assert.equal(
      daemon.isRunscStartupFailure(1, stderr, 'user output\n'),
      false,
      `non-empty stdout must not be startup failure: ${stderr}`,
    );
  }
  // Negative cases: never swallow real user exits (indented esbuild echoes, case-folded text, exit 2/137/139, later lines).
  assert.equal(daemon.isRunscStartupFailure(1, "App.tsx line 4: Cannot find name 'missing'", ''), false);
  assert.equal(daemon.isRunscStartupFailure(1, '  Starting container: foo\n', ''), false);
  assert.equal(daemon.isRunscStartupFailure(1, '  running container: foo\n', ''), false);
  assert.equal(daemon.isRunscStartupFailure(1, 'Running container: foo\n', ''), false);
  assert.equal(daemon.isRunscStartupFailure(1, 'Error in App.tsx\ncreating container: foo\n', ''), false);
  for (const userExit of [2, 137, 139]) {
    assert.equal(
      daemon.isRunscStartupFailure(userExit, 'running container: starting container: killed', ''),
      false,
      `exit ${userExit} must not be swallowed as runsc startup failure`,
    );
  }

  // 3. End-to-end over daemon Unix socket: exit 128, startup prefix, and host-signal death (code === null) -> SANDBOX_EXEC_ERROR;
  //    normal exit 1 / indented echoes still return ok:true with exitCode:1; BRIAND_SANDBOX_STAGING_DIR env override is honored.
  const dir = await mkdtemp(join(tmpdir(), 'briand-sbx-startup-err-'));
  const stagingEnvDir = join(dir, 'env-staging');
  const workDir = join(dir, 'work');
  const sockPath = join(dir, 'sbx.sock');
  const mockRunsc = join(dir, 'mock-runsc');
  const modeFile = join(dir, 'mode');
  const bundleParentLog = join(dir, 'bundle-parent.txt');
  await mkdir(stagingEnvDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  writeFileSync(
    mockRunsc,
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "delete" ]]; then exit 0; fi
BUNDLE=""
PREV=""
for arg in "$@"; do
  if [[ "$PREV" == "--bundle" ]]; then BUNDLE="$arg"; break; fi
  PREV="$arg"
done
dirname "$BUNDLE" > "${bundleParentLog}"
MODE="$(cat "${modeFile}")"
case "$MODE" in
  exit128)
    echo 'running container: starting container: setting up network: urpc method "containerManager.SetNetworkArgs" failed: connection reset by peer: the sandbox exited before the container started' >&2
    exit 128
    ;;
  prefix1)
    echo 'creating container: error setting up root FS: operation not permitted' >&2
    exit 1
    ;;
  signal_kill)
    kill -KILL $$
    ;;
  indented_user_err)
    echo '  Starting container: foo' >&2
    exit 1
    ;;
  user_err)
    echo 'App.tsx line 4: Cannot find name foo' >&2
    exit 1
    ;;
esac
`,
  );
  chmodSync(mockRunsc, 0o755);

  const prevStagingEnv = process.env.BRIAND_SANDBOX_STAGING_DIR;
  process.env.BRIAND_SANDBOX_STAGING_DIR = stagingEnvDir;
  const daemonInst = daemon.createDaemonServer({
    runscPath: mockRunsc,
    maxConcurrent: 2,
    validateOptions: { enforceUserNs: false, allowedWorkDirRoots: [dir] },
  });
  await new Promise<void>(resolve => daemonInst.server.listen(sockPath, resolve));
  try {
    writeFileSync(modeFile, 'exit128');
    await assert.rejects(
      () => executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', 'build.mjs'], { profile: 'build_mjs' }),
      (err: unknown) =>
        err instanceof WorkerSandboxSecurityError &&
        err.code === 'SANDBOX_EXEC_ERROR' &&
        err.message === 'gVisor sandbox failed to start.' &&
        !err.message.includes('SetNetworkArgs'),
    );
    assert.equal(readFileSync(bundleParentLog, 'utf8').trim(), stagingEnvDir);

    writeFileSync(modeFile, 'prefix1');
    await assert.rejects(
      () => executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', 'build.mjs'], { profile: 'build_mjs' }),
      (err: unknown) =>
        err instanceof WorkerSandboxSecurityError &&
        err.code === 'SANDBOX_EXEC_ERROR' &&
        err.message === 'gVisor sandbox failed to start.' &&
        !err.message.includes('operation not permitted'),
    );

    writeFileSync(modeFile, 'signal_kill');
    await assert.rejects(
      () => executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', 'build.mjs'], { profile: 'build_mjs' }),
      (err: unknown) =>
        err instanceof WorkerSandboxSecurityError &&
        err.code === 'SANDBOX_EXEC_ERROR' &&
        err.message === 'gVisor sandbox failed to start.',
    );

    writeFileSync(modeFile, 'indented_user_err');
    const indentedErr = await executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', 'build.mjs'], {
      profile: 'build_mjs',
    });
    assert.equal(indentedErr.exitCode, 1);
    assert.match(indentedErr.stderr, /Starting container: foo/);

    writeFileSync(modeFile, 'user_err');
    const userErr = await executeViaSandboxDaemon(sockPath, workDir, ['/usr/bin/node', 'build.mjs'], {
      profile: 'build_mjs',
    });
    assert.equal(userErr.exitCode, 1);
    assert.match(userErr.stderr, /Cannot find name foo/);
    assert.equal(daemonInst.getActive(), 0);
  } finally {
    daemonInst.server.close();
    if (prevStagingEnv === undefined) delete process.env.BRIAND_SANDBOX_STAGING_DIR;
    else process.env.BRIAND_SANDBOX_STAGING_DIR = prevStagingEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test('setup-guest.sh configures a native systemd staging .mount unit and wires briand-sandbox.service to require it with hardened ExecStartPost', () => {
  const setupGuestPath = resolve(import.meta.dirname, '../../../infra/tdx-image/setup-guest.sh');
  const src = readFileSync(setupGuestPath, 'utf8');
  const mountUnitName = 'run-briand\\x2dsandbox\\x2dstaging.mount';

  // Native systemd .mount unit mounts /run/briand-sandbox-staging in PID 1's mount namespace.
  const mountUnitMatch =
    /cat <<'UNIT' > '\/etc\/systemd\/system\/run-briand\\x2dsandbox\\x2dstaging\.mount'\n([\s\S]*?)\nUNIT/.exec(src);
  assert.ok(mountUnitMatch, `${mountUnitName} heredoc must exist in setup-guest.sh`);
  const mountUnit = mountUnitMatch[1]!;
  assert.match(mountUnit, /^DefaultDependencies=no$/m);
  assert.match(mountUnit, /^Conflicts=umount\.target$/m);
  const beforeMatch = /^Before=(.*)$/m.exec(mountUnit);
  assert.ok(beforeMatch, `${mountUnitName} must declare Before=`);
  const beforeDeps = beforeMatch[1]!.split(/\s+/);
  assert.ok(beforeDeps.includes('local-fs.target'), `${mountUnitName} must order Before local-fs.target`);
  assert.ok(beforeDeps.includes('umount.target'), `${mountUnitName} must order Before umount.target`);
  assert.ok(beforeDeps.includes('briand-sandbox.service'), `${mountUnitName} must order Before briand-sandbox.service`);
  assert.match(mountUnit, /^What=tmpfs$/m);
  assert.match(mountUnit, /^Where=\/run\/briand-sandbox-staging$/m);
  assert.match(mountUnit, /^Type=tmpfs$/m);
  assert.match(mountUnit, /^Options=rw,nosuid,nodev,mode=0700,size=32m$/m);
  assert.match(mountUnit, /^DirectoryMode=0700$/m);
  assert.match(mountUnit, /^WantedBy=local-fs\.target$/m);

  // Unit file permissions and local-fs.target.wants symlink must use single-quoted escaped paths.
  assert.ok(src.includes(`chmod 0644 '/etc/systemd/system/${mountUnitName}'`), `${mountUnitName} must have chmod 0644`);
  assert.ok(
    src.includes(`ln -sfn '../${mountUnitName}' '/etc/systemd/system/local-fs.target.wants/${mountUnitName}'`),
    `${mountUnitName} must be enabled in local-fs.target.wants/`,
  );

  // briand-sandbox.service must require and order after the native .mount unit, never mount via ExecStartPre.
  const unitMatch = /cat > \/etc\/systemd\/system\/briand-sandbox\.service <<EOF\n([\s\S]*?)\nEOF/.exec(src);
  assert.ok(unitMatch, 'briand-sandbox.service heredoc must exist in setup-guest.sh');
  const unit = unitMatch[1]!;

  const requiresMatch = /^Requires=(.*)$/m.exec(unit);
  assert.ok(requiresMatch, 'Requires must exist on briand-sandbox.service');
  assert.ok(
    requiresMatch[1]!.split(/\s+/).includes(mountUnitName),
    `briand-sandbox.service Requires= must include ${mountUnitName}`,
  );
  const afterMatch = /^After=(.*)$/m.exec(unit);
  assert.ok(afterMatch, 'After must exist on briand-sandbox.service');
  assert.ok(
    afterMatch[1]!.split(/\s+/).includes(mountUnitName),
    `briand-sandbox.service After= must include ${mountUnitName}`,
  );

  assert.doesNotMatch(
    unit,
    /^ExecStartPre=.*mount -t tmpfs/m,
    'briand-sandbox.service must not attempt mount -t tmpfs in ExecStartPre (systemd v255 runs ExecStartPre=+ in a disposable mount namespace)',
  );
  assert.match(unit, /^ExecStartPre=.*\/usr\/bin\/fc-cache -s/m, 'fc-cache ExecStartPre must exist');

  // ReadWritePaths must explicitly include /run/briand-sandbox-staging and env must set BRIAND_SANDBOX_STAGING_DIR.
  const rwMatch = /^ReadWritePaths=(.*)$/m.exec(unit);
  assert.ok(rwMatch, 'ReadWritePaths must exist');
  assert.ok(
    rwMatch[1]!.split(/\s+/).includes('/run/briand-sandbox-staging'),
    'ReadWritePaths must explicitly include /run/briand-sandbox-staging',
  );
  assert.match(unit, /^Environment=BRIAND_SANDBOX_STAGING_DIR=\/run\/briand-sandbox-staging$/m);

  // ExecStartPost must validate ownership/mode, mountpoint, rw, nosuid, nodev and reject noexec & ro.
  const postMatch = /^ExecStartPost=(.*)$/m.exec(unit);
  assert.ok(postMatch, 'ExecStartPost must exist');
  assert.match(postMatch[1]!, /700:0:0/);
  assert.match(postMatch[1]!, /mountpoint -q \/run\/briand-sandbox-staging/);
  assert.match(postMatch[1]!, /\*,noexec,\*\|\*,ro,\*/);
  assert.match(postMatch[1]!, /\*,rw,\*/);
  assert.match(postMatch[1]!, /\*,nosuid,\*/);
  assert.match(postMatch[1]!, /\*,nodev,\*/);
});
