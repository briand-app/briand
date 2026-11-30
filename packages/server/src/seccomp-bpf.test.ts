import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compileWorkerSeccompBpf,
  detectBubblewrapAvailable,
  executeWorkerLotCommand,
  resolveWorkerLotLayout,
} from './worker-sandbox.js';

const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
const SECCOMP_RET_ALLOW = 0x7fff0000;

/**
 * Minimal deterministic Linux classic BPF (`struct sock_filter`) evaluator over
 * `struct seccomp_data { int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6]; }`.
 */
function evaluateSeccompCbpf(program: Buffer, syscallNr: number, arch: number): number {
  assert.equal(program.byteLength % 8, 0, 'cBPF program must be a multiple of 8-byte sock_filter instructions');
  const seccompData = Buffer.alloc(64);
  seccompData.writeUInt32LE(syscallNr >>> 0, 0);
  seccompData.writeUInt32LE(arch >>> 0, 4);

  const insnCount = program.byteLength / 8;
  let pc = 0;
  let acc = 0;
  let steps = 0;

  while (pc < insnCount) {
    if (++steps > 1024) {
      throw new Error('cBPF program exceeded step bound');
    }
    const offset = pc * 8;
    const code = program.readUInt16LE(offset);
    const jt = program.readUInt8(offset + 2);
    const jf = program.readUInt8(offset + 3);
    const k = program.readUInt32LE(offset + 4);

    if (code === 0x20) {
      // BPF_LD | BPF_W | BPF_ABS
      acc = seccompData.readUInt32LE(k);
      pc += 1;
    } else if (code === 0x15) {
      // BPF_JMP | BPF_JEQ | BPF_K
      pc += (acc >>> 0) === (k >>> 0) ? 1 + jt : 1 + jf;
    } else if (code === 0x35) {
      // BPF_JMP | BPF_JGE | BPF_K
      pc += (acc >>> 0) >= (k >>> 0) ? 1 + jt : 1 + jf;
    } else if (code === 0x06) {
      // BPF_RET | BPF_K
      return k >>> 0;
    } else {
      throw new Error(`Unsupported cBPF opcode 0x${code.toString(16)} at pc=${pc}`);
    }
  }
  throw new Error('cBPF program fell off end without BPF_RET');
}

test('compileWorkerSeccompBpf generates valid x64 and arm64 cBPF filters blocking dangerous syscalls with EPERM and killing foreign ABI calls', () => {
  const x64Prog = compileWorkerSeccompBpf('x64');
  const arm64Prog = compileWorkerSeccompBpf('arm64');

  assert.ok(x64Prog && x64Prog.byteLength >= 32 && x64Prog.byteLength % 8 === 0);
  assert.ok(arm64Prog && arm64Prog.byteLength >= 32 && arm64Prog.byteLength % 8 === 0);

  // 1. Foreign architecture is killed immediately (SECCOMP_RET_KILL_PROCESS)
  assert.equal(evaluateSeccompCbpf(x64Prog, 0, AUDIT_ARCH_AARCH64), SECCOMP_RET_KILL_PROCESS);
  assert.equal(evaluateSeccompCbpf(arm64Prog, 0, AUDIT_ARCH_X86_64), SECCOMP_RET_KILL_PROCESS);

  // 2. x32 ABI bit (0x40000000) on x86_64 is killed immediately to prevent syscall-table confusion
  assert.equal(evaluateSeccompCbpf(x64Prog, 0x40000000 | 1, AUDIT_ARCH_X86_64), SECCOMP_RET_KILL_PROCESS);

  // 3. Blocked syscalls on x64 return SECCOMP_RET_ERRNO | EPERM
  const x64Blocked = [
    101, // ptrace
    155, // pivot_root
    165, // mount
    166, // umount2
    169, // reboot
    175, // init_module
    246, // kexec_load
    250, // keyctl
    298, // perf_event_open
    321, // bpf
    323, // userfaultfd
  ];
  for (const nr of x64Blocked) {
    assert.equal(
      evaluateSeccompCbpf(x64Prog, nr, AUDIT_ARCH_X86_64),
      SECCOMP_RET_ERRNO_EPERM,
      `Expected x64 syscall nr=${nr} to return EPERM`,
    );
  }

  // 4. Blocked syscalls on arm64 return SECCOMP_RET_ERRNO | EPERM
  const arm64Blocked = [
    40, // mount
    41, // pivot_root
    105, // init_module
    117, // ptrace
    219, // keyctl
    241, // perf_event_open
    280, // bpf
    282, // userfaultfd
  ];
  for (const nr of arm64Blocked) {
    assert.equal(
      evaluateSeccompCbpf(arm64Prog, nr, AUDIT_ARCH_AARCH64),
      SECCOMP_RET_ERRNO_EPERM,
      `Expected arm64 syscall nr=${nr} to return EPERM`,
    );
  }

  // 5. Benign POSIX/V8 syscalls return SECCOMP_RET_ALLOW
  for (const allowedNr of [0, 1, 3, 9, 12, 39, 202, 231, 257]) {
    assert.equal(evaluateSeccompCbpf(x64Prog, allowedNr, AUDIT_ARCH_X86_64), SECCOMP_RET_ALLOW);
  }
  for (const allowedNr of [56, 63, 64, 94, 98, 214, 222]) {
    assert.equal(evaluateSeccompCbpf(arm64Prog, allowedNr, AUDIT_ARCH_AARCH64), SECCOMP_RET_ALLOW);
  }
});

test('executeWorkerLotCommand attaches live kernel SECCOMP_MODE_FILTER (--seccomp 3) inside bubblewrap', async t => {
  const bwrapAvailable = await detectBubblewrapAvailable();
  if (!bwrapAvailable) {
    t.skip('bubblewrap with unprivileged user namespaces is not available on this host');
    return;
  }

  const baseDir = await mkdtemp(join(tmpdir(), 'enbox-seccomp-lot-'));
  try {
    const layout = resolveWorkerLotLayout(baseDir, 1, 'did:jwk:seccomp-test-worker');
    await mkdir(layout.workDir, { recursive: true });
    await mkdir(layout.socketDir, { recursive: true });

    // Read /proc/self/status inside the bwrap container to verify kernel Seccomp: 2 (SECCOMP_MODE_FILTER)
    const res = await executeWorkerLotCommand(
      layout,
      ['cat', '/proc/self/status'],
      { useBwrap: 'required', timeoutMs: 5_000 },
    );

    assert.equal(res.exitCode, 0, `Expected exit 0, stderr: ${res.stderr}`);
    assert.equal(res.isolationMode, 'bwrap-5-layer');
    const seccompMatch = /^Seccomp:\s*(\d+)/m.exec(res.stdout);
    const seccompMode = seccompMatch ? Number(seccompMatch[1]) : -1;
    assert.equal(
      seccompMode,
      2,
      'Expected Linux kernel Seccomp mode 2 (SECCOMP_MODE_FILTER) inside sandboxed worker lot',
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
