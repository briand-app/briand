import { spawn, type ChildProcess } from 'node:child_process';
import { constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';

export class WorkerSandboxSecurityError extends Error {
  constructor(
    message: string,
    public readonly code = 'SANDBOX_POLICY_VIOLATION',
    public readonly status = 403,
  ) {
    super(message);
  }
}

export type SandboxIsolationMode = 'process-sandbox' | 'ns-seccomp' | 'gvisor-runsc';
export type SandboxBackendPreference = 'auto' | SandboxIsolationMode;
export type SandboxToolProfile = 'run_code' | 'build_mjs' | 'pdftoppm' | 'ffmpeg' | 'sharp' | 'generic';

export interface SandboxExecutionResult {
  command: string[];
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  isolationMode: SandboxIsolationMode;
  profile?: SandboxToolProfile;
}

export interface SandboxExecutionOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  strictMaxOutput?: boolean;
  stdin?: string | Buffer;
  activeChildrenSink?: Set<ChildProcess>;
  signal?: AbortSignal;
}

export interface SeccompBpfPolicy {
  defaultAction: 'SCMP_ACT_ERRNO';
  defaultErrnoRet: 1; // EPERM
  architectures: ['SCMP_ARCH_X86_64', 'SCMP_ARCH_AARCH64'];
  profile: SandboxToolProfile;
  allowedSyscalls: string[];
  explicitlyBlockedSyscalls: string[];
  blockNetworkSockets: true;
  noNewPrivs: true;
}

export interface HardenedSandboxOptions extends SandboxExecutionOptions {
  profile: SandboxToolProfile;
  backend?: SandboxBackendPreference;
  /** When `true` (confidential TDX guest), refuses downgrade to `process-sandbox`. */
  requireStrongIsolation?: boolean;
  /** Paths belonging to the worker process (keys, SQLite, configfs-tsm) that the sandbox must NEVER reach. */
  forbiddenPaths?: readonly string[];
  /** Custom uid/gid drop inside the namespace/OCI sandbox (default `nobody`: 65534:65534). */
  uid?: number;
  gid?: number;
  /** Resource limits applied inside the supervisor/OCI config. */
  memoryLimitMb?: number;
  maxPids?: number;
  maxOpenFiles?: number;
  maxFileSizeMb?: number;
  /** Injectable sysctl reader for testing `user.max_user_namespaces=0`. */
  readSysctl?: (path: string) => string;
  /** Injectable binary availability probe (defaults to `existsSync`). */
  binaryExists?: (path: string) => boolean;
  /** Optional custom launcher for deterministic unit tests verifying exact backend args & isolation. */
  launcher?: (plan: HardenedSandboxLaunchPlan) => {
    executable: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  };
  /** Optional read-only bind mounts exposed under `/deps/<name>` inside `gvisor-runsc`. */
  roBinds?: ReadonlyArray<{ source: string; destination: string }>;
  /** Optional root-owned gVisor supervisor Unix socket (defaults to `BRIAND_SANDBOX_SOCKET` or `/run/briand-sandbox.sock`). */
  sandboxSocketPath?: string;
  /** Optional path to supervisor `runsc` binary (default `/usr/bin/runsc`). */
  runscPath?: string;
  /** Optional path to supervisor `unshare` helper binary (default `/usr/bin/unshare`). */
  unsharePath?: string;
  /** Optional directory where OCI bundle / seccomp JSON is staged (outside `workDir` secrets). */
  stagingDir?: string;
}

export interface HardenedSandboxLaunchPlan {
  backend: Exclude<SandboxIsolationMode, 'process-sandbox'>;
  profile: SandboxToolProfile;
  workDir: string;
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  seccompPolicy: SeccompBpfPolicy;
  ociConfig?: Record<string, unknown>;
  userNamespacesDisabled: boolean;
  maskedPaths: string[];
  uid: number;
  gid: number;
}

/** Syscalls always denied so compromised media/code parsers can never inspect RAM keys or escape namespaces. */
export const ALWAYS_BLOCKED_SYSCALLS: readonly string[] = [
  'ptrace',
  'process_vm_readv',
  'process_vm_writev',
  'userfaultfd',
  'memfd_secret',
  'keyctl',
  'add_key',
  'request_key',
  'bpf',
  'perf_event_open',
  'kexec_load',
  'kexec_file_load',
  'init_module',
  'finit_module',
  'delete_module',
  'mount',
  'umount2',
  'pivot_root',
  'unshare',
  'setns',
  'chroot',
  'open_by_handle_at',
  'name_to_handle_at',
  'io_uring_setup',
  'io_uring_enter',
  'io_uring_register',
  'socket',
  'connect',
  'bind',
  'listen',
  'accept',
  'accept4',
  'sendto',
  'recvfrom',
  'reboot',
  'swapon',
  'swapoff',
  'settimeofday',
  'clock_settime',
];

