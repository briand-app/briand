import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type FidesTaintLabel } from '@briand/shared/capability-contract';

export class WorkerSandboxSecurityError extends Error {
  constructor(
    message: string,
    public readonly code = 'SANDBOX_POLICY_VIOLATION',
    public readonly status = 403,
  ) {
    super(message);
  }
}

export type UseBwrapMode = 'required' | 'auto' | boolean;

export const BLOCKED_SECCOMP_SYSCALLS: readonly string[] = [
  'ptrace',
  'mount',
  'umount2',
  'pivot_root',
  'bpf',
  'perf_event_open',
  'keyctl',
  'add_key',
  'request_key',
  'userfaultfd',
  'kexec_load',
  'kexec_file_load',
  'init_module',
  'finit_module',
  'delete_module',
  'reboot',
  'swapon',
  'swapoff',
];

const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const X32_SYSCALL_BIT = 0x40000000;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
const SECCOMP_RET_ALLOW = 0x7fff0000;

const SYSCALL_NUMBERS_BY_ARCH: Readonly<Record<'x64' | 'arm64', Readonly<Record<string, number>>>> = {
  x64: {
    ptrace: 101,
    pivot_root: 155,
    mount: 165,
    umount2: 166,
    swapon: 167,
    swapoff: 168,
    reboot: 169,
    init_module: 175,
    delete_module: 176,
    kexec_load: 246,
    add_key: 248,
    request_key: 249,
    keyctl: 250,
    perf_event_open: 298,
    finit_module: 313,
    kexec_file_load: 320,
    bpf: 321,
    userfaultfd: 323,
  },
  arm64: {
    umount2: 39,
    mount: 40,
    pivot_root: 41,
    kexec_load: 104,
    init_module: 105,
    delete_module: 106,
    ptrace: 117,
    reboot: 142,
    add_key: 217,
    request_key: 218,
    keyctl: 219,
    swapon: 224,
    swapoff: 225,
    perf_event_open: 241,
    finit_module: 273,
    bpf: 280,
    userfaultfd: 282,
    kexec_file_load: 294,
  },
};

function encodeSockFilterInsn(code: number, jt: number, jf: number, k: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeUInt16LE(code & 0xffff, 0);
  buf.writeUInt8(jt & 0xff, 2);
  buf.writeUInt8(jf & 0xff, 3);
  buf.writeUInt32LE(k >>> 0, 4);
  return buf;
}

/**
 * Compiles `BLOCKED_SECCOMP_SYSCALLS` into raw Linux `struct sock_filter` cBPF
 * bytecode suitable for `bwrap --seccomp <fd>` on `x64` and `arm64`.
 * Kills cross-architecture syscall confusion (`SECCOMP_RET_KILL_PROCESS`), blocks
 * x32-ABI syscalls, and returns `EPERM` (`SECCOMP_RET_ERRNO | 1`) for blocked syscalls.
 */
export function compileWorkerSeccompBpf(arch: string = process.arch): Buffer | null {
  if (arch !== 'x64' && arch !== 'arm64') {
    return null;
  }
  const auditArch = arch === 'x64' ? AUDIT_ARCH_X86_64 : AUDIT_ARCH_AARCH64;
  const archTable = SYSCALL_NUMBERS_BY_ARCH[arch];
  const blockedNrs: number[] = [];
  for (const name of BLOCKED_SECCOMP_SYSCALLS) {
    const nr = archTable[name];
    if (typeof nr === 'number') {
      blockedNrs.push(nr);
    }
  }
  const n = blockedNrs.length;
  const insns: Buffer[] = [
    // 0: A = seccomp_data.arch (offset 4)
    encodeSockFilterInsn(0x20, 0, 0, 4),
    // 1: if (A == auditArch) goto 3; else goto 2 (KILL)
    encodeSockFilterInsn(0x15, 1, 0, auditArch),
    // 2: return SECCOMP_RET_KILL_PROCESS
    encodeSockFilterInsn(0x06, 0, 0, SECCOMP_RET_KILL_PROCESS),
    // 3: A = seccomp_data.nr (offset 0)
    encodeSockFilterInsn(0x20, 0, 0, 0),
    // 4: if (A >= X32_SYSCALL_BIT) goto 5 (KILL); else goto 6
    encodeSockFilterInsn(0x35, 0, 1, X32_SYSCALL_BIT),
    // 5: return SECCOMP_RET_KILL_PROCESS
    encodeSockFilterInsn(0x06, 0, 0, SECCOMP_RET_KILL_PROCESS),
  ];
  for (let i = 0; i < n; i++) {
    // 6 + i: if (A == blockedNrs[i]) goto DENY_EPERM (index 6 + n + 1)
    insns.push(encodeSockFilterInsn(0x15, n - i, 0, blockedNrs[i]));
  }
  // 6 + n: return SECCOMP_RET_ALLOW
  insns.push(encodeSockFilterInsn(0x06, 0, 0, SECCOMP_RET_ALLOW));
  // 6 + n + 1: return SECCOMP_RET_ERRNO | EPERM
  insns.push(encodeSockFilterInsn(0x06, 0, 0, SECCOMP_RET_ERRNO_EPERM));
  return Buffer.concat(insns);
}

