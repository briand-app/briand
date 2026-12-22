import assert from 'node:assert/strict';
import test from 'node:test';
import { isBlockedEgressIp } from './egress-guard.js';

test('blocks private, loopback, link-local and metadata addresses across IPv4 and IPv6 transition ranges', () => {
  for (const blockedIp of [
    '169.254.169.254',
    '10.0.0.5',
    '172.16.12.1',
    '192.168.1.20',
    '100.64.0.10',
    '127.0.0.1',
    '0.0.0.0',
    '::1',
    '::ffff:169.254.169.254',
    '::ffff:127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '2002:a00:1::1',
    'fc00::1',
    'fe80::1',
  ]) {
    assert.equal(isBlockedEgressIp(blockedIp, false), true, `Expected ${blockedIp} to be blocked`);
  }
  assert.equal(isBlockedEgressIp('93.184.216.34', false), false);
  assert.equal(isBlockedEgressIp('127.0.0.1', true), false);
});

test('resolveSafeAddress blocks private DNS answers, enforces HTTPS, and returns pinned public addresses', async () => {
  const { EgressGuardError, resolveSafeAddress } = await import('./egress-guard.js');
  await assert.rejects(
    () => resolveSafeAddress('http://example.com/path'),
    err => err instanceof EgressGuardError && err.code === 'INVALID_PROTOCOL',
  );
  await assert.rejects(
    () =>
      resolveSafeAddress('https://rebind.example/secret', {
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    err => err instanceof EgressGuardError && err.code === 'EGRESS_BLOCKED',
  );
  await assert.rejects(
    () =>
      resolveSafeAddress('https://mixed.example/secret', {
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.1', family: 4 },
        ],
      }),
    err => err instanceof EgressGuardError && err.code === 'EGRESS_BLOCKED',
  );
  const resolved = await resolveSafeAddress('https://public.example/resource', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(resolved.address, '93.184.216.34');
  assert.equal(resolved.family, 4);
});

test('crypto-seal keyed and HKDF envelopes round-trip and reject tampered ciphertext or AAD', async () => {
  const {
    deriveHkdfKey,
    openWithHkdf,
    packHkdfEnvelope,
    packKeyedEnvelope,
    sealWithHkdf,
    unpackHkdfEnvelope,
    unpackKeyedEnvelope,
  } = await import('./crypto-seal.js');
  const master = Buffer.from('test-master-secret-at-least-32-bytes-long!!');
  const key = deriveHkdfKey(master, 'test-salt', 'test-info');
  const packed = packKeyedEnvelope(key, Buffer.from('hello world'), 'aad-1');
  assert.equal(unpackKeyedEnvelope(key, packed, 'aad-1').toString('utf8'), 'hello world');
  assert.throws(() => unpackKeyedEnvelope(key, packed, 'wrong-aad'));

  const hkdfSealed = sealWithHkdf(master, Buffer.from('secret payload'), { info: 'hkdf-info', aad: 'aad-2' });
  assert.equal(
    openWithHkdf(master, hkdfSealed, { info: 'hkdf-info', aad: 'aad-2' }).toString('utf8'),
    'secret payload',
  );
  assert.throws(() => openWithHkdf(master, hkdfSealed, { info: 'wrong-info', aad: 'aad-2' }));

  const magic = Buffer.from('TEST01');
  const hkdfPacked = packHkdfEnvelope(master, Buffer.from('wire-compat'), { magic, info: 'hkdf-info', aad: 'aad-3' });
  assert.equal(
    unpackHkdfEnvelope(master, hkdfPacked, { magic, info: 'hkdf-info', aad: 'aad-3' }).toString('utf8'),
    'wire-compat',
  );
  const tampered = Buffer.from(hkdfPacked);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => unpackHkdfEnvelope(master, tampered, { magic, info: 'hkdf-info', aad: 'aad-3' }));
});