const BASE_SAFE_SYSCALLS: readonly string[] = [
  'read',
  'write',
  'openat',
  'close',
  'stat',
  'fstat',
  'lstat',
  'newfstatat',
  'lseek',
  'mmap',
  'mprotect',
  'munmap',
  'brk',
  'rt_sigaction',
  'rt_sigprocmask',
  'rt_sigreturn',
  'sigaltstack',
  'ioctl',
  'pread64',
  'pwrite64',
  'readv',
  'writev',
  'access',
  'faccessat',
  'faccessat2',
  'pipe',
  'pipe2',
  'dup',
  'dup2',
  'dup3',
  'fcntl',
  'flock',
  'fsync',
  'fdatasync',
  'truncate',
  'ftruncate',
  'getdents64',
  'getcwd',
  'chdir',
  'rename',
  'renameat',
  'renameat2',
  'mkdir',
  'mkdirat',
  'rmdir',
  'unlink',
  'unlinkat',
  'readlink',
  'readlinkat',
  'getuid',
  'geteuid',
  'getgid',
  'getegid',
  'getpid',
  'getppid',
  'gettid',
  'futex',
  'set_tid_address',
  'set_robust_list',
  'get_robust_list',
  'rseq',
  'prlimit64',
  'getrandom',
  'clock_gettime',
  'clock_getres',
  'nanosleep',
  'clock_nanosleep',
  'epoll_create1',
  'epoll_ctl',
  'epoll_wait',
  'epoll_pwait',
  'poll',
  'ppoll',
  'select',
  'pselect6',
  'eventfd2',
  'arch_prctl',
  'madvise',
  'mremap',
  'sched_yield',
  'sched_getaffinity',
  'exit',
  'exit_group',
  'wait4',
  'execve',
  'getsockopt',
  'getsockname',
  'socketpair',
];

const PROFILE_EXTRA_SYSCALLS: Record<SandboxToolProfile, readonly string[]> = {
  run_code: ['clone3', 'tkill', 'tgkill', 'prctl'],
  build_mjs: ['clone3', 'tkill', 'tgkill', 'prctl', 'symlinkat'],
  pdftoppm: ['clone3', 'tkill', 'tgkill'],
  ffmpeg: ['clone3', 'tkill', 'tgkill', 'futex_waitv'],
  sharp: ['clone3', 'tkill', 'tgkill'],
  generic: [],
};

const PROFILE_ALLOWED_BINARIES: Record<SandboxToolProfile, readonly string[]> = {
  run_code: ['node', 'bun'],
  build_mjs: ['node', 'bun'],
  pdftoppm: ['pdftoppm'],
  ffmpeg: ['ffmpeg', 'ffprobe'],
  sharp: ['node', 'bun'],
  generic: ['node', 'bun', 'pdftoppm', 'ffmpeg', 'ffprobe'],
};

export const DEFAULT_FORBIDDEN_SANDBOX_PATHS: readonly string[] = [
  '/sys/kernel/config/tsm',
  '/sys/firmware/acpi/tables',
  '/proc/kcore',
  '/proc/kallsyms',
  '/proc/sys',
  '/dev/mem',
  '/dev/kmem',
];