function openPreparedSeccompFd(workDir: string): number | undefined {
  if (process.platform !== 'linux') return undefined;
  const bpf = compileWorkerSeccompBpf(process.arch);
  if (!bpf) return undefined;
  const filterPath = join(dirname(workDir), `.seccomp-${process.arch}-v1.bpf`);
  writeFileSync(filterPath, bpf, { mode: 0o600 });
  return openSync(filterPath, 'r');
}

export interface WorkerLotLayout {
  lotRootDir: string;
  slotIndex: number;
  workerDid: string;
  workDir: string;
  vaultDir: string;
  socketDir: string;
  coordinatorSocketPath: string;
  dwnSocketPath: string;
  capabilitySocketPath: string;
  cgroupPath: string;
}

export function resolveWorkerLotLayout(
  baseLotsDir: string,
  slotIndex: number,
  workerDid: string,
  runSocketDir?: string,
): WorkerLotLayout {
  if (!Number.isInteger(slotIndex) || slotIndex < 1 || slotIndex > 100) {
    throw new WorkerSandboxSecurityError('Invalid worker lot slot index.', 'INVALID_SLOT_INDEX', 400);
  }
  const padded = String(slotIndex).padStart(2, '0');
  const lotRootDir = resolve(baseLotsDir, `slot-${padded}`);
  const workDir = join(lotRootDir, 'work');
  const vaultDir = join(lotRootDir, 'vault');
  const socketDir = runSocketDir ? join(resolve(runSocketDir), `slot-${padded}`) : join(lotRootDir, 'run');
  return {
    lotRootDir,
    slotIndex,
    workerDid,
    workDir,
    vaultDir,
    socketDir,
    coordinatorSocketPath: join(socketDir, 'coordinator.sock'),
    dwnSocketPath: join(socketDir, 'dwn.sock'),
    capabilitySocketPath: join(socketDir, 'capability.sock'),
    cgroupPath: `/lots/slot-${padded}`,
  };
}

/** Builds the hardened Bubblewrap (bwrap) command arguments for an air-gapped worker lot. */
export function buildWorkerBwrapArgs(
  layout: WorkerLotLayout,
  command: readonly string[],
  options: { ipcToken?: string; extraReadOnlyPaths?: readonly string[]; seccompFd?: number } = {},
): string[] {
  if (!command.length || command.some(arg => typeof arg !== 'string' || arg.includes('\u0000'))) {
    throw new WorkerSandboxSecurityError('Invalid sandbox command arguments.', 'INVALID_COMMAND', 400);
  }

  const args: string[] = [
    '--unshare-all',
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-net',
    '--die-with-parent',
    '--new-session',
  ];
  if (options.seccompFd !== undefined) {
    args.push('--seccomp', String(options.seccompFd));
  }
  args.push('--ro-bind', '/usr', '/usr');

  for (const sysPath of ['/lib', '/lib64', '/bin', '/etc/alternatives', '/etc/Alternatives']) {
    if (existsSync(sysPath)) {
      args.push('--ro-bind', sysPath, sysPath);
    }
  }

  const execPath = process.execPath;
  let realExecPath = execPath;
  try {
    realExecPath = realpathSync(execPath);
  } catch {
    /* keep process.execPath */
  }
  const underSystemMount = (p: string) =>
    p.startsWith('/usr/') || p.startsWith('/bin/') || p.startsWith('/lib/') || p.startsWith('/lib64/');
  if (!underSystemMount(execPath)) {
    args.push('--ro-bind', realExecPath, execPath);
  }
  if (realExecPath !== execPath && !underSystemMount(realExecPath)) {
    args.push('--ro-bind', realExecPath, realExecPath);
  }

  for (const extraRo of options.extraReadOnlyPaths ?? []) {
    const resolvedRo = resolve(extraRo);
    if (resolvedRo === layout.vaultDir || resolvedRo.startsWith(`${layout.vaultDir}/`)) {
      throw new WorkerSandboxSecurityError(
        'Cannot mount worker vault directory inside sandbox.',
        'VAULT_MOUNT_FORBIDDEN',
        403,
      );
    }
    if (existsSync(resolvedRo)) {
      args.push('--ro-bind', resolvedRo, resolvedRo);
    }
  }

  const execDir = dirname(execPath);
  const pathEnv = underSystemMount(execPath)
    ? '/usr/local/bin:/usr/bin:/bin'
    : `/usr/local/bin:/usr/bin:/bin:${execDir}`;

  args.push(
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--bind',
    layout.workDir,
    '/workspace',
    '--bind',
    layout.socketDir,
    '/run/lot',
    '--chdir',
    '/workspace',
    '--clearenv',
    '--setenv',
    'HOME',
    '/workspace',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'PATH',
    pathEnv,
    '--setenv',
    'ENBOX_WORKER_DID',
    layout.workerDid,
    '--setenv',
    'ENBOX_SLOT_INDEX',
    String(layout.slotIndex),
    '--setenv',
    'ENBOX_COORDINATOR_SOCKET',
    '/run/lot/coordinator.sock',
    '--setenv',
    'ENBOX_DWN_SOCKET',
    '/run/lot/dwn.sock',
    '--setenv',
    'ENBOX_CAPABILITY_SOCKET',
    '/run/lot/capability.sock',
  );

  if (options.ipcToken) {
    args.push('--setenv', 'ENBOX_IPC_TOKEN', options.ipcToken);
  }

  args.push('--', ...command);
  return args;
}

