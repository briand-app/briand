import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { computeReportDataCommitment, encodeBase64Url, generateChallengeB, sha256Hex } from './confidential-channel.js';
import {
  ConfidentialSecurityError,
  type AttestationEvidenceBundle,
  type ConfidentialChannelRole,
  type SignedReleaseManifest,
  type TdxQuoteCollateralBundle,
} from './confidential-contracts.js';

export { checkClockSanity } from '@briand/shared/confidential-attestation';

export interface TdxQuoteResult {
  quote: Uint8Array;
  ccel?: Uint8Array;
  ccelTable?: Uint8Array;
  collateral: TdxQuoteCollateralBundle;
  source: 'configfs-tsm';
  isHardwareBacked: boolean;
}

export interface TdxQuoteProvider {
  readonly isHardwareBacked: boolean;
  getQuote(reportData64: Uint8Array): Promise<TdxQuoteResult>;
}

/**
 * Trims trailing all-zero `configfs-tsm` buffer padding (e.g. GCP C3 pads `outblob` to 8000 B)
 * on Intel TDX Quote v4 and v5 buffers. Fails closed if any non-zero byte follows the signed quote.
 */
export function trimTdxQuoteZeroPadding(raw: Uint8Array): Uint8Array {
  if (raw.byteLength < 636) return raw;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = view.getUint16(0, true);
  const teeType = view.getUint32(4, true);
  if (teeType !== 0x81) return raw;

  let sigLenOffset: number;
  if (version === 4) {
    // 48 B header + 584 B TD10 body
    sigLenOffset = 48 + 584;
  } else if (version === 5) {
    // 48 B header + 2 B body_type + 4 B body_size + body_size bytes
    const bodySize = view.getUint32(50, true);
    sigLenOffset = 48 + 6 + bodySize;
  } else {
    return raw;
  }
  if (sigLenOffset + 4 > raw.byteLength) {
    throw new ConfidentialSecurityError('TDX quote header/body truncated.', 'INVALID_QUOTE_PADDING', 400);
  }
  const sigLen = view.getUint32(sigLenOffset, true);
  const end = sigLenOffset + 4 + sigLen;
  if (end > raw.byteLength) {
    throw new ConfidentialSecurityError('TDX quote signature length exceeds buffer.', 'INVALID_QUOTE_PADDING', 400);
  }
  if (end === raw.byteLength) return raw;
  for (let i = end; i < raw.byteLength; i++) {
    if (raw[i] !== 0) {
      throw new ConfidentialSecurityError(
        'Non-zero trailing bytes detected past TDX quote signature.',
        'INVALID_QUOTE_PADDING',
        400,
      );
    }
  }
  return raw.subarray(0, end);
}

export interface ConfigfsTsmQuoteProviderOptions {
  /** Base path for Linux configfs-tsm report interface. */
  tsmReportDir?: string;
  /** Path to ACPI CCEL event log data blob. */
  ccelDataPath?: string;
  /** Path to ACPI CCEL table header blob. */
  ccelTablePath?: string;
  /** Provider supplying bundled signed Intel PCS collateral (`TCB Info v3`, `QE Identity`, `PCK CRL`). */
  loadCollateral: () => Promise<TdxQuoteCollateralBundle>;
  /** Maximum attempts to obtain a non-torn quote if `generation` changes mid-read. */
  maxRetries?: number;
  /** Optional test seam simulating kernel configfs report-dir creation with `generation`/`outblob`. */
  createReportDir?: (baseDir: string) => string;
}

/**
 * Hardware-backed Linux `configfs-tsm` TDX quote provider.
 * Writes the 64-byte `reportData` commitment to `<tsmReportDir>/<tmp>/inblob`, reads `outblob`
 * while verifying `generation` did not change, trims trailing zero padding, and cleans up the
 * temporary report directory. Never silently falls back to software quotes when `configfs-tsm` is absent.
 */
export class ConfigfsTsmQuoteProvider implements TdxQuoteProvider {
  readonly isHardwareBacked = true;
  private readonly tsmReportDir: string;
  private readonly ccelDataPath: string;
  private readonly ccelTablePath: string;
  private readonly maxRetries: number;
  private readonly createReportDir: (baseDir: string) => string;

