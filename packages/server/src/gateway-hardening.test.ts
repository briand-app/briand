import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FleetLedger } from './fleet-ledger.js';
import { loadGatewayConfig } from './gateway-config.js';
import { assertProductionGatewayConfig, resolveGatewayShutdownTimeouts } from './gateway-main.js';
import { loadOrCreateGatewaySigningKey } from './gateway-signing-key.js';
import { normalizeUseBwrapOption } from './worker-sandbox.js';

const dir = mkdtempSync(join(tmpdir(), 'enbox-hardening-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(patch)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('Sandbox mode fails closed', () => {
  it('defaults to required, allows explicit local opt-outs, and always requires bubblewrap in production', () => {
    withEnv({ NODE_ENV: 'test', ENBOX_UNSAFE_NO_SANDBOX: undefined }, () => {
      assert.equal(normalizeUseBwrapOption(undefined), 'required');
      assert.equal(normalizeUseBwrapOption(false), false);
      assert.equal(normalizeUseBwrapOption('auto'), 'auto');
    });
    withEnv({ NODE_ENV: 'test', ENBOX_UNSAFE_NO_SANDBOX: '1' }, () => {
      assert.equal(normalizeUseBwrapOption(undefined), 'auto');
    });
    withEnv({ NODE_ENV: 'production', ENBOX_UNSAFE_NO_SANDBOX: '1' }, () => {
      assert.equal(normalizeUseBwrapOption(false), 'required');
      assert.equal(normalizeUseBwrapOption('auto'), 'required');
      assert.equal(normalizeUseBwrapOption(undefined), 'required');
    });
  });
});

describe('Durable Gateway state', () => {
  it('persists queued machine operations, replacing older entries that share a dedupe key', () => {
    const path = join(dir, 'ops.sqlite');
    const first = new FleetLedger({ path });
    first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'purge', payload: { recordIds: ['r1'] } });
    first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'purge', payload: { recordIds: ['r2'] } });
    first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'session', dedupeKey: 'ctx', payload: { v: 1 } });
    first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'session', dedupeKey: 'ctx', payload: { v: 2 } });
    first.close();

    const reopened = new FleetLedger({ path });
    const purges = reopened.listMachineOps<{ recordIds: string[] }>('did:example:a', 'purge');
    assert.deepEqual(
      purges.map(op => op.payload.recordIds[0]),
      ['r1', 'r2'],
      'purges replay in order after a restart',
    );
    const sessions = reopened.listMachineOps<{ v: number }>('did:example:a', 'session');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].payload.v, 2);
    assert.equal(reopened.countMachineOps('did:example:a'), 3);

    reopened.deleteMachineOp(purges[0].opId);
    reopened.deleteMachineOp(sessions[0].opId);
    assert.equal(reopened.countMachineOps('did:example:a'), 1);
    assert.equal(reopened.countMachineOps('did:example:b'), 0);
    reopened.close();
  });

  it('persists the Gateway signing key under the master secret and refuses a wrong secret', async () => {
    const path = join(dir, 'keys.sqlite');
    const master = Buffer.from('hardening-master-key-0123456789abcdef', 'utf8');
    const ledger = new FleetLedger({ path });
    const created = await loadOrCreateGatewaySigningKey(ledger, master);
    const reloaded = await loadOrCreateGatewaySigningKey(ledger, master);
    assert.deepEqual(reloaded.publicKeyJwk, created.publicKeyJwk);
    assert.ok(!ledger.dumpAllSerializedContent().includes('"d":'), 'no plaintext private key at rest');

    await assert.rejects(() => loadOrCreateGatewaySigningKey(ledger, Buffer.from('wrong-master-key-0123456789abcdef')));

    const ephemeralLedger = new FleetLedger({ path: ':memory:' });
    const a = await loadOrCreateGatewaySigningKey(ephemeralLedger, undefined);
    const b = await loadOrCreateGatewaySigningKey(ephemeralLedger, undefined);
    assert.notDeepEqual(a.publicKeyJwk, b.publicKeyJwk, 'without a master secret nothing is persisted');
    assert.equal(ephemeralLedger.getGatewaySigningKey(), undefined);
    ephemeralLedger.close();
    ledger.close();
  });
});

describe('Gateway configuration', () => {
  it('refuses to run tenant workers inside the production Gateway process', () => {
    const env = {
      NODE_ENV: 'production',
      APP_ORIGIN: 'https://enbox.id',
      ENBOX_USAGE_DB: join(dir, 'u.sqlite'),
      ENBOX_FLEET_DB: join(dir, 'f.sqlite'),
      ENBOX_OAUTH_DB: join(dir, 'o.sqlite'),
      ENBOX_OAUTH_MASTER_KEY: 'production-master-key-0123456789abcdef',
    };
    assert.throws(() => assertProductionGatewayConfig(loadGatewayConfig(env), env), /BRIAND_CF_WORKERS_URL/);
    const withCloudflare = { ...env, BRIAND_CF_WORKERS_URL: 'http://workers.briand.internal' };
    assert.doesNotThrow(() => assertProductionGatewayConfig(loadGatewayConfig(withCloudflare), withCloudflare));
  });

  it('defaults shutdown drain to 8s when state sync is enabled so R2 flush finishes within DO stopDeadline, while remaining env-overridable', () => {
    assert.deepEqual(
      resolveGatewayShutdownTimeouts(
        { cfWorkersControlUrl: 'http://workers.briand.internal', stateSyncUrl: 'http://state.briand.internal' },
        {},
      ),
      { drainTimeoutMs: 8_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(
      resolveGatewayShutdownTimeouts(
        { cfWorkersControlUrl: '', stateSyncUrl: '' },
        { ENBOX_STATE_SYNC_URL: 'http://state.briand.internal' },
      ),
      { drainTimeoutMs: 8_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(
      resolveGatewayShutdownTimeouts(
        { cfWorkersControlUrl: 'http://workers.briand.internal', stateSyncUrl: 'http://state.briand.internal' },
        { ENBOX_SHUTDOWN_DRAIN_MS: '14000' },
      ),
      { drainTimeoutMs: 14_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(
      resolveGatewayShutdownTimeouts({ cfWorkersControlUrl: 'http://workers.briand.internal', stateSyncUrl: '' }, {}),
      { drainTimeoutMs: 25_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(resolveGatewayShutdownTimeouts({ cfWorkersControlUrl: '', stateSyncUrl: '' }, {}), {
      drainTimeoutMs: 200_000,
      idleTimeoutMs: 10_000,
    });
  });
});