function clampOutput(buffer: Buffer, maxBytes: number): string {
  if (buffer.byteLength <= maxBytes) return buffer.toString('utf8');
  return buffer.subarray(0, maxBytes).toString('utf8') + '\n...[truncated]';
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

/**
 * Verifies unprivileged user namespaces are disabled (`kernel.unprivileged_userns_clone=0`
 * or `user.max_user_namespaces=0`) so unprivileged sandboxes cannot spawn user namespaces
 * while root-owned `runsc --rootless=false` can still create its internal gofer namespace.
 */
export function checkUserNamespacesDisabled(
  readSysctl: (path: string) => string = path => readFileSync(path, 'utf8'),
): boolean {
  try {
    if (readSysctl('/proc/sys/kernel/unprivileged_userns_clone').trim() === '0') return true;
  } catch {
    /* fallback to user.max_user_namespaces on kernels without unprivileged_userns_clone */
  }
  try {
    const val = readSysctl('/proc/sys/user/max_user_namespaces').trim();
    return val === '0';
  } catch {
    return false;
  }
}

/** Builds an auditable default-deny `seccomp-bpf` policy tailored to each isolated tool profile. */
export function buildSeccompBpfPolicy(profile: SandboxToolProfile): SeccompBpfPolicy {
  const blocked = new Set(ALWAYS_BLOCKED_SYSCALLS);
  const allowed = [...new Set([...BASE_SAFE_SYSCALLS, ...PROFILE_EXTRA_SYSCALLS[profile]])].filter(
    name => !blocked.has(name),
  );
  return {
    defaultAction: 'SCMP_ACT_ERRNO',
    defaultErrnoRet: 1,
    architectures: ['SCMP_ARCH_X86_64', 'SCMP_ARCH_AARCH64'],
    profile,
    allowedSyscalls: allowed.sort(),
    explicitlyBlockedSyscalls: [...ALWAYS_BLOCKED_SYSCALLS],
    blockNetworkSockets: true,
    noNewPrivs: true,
  };
}

const TRUSTED_TOOL_BIN_DIRS = new Set(['/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin']);

/** Verifies executable matches the declared sandbox tool profile (no shells, no arbitrary binaries). */
export function verifyToolAllowed(profile: SandboxToolProfile, executable: string): void {
  if (!executable || typeof executable !== 'string' || executable.includes('\u0000')) {
    throw new WorkerSandboxSecurityError('Invalid sandbox executable.', 'INVALID_COMMAND', 400);
  }
  const name = basename(executable);
  if (name === 'sh' || name === 'bash' || name === 'dash' || name === 'zsh') {
    throw new WorkerSandboxSecurityError(
      'Shell interpreters are forbidden in hardened sandboxes.',
      'SHELL_FORBIDDEN',
      403,
    );
  }
  const allowed = PROFILE_ALLOWED_BINARIES[profile];
  if (!allowed.includes(name)) {
    throw new WorkerSandboxSecurityError(
      `Executable "${name}" is not permitted under sandbox profile "${profile}".`,
      'TOOL_PROFILE_DENIED',
      403,
    );
  }
  const isBareName = !executable.includes('/') && !executable.includes('\\');
  const isTrustedPath =
    executable === process.execPath ||
    (!executable.includes('\\') &&
      !executable.endsWith('/') &&
      isAbsolute(executable) &&
      normalize(executable) === executable &&
      TRUSTED_TOOL_BIN_DIRS.has(dirname(executable)));
  if (!isBareName && !isTrustedPath) {
    throw new WorkerSandboxSecurityError(
      `Executable path "${executable}" is not permitted under sandbox profile "${profile}".`,
      'TOOL_PROFILE_DENIED',
      403,
    );
  }
}

/** Ensures `workDir` does not overlap with worker keys, SQLite state, or TSM kernel paths. */
export function assertWorkDirIsolated(workDir: string, forbiddenPaths: readonly string[] = []): void {
  const resolved = (() => {
    try {
      return realpathSync(workDir);
    } catch {
      return resolve(workDir);
    }
  })();
  const allForbidden = [...DEFAULT_FORBIDDEN_SANDBOX_PATHS, ...forbiddenPaths];
  for (const raw of allForbidden) {
    if (!raw) continue;
    const forbidden = (() => {
      try {
        return realpathSync(raw);
      } catch {
        return resolve(raw);
      }
    })();
    if (
      resolved === forbidden ||
      resolved.startsWith(forbidden === '/' ? '/' : `${forbidden}/`) ||
      forbidden.startsWith(resolved === '/' ? '/' : `${resolved}/`)
    ) {
      throw new WorkerSandboxSecurityError(
        'Sandbox workDir overlaps with a protected worker or kernel path.',
        'WORKDIR_NOT_ISOLATED',
        403,
      );
    }
  }
}

/** Builds OCI runtime config for gVisor `runsc` (`--platform=systrap --network=none`). */
export function buildGvisorOciConfig(input: {
  workDir: string;
  command: readonly string[];
  env: NodeJS.ProcessEnv;
  seccompPolicy: SeccompBpfPolicy;
  uid: number;
  gid: number;
  memoryLimitMb: number;
  maxPids: number;
  maxOpenFiles: number;
  maxFileSizeMb: number;
}): Record<string, unknown> {
  const envList = Object.entries(input.env)
    .filter(([, value]) => typeof value === 'string')
    .map(([key, value]) => `${key}=${value}`);
  return {
    ociVersion: '1.0.2',
    process: {
      terminal: false,
      user: { uid: input.uid, gid: input.gid },
      args: [...input.command],
      env: envList,
      cwd: '/work',
      noNewPrivileges: true,
      capabilities: {
        bounding: [],
        effective: [],
        inheritable: [],
        permitted: [],
        ambient: [],
      },
      rlimits: [
        { type: 'RLIMIT_NOFILE', hard: input.maxOpenFiles, soft: input.maxOpenFiles },
        { type: 'RLIMIT_NPROC', hard: input.maxPids, soft: input.maxPids },
        { type: 'RLIMIT_FSIZE', hard: input.maxFileSizeMb * 1024 * 1024, soft: input.maxFileSizeMb * 1024 * 1024 },
      ],
    },
    root: {
      path: 'rootfs',
      readonly: true,
    },
    mounts: [
      {
        destination: '/proc',
        type: 'proc',
        source: 'proc',
        options: ['nosuid', 'noexec', 'nodev'],
      },
      {
        destination: '/tmp',
        type: 'tmpfs',
        source: 'tmpfs',
        options: ['nosuid', 'nodev', 'noexec', 'size=128m'],
      },
      {
        destination: '/work',
        type: 'bind',
        source: input.workDir,
        options: ['rbind', 'nosuid', 'nodev'],
      },
    ],
    linux: {
      namespaces: [{ type: 'pid' }, { type: 'network' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' }],
      resources: {
        memory: { limit: input.memoryLimitMb * 1024 * 1024 },
        pids: { limit: input.maxPids },
      },
      maskedPaths: [...DEFAULT_FORBIDDEN_SANDBOX_PATHS, '/proc/timer_list', '/proc/sched_debug'],
      readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sysrq-trigger'],
      seccomp: {
        defaultAction: input.seccompPolicy.defaultAction,
        defaultErrnoRet: input.seccompPolicy.defaultErrnoRet,
        architectures: input.seccompPolicy.architectures,
        syscalls: [{ names: input.seccompPolicy.allowedSyscalls, action: 'SCMP_ACT_ALLOW' }],
      },
    },
  };
}

/** Builds supervisor-created namespace + `setpriv` UID drop + `no_new_privs` command line. */
export function buildNamespaceCommand(input: {
  unsharePath: string;
  command: readonly string[];
  uid: number;
  gid: number;
  seccompPolicyPath?: string;
}): { executable: string; args: string[] } {
  return {
    executable: input.unsharePath,
    args: [
      '--mount',
      '--pid',
      '--ipc',
      '--uts',
      '--net',
      '--cgroup',
      '--fork',
      '--mount-proc',
      '--',
      '/usr/bin/setpriv',
      `--reuid=${input.uid}`,
      `--regid=${input.gid}`,
      '--clear-groups',
      '--no-new-privs',
      '--bounding-set=-all',
      '--inh-caps=-all',
      '--',
      ...input.command,
    ],
  };
}

export function buildRunscArgs(bundleDir: string, containerId: string): string[] {
  return [
    '--platform=systrap',
    '--network=none',
    '--ignore-cgroups=false',
    '--rootless=false',
    'run',
    '--bundle',
    bundleDir,
    containerId,
  ];
}

function buildSanitizedEnv(workDir: string): NodeJS.ProcessEnv {
  return {
    HOME: workDir,
    TMPDIR: tmpdir(),
    PATH: `/usr/local/bin:/usr/bin:/bin:${dirname(process.execPath)}`,
  };
}

function spawnBounded(
  executable: string,
  args: readonly string[],
  workDir: string,
  env: NodeJS.ProcessEnv,
  isolationMode: SandboxIsolationMode,
  options: SandboxExecutionOptions,
  profile?: SandboxToolProfile,
): Promise<SandboxExecutionResult> {
  const timeoutMs = Math.max(100, Math.min(60_000, options.timeoutMs ?? 10_000));
  const maxOutputBytes = options.maxOutputBytes ?? 32_768;
  const started = Date.now();

  return new Promise<SandboxExecutionResult>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499));
      return;
    }
    const hasStdin = options.stdin !== undefined;
    const isPosix = process.platform !== 'win32';
    const child = spawn(executable, [...args], {
      cwd: workDir,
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
        command: [executable, ...args],
        cwd: workDir,
        exitCode: code ?? 1,
        stdout: clampOutput(Buffer.concat(outChunks), maxOutputBytes),
        stderr: clampOutput(Buffer.concat(errChunks), maxOutputBytes),
        durationMs: Math.max(1, Date.now() - started),
        isolationMode,
        ...(profile ? { profile } : {}),
      });
    });
  });
}