  constructor(private readonly options: ConfigfsTsmQuoteProviderOptions) {
    this.tsmReportDir = options.tsmReportDir ?? '/sys/kernel/config/tsm/report';
    this.ccelDataPath = options.ccelDataPath ?? '/sys/firmware/acpi/tables/data/CCEL';
    this.ccelTablePath = options.ccelTablePath ?? '/sys/firmware/acpi/tables/CCEL';
    this.maxRetries = Math.max(1, Math.min(5, options.maxRetries ?? 3));
    this.createReportDir = options.createReportDir ?? (base => mkdtempSync(join(base, 'briand-')));
  }

  async getQuote(reportData64: Uint8Array): Promise<TdxQuoteResult> {
    if (!(reportData64 instanceof Uint8Array) || reportData64.byteLength !== 64) {
      throw new ConfidentialSecurityError('TDX reportData must be exactly 64 bytes.', 'INVALID_REPORT_DATA', 400);
    }
    if (!existsSync(this.tsmReportDir)) {
      throw new ConfidentialSecurityError(
        'Linux configfs-tsm interface is unavailable; refusing to downgrade to software attestation.',
        'TSM_UNAVAILABLE',
        503,
      );
    }

    let quote: Uint8Array | undefined;
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const reportDir = this.createReportDir(this.tsmReportDir);
      try {
        writeFileSync(join(reportDir, 'inblob'), reportData64);
        const genBefore = readFileSync(join(reportDir, 'generation'), 'utf8').trim();
        const out = readFileSync(join(reportDir, 'outblob'));
        const genAfter = readFileSync(join(reportDir, 'generation'), 'utf8').trim();
        if (genBefore === genAfter && out.byteLength > 0) {
          quote = trimTdxQuoteZeroPadding(new Uint8Array(out));
          break;
        }
      } finally {
        try {
          if (!this.options.createReportDir) rmdirSync(reportDir);
        } catch {
          /* configfs cleanup best-effort */
        }
      }
    }
    if (!quote) {
      throw new ConfidentialSecurityError(
        'Failed to obtain a consistent TDX quote from configfs-tsm.',
        'TSM_QUOTE_FAILED',
        503,
      );
    }

    const ccel = existsSync(this.ccelDataPath) ? new Uint8Array(readFileSync(this.ccelDataPath)) : undefined;
    const ccelTable = existsSync(this.ccelTablePath) ? new Uint8Array(readFileSync(this.ccelTablePath)) : undefined;
    const collateral = await this.options.loadCollateral();
    return {
      quote,
      ...(ccel ? { ccel } : {}),
      ...(ccelTable ? { ccelTable } : {}),
      collateral,
      source: 'configfs-tsm',
      isHardwareBacked: true,
    };
  }
}

export interface UnixSocketTsmQuoteProviderOptions {
  /** Path to the root-owned Unix socket helper (e.g. `/run/briand-tdx-quote.sock`, `0660 root:briand`). */
  socketPath: string;
  /** Optional readable copy of ACPI CCEL event log data blob (e.g. `/run/briand-ccel.data`). */
  ccelPath?: string;
  /** Optional readable copy of ACPI CCEL table header blob (e.g. `/run/briand-ccel.table`). */
  ccelTablePath?: string;
  /** Optional collateral loader invoked with the trimmed raw quote bytes. */
  loadCollateral?: (quote: Uint8Array) => Promise<TdxQuoteCollateralBundle>;
  /** Maximum time to wait for a quote response (ms, default 10_000). */
  timeoutMs?: number;
  /** Maximum accepted raw quote bytes before aborting (default 65_536). */
  maxQuoteBytes?: number;
}

const MIN_TDX_QUOTE_BYTES = 636;
const EMPTY_COLLATERAL_BUNDLE: TdxQuoteCollateralBundle = {
  pckCrlIssuerChain: '',
  rootCaCrl: '',
  pckCrl: '',
  tcbInfoIssuerChain: '',
  tcbInfo: '{}',
  tcbInfoSignature: '',
  qeIdentityIssuerChain: '',
  qeIdentity: '{}',
  qeIdentitySignature: '',
};

/**
 * Hardware-backed Unix-socket `configfs-tsm` quote provider for unprivileged (`UID 1000`) guest workers.
 * Sends exact 64-byte `reportData` and half-closes, reads bounded raw quote bytes (<= 64 KiB, 10 s timeout),
 * trims trailing all-zero padding, reads optional staged CCEL files, and loads PCS collateral.
 * Strictly fails closed with `TSM_QUOTE_FAILED` — never falls back to fake or empty quotes.
 */