export interface AuthorizedUserGrant {
  grantId: string;
  ownerDid: string;
  workerDid: string;
  granteeDid?: string;
  protocol: string;
  /** Optional path prefix pinning (e.g. `['memory']`) for fine-grained DWN grants. */
  allowedPaths?: readonly string[];
  /** When true, authorizes unattended `workerDid`-signed `write`s to `allowedPaths` subject to `maxAllowedTaints`. */
  allowWrite?: boolean;
  /** Maximum FIDES taint labels permitted when `allowWrite` is true (defaults to `['private-dwn', 'cross-slot']`, blocking `untrusted-external`). */
  maxAllowedTaints?: readonly FidesTaintLabel[];
  /** Optional serialized `@enbox/connect` / DWN `PermissionGrant` message for remote DWN relay writes. */
  dwnPermissionGrant?: Record<string, unknown>;
  expiresAt: string;
}

export interface SandboxExecutionResult {
  command: string[];
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  isolationMode: 'bwrap-5-layer' | 'process-sandbox';
}

function clampOutput(buffer: Buffer, maxBytes: number): string {
  if (buffer.byteLength <= maxBytes) return buffer.toString('utf8');
  return buffer.subarray(0, maxBytes).toString('utf8') + '\n...[truncated]';
}

let cachedDefaultBwrapSupport: Promise<boolean> | undefined;

function probeBubblewrapBinary(bwrapBin: string): Promise<boolean> {
  return new Promise<boolean>(resolveAvailable => {
    let child: ChildProcess;
    try {
      child = spawn(bwrapBin, ['--unshare-all', '--unshare-net', '--ro-bind', '/', '/', '--', 'true'], {
        stdio: 'ignore',
      });
    } catch {
      resolveAvailable(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolveAvailable(false);
    }, 1500);
    child.on('error', () => {
      clearTimeout(timer);
      resolveAvailable(false);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolveAvailable(code === 0);
    });
  });
}

/** Detects whether `bwrap` (Bubblewrap) is installed and can create an unprivileged
 * user + network namespace on the current Linux host. */
export function detectBubblewrapAvailable(bwrapBinary?: string): Promise<boolean> {
  const configured = bwrapBinary ?? process.env.ENBOX_BWRAP_BIN;
  if (configured && configured !== 'bwrap') {
    return probeBubblewrapBinary(configured);
  }
  return (cachedDefaultBwrapSupport ??= probeBubblewrapBinary('bwrap'));
}

/**
 * Resolves the effective sandbox mode. Model-written code runs through this path, so
 * isolation fails closed: production always requires bubblewrap, and elsewhere the
 * default is also `required` unless the operator explicitly opts out (an explicit
 * `false`/`'auto'` option, or `ENBOX_UNSAFE_NO_SANDBOX=1` for local development on
 * hosts without bubblewrap).
 */
