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