export class UnixSocketTsmQuoteProvider implements TdxQuoteProvider {
  readonly isHardwareBacked = true;
  private readonly socketPath: string;
  private readonly ccelPath?: string;
  private readonly ccelTablePath?: string;
  private readonly loadCollateral?: (quote: Uint8Array) => Promise<TdxQuoteCollateralBundle>;
  private readonly timeoutMs: number;
  private readonly maxQuoteBytes: number;

  constructor(options: UnixSocketTsmQuoteProviderOptions) {
    if (!options.socketPath || typeof options.socketPath !== 'string') {
      throw new ConfidentialSecurityError('UnixSocketTsmQuoteProvider requires socketPath.', 'TSM_QUOTE_FAILED', 503);
    }
    this.socketPath = options.socketPath;
    this.ccelPath = options.ccelPath;
    this.ccelTablePath = options.ccelTablePath;
    this.loadCollateral = options.loadCollateral;
    this.timeoutMs = Math.max(50, options.timeoutMs ?? 10_000);
    this.maxQuoteBytes = Math.max(MIN_TDX_QUOTE_BYTES, options.maxQuoteBytes ?? 65_536);
  }

  async getQuote(reportData64: Uint8Array): Promise<TdxQuoteResult> {
    if (!(reportData64 instanceof Uint8Array) || reportData64.byteLength !== 64) {
      throw new ConfidentialSecurityError('TDX reportData must be exactly 64 bytes.', 'INVALID_REPORT_DATA', 400);
    }

    const rawQuote = await new Promise<Uint8Array>((resolveQuote, rejectQuote) => {
      let settled = false;
      const chunks: Buffer[] = [];
      let total = 0;

      const socket = createConnection(this.socketPath);
      const timer = setTimeout(() => {
        fail(new ConfidentialSecurityError('TDX quote socket timed out.', 'TSM_QUOTE_FAILED', 503));
      }, this.timeoutMs);

      const fail = (err: ConfidentialSecurityError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        rejectQuote(err);
      };

      socket.on('error', () => {
        fail(new ConfidentialSecurityError('TDX quote helper socket failed.', 'TSM_QUOTE_FAILED', 503));
      });

      socket.on('connect', () => {
        socket.end(Buffer.from(reportData64.buffer, reportData64.byteOffset, reportData64.byteLength));
      });

      socket.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        total += buf.byteLength;
        if (total > this.maxQuoteBytes) {
          fail(new ConfidentialSecurityError('TDX quote helper response exceeded size cap.', 'TSM_QUOTE_FAILED', 503));
          return;
        }
        chunks.push(buf);
      });

      socket.on('end', () => {
        if (settled) return;
        if (total < MIN_TDX_QUOTE_BYTES) {
          fail(
            new ConfidentialSecurityError('TDX quote helper returned empty or short quote.', 'TSM_QUOTE_FAILED', 503),
          );
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolveQuote(new Uint8Array(Buffer.concat(chunks, total)));
      });

      socket.on('close', hadError => {
        if (settled || hadError) return;
        if (total < MIN_TDX_QUOTE_BYTES) {
          fail(
            new ConfidentialSecurityError('TDX quote helper closed before returning quote.', 'TSM_QUOTE_FAILED', 503),
          );
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolveQuote(new Uint8Array(Buffer.concat(chunks, total)));
      });
    });

    const quote = trimTdxQuoteZeroPadding(rawQuote);
    if (quote.byteLength < MIN_TDX_QUOTE_BYTES) {
      throw new ConfidentialSecurityError('Trimmed TDX quote is too short.', 'TSM_QUOTE_FAILED', 503);
    }

    const ccel = this.ccelPath && existsSync(this.ccelPath) ? new Uint8Array(readFileSync(this.ccelPath)) : undefined;
    const ccelTable =
      this.ccelTablePath && existsSync(this.ccelTablePath)
        ? new Uint8Array(readFileSync(this.ccelTablePath))
        : undefined;
    const collateral = this.loadCollateral ? await this.loadCollateral(quote) : EMPTY_COLLATERAL_BUNDLE;
    return {
      quote,
      ...(ccel ? { ccel } : {}),
      ...(ccelTable ? { ccelTable } : {}),
      collateral,
      source: 'configfs-tsm',
      isHardwareBacked: true,
    };
  }
}

