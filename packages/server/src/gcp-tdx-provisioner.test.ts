import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GcpTdxProvisioner } from './gcp-tdx-provisioner.js';

describe('GcpTdxProvisioner (ephemeral c3-standard-4 Intel TDX VMs)', () => {
  it('builds hardened TDX VM bodies with zero public IP, zero SA, zero SSH/serial, and zero sensitive fields', () => {
    const prov = new GcpTdxProvisioner({
      projectId: 'enbox-517120',
      zone: 'us-central1-a',
      subnetSelfLink: 'projects/enbox-517120/regions/us-central1/subnetworks/conf-private',
      sourceImage: 'projects/enbox-517120/global/images/briand-tdx-uki-v1',
      secureBootMode: 'disabled-tdvf',
      getAccessToken: async () => 'fake-token',
      nowMs: () => 1_766_700_000_000,
    });
    const body = prov.buildInstanceBody('sess-opaque-1234');
    assert.match(body.name, /^bw-sess-opaque-1234-/);
    assert.equal(body.machineType, 'zones/us-central1-a/machineTypes/c3-standard-4');
    assert.equal(body.confidentialInstanceConfig.confidentialInstanceType, 'TDX');
    assert.equal(body.scheduling.onHostMaintenance, 'TERMINATE');
    assert.equal(body.scheduling.automaticRestart, false);
    assert.equal(body.serviceAccounts.length, 0);
    assert.equal(body.networkInterfaces[0].accessConfigs.length, 0);
    assert.equal(body.disks[0].mode, 'READ_ONLY');
    assert.equal(body.disks[0].autoDelete, true);
    assert.equal(body.labels['briand-role'], 'user-worker');
    assert.equal(body.labels['briand-session-id'], 'sess-opaque-1234');

    const serialized = JSON.stringify(body).toLowerCase();
    for (const forbidden of ['did:', 'ownerdid', 'startup-script', 'ssh-keys', 'tinfoil_endpoint', 'k_user', 'pk_b']) {
      assert.equal(serialized.includes(forbidden), false, `must not contain ${forbidden}`);
    }
    assert.equal(body.metadata.items.find(i => i.key === 'enable-oslogin')?.value, 'FALSE');
    assert.equal(body.metadata.items.find(i => i.key === 'serial-port-enable')?.value, 'FALSE');

    // Custom Secure Boot requires shieldedInstanceInitialState.
    assert.throws(
      () =>
        new GcpTdxProvisioner({
          projectId: 'p',
          zone: 'z',
          subnetSelfLink: 's',
          sourceImage: 'i',
          secureBootMode: 'custom',
          getAccessToken: async () => 't',
        }),
      { code: 'INVALID_SECURE_BOOT_CONFIG' },
    );
  });

  it('enforces hard concurrent VM cap, deletes on suspend, and reaps orphaned/expired VMs by opaque sessionId', async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    let instances = [
      {
        name: 'bw-active-0001',
        status: 'RUNNING',
        labels: { 'briand-role': 'user-worker', 'briand-session-id': 'active-0001', 'briand-expires-at': '2000000000' },
      },
      {
        name: 'bw-orphan-0002',
        status: 'RUNNING',
        labels: { 'briand-role': 'user-worker', 'briand-session-id': 'orphan-0002', 'briand-expires-at': '2000000000' },
      },
      {
        name: 'bw-expired-0003',
        status: 'RUNNING',
        labels: { 'briand-role': 'user-worker', 'briand-session-id': 'active-0003', 'briand-expires-at': '1000' },
      },
    ];
    const prov = new GcpTdxProvisioner({
      projectId: 'enbox-517120',
      zone: 'us-central1-a',
      subnetSelfLink: 'sub',
      sourceImage: 'img',
      maxConcurrentVms: 3,
      getAccessToken: async () => 'tok',
      nowMs: () => 1_766_700_000_000,
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });
        if (method === 'GET') {
          return new Response(JSON.stringify({ items: instances }), { status: 200 });
        }
        if (method === 'DELETE') {
          const name = url.split('/').pop()!;
          instances = instances.filter(i => i.name !== name);
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      },
    });

    // At cap (3/3) -> allocation refused before POST.
    await assert.rejects(() => prov.allocateSessionVm('sess-fourth-0004'), { code: 'VM_CAP_EXCEEDED' });

    // Reap removes orphan + expired, keeps active unexpired VM.
    const reaped = await prov.reapOrphanedVms(new Set(['active-0001', 'active-0003']));
    assert.deepEqual(reaped.kept, ['bw-active-0001']);
    assert.deepEqual(reaped.deleted.sort(), ['bw-expired-0003', 'bw-orphan-0002']);

    // Now below cap -> ensureMachine creates fresh VM ignoring ownerDid & knownMachineId.
    const created = await prov.ensureMachine({
      ownerDid: 'did:dht:never-sent-to-gcp',
      knownMachineId: 'bw-old-never-reused',
    });
    assert.match(created.machineId, /^bw-sess-/);
    assert.notEqual(created.machineId, 'bw-old-never-reused');
    const post = calls.find(c => c.method === 'POST')!;
    assert.equal(post.body?.includes('did:dht'), false);

    // suspendMachine deletes the ephemeral VM (zero disk snapshots).
    await prov.suspendMachine('bw-active-0001');
    assert.ok(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/bw-active-0001')));
  });
});