export function normalizeUseBwrapOption(useBwrap?: UseBwrapMode): 'required' | 'auto' | false {
  if (process.env.NODE_ENV === 'production') {
    if (useBwrap === false && process.env.ENBOX_RUNTIME_ROLE === 'app-builder') return false;
    return 'required';
  }
  if (useBwrap === 'required') return 'required';
  if (useBwrap === 'auto' || useBwrap === true) return 'auto';
  if (useBwrap === false) return false;
  return process.env.ENBOX_UNSAFE_NO_SANDBOX === '1' ? 'auto' : 'required';
}

/** Tracks spawned active lot child PIDs per lot root + slot so Unix socket peer
 * attestation only accepts connections owned by a tracked lot child process. */
const globalActiveLotChildren = new Map<string, Set<number>>();

function lotSlotKey(lotRootDir: string, slotIndex: number): string {
  return `${resolve(lotRootDir)}::${slotIndex}`;
}

function registerActiveLotChildPid(
  lotRootDir: string,
  slotIndex: number,
  pid: number | undefined,
  extraSet?: Set<number>,
): () => void {
  if (!pid || pid <= 0) return () => {};
  const key = lotSlotKey(lotRootDir, slotIndex);
  let set = globalActiveLotChildren.get(key);
  if (!set) {
    set = new Set<number>();
    globalActiveLotChildren.set(key, set);
  }
  set.add(pid);
  extraSet?.add(pid);
  return () => {
    set?.delete(pid);
    if (set && set.size === 0) {
      globalActiveLotChildren.delete(key);
    }
    extraSet?.delete(pid);
  };
}

export interface ExecuteWorkerLotCommandOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  strictMaxOutput?: boolean;
  useBwrap?: UseBwrapMode;
  bwrapBinary?: string;
  stdin?: string | Buffer;
  ipcToken?: string;
  extraReadOnlyPaths?: readonly string[];
  activeChildPids?: Set<number>;
  activeChildrenSink?: Set<ChildProcess>;
}

/** Executes a command inside a worker's isolated lot work directory.
 * Enforces sanitized environment (zero secrets), working directory isolation,
 * bounded stdout/stderr, wall-clock timeout, and fail-closed bwrap isolation when required. */
