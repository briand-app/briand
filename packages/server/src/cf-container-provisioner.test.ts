import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CloudflareContainerProvisioner } from './cf-container-provisioner.js';
import { generateEd25519KeyPair } from '@briand/shared/capability-contract';
import { SoftwareEnclaveAttestationProvider } from '@briand/shared/enclave-attestation';
import { verifySplitPlaneAssertion, type GatewayToMachineClaims } from '@briand/shared/split-plane-auth';

describe('CloudflareContainerProvisioner', () => {
  it('ensures, wakes with Ed25519 split-plane healthz verification, suspends, lists, and destroys', async () => {
    const ownerDid = 'did:dht:cf-worker-test';
    const ownerHash = createHash('sha256').update(ownerDid).digest('hex');
    const machineId = `cf-wkr-${ownerHash.slice(0, 16)}`;
    const volumeId = `cf-r2-${ownerHash.slice(0, 16)}`;
    const gatewayKeys = await generateEd25519KeyPair();
    const ecdh = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveKey',
    ])) as CryptoKeyPair;
    const enclavePublicKeyJwk = await crypto.subtle.exportKey('jwk', ecdh.publicKey);
    const attProv = new SoftwareEnclaveAttestationProvider({
      machineId,
      ownerDidHash: ownerHash,
      enclavePublicKeyJwk,
      coordinatorPublicKeyJwk: gatewayKeys.publicKeyJwk,
      coordinatorPrivateKey: gatewayKeys.privateKey,
      pcrs: { pcr0: '11', PCR_1: '22', PCR0: '33' },
    });
    const calls: string[] = [];
    let state = 'suspended';
    let volumeExists = true;
    let healthMode = 'valid';
    let healthAttempts = 0;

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
        healthAttempts++;
        const att = await attProv.issueAttestation({
          nonce: healthMode === 'nonce' ? 'bad' : (url.searchParams.get('nonce') ?? ''),
        });
        att.pcrs = { PCR0: '33', pcr0: '11', PCR_1: '22' };
        if (healthMode === 'sig') att.signatureOrQuote = 'A'.repeat(att.signatureOrQuote.length);
        return Response.json({
          ok: true,
          machineId: healthMode === 'machine' ? 'cf-wkr-x' : machineId,
          ownerDid: healthMode === 'owner' ? 'did:dht:x' : ownerDid,
          enclavePublicKeyJwk,
          coordinatorPublicKeyJwk: gatewayKeys.publicKeyJwk,
          enclaveAttestation: att,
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
      healthPollAttempts: 5,
      healthPollIntervalMs: 10,
      fetch: mockFetch,
    });

    const ensured = await provisioner.ensureMachine({
      ownerDid,
      tier: 'starter',
      gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
    });
    assert.equal(ensured.machineId, machineId);
    assert.equal(ensured.internalUrl, `http://workers.briand.internal/proxy/${ownerHash}`);

    const wakeOpts = {
      ownerDid,
      tier: 'starter',
      gatewayPrivateKey: gatewayKeys.privateKey,
      gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
    };
    const woke = await provisioner.wakeMachine(machineId, wakeOpts);
    assert.ok(woke.state === 'awake' && woke.enclavePublicKeyJwk && woke.enclaveAttestation && healthAttempts === 1);
    for (const [m, re] of [
      ['machine', /machineId/],
      ['owner', /ownerDid/],
      ['nonce', /nonce/],
      ['sig', /attestation failed/],
    ] as const) {
      [healthMode, healthAttempts] = [m, 0];
      await assert.rejects(() => provisioner.wakeMachine(machineId, wakeOpts), re);
      assert.equal(healthAttempts, 1, m);
    }
    healthMode = 'valid';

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
});