export interface SoftwareFixtureQuoteProviderOptions {
  /** Must be explicitly `true`; still unconditionally refused when running in production. */
  allowTestFixture: true;
  mrTdHex?: string;
  mrOwnerHex?: string;
  collateral?: TdxQuoteCollateralBundle;
  ccelBytes?: Uint8Array;
  ccelTableBytes?: Uint8Array;
  debugFlag?: boolean;
}

const DEFAULT_FIXTURE_COLLATERAL: TdxQuoteCollateralBundle = {
  pckCrlIssuerChain: '',
  rootCaCrl: '',
  pckCrl: '',
  tcbInfoIssuerChain: '',
  tcbInfo: JSON.stringify({ fixture: true }),
  tcbInfoSignature: '',
  qeIdentityIssuerChain: '',
  qeIdentity: JSON.stringify({ fixture: true }),
  qeIdentitySignature: '',
};

/**
 * Deterministic software TDX-v4-shaped fixture provider strictly restricted to non-production tests.
 * Refuses instantiation whenever `NODE_ENV === 'production'` or `BRIAND_CONF_ENV === 'production'`.
 */
export class SoftwareFixtureQuoteProvider implements TdxQuoteProvider {
  readonly isHardwareBacked = false;
  private readonly mrTd: Buffer;
  private readonly mrOwner: Buffer;
  private readonly collateral: TdxQuoteCollateralBundle;
  private readonly ccelBytes?: Uint8Array;
  private readonly ccelTableBytes?: Uint8Array;
  private readonly debugFlag: boolean;

  constructor(options: SoftwareFixtureQuoteProviderOptions) {
    if (
      process.env.NODE_ENV === 'production' ||
      process.env.BRIAND_CONF_ENV === 'production' ||
      options?.allowTestFixture !== true
    ) {
      throw new ConfidentialSecurityError(
        'SoftwareFixtureQuoteProvider is strictly forbidden in production.',
        'FIXTURE_PROVIDER_FORBIDDEN',
        403,
      );
    }
    this.mrTd = Buffer.from(options.mrTdHex ?? '11'.repeat(48), 'hex');
    this.mrOwner = Buffer.from(options.mrOwnerHex ?? '22'.repeat(48), 'hex');
    this.collateral = options.collateral ?? DEFAULT_FIXTURE_COLLATERAL;
    this.ccelBytes = options.ccelBytes;
    this.ccelTableBytes = options.ccelTableBytes;
    this.debugFlag = Boolean(options.debugFlag);
  }

  async getQuote(reportData64: Uint8Array): Promise<TdxQuoteResult> {
    if (!(reportData64 instanceof Uint8Array) || reportData64.byteLength !== 64) {
      throw new ConfidentialSecurityError('TDX reportData must be exactly 64 bytes.', 'INVALID_REPORT_DATA', 400);
    }
    // Minimal TDX v4 header (48B) + TD10 report body (584B) layout for non-prod unit tests.
    const header = Buffer.alloc(48);
    header.writeUInt16LE(4, 0);
    header.writeUInt16LE(2, 2);
    header.writeUInt32LE(0x81, 4);
    const body = Buffer.alloc(584);
    body.writeBigUInt64LE(this.debugFlag ? 1n : 0x10000000n, 112);
    this.mrTd.subarray(0, 48).copy(body, 136);
    this.mrOwner.subarray(0, 48).copy(body, 232);
    Buffer.from(reportData64).copy(body, 520);
    const sigTag = createHash('sha256').update(header).update(body).digest();
    const quote = new Uint8Array(Buffer.concat([header, body, sigTag]));
    return {
      quote,
      ...(this.ccelBytes ? { ccel: this.ccelBytes } : {}),
      ...(this.ccelTableBytes ? { ccelTable: this.ccelTableBytes } : {}),
      collateral: this.collateral,
      source: 'configfs-tsm',
      isHardwareBacked: false,
    };
  }
}