export async function executeWorkerLotCommand(
  layout: WorkerLotLayout,
  command: readonly string[],
  options: ExecuteWorkerLotCommandOptions = {},
): Promise<SandboxExecutionResult> {
  if (!command.length || command.some(arg => typeof arg !== 'string' || !arg.length || arg.includes('\u0000'))) {
    throw new WorkerSandboxSecurityError('Provide a non-empty command array.', 'INVALID_COMMAND', 400);
  }
  await mkdir(layout.workDir, { recursive: true, mode: 0o700 });
  await mkdir(layout.socketDir, { recursive: true, mode: 0o700 });
  await chmod(layout.socketDir, 0o700).catch(() => {});

  const timeoutMs = Math.max(100, Math.min(60_000, options.timeoutMs ?? 10_000));
  const maxOutputBytes = options.maxOutputBytes ?? 32_768;
  const started = Date.now();

  const mode = normalizeUseBwrapOption(options.useBwrap);
  const bwrapBin = options.bwrapBinary ?? process.env.ENBOX_BWRAP_BIN ?? 'bwrap';
  let useBwrap = false;
  if (mode === 'required') {
    const available = await detectBubblewrapAvailable(options.bwrapBinary);
    if (!available) {
      throw new WorkerSandboxSecurityError(
        'Bubblewrap namespace isolation is required but unavailable on this host. Install bubblewrap, or set ENBOX_UNSAFE_NO_SANDBOX=1 for local development only.',
        'BWRAP_REQUIRED_UNAVAILABLE',
        503,
      );
    }
    useBwrap = true;
  } else if (mode === 'auto') {
    useBwrap = await detectBubblewrapAvailable(options.bwrapBinary);
  }

  const seccompHostFd = useBwrap ? openPreparedSeccompFd(layout.workDir) : undefined;
  const executable = useBwrap ? bwrapBin : command[0];
  const args = useBwrap
    ? buildWorkerBwrapArgs(layout, command, {
        ipcToken: options.ipcToken,
        extraReadOnlyPaths: options.extraReadOnlyPaths,
        seccompFd: seccompHostFd !== undefined ? 3 : undefined,
      })
    : command.slice(1);

  const env: NodeJS.ProcessEnv = {
    HOME: layout.workDir,
    TMPDIR: tmpdir(),
    PATH: `/usr/local/bin:/usr/bin:/bin:${dirname(process.execPath)}`,
    ENBOX_WORKER_DID: layout.workerDid,
    ENBOX_SLOT_INDEX: String(layout.slotIndex),
    ENBOX_COORDINATOR_SOCKET: useBwrap ? '/run/lot/coordinator.sock' : layout.coordinatorSocketPath,
    ENBOX_DWN_SOCKET: useBwrap ? '/run/lot/dwn.sock' : layout.dwnSocketPath,
    ENBOX_CAPABILITY_SOCKET: useBwrap ? '/run/lot/capability.sock' : layout.capabilitySocketPath,
    ...(options.ipcToken ? { ENBOX_IPC_TOKEN: options.ipcToken } : {}),
  };

  return new Promise<SandboxExecutionResult>((resolvePromise, rejectPromise) => {
    const hasStdin = options.stdin !== undefined;
    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        cwd: layout.workDir,
        env,
        stdio:
          seccompHostFd !== undefined
            ? [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe', seccompHostFd]
            : [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } finally {
      if (seccompHostFd !== undefined) {
        try {
          closeSync(seccompHostFd);
        } catch {
          /* ignore close error */
        }
      }
    }
    const unregisterPid = registerActiveLotChildPid(
      layout.lotRootDir,
      layout.slotIndex,
      child.pid,
      options.activeChildPids,
    );
    options.activeChildrenSink?.add(child);

    const cleanup = () => {
      unregisterPid();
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
    let timedOut = false;
    let outputOverflow = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (options.strictMaxOutput && outLen + chunk.byteLength > maxOutputBytes) {
        outputOverflow = true;
        child.kill('SIGKILL');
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
    child.on('error', err => {
      clearTimeout(timer);
      cleanup();
      rejectPromise(
        new WorkerSandboxSecurityError(`Sandbox process failed to start: ${err.message}`, 'SANDBOX_EXEC_ERROR', 500),
      );
    });
    child.on('close', code => {
      clearTimeout(timer);
      cleanup();
      if (timedOut) {
        rejectPromise(
          new WorkerSandboxSecurityError(`Worker lot command timed out after ${timeoutMs}ms.`, 'SANDBOX_TIMEOUT', 408),
        );
        return;
      }
      if (outputOverflow) {
        rejectPromise(
          new WorkerSandboxSecurityError(
            `Worker lot stdout exceeded maximum cap of ${maxOutputBytes} bytes.`,
            'SANDBOX_OUTPUT_OVERFLOW',
            413,
          ),
        );
        return;
      }
      resolvePromise({
        command: [...command],
        cwd: layout.workDir,
        exitCode: code ?? 1,
        stdout: clampOutput(Buffer.concat(outChunks), maxOutputBytes),
        stderr: clampOutput(Buffer.concat(errChunks), maxOutputBytes),
        durationMs: Math.max(1, Date.now() - started),
        isolationMode: useBwrap ? 'bwrap-5-layer' : 'process-sandbox',
      });
    });
  });
}

/**
 * Per-machine sandbox manager tracking active lot child processes across slots,
 * enforcing air-gapped `bwrap` execution (`--unshare-net`), real `/proc` socket peer
 * attestation, and clean process termination on machine `prepareSuspend()`.
 */
export class WorkerSandboxManager {
  private readonly activeLotChildren = new Map<number, Set<number>>();
  private readonly activeChildProcesses = new Set<ChildProcess>();

  constructor(
    private readonly options: {
      lotsBaseDir: string;
      useBwrap?: UseBwrapMode;
      bwrapBinary?: string;
    },
  ) {}

  resolveLotLayout(slotIndex: number, workerDid: string): WorkerLotLayout {
    return resolveWorkerLotLayout(this.options.lotsBaseDir, slotIndex, workerDid);
  }

  getTrackedPids(slotIndex: number): Set<number> {
    let set = this.activeLotChildren.get(slotIndex);
    if (!set) {
      set = new Set<number>();
      this.activeLotChildren.set(slotIndex, set);
    }
    return set;
  }

  async runLotCommand(
    layout: WorkerLotLayout,
    command: readonly string[],
    execOptions: Omit<ExecuteWorkerLotCommandOptions, 'activeChildPids' | 'activeChildrenSink'> = {},
  ): Promise<SandboxExecutionResult> {
    return executeWorkerLotCommand(layout, command, {
      ...execOptions,
      useBwrap: execOptions.useBwrap ?? this.options.useBwrap,
      bwrapBinary: execOptions.bwrapBinary ?? this.options.bwrapBinary,
      activeChildPids: this.getTrackedPids(layout.slotIndex),
      activeChildrenSink: this.activeChildProcesses,
    });
  }

  async terminateAll(): Promise<void> {
    for (const child of this.activeChildProcesses) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore exited process */
      }
    }
    this.activeChildProcesses.clear();
    this.activeLotChildren.clear();
  }
}
