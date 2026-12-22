import assert from 'node:assert/strict';
import test from 'node:test';
import { generateEd25519KeyPair, ownerDidHash } from '@briand/shared/capability-contract';
import {
  computeP256JwkThumbprint,
  DefaultEnclaveAttestationVerifier,
  EnclaveKeyPinMismatchError,
  EnclaveKeyPinRegistry,
  SoftwareEnclaveAttestationProvider,
  type EnclaveAttestationDocument,
} from '@briand/shared/enclave-attestation';
import { BrowserWorkersClient } from '@briand/web/workers-client';

async function generateP256PublicJwk(): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
  ])) as CryptoKeyPair;
  return crypto.subtle.exportKey('jwk', pair.publicKey);
}

test('SoftwareEnclaveAttestationProvider & DefaultEnclaveAttestationVerifier enforce tenant, machine, nonce, PCRs, expiry, and hardware-TEE policy', async () => {
  const ownerDid = 'did:dht:alice-attestation-owner';
  const expectedHash = await ownerDidHash(ownerDid);
  const enclavePubJwk = await generateP256PublicJwk();
  const coordKeys = await generateEd25519KeyPair();
  const baseNowMs = Date.parse('2026-11-12T00:00:00.000Z');

  const provider = new SoftwareEnclaveAttestationProvider({
    machineId: 'vm-alice-01',
    ownerDidHash: expectedHash,
    enclavePublicKeyJwk: enclavePubJwk,
    coordinatorPublicKeyJwk: coordKeys.publicKeyJwk,
    coordinatorPrivateKey: coordKeys.privateKey,
    pcrs: {
      PCR0: 'aa11bb22cc33dd44',
      PCR1: 'ee55ff6677889900',
    },
    now: () => baseNowMs,
  });

  const doc = await provider.issueAttestation({ nonce: 'nonce-123', ttlSeconds: 600 });
  const verifier = new DefaultEnclaveAttestationVerifier();

  // 1. Valid quote verification
  const ok = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-alice-01',
    expectedOwnerDid: ownerDid,
    expectedNonce: 'nonce-123',
    expectedPcrs: { PCR0: 'AA11BB22CC33DD44' },
    now: baseNowMs + 5_000,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.format, 'software-v1');
  assert.equal(ok.enclaveKeyThumbprint, await computeP256JwkThumbprint(enclavePubJwk));

  // 2. Wrong machineId fails closed
  const wrongMachine = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-bob-99',
    expectedOwnerDid: ownerDid,
    now: baseNowMs + 5_000,
  });
  assert.equal(wrongMachine.valid, false);
  assert.match(wrongMachine.reason ?? '', /machineId/);

  // 3. Wrong ownerDid fails closed
  const wrongOwner = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-alice-01',
    expectedOwnerDid: 'did:dht:mallory-tenant',
    now: baseNowMs + 5_000,
  });
  assert.equal(wrongOwner.valid, false);
  assert.match(wrongOwner.reason ?? '', /ownerDidHash/);

  // 4. Nonce mismatch fails closed
  const wrongNonce = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-alice-01',
    expectedNonce: 'nonce-wrong',
    now: baseNowMs + 5_000,
  });
  assert.equal(wrongNonce.valid, false);
  assert.match(wrongNonce.reason ?? '', /nonce/);

  // 5. Expired quote fails closed
  const expired = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-alice-01',
    now: baseNowMs + 601_000,
  });
  assert.equal(expired.valid, false);
  assert.match(expired.reason ?? '', /expired/i);

  // 6. Tampered enclavePublicKeyJwk fails cryptographic signature check
  const attackerEnclavePubJwk = await generateP256PublicJwk();
  const tamperedDoc: EnclaveAttestationDocument = {
    ...doc,
    enclavePublicKeyJwk: attackerEnclavePubJwk,
  };
  const tamperedRes = await verifier.verifyAttestation(tamperedDoc, {
    expectedMachineId: 'vm-alice-01',
    now: baseNowMs + 5_000,
  });
  assert.equal(tamperedRes.valid, false);
  assert.match(tamperedRes.reason ?? '', /signature/i);

  // 7. PCR mismatch fails closed
  const pcrMismatch = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-alice-01',
    expectedPcrs: { PCR0: 'deadbeef00000000' },
    now: baseNowMs + 5_000,
  });
  assert.equal(pcrMismatch.valid, false);
  assert.match(pcrMismatch.reason ?? '', /PCR0/);

  // 8. requireHardwareTee rejects software-v1 quotes
  const hwRequired = await verifier.verifyAttestation(doc, {
    expectedMachineId: 'vm-alice-01',
    requireHardwareTee: true,
    now: baseNowMs + 5_000,
  });
  assert.equal(hwRequired.valid, false);
  assert.match(hwRequired.reason ?? '', /Hardware TEE/);

  // 9. Pluggable AWS Nitro Enclave quote verifier (`aws-nitro-nsm-v1`) swaps in cleanly
  const nitroDoc: EnclaveAttestationDocument = {
    ...doc,
    format: 'aws-nitro-nsm-v1',
    signatureOrQuote: 'cose-sign1-nsm-quote-stub',
  };
  const unconfiguredNitro = await verifier.verifyAttestation(nitroDoc, {
    expectedMachineId: 'vm-alice-01',
    requireHardwareTee: true,
    now: baseNowMs + 5_000,
  });
  assert.equal(unconfiguredNitro.valid, false);
  assert.match(unconfiguredNitro.reason ?? '', /Nitro NSM quote verifier is not configured/);

  const nitroVerifier = new DefaultEnclaveAttestationVerifier({
    nitroQuoteVerifier: async (incoming, opts) => ({
      valid: incoming.signatureOrQuote === 'cose-sign1-nsm-quote-stub',
      enclaveKeyThumbprint: opts.enclaveKeyThumbprint,
      format: 'aws-nitro-nsm-v1',
    }),
  });
  const verifiedNitro = await nitroVerifier.verifyAttestation(nitroDoc, {
    expectedMachineId: 'vm-alice-01',
    expectedPcrs: { PCR0: 'aa11bb22cc33dd44' },
    requireHardwareTee: true,
    now: baseNowMs + 5_000,
  });
  assert.equal(verifiedNitro.valid, true);
  assert.equal(verifiedNitro.format, 'aws-nitro-nsm-v1');
});