export async function buildAttestationEvidenceBundle(input: {
  quoteProvider: TdxQuoteProvider;
  manifest: SignedReleaseManifest;
  challengeB: string;
  pkB: string;
  pkW: string;
  sessionId: string;
  role: ConfidentialChannelRole;
  guestTimeSeconds: number;
  gcpPzid?: AttestationEvidenceBundle['gcpPzid'];
}): Promise<{ evidence: AttestationEvidenceBundle; quoteHash: string }> {
  const reportData = await computeReportDataCommitment({
    challengeB: input.challengeB,
    pkW: input.pkW,
    pkB: input.pkB,
    sessionId: input.sessionId,
    role: input.role,
  });
  const quoteRes = await input.quoteProvider.getQuote(reportData);
  const quoteHash = sha256Hex(quoteRes.quote);
  const evidence: AttestationEvidenceBundle = {
    schemaVersion: 1,
    quote: encodeBase64Url(quoteRes.quote),
    ...(quoteRes.ccel ? { ccel: encodeBase64Url(quoteRes.ccel) } : {}),
    ...(quoteRes.ccelTable ? { ccelTable: encodeBase64Url(quoteRes.ccelTable) } : {}),
    collateral: quoteRes.collateral,
    guestTimeSeconds: input.guestTimeSeconds,
    ...(input.gcpPzid ? { gcpPzid: input.gcpPzid } : {}),
    pkW: input.pkW,
    sessionId: input.sessionId,
    role: input.role,
    manifest: input.manifest,
    source: quoteRes.source,
  };
  return { evidence, quoteHash };
}

const FORBIDDEN_GUEST_ENV_KEYS = [
  'OPENROUTER_API_KEY',
  'TINFOIL_API_KEY',
  'ENBOX_MACHINE_VOLUME_SECRET',
  'AWS_SECRET_ACCESS_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDFLARE_API_TOKEN',
  'DEBUG',
];

export interface GuestHardeningCheckOptions {
  workDir: string;
  env?: NodeJS.ProcessEnv;
  readMounts?: () => string;
  probeMetadata?: () => Promise<boolean>;
  requireTmpfs?: boolean;
  requireMetadataBlocked?: boolean;
}

/**
 * Verifies confidential guest runtime invariants before accepting any user credentials:
 * - No operator API keys / `OPENROUTER_API_KEY` / `TINFOIL_API_KEY` / `DEBUG=1` in guest env.
 * - `workDir` lives on volatile RAM-only `tmpfs`/`ramfs` (never persistent disk).
 * - GCE metadata server `169.254.169.254` is blocked in-guest.
 */
export async function enforceGuestHardeningChecks(options: GuestHardeningCheckOptions): Promise<void> {
  const env = options.env ?? process.env;
  for (const key of FORBIDDEN_GUEST_ENV_KEYS) {
    const val = env[key];
    if (key === 'DEBUG' ? val === '1' || val === 'true' : Boolean(val && val.trim())) {
      throw new ConfidentialSecurityError(
        `Forbidden environment variable "${key}" detected inside confidential guest.`,
        'FORBIDDEN_GUEST_ENV',
        500,
      );
    }
  }

  if (options.requireTmpfs !== false) {
    const readMounts =
      options.readMounts ?? (() => (existsSync('/proc/mounts') ? readFileSync('/proc/mounts', 'utf8') : ''));
    const mountsText = readMounts();
    if (!mountsText) {
      throw new ConfidentialSecurityError('Unable to verify RAM-only tmpfs mount.', 'TMPFS_UNVERIFIED', 500);
    }
    const matching = mountsText
      .split('\n')
      .map(line => line.trim().split(/\s+/))
      .filter(
        parts =>
          parts.length >= 3 &&
          (options.workDir === parts[1] || options.workDir.startsWith(parts[1] === '/' ? '/' : `${parts[1]}/`)),
      )
      .sort((a, b) => b[1].length - a[1].length)[0];
    const fsType = matching?.[2];
    if (fsType !== 'tmpfs' && fsType !== 'ramfs') {
      throw new ConfidentialSecurityError(
        `Worker workDir must reside on RAM-only tmpfs (found "${fsType ?? 'unknown'}").`,
        'NON_TMPFS_WORKDIR',
        500,
      );
    }
  }

  if (options.requireMetadataBlocked !== false) {
    const probeMetadata =
      options.probeMetadata ??
      (async () => {
        try {
          const res = await fetch('http://169.254.169.254/computeMetadata/v1/instance/id', {
            headers: { 'Metadata-Flavor': 'Google' },
            signal: AbortSignal.timeout(500),
            redirect: 'manual',
          });
          await res.body?.cancel();
          return true;
        } catch {
          return false;
        }
      });
    const reachable = await probeMetadata();
    if (reachable) {
      throw new ConfidentialSecurityError(
        'GCE metadata endpoint 169.254.169.254 is still reachable; aborting before accepting credentials.',
        'METADATA_NOT_BLOCKED',
        500,
      );
    }
  }
}

export function randomSessionChallenge(): string {
  return generateChallengeB();
}
