import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CloudflareContainerProvisioner } from './cf-container-provisioner.js';
import { generateEd25519KeyPair, ownerDidHash } from '@briand/shared/capability-contract';
import { SoftwareEnclaveAttestationProvider } from '@briand/shared/enclave-attestation';
import { verifySplitPlaneAssertion, type GatewayToMachineClaims } from '@briand/shared/split-plane-auth';

describe('CloudflareContainerProvisioner', () => {
  it('ensures, wakes with Ed25519 split-plane healthz verification, suspends, lists, and destroys', async () => {
    const ownerDid = 'did:dht:cf-worker-test';
    const ownerHash = createHash('sha256').update(ownerDid).digest('hex');
    const machineId = `cf-wkr-${ownerHash.slice(0, 16)}`;
    const volumeId = `cf-r2-${ownerHash.slice(0, 16)}`;
    const gatewayKeys = await generateEd25519KeyPair();
    const calls: string[] = [];
    let state = 'suspended';
    let volumeExists = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url.pathname}`);

      if (method === 'POST' && url.pathname === '/machines/ensure') {
        return Response.json({
          machineId,
          volumeId,
          region: 'cloudflare',
          state: 'suspended',
          vcpus: 2,
          memoryMb: 2048,
          volumeGb: 2,
          internalUrl: `http://workers.briand.internal/proxy/${ownerHash}`,
        });
      }
      if (method === 'POST' && url.pathname === `/machines/${machineId}/wake`) {
        state = 'started';
        return Response.json({
          machineId,
          ownerDidHash: ownerHash,
          internalUrl: `http://workers.briand.internal/proxy/${ownerHash}`,
        });
      }
      if (method === 'GET' && url.pathname === `/proxy/${ownerHash}/internal/worker/healthz`) {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        const token = auth.replace(/^Bearer /, '');
        const verified = await verifySplitPlaneAssertion<GatewayToMachineClaims>(token, {
          purpose: 'enbox-gateway-to-machine-v1',
          trustedPublicKeyJwk: gatewayKeys.publicKeyJwk,
          expectedIss: 'enbox-gateway',
          expectedAud: machineId,
          expectedOwnerDid: ownerDid,
          expectedMethod: 'GET',
          expectedPath: '/internal/worker/healthz',
          expectedBodySha256: createHash('sha256').update('').digest('hex'),
        });
        assert.equal(verified.valid, true);
        return Response.json({
          ok: true,
          machineId,
          ownerDid,
          enclavePublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def' },
          coordinatorPublicKeyJwk: gatewayKeys.publicKeyJwk,
        });
      }
      if (method === 'POST' && url.pathname === `/proxy/${ownerHash}/internal/worker/prepare-suspend`) {
        assert.equal(
          new Headers(init?.headers).get('x-briand-no-wake'),
          '1',
          'prepare-suspend must send X-Briand-No-Wake: 1 so sleeping containers are not cold-booted',
        );
        return Response.json({ ok: true, preparedAt: '2026-11-24T00:00:00Z' });
      }
      if (method === 'POST' && url.pathname === `/machines/${machineId}/suspend`) {
        state = 'suspended';
        return Response.json({ ok: true });
      }
      if (method === 'GET' && url.pathname === '/machines') {
        return Response.json({
          machines: [
            { id: machineId, state, region: 'cloudflare', volumeId, ownerDidHash: ownerHash, tier: 'starter' },
          ],
        });
      }
      if (method === 'GET' && url.pathname === '/volumes') {
        return Response.json({
          volumes: volumeExists
            ? [
                {
                  id: volumeId,
                  name: ownerHash.slice(0, 16),
                  region: 'cloudflare',
                  sizeGb: 2,
                  state: 'created',
                  attachedMachineId: machineId,
                },
              ]
            : [],
        });
      }
      if (method === 'DELETE' && url.pathname === `/machines/${machineId}`) {
        volumeExists = url.searchParams.get('deleteVolume') !== '1';
        return Response.json({ machineDestroyed: true, volumeDeleted: !volumeExists });
      }
      return new Response('Not found', { status: 404 });
    };

    const provisioner = new CloudflareContainerProvisioner({
      controlUrl: 'http://workers.briand.internal',
      fetch: mockFetch,
    });

    const ensured = await provisioner.ensureMachine({
      ownerDid,
      tier: 'starter',
      gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
    });
    assert.equal(ensured.machineId, machineId);
    assert.equal(ensured.internalUrl, `http://workers.briand.internal/proxy/${ownerHash}`);

    const woke = await provisioner.wakeMachine(machineId, {
      ownerDid,
      tier: 'starter',
      gatewayPrivateKey: gatewayKeys.privateKey,
      gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
    });
    assert.equal(woke.state, 'awake');
    assert.ok(woke.enclavePublicKeyJwk);

    const suspended = await provisioner.suspendMachine(machineId, {
      ownerDid,
      tier: 'starter',
      gatewayPrivateKey: gatewayKeys.privateKey,
    });
    assert.equal(suspended.state, 'suspended');

    const machines = await provisioner.listLiveMachines();
    assert.equal(machines.length, 1);
    const volumes = await provisioner.listLiveVolumes();
    assert.equal(volumes.length, 1);

    const destroyed = await provisioner.destroyMachine(machineId, { deleteVolumeId: volumeId });
    assert.deepEqual(destroyed, { machineDestroyed: true, volumeDeleted: true });
    assert.ok(calls.includes(`POST /proxy/${ownerHash}/internal/worker/prepare-suspend`));
  });

  it('verifies machineId, ownerDid, nonce, and signed enclaveAttestation on wakeMachine healthz', async () => {
    const ownerDid = 'did:dht:cf-attest-owner';
    const resolvedOwnerHash = await ownerDidHash(ownerDid);
    const machineId = `cf-wkr-${resolvedOwnerHash.slice(0, 16)}`;
    const gatewayKeys = await generateEd25519KeyPair();
    const coordKeys = await generateEd25519KeyPair();
    const ecdhPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveKey',
      'deriveBits',
    ])) as CryptoKeyPair;
    const enclavePublicKeyJwk = await crypto.subtle.exportKey('jwk', ecdhPair.publicKey);
    const attestationProvider = new SoftwareEnclaveAttestationProvider({
      machineId,
      ownerDidHash: resolvedOwnerHash,
      enclavePublicKeyJwk,
      coordinatorPublicKeyJwk: coordKeys.publicKeyJwk,
      coordinatorPrivateKey: coordKeys.privateKey,
    });

    type HealthMode = 'valid' | 'wrong-machine' | 'wrong-owner' | 'wrong-nonce' | 'tampered-sig';
    let mode: HealthMode = 'valid';
    let healthAttempts = 0;

    const provisioner = new CloudflareContainerProvisioner({
      controlUrl: 'http://workers.briand.internal',
      healthPollAttempts: 5,
      healthPollIntervalMs: 10,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.pathname === `/machines/${machineId}/wake`) {
          return Response.json({
            machineId,
            ownerDidHash: resolvedOwnerHash,
            internalUrl: `http://workers.briand.internal/proxy/${resolvedOwnerHash}`,
          });
        }
        if (method === 'GET' && url.pathname === `/proxy/${resolvedOwnerHash}/internal/worker/healthz`) {
          healthAttempts++;
          const queryNonce = url.searchParams.get('nonce') ?? '';
          const attNonce = mode === 'wrong-nonce' ? 'wrong-nonce-value' : queryNonce;
          const attestation = await attestationProvider.issueAttestation({ nonce: attNonce });
          if (mode === 'tampered-sig') {
            attestation.signatureOrQuote = 'A'.repeat(attestation.signatureOrQuote.length);
          }
          return Response.json({
            ok: true,
            machineId: mode === 'wrong-machine' ? 'cf-wkr-other' : machineId,
            ownerDid: mode === 'wrong-owner' ? 'did:dht:other-owner' : ownerDid,
            enclavePublicKeyJwk,
            coordinatorPublicKeyJwk: coordKeys.publicKeyJwk,
            enclaveAttestation: attestation,
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const wakeOpts = {
      ownerDid,
      tier: 'starter',
      gatewayPrivateKey: gatewayKeys.privateKey,
      gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
    };

    // Valid signed attestation matching nonce, machineId, and ownerDid succeeds.
    mode = 'valid';
    healthAttempts = 0;
    const ok = await provisioner.wakeMachine(machineId, wakeOpts);
    assert.equal(ok.state, 'awake');
    assert.ok(ok.enclaveAttestation);
    assert.equal(healthAttempts, 1);

    // Identity / nonce / signature mismatches fail closed immediately without polling retries.
    for (const [badMode, expectedPattern] of [
      ['wrong-machine', /machineId mismatch/],
      ['wrong-owner', /ownerDid mismatch/],
      ['wrong-nonce', /nonce mismatch/],
      ['tampered-sig', /attestation failed/],
    ] as const) {
      mode = badMode;
      healthAttempts = 0;
      await assert.rejects(() => provisioner.wakeMachine(machineId, wakeOpts), expectedPattern);
      assert.equal(healthAttempts, 1, `${badMode} must fail immediately on verification mismatch`);
    }
  });
});