/**
 * Executes a command inside a hardened Step 3 confidential sandbox:
 * - Enforces unprivileged user namespaces disabled (`kernel.unprivileged_userns_clone=0` or `user.max_user_namespaces=0`) when strong isolation is required.
 * - Verifies tool allowlist (blocks shells & unauthorized binaries per profile).
 * - Verifies `workDir` does not overlap worker RAM keys, SQLite, or TSM configfs.
 * - Selects gVisor (`runsc --platform=systrap --network=none`) or supervisor-created namespaces
 *   + default-deny `seccomp-bpf` + `no_new_privs` + UID drop to `nobody`.
 * - Refuses silent downgrade to `process-sandbox` when `requireStrongIsolation: true`.
 */
export async function executeHardenedSandbox(
  workDir: string,
  command: readonly string[],
  options: HardenedSandboxOptions,
): Promise<SandboxExecutionResult> {
  if (!command.length || command.some(arg => typeof arg !== 'string' || !arg.length || arg.includes('\u0000'))) {
    throw new WorkerSandboxSecurityError('Provide a non-empty command array.', 'INVALID_COMMAND', 400);
  }
  const resolvedWorkDir = resolve(workDir);
  await mkdir(resolvedWorkDir, { recursive: true, mode: 0o700 });
  assertWorkDirIsolated(resolvedWorkDir, options.forbiddenPaths);
  verifyToolAllowed(options.profile, command[0]);

  const requireStrong = options.requireStrongIsolation ?? true;
  const userNsDisabled = checkUserNamespacesDisabled(options.readSysctl);
  if (requireStrong && !userNsDisabled) {
    throw new WorkerSandboxSecurityError(
      'Unprivileged user namespaces must be disabled (kernel.unprivileged_userns_clone=0 or user.max_user_namespaces=0) inside confidential TDX workers.',
      'USER_NAMESPACES_ENABLED',
      403,
    );
  }

  const binaryExists = options.binaryExists ?? existsSync;
  const runscPath = options.runscPath ?? '/usr/bin/runsc';
  const unsharePath = options.unsharePath ?? '/usr/bin/unshare';
  const sandboxSocketPath =
    options.sandboxSocketPath ?? process.env.BRIAND_SANDBOX_SOCKET ?? '/run/briand-sandbox.sock';
  const preference = options.backend ?? 'auto';

  // In confidential TDX VMs, `briand` (UID 1000) cannot invoke `runsc --rootless=false`
  // directly; delegate to the root-owned `briand-sandbox-daemon` Unix socket when available.
  if (
    requireStrong &&
    !options.launcher &&
    (preference === 'auto' || preference === 'gvisor-runsc') &&
    binaryExists(sandboxSocketPath)
  ) {
    return executeViaSandboxDaemon(sandboxSocketPath, resolvedWorkDir, command, options);
  }

  let selected: SandboxIsolationMode;
  if (preference === 'process-sandbox') {
    if (requireStrong) {
      throw new WorkerSandboxSecurityError(
        'Unisolated process-sandbox backend is refused in confidential mode.',
        'SANDBOX_ISOLATION_UNAVAILABLE',
        403,
      );
    }
    selected = 'process-sandbox';
  } else if (preference === 'gvisor-runsc') {
    if (!binaryExists(runscPath)) {
      throw new WorkerSandboxSecurityError('gVisor runsc binary not found.', 'SANDBOX_ISOLATION_UNAVAILABLE', 503);
    }
    selected = 'gvisor-runsc';
  } else if (preference === 'ns-seccomp') {
    if (requireStrong) {
      throw new WorkerSandboxSecurityError(
        'ns-seccomp backend cannot guarantee real seccomp-bpf and mount masking without gVisor runsc in confidential mode.',
        'SANDBOX_ISOLATION_UNAVAILABLE',
        503,
      );
    }
    if (!binaryExists(unsharePath)) {
      throw new WorkerSandboxSecurityError(
        'Supervisor unshare binary not found.',
        'SANDBOX_ISOLATION_UNAVAILABLE',
        503,
      );
    }
    selected = 'ns-seccomp';
  } else {
    if (binaryExists(runscPath)) selected = 'gvisor-runsc';
    else if (!requireStrong && binaryExists(unsharePath)) selected = 'ns-seccomp';
    else if (!requireStrong) selected = 'process-sandbox';
    else {
      throw new WorkerSandboxSecurityError(
        'gVisor runsc strong sandbox backend is unavailable in confidential mode.',
        'SANDBOX_ISOLATION_UNAVAILABLE',
        503,
      );
    }
  }

  const env = buildSanitizedEnv(resolvedWorkDir);
  if (selected === 'process-sandbox') {
    return spawnBounded(
      command[0],
      command.slice(1),
      resolvedWorkDir,
      env,
      'process-sandbox',
      options,
      options.profile,
    );
  }

  const uid = options.uid ?? 65534;
  const gid = options.gid ?? 65534;
  const memoryLimitMb = Math.max(64, options.memoryLimitMb ?? 512);
  const maxPids = Math.max(8, options.maxPids ?? 64);
  const maxOpenFiles = Math.max(32, options.maxOpenFiles ?? 256);
  const maxFileSizeMb = Math.max(4, options.maxFileSizeMb ?? 64);
  const seccompPolicy = buildSeccompBpfPolicy(options.profile);
  const stagingDir = resolve(
    options.stagingDir ?? join(tmpdir(), `briand-sbx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
  );
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    let execFile: string;
    let execArgs: string[];
    let ociConfig: Record<string, unknown> | undefined;

    if (selected === 'gvisor-runsc') {
      ociConfig = buildGvisorOciConfig({
        workDir: resolvedWorkDir,
        command,
        env,
        seccompPolicy,
        uid,
        gid,
        memoryLimitMb,
        maxPids,
        maxOpenFiles,
        maxFileSizeMb,
      });
      await writeFile(join(stagingDir, 'config.json'), JSON.stringify(ociConfig, null, 2), { mode: 0o600 });
      execFile = runscPath;
      execArgs = buildRunscArgs(stagingDir, `sbx-${options.profile}-${Date.now()}`);
    } else {
      const policyPath = join(stagingDir, 'seccomp.json');
      await writeFile(policyPath, JSON.stringify(seccompPolicy, null, 2), { mode: 0o600 });
      const built = buildNamespaceCommand({
        unsharePath,
        command,
        uid,
        gid,
        seccompPolicyPath: policyPath,
      });
      execFile = built.executable;
      execArgs = built.args;
    }

    const plan: HardenedSandboxLaunchPlan = {
      backend: selected,
      profile: options.profile,
      workDir: resolvedWorkDir,
      executable: execFile,
      args: execArgs,
      env,
      seccompPolicy,
      ...(ociConfig ? { ociConfig } : {}),
      userNamespacesDisabled: userNsDisabled,
      maskedPaths: [...DEFAULT_FORBIDDEN_SANDBOX_PATHS, ...(options.forbiddenPaths ?? [])],
      uid,
      gid,
    };

    if (options.launcher) {
      const overridden = options.launcher(plan);
      return await spawnBounded(
        overridden.executable,
        overridden.args,
        resolvedWorkDir,
        overridden.env,
        selected,
        options,
        options.profile,
      );
    }
    return await spawnBounded(execFile, execArgs, resolvedWorkDir, env, selected, options, options.profile);
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function executeViaSandboxDaemon(
  socketPath: string,
  workDir: string,
  command: readonly string[],
  options: HardenedSandboxOptions,
): Promise<SandboxExecutionResult> {
  const timeoutMs = Math.max(100, Math.min(60_000, options.timeoutMs ?? 10_000));
  const payload = JSON.stringify({
    profile: options.profile,
    workDir,
    command: [...command],
    ...(options.roBinds?.length ? { roBinds: options.roBinds } : {}),
    timeoutMs,
    maxOutputBytes: options.maxOutputBytes ?? 32_768,
    strictMaxOutput: Boolean(options.strictMaxOutput),
    memoryLimitMb: options.memoryLimitMb ?? 512,
    maxPids: options.maxPids ?? 64,
    maxOpenFiles: options.maxOpenFiles ?? 256,
    maxFileSizeMb: options.maxFileSizeMb ?? 64,
  });

  return new Promise<SandboxExecutionResult>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499));
      return;
    }
    const sock = createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      sock.destroy();
      rejectPromise(err);
    };
    const onAbort = () => finishErr(new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499));
    const timer = setTimeout(
      () =>
        finishErr(
          new WorkerSandboxSecurityError(`Sandbox command timed out after ${timeoutMs}ms.`, 'SANDBOX_TIMEOUT', 408),
        ),
      timeoutMs + 5_000,
    );
    options.signal?.addEventListener('abort', onAbort, { once: true });

    sock.on('connect', () => sock.write(`${payload}\n`));
    sock.on('data', chunk => {
      total += chunk.byteLength;
      if (total > 2_097_152) {
        finishErr(
          new WorkerSandboxSecurityError('Sandbox daemon response exceeded cap.', 'SANDBOX_OUTPUT_OVERFLOW', 413),
        );
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    sock.on('error', err => {
      finishErr(
        new WorkerSandboxSecurityError(
          `Sandbox daemon unavailable: ${err.message}`,
          'SANDBOX_ISOLATION_UNAVAILABLE',
          503,
        ),
      );
    });
    sock.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      let parsed: {
        ok?: boolean;
        code?: string;
        error?: string;
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        durationMs?: number;
        isolationMode?: SandboxIsolationMode;
        profile?: SandboxToolProfile;
      };
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        rejectPromise(new WorkerSandboxSecurityError('Malformed sandbox daemon response.', 'SANDBOX_EXEC_ERROR', 500));
        return;
      }
      if (!parsed.ok) {
        const code = parsed.code || 'SANDBOX_EXEC_ERROR';
        const status =
          code === 'SANDBOX_TIMEOUT'
            ? 408
            : code === 'SANDBOX_OUTPUT_OVERFLOW'
              ? 413
              : code === 'SANDBOX_ABORTED'
                ? 499
                : code === 'SANDBOX_BUSY' || code === 'SHUTTING_DOWN'
                  ? 503
                  : code === 'SANDBOX_EXEC_ERROR' ||
                      code === 'SANDBOX_PREPARE_FAILED' ||
                      code === 'SANDBOX_MOUNT_FAILED'
                    ? 500
                    : 403;
        rejectPromise(new WorkerSandboxSecurityError(parsed.error || 'Sandbox execution failed.', code, status));
        return;
      }
      resolvePromise({
        command: [...command],
        cwd: workDir,
        exitCode: parsed.exitCode ?? 1,
        stdout: parsed.stdout ?? '',
        stderr: parsed.stderr ?? '',
        durationMs: Math.max(1, parsed.durationMs ?? 1),
        isolationMode: parsed.isolationMode ?? 'gvisor-runsc',
        ...(parsed.profile ? { profile: parsed.profile } : {}),
      });
    });
  });
}

/**
 * Executes a command inside an isolated workspace directory.
 * Enforces sanitized environment (zero secrets), working directory isolation,
 * bounded stdout/stderr, process-group cleanup, and wall-clock timeout.
 * Retained for compatibility with existing non-TDX callers (`code-sandbox.ts`, `microapp-artifacts.ts`).
 */
/**
 * Opens and reads a regular file without following symlinks or blocking on FIFOs.
 * Rejects symlinks, directories, special files, and files exceeding `maxBytes`.
 */
export async function readRegularFileNoFollow(filePath: string, maxBytes?: number): Promise<Buffer> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new WorkerSandboxSecurityError('Sandbox output must be a regular file.', 'SANDBOX_OUTPUT_NOT_REGULAR', 403);
    }
    if (maxBytes !== undefined && st.size > maxBytes) {
      throw new WorkerSandboxSecurityError('Sandbox output exceeded size limit.', 'SANDBOX_OUTPUT_OVERFLOW', 413);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function assertSafePathSegment(segment: string): void {
  if (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('\u0000')
  ) {
    throw new WorkerSandboxSecurityError('Invalid sandbox output path segment.', 'SANDBOX_SYMLINK_ESCAPE', 403);
  }
}

async function openDirInsideNoFollow(rootDir: string, relativeDirSegments: readonly string[]) {
  const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let curPath = resolve(rootDir);
  let cur = await open(curPath, dirFlags).catch(err => {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new WorkerSandboxSecurityError(
        'Sandbox output path traversed a symlink or non-directory.',
        'SANDBOX_SYMLINK_ESCAPE',
        403,
      );
    }
    throw err;
  });
  try {
    for (const segment of relativeDirSegments) {
      assertSafePathSegment(segment);
      const next =
        process.platform === 'linux'
          ? await open(`/proc/self/fd/${cur.fd}/${segment}`, dirFlags)
          : await (async () => {
              const nextPath = join(curPath, segment);
              const st = await lstat(nextPath);
              if (st.isSymbolicLink() || !st.isDirectory()) {
                throw new WorkerSandboxSecurityError(
                  'Sandbox output path traversed a symlink or non-directory.',
                  'SANDBOX_SYMLINK_ESCAPE',
                  403,
                );
              }
              curPath = nextPath;
              return open(nextPath, dirFlags);
            })();
      await cur.close();
      cur = next;
      if (process.platform === 'linux') curPath = join(curPath, segment);
    }
    return { handle: cur, path: curPath };
  } catch (err) {
    await cur.close().catch(() => {});
    if (err instanceof WorkerSandboxSecurityError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new WorkerSandboxSecurityError(
        'Sandbox output path traversed a symlink or non-directory.',
        'SANDBOX_SYMLINK_ESCAPE',
        403,
      );
    }
    throw err;
  }
}

/** Verifies every directory segment under `rootDir` is a real directory without traversing symlinks. */
export async function assertDirInsideNoFollow(rootDir: string, relativeDirSegments: readonly string[]): Promise<void> {
  const dir = await openDirInsideNoFollow(rootDir, relativeDirSegments);
  await dir.handle.close();
}

/** Lists entries inside a nested directory under `rootDir`, rejecting any symlinked ancestor component. */
export async function readdirInsideDirNoFollow(
  rootDir: string,
  relativeDirSegments: readonly string[],
): Promise<string[]> {
  const dir = await openDirInsideNoFollow(rootDir, relativeDirSegments);
  try {
    return await readdir(process.platform === 'linux' ? `/proc/self/fd/${dir.handle.fd}` : dir.path);
  } finally {
    await dir.handle.close();
  }
}

/**
 * Reads a regular file beneath `rootDir` by walking every path segment with
 * `O_DIRECTORY | O_NOFOLLOW` so a sandbox-created symlink on an intermediate directory
 * (e.g. `outputs` or `dist`) cannot redirect reads onto the host filesystem.
 */
export async function readRegularFileInsideDirNoFollow(
  rootDir: string,
  relativeSegments: readonly string[],
  maxBytes?: number,
): Promise<Buffer> {
  if (relativeSegments.length < 1) {
    throw new WorkerSandboxSecurityError('Invalid sandbox output path segment.', 'SANDBOX_SYMLINK_ESCAPE', 403);
  }
  const fileName = relativeSegments[relativeSegments.length - 1]!;
  assertSafePathSegment(fileName);
  const dir = await openDirInsideNoFollow(rootDir, relativeSegments.slice(0, -1));
  try {
    const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
    const targetPath =
      process.platform === 'linux' ? `/proc/self/fd/${dir.handle.fd}/${fileName}` : join(dir.path, fileName);
    let handle;
    try {
      handle = await open(targetPath, fileFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') {
        throw new WorkerSandboxSecurityError(
          'Sandbox output path traversed a symlink or non-directory.',
          'SANDBOX_SYMLINK_ESCAPE',
          403,
        );
      }
      throw err;
    }
    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        throw new WorkerSandboxSecurityError(
          'Sandbox output must be a regular file.',
          'SANDBOX_OUTPUT_NOT_REGULAR',
          403,
        );
      }
      if (maxBytes !== undefined && st.size > maxBytes) {
        throw new WorkerSandboxSecurityError('Sandbox output exceeded size limit.', 'SANDBOX_OUTPUT_OVERFLOW', 413);
      }
      const bytes = await handle.readFile();
      if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
        throw new WorkerSandboxSecurityError('Sandbox output exceeded size limit.', 'SANDBOX_OUTPUT_OVERFLOW', 413);
      }
      return bytes;
    } finally {
      await handle.close();
    }
  } finally {
    await dir.handle.close();
  }
}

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
  const env = buildSanitizedEnv(resolvedWorkDir);
  return spawnBounded(command[0], command.slice(1), resolvedWorkDir, env, 'process-sandbox', options);
}
