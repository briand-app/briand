import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TdxQuoteCollateralBundle } from '../../shared/src/confidential-attestation.js';
import { createWasmTdxVerifierBackend, getTdxVerifierVersion } from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..', 'pkg');
const fixturesDir = join(here, '..', 'tests', 'fixtures');
const wasmBytes = readFileSync(join(pkgDir, 'briand_tdx_verifier_bg.wasm'));

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function loadSample(prefix: string): {
  quoteBytes: Uint8Array;
  collateral: TdxQuoteCollateralBundle;
  nowSeconds: number;
  reportData: Uint8Array;
  mrTd: string;
  mrOwner: string;
} {
  const quoteBytes = new Uint8Array(readFileSync(join(fixturesDir, prefix)));
  const raw = JSON.parse(readFileSync(join(fixturesDir, `${prefix}_collateral.json`), 'utf8')) as Record<
    string,
    string
  >;
  const tcb = JSON.parse(raw.tcb_info) as { issueDate: string; nextUpdate: string };
  const qe = JSON.parse(raw.qe_identity) as { issueDate: string; nextUpdate: string };
  const notBefore = Math.max(Date.parse(tcb.issueDate), Date.parse(qe.issueDate)) / 1000;
  // Choose midpoint safely inside CRL and TCB/QE windows (checked against real CRLs in Rust/WASM).
  const nowSeconds = Math.floor(notBefore + 3600);

  // Intel TDX Quote v4/v5 header is 48 bytes; TDReport10 starts at offset 48 (v4) or offset 54 (v5 body_type u16 + body_size u32).
  const quoteVersion = quoteBytes[0] | (quoteBytes[1] << 8);
  const bodyOffset = quoteVersion === 5 ? 54 : 48;
  // Inside TDReport10: tee_tcb_svn(16) + mr_seam(48) + mr_signer_seam(48) + seam_attrs(8) + td_attrs(8) + xfam(8) = 136
  // mr_td: +136..+184, mr_config_id: +184..+232, mr_owner: +232..+280, mr_owner_config: +280..+328, rt_mr0..3: +328..+520, report_data: +520..+584
  const mrTd = Buffer.from(quoteBytes.subarray(bodyOffset + 136, bodyOffset + 184)).toString('hex');
  const mrOwner = Buffer.from(quoteBytes.subarray(bodyOffset + 232, bodyOffset + 280)).toString('hex');
  const reportData = quoteBytes.subarray(bodyOffset + 520, bodyOffset + 584);

  return {
    quoteBytes,
    collateral: {
      pckCrlIssuerChain: raw.pck_crl_issuer_chain,
      rootCaCrl: bytesToBase64(hexToBytes(raw.root_ca_crl)),
      pckCrl: bytesToBase64(hexToBytes(raw.pck_crl)),
      tcbInfoIssuerChain: raw.tcb_info_issuer_chain,
      tcbInfo: raw.tcb_info,
      tcbInfoSignature: bytesToBase64(hexToBytes(raw.tcb_info_signature)),
      qeIdentityIssuerChain: raw.qe_identity_issuer_chain,
      qeIdentity: raw.qe_identity,
      qeIdentitySignature: bytesToBase64(hexToBytes(raw.qe_identity_signature)),
    },
    nowSeconds,
    reportData,
    mrTd,
    mrOwner,
  };
}

const ALL_STATUSES = [
  'UpToDate',
  'SWHardeningNeeded',
  'ConfigurationNeeded',
  'ConfigurationAndSWHardeningNeeded',
  'OutOfDate',
  'OutOfDateConfigurationNeeded',
];

test('WASM verifier reports version and verifies real Intel TDX v4 & v5 quotes offline', async () => {
  const version = await getTdxVerifierVersion(wasmBytes);
  assert.match(version, /^briand-tdx-verifier\/0\.1\.0\+dcap-qvl-0\.7\.1$/);

  const backend = createWasmTdxVerifierBackend(wasmBytes);

  for (const [prefix, expectedVersion] of [
    ['tdx_quote_v4', 4],
    ['tdx_quote_v5', 5],
  ] as const) {
    const sample = loadSample(prefix);
    const res = await backend.verify({
      quoteBytes: sample.quoteBytes,
      collateral: sample.collateral,
      nowSeconds: sample.nowSeconds,
      expectedReportData: sample.reportData,
      expectedMrTd: sample.mrTd,
      allowedMrOwners: [sample.mrOwner],
      requireCcel: false,
      expectedCmdline: 'unused',
      expectedDmVerityRootHash: '0'.repeat(64),
      rejectMigratable: true,
      allowedTcbStatuses: ALL_STATUSES,
    });
    assert.equal(res.ok, true, `${prefix} failed: ${res.ok ? '' : `${res.code}: ${res.reason}`}`);
    if (res.ok) {
      assert.equal(res.quoteVersion, expectedVersion);
      assert.equal(res.mrTd, sample.mrTd);
      assert.equal(res.mrOwner, sample.mrOwner);
    }
  }
});

