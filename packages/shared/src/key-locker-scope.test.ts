import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI } from './briand-private-protocol.js';
import {
  checkUnattendedWakeDwnOperation,
  filterDelegatedSessionForKeyLocker,
  validateKeyLockerDelegatedScope,
} from './key-locker-scope.js';

const TASKS_URI = 'https://schemas.enbox.org/tasks/v1';

function encodeGrant(scope: Record<string, unknown>) {
  return {
    recordId: `grant-${Math.random().toString(36).slice(2, 8)}`,
    encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
  };
}

test('filterDelegatedSessionForKeyLocker strips workspace-secrets, delete grants, and user-collection writes', () => {
  const fullSession = {
    ownerDid: 'did:dht:alice',
    scopeProtocols: [WORKSPACE_SECRETS_PROTOCOL_URI, BRIAND_PRIVATE_PROTOCOL_URI, TASKS_URI],
    moduleRequests: [
      { module: { module: WORKSPACE_SECRETS_PROTOCOL_URI }, permissions: ['read', 'write', 'delete'] },
      { module: { module: BRIAND_PRIVATE_PROTOCOL_URI }, permissions: ['read', 'write', 'delete'] },
      { module: { module: TASKS_URI }, permissions: ['read', 'write', 'delete'] },
    ],
    delegateGrants: [
      encodeGrant({ interface: 'Records', method: 'Read', module: WORKSPACE_SECRETS_PROTOCOL_URI }),
      encodeGrant({ interface: 'Records', method: 'Write', module: WORKSPACE_SECRETS_PROTOCOL_URI }),
      encodeGrant({ interface: 'Records', method: 'Read', module: BRIAND_PRIVATE_PROTOCOL_URI }),
      encodeGrant({
        interface: 'Records',
        method: 'Write',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        modulePath: 'catalog',
      }),
      encodeGrant({ interface: 'Records', method: 'Write', module: BRIAND_PRIVATE_PROTOCOL_URI, modulePath: 'review' }),
      encodeGrant({ interface: 'Records', method: 'Write', module: BRIAND_PRIVATE_PROTOCOL_URI, modulePath: 'memory' }),
      encodeGrant({
        interface: 'Records',
        method: 'Write',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        modulePath: 'message',
      }),
      encodeGrant({ interface: 'Records', method: 'Delete', module: BRIAND_PRIVATE_PROTOCOL_URI }),
      encodeGrant({ interface: 'Records', method: 'Read', module: TASKS_URI }),
      encodeGrant({ interface: 'Records', method: 'Write', module: TASKS_URI }),
      encodeGrant({ interface: 'Records', method: 'Delete', module: TASKS_URI }),
    ],
  };

  // Unfiltered session is rejected by Key Locker scope validator
  const rawCheck = validateKeyLockerDelegatedScope(fullSession, fullSession.scopeProtocols);
  assert.equal(rawCheck.ok, false);
  assert.equal(rawCheck.code, 'SCOPE_EXCEEDS_LEAST_PRIVILEGE');

  // Filtered session passes Key Locker scope validation
  const filtered = filterDelegatedSessionForKeyLocker(fullSession);
  assert.deepEqual(filtered.scopeProtocols, [BRIAND_PRIVATE_PROTOCOL_URI, TASKS_URI]);
  assert.deepEqual(
    filtered.moduleRequests.map(r => [r.module.module, r.permissions]),
    [
      [BRIAND_PRIVATE_PROTOCOL_URI, ['read', 'write']],
      [TASKS_URI, ['read']],
    ],
  );
  assert.equal(filtered.delegateGrants.length, 5);
  assert.deepEqual(validateKeyLockerDelegatedScope(filtered, filtered.scopeProtocols), { ok: true });
});

test('validateKeyLockerDelegatedScope rejects every over-privileged grant class', () => {
  const cases: Array<{ name: string; session: Record<string, unknown>; protocols: string[] }> = [
    {
      name: 'workspace-secrets in allowedProtocols',
      session: { delegateGrants: [] },
      protocols: [WORKSPACE_SECRETS_PROTOCOL_URI],
    },
    {
      name: 'workspace-secrets grant',
      session: {
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Read', module: WORKSPACE_SECRETS_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'Records.Delete on briand-private',
      session: {
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Delete', module: BRIAND_PRIVATE_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'Records.Write on user tasks collection',
      session: { delegateGrants: [encodeGrant({ interface: 'Records', method: 'Write', module: TASKS_URI })] },
      protocols: [TASKS_URI],
    },
    {
      name: 'Records.Write on briand-private/message',
      session: {
        delegateGrants: [
          encodeGrant({
            interface: 'Records',
            method: 'Write',
            module: BRIAND_PRIVATE_PROTOCOL_URI,
            modulePath: 'message',
          }),
        ],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'unreadable grant scope fails closed',
      session: { delegateGrants: [{ recordId: 'corrupt', encodedData: '!!!not-json!!!' }] },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
  ];
  for (const tc of cases) {
    const res = validateKeyLockerDelegatedScope(tc.session, tc.protocols);
    assert.equal(res.ok, false, tc.name);
    assert.equal(res.code, 'SCOPE_EXCEEDS_LEAST_PRIVILEGE', tc.name);
  }
});

test('checkUnattendedWakeDwnOperation permits reads and briand-private catalog/review/memory commits only', () => {
  // Reads always permitted
  assert.equal(checkUnattendedWakeDwnOperation({ operation: 'query', module: TASKS_URI, path: 'task' }).allowed, true);
  // Allowed briand-private commits
  for (const path of ['catalog', 'review', 'memory']) {
    assert.equal(
      checkUnattendedWakeDwnOperation({
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path,
        operationId: `op-${path}`,
        data: {},
      }).allowed,
      true,
      `commit to briand-private/${path} must be allowed`,
    );
  }
  // Disallowed briand-private paths
  for (const path of ['message', 'conversation', 'app']) {
    assert.equal(
      checkUnattendedWakeDwnOperation({
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path,
        operationId: `op-${path}`,
        data: {},
      }).allowed,
      false,
      `commit to briand-private/${path} must be forbidden`,
    );
  }
  // User collection write & delete forbidden
  assert.equal(
    checkUnattendedWakeDwnOperation({
      operation: 'commit',
      module: TASKS_URI,
      path: 'task',
      operationId: 'op-task',
      data: {},
    }).allowed,
    false,
  );
  assert.equal(
    checkUnattendedWakeDwnOperation({
      operation: 'delete',
      module: BRIAND_PRIVATE_PROTOCOL_URI,
      path: 'catalog',
      operationId: 'op-del',
      recordId: 'r1',
      expectedDataCid: 'cid-1',
    }).allowed,
    false,
  );
});