test('EnclaveKeyPinRegistry & BrowserWorkersClient defeat post-TOFU Gateway enclave key substitution', async () => {
  const ownerDid = 'did:dht:alice-pinning-owner';
  const expectedHash = await ownerDidHash(ownerDid);

  const genuineEnclavePub = await generateP256PublicJwk();
  const genuineCoord = await generateEd25519KeyPair();
  const genuineProvider = new SoftwareEnclaveAttestationProvider({
    machineId: 'vm-pinned-1',
    ownerDidHash: expectedHash,
    enclavePublicKeyJwk: genuineEnclavePub,
    coordinatorPublicKeyJwk: genuineCoord.publicKeyJwk,
    coordinatorPrivateKey: genuineCoord.privateKey,
  });
  const genuineAttestation = await genuineProvider.issueAttestation();

  // Attacker compromises Gateway post-TOFU and attempts to substitute their own enclave + coordinator keys
  const mitmEnclavePub = await generateP256PublicJwk();
  const mitmCoord = await generateEd25519KeyPair();
  const mitmProvider = new SoftwareEnclaveAttestationProvider({
    machineId: 'vm-pinned-1',
    ownerDidHash: expectedHash,
    enclavePublicKeyJwk: mitmEnclavePub,
    coordinatorPublicKeyJwk: mitmCoord.publicKeyJwk,
    coordinatorPrivateKey: mitmCoord.privateKey,
  });
  const mitmAttestation = await mitmProvider.issueAttestation();

  let serveMitmKey = false;
  const pins = new EnclaveKeyPinRegistry();
  const clientWith = (enclavePinRegistry: EnclaveKeyPinRegistry) =>
    new BrowserWorkersClient({
      requireEnclaveAttestation: true,
      enclavePinRegistry,
      browserData: {
        getSnapshot: () => ({ phase: 'connected', did: ownerDid }),
        createDurable: async () => ({ id: 'mem-1' }) as any,
      },
      async apiCall(path) {
        const currentMachine = serveMitmKey
          ? {
              machineId: 'vm-pinned-1',
              volumeId: 'vol-1',
              region: 'iad',
              state: 'awake' as const,
              vcpus: 2,
              memoryMb: 2048,
              volumeGb: 2,
              enclavePublicKeyJwk: mitmEnclavePub,
              coordinatorPublicKeyJwk: mitmCoord.publicKeyJwk,
              enclaveAttestation: mitmAttestation,
            }
          : {
              machineId: 'vm-pinned-1',
              volumeId: 'vol-1',
              region: 'iad',
              state: 'awake' as const,
              vcpus: 2,
              memoryMb: 2048,
              volumeGb: 2,
              enclavePublicKeyJwk: genuineEnclavePub,
              coordinatorPublicKeyJwk: genuineCoord.publicKeyJwk,
              enclaveAttestation: genuineAttestation,
            };

        if (path === '/fleet/status') {
          return {
            machine: currentMachine,
            cost: {},
            workers: [],
            workflows: [],
            recentCapabilityCalls: [],
          } as any;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    });

  // 1. The first status read verifies the genuine attestation and pins `vm-pinned-1`
  const workersClient = clientWith(pins);
  await workersClient.getStatus();
  assert.equal(pins.getPin('vm-pinned-1')?.enclaveKeyThumbprint, await computeP256JwkThumbprint(genuineEnclavePub));

  // 2. Post-TOFU MITM key swap on `vm-pinned-1` is immediately rejected with EnclaveKeyPinMismatchError
  serveMitmKey = true;
  await assert.rejects(
    () => workersClient.getStatus(),
    (err: unknown) => err instanceof EnclaveKeyPinMismatchError && err.code === 'ENCLAVE_KEY_PIN_MISMATCH',
  );

  // 3. Pins last for one page load: a fresh page trusts (and pins) the key it first sees
  const freshPins = new EnclaveKeyPinRegistry();
  await clientWith(freshPins).getStatus();
  assert.equal(freshPins.getPin('vm-pinned-1')?.enclaveKeyThumbprint, await computeP256JwkThumbprint(mitmEnclavePub));

  // 4. Direct EnclaveKeyPinRegistry check rejects mismatched enclavePublicKeyJwk vs attestation
  const registry = new EnclaveKeyPinRegistry();
  await assert.rejects(
    () =>
      registry.verifyAndPin({
        machineId: 'vm-pinned-1',
        enclavePublicKeyJwk: mitmEnclavePub,
        attestation: genuineAttestation,
        expectedOwnerDid: ownerDid,
      }),
    (err: unknown) => err instanceof EnclaveKeyPinMismatchError,
  );
});