test('WASM verifier rejects tampered quote, wrong MR_OWNER, expired CRL, and missing required CCEL', async () => {
  const backend = createWasmTdxVerifierBackend(wasmBytes);
  const sample = loadSample('tdx_quote_v4');

  // Tampered quote
  const tampered = new Uint8Array(sample.quoteBytes);
  tampered[120] ^= 0x01;
  const tamperedRes = await backend.verify({
    quoteBytes: tampered,
    collateral: sample.collateral,
    nowSeconds: sample.nowSeconds,
    expectedReportData: sample.reportData,
    expectedMrTd: sample.mrTd,
    requireCcel: false,
    expectedCmdline: 'unused',
    expectedDmVerityRootHash: '0'.repeat(64),
    rejectMigratable: true,
    allowedTcbStatuses: ALL_STATUSES,
  });
  assert.equal(tamperedRes.ok, false);

  // Wrong MR_OWNER
  const ownerRes = await backend.verify({
    quoteBytes: sample.quoteBytes,
    collateral: sample.collateral,
    nowSeconds: sample.nowSeconds,
    expectedReportData: sample.reportData,
    expectedMrTd: sample.mrTd,
    allowedMrOwners: ['ee'.repeat(48)],
    requireCcel: false,
    expectedCmdline: 'unused',
    expectedDmVerityRootHash: '0'.repeat(64),
    rejectMigratable: true,
    allowedTcbStatuses: ALL_STATUSES,
  });
  assert.equal(ownerRes.ok, false);
  if (!ownerRes.ok) assert.equal(ownerRes.code, 'MR_OWNER_MISMATCH');

  // Expired CRL
  const expiredRes = await backend.verify({
    quoteBytes: sample.quoteBytes,
    collateral: sample.collateral,
    nowSeconds: sample.nowSeconds + 365 * 24 * 3600,
    expectedReportData: sample.reportData,
    expectedMrTd: sample.mrTd,
    requireCcel: false,
    expectedCmdline: 'unused',
    expectedDmVerityRootHash: '0'.repeat(64),
    rejectMigratable: true,
    allowedTcbStatuses: ALL_STATUSES,
  });
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) assert.equal(expiredRes.code, 'EXPIRED_CRL');

  // Missing required CCEL
  const ccelRes = await backend.verify({
    quoteBytes: sample.quoteBytes,
    collateral: sample.collateral,
    nowSeconds: sample.nowSeconds,
    expectedReportData: sample.reportData,
    expectedMrTd: sample.mrTd,
    requireCcel: true,
    expectedCmdline: 'console=ttyS0',
    expectedDmVerityRootHash: '0'.repeat(64),
    rejectMigratable: true,
    allowedTcbStatuses: ALL_STATUSES,
  });
  assert.equal(ccelRes.ok, false);
  if (!ccelRes.ok) assert.equal(ccelRes.code, 'CCEL_MISSING');

  // Empty allowedMrOwners: [] fails closed with INVALID_POLICY (never skips MR_OWNER)
  const emptyOwnerRes = await backend.verify({
    quoteBytes: sample.quoteBytes,
    collateral: sample.collateral,
    nowSeconds: sample.nowSeconds,
    expectedReportData: sample.reportData,
    expectedMrTd: sample.mrTd,
    allowedMrOwners: [],
    requireCcel: false,
    expectedCmdline: 'unused',
    expectedDmVerityRootHash: '0'.repeat(64),
    rejectMigratable: true,
    allowedTcbStatuses: ALL_STATUSES,
  });
  assert.equal(emptyOwnerRes.ok, false);
  if (!emptyOwnerRes.ok) assert.equal(emptyOwnerRes.code, 'INVALID_POLICY');

  // briand-cmdline: and briand-dm-verity: placed in mr_index=4 (RTMR[3]) are rejected by shipped WASM
  const buildCcelEntry = (mrIndex: number, eventType: number, eventText: string): Uint8Array => {
    const eventBytes = Buffer.from(eventText, 'utf8');
    const digest = createHash('sha384').update(eventBytes).digest();
    const out = Buffer.alloc(4 + 4 + 4 + 2 + 48 + 4 + eventBytes.length);
    out.writeUInt32LE(mrIndex, 0);
    out.writeUInt32LE(eventType, 4);
    out.writeUInt32LE(1, 8);
    out.writeUInt16LE(0x000c, 12);
    digest.copy(out, 14);
    out.writeUInt32LE(eventBytes.length, 62);
    eventBytes.copy(out, 66);
    return new Uint8Array(out);
  };
  const rootHash = 'aa'.repeat(32);
  for (const eventText of [`briand-cmdline:console=ttyS0 roothash=${rootHash}`, `briand-dm-verity:${rootHash}`]) {
    const rtmr3Res = await backend.verify({
      quoteBytes: sample.quoteBytes,
      collateral: sample.collateral,
      nowSeconds: sample.nowSeconds,
      expectedReportData: sample.reportData,
      expectedMrTd: sample.mrTd,
      ccelBytes: buildCcelEntry(4, 0x0000_000d, eventText),
      requireCcel: true,
      expectedCmdline: `console=ttyS0 roothash=${rootHash}`,
      expectedDmVerityRootHash: rootHash,
      rejectMigratable: true,
      allowedTcbStatuses: ALL_STATUSES,
    });
    assert.equal(rtmr3Res.ok, false, `${eventText} in mr_index=4 must be rejected`);
    if (!rtmr3Res.ok) {
      assert.ok(
        ['CCEL_RTMR_MISMATCH', 'CCEL_CMDLINE_MISSING', 'CCEL_DM_VERITY_MISSING'].includes(rtmr3Res.code),
        `unexpected code ${rtmr3Res.code}`,
      );
    }
  }
});
