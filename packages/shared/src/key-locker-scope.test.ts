import assert from 'node:assert/strict';
import test from 'node:test';
import { EncryptionModule } from '@enbox/dwn-sdk-js';
import { BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI } from './briand-private-protocol.js';
import { BRIAND_PROTOCOL_URI } from './briand-protocol.js';
import {
  ENCRYPTION_PROTOCOL_URI,
  PERMISSIONS_PROTOCOL_URI,
  buildKeyLockerPermissionScopes,
  checkUnattendedWakeDwnOperation,
  filterSessionForKeyLocker,
  isWalletSelfRevocationGrant,
  stripWalletSelfRevocationGrants,
  validateKeyLockerDelegatedScope,
} from './key-locker-scope.js';

const TASKS_URI = 'https://schemas.enbox.org/tasks/v1';

function encodeGrant(scope: Record<string, unknown>, recordId?: string) {
  return {
    recordId: recordId ?? `grant-${Math.random().toString(36).slice(2, 8)}`,
    encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
  };
}

test('buildKeyLockerPermissionScopes emits narrow scopes (including Modules.Query, no permissions-module scopes) and stripWalletSelfRevocationGrants pairs cleanly', () => {
  const scopes = buildKeyLockerPermissionScopes([
    WORKSPACE_SECRETS_PROTOCOL_URI,
    TASKS_URI,
    BRIAND_PRIVATE_PROTOCOL_URI,
  ]);
  assert.equal(
    scopes.some(s => s.module === WORKSPACE_SECRETS_PROTOCOL_URI),
    false,
  );
  assert.equal(
    scopes.some(s => s.module === PERMISSIONS_PROTOCOL_URI),
    false,
  );
  assert.equal(
    scopes.some(s => s.interface === 'Modules' && s.method === 'Query' && s.module === BRIAND_PRIVATE_PROTOCOL_URI),
    true,
  );
  assert.equal(
    scopes.some(s => s.interface === 'Modules' && s.method === 'Query' && s.module === TASKS_URI),
    true,
  );
  assert.deepEqual(
    scopes.filter(s => s.method === 'Write').map(s => [s.module, s.modulePath]),
    [
      [BRIAND_PRIVATE_PROTOCOL_URI, 'catalog'],
      [BRIAND_PRIVATE_PROTOCOL_URI, 'review'],
      [BRIAND_PRIVATE_PROTOCOL_URI, 'memory'],
      [BRIAND_PRIVATE_PROTOCOL_URI, 'trace'],
    ],
  );

  // Simulate wallet response including per-grant self-revocation grants + sessionRevocations.
  const baseGrants = scopes.map((scope, idx) => encodeGrant(scope as unknown as Record<string, unknown>, `g-${idx}`));
  const selfRevGrants = baseGrants.map((g, idx) =>
    encodeGrant(
      {
        interface: 'Records',
        method: 'Write',
        module: PERMISSIONS_PROTOCOL_URI,
        contextId: g.recordId,
      },
      `rev-${idx}`,
    ),
  );
  assert.equal(isWalletSelfRevocationGrant(selfRevGrants[0]), true);
  assert.equal(isWalletSelfRevocationGrant(baseGrants[0]), false);

  const rawWalletSession = {
    ownerDid: 'did:dht:alice',
    delegatePortableDid: { uri: 'did:jwk:key-locker-dedicated' },
    scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, TASKS_URI],
    delegateGrants: [...baseGrants, ...selfRevGrants],
    sessionRevocations: baseGrants.map((g, idx) => ({ grantId: g.recordId, revocationGrantId: `rev-${idx}` })),
  };

  // Unstripped self-revocation grants are rejected by strict allowlist
  assert.equal(validateKeyLockerDelegatedScope(rawWalletSession, rawWalletSession.scopeProtocols).ok, false);

  // Stripping self-revocation grants + sessionRevocations together passes strict validation
  const cleaned = stripWalletSelfRevocationGrants(rawWalletSession);
  assert.equal('sessionRevocations' in cleaned, false);
  assert.equal(cleaned.delegateGrants.length, baseGrants.length);
  assert.deepEqual(validateKeyLockerDelegatedScope(cleaned, cleaned.scopeProtocols), { ok: true });

  // An unmatched permissions write grant (targeting a foreign grant not in sessionRevocations) is NOT stripped
  const foreignRev = encodeGrant(
    { interface: 'Records', method: 'Write', module: PERMISSIONS_PROTOCOL_URI, contextId: 'foreign-session-grant' },
    'rev-foreign',
  );
  const withForeign = stripWalletSelfRevocationGrants({
    ...rawWalletSession,
    delegateGrants: [...rawWalletSession.delegateGrants, foreignRev],
  });
  assert.equal(withForeign.delegateGrants.length, baseGrants.length + 1);
  assert.equal(validateKeyLockerDelegatedScope(withForeign, withForeign.scopeProtocols).ok, false);
});

test('filterSessionForKeyLocker strips forbidden/broad grants from an interactive session while retaining allowed scopes', () => {
  const interactiveSession = {
    ownerDid: 'did:dht:alice',
    delegatePortableDid: { uri: 'did:jwk:alice-interactive' },
    scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI, TASKS_URI],
    moduleRequests: [
      { module: { module: BRIAND_PRIVATE_PROTOCOL_URI }, permissions: ['read', 'write', 'delete'] },
      { module: { module: WORKSPACE_SECRETS_PROTOCOL_URI }, permissions: ['read', 'write'] },
      { module: { module: TASKS_URI }, permissions: ['read', 'write', 'delete'] },
    ],
    delegateGrants: [
      encodeGrant({ interface: 'Modules', method: 'Query', module: BRIAND_PRIVATE_PROTOCOL_URI }, 'g-mod-priv'),
      encodeGrant({ interface: 'Records', method: 'Read', module: BRIAND_PRIVATE_PROTOCOL_URI }, 'g-read-priv'),
      encodeGrant({ interface: 'Records', method: 'Write', module: BRIAND_PRIVATE_PROTOCOL_URI }, 'g-write-priv'),
      encodeGrant({ interface: 'Records', method: 'Delete', module: BRIAND_PRIVATE_PROTOCOL_URI }, 'g-del-priv'),
      encodeGrant({ interface: 'Records', method: 'Read', module: WORKSPACE_SECRETS_PROTOCOL_URI }, 'g-sec-read'),
      encodeGrant({ interface: 'Records', method: 'Write', module: WORKSPACE_SECRETS_PROTOCOL_URI }, 'g-sec-write'),
      encodeGrant({ interface: 'Records', method: 'Read', module: EncryptionModule.uri }, 'g-enc-read'),
      encodeGrant({ interface: 'Records', method: 'Read', module: TASKS_URI }, 'g-read-tasks'),
      encodeGrant({ interface: 'Records', method: 'Write', module: TASKS_URI }, 'g-write-tasks'),
      encodeGrant({ interface: 'Records', method: 'Delete', module: TASKS_URI }, 'g-del-tasks'),
      encodeGrant(
        { interface: 'Records', method: 'Write', module: PERMISSIONS_PROTOCOL_URI, contextId: 'g-read-priv' },
        'g-self-rev',
      ),
    ],
    sessionRevocations: [{ grantId: 'g-read-priv', revocationGrantId: 'g-self-rev' }],
  };

  const filtered = filterSessionForKeyLocker(interactiveSession);
  assert.equal('sessionRevocations' in filtered, false);
  assert.deepEqual(filtered.scopeProtocols, [BRIAND_PRIVATE_PROTOCOL_URI, TASKS_URI]);
  assert.deepEqual(
    filtered.delegateGrants.map(g => (g as { recordId: string }).recordId),
    ['g-mod-priv', 'g-read-priv', 'g-write-priv', 'g-read-tasks'],
  );
  assert.deepEqual(filtered.moduleRequests, [
    { module: { module: BRIAND_PRIVATE_PROTOCOL_URI }, permissions: ['read', 'write'] },
    { module: { module: TASKS_URI }, permissions: ['read'] },
  ]);
  assert.deepEqual(validateKeyLockerDelegatedScope(filtered, filtered.scopeProtocols!), { ok: true });
});

test('validateKeyLockerDelegatedScope uses a strict allowlist and rejects every over-privileged or malformed grant class', () => {
  const cases: Array<{ name: string; session: Record<string, unknown>; protocols: string[] }> = [
    {
      name: 'missing delegatePortableDid.uri fails closed',
      session: {
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Read', module: BRIAND_PRIVATE_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'missing delegateGrants fails closed',
      session: { delegatePortableDid: { uri: 'did:jwk:kl' } },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'empty delegateGrants fails closed',
      session: { delegatePortableDid: { uri: 'did:jwk:kl' }, delegateGrants: [] },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'workspace-secrets in allowedProtocols',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Read', module: BRIAND_PRIVATE_PROTOCOL_URI })],
      },
      protocols: [WORKSPACE_SECRETS_PROTOCOL_URI],
    },
    {
      name: 'workspace-secrets grant',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Read', module: WORKSPACE_SECRETS_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'Records.Write on disallowed briand-private/message path',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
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
      name: 'Records.Delete on briand-private',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Delete', module: BRIAND_PRIVATE_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'Records.Write on user tasks collection',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Write', module: TASKS_URI })],
      },
      protocols: [TASKS_URI],
    },
    {
      name: 'Records.Delete on permissions module',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Delete', module: PERMISSIONS_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'Records.Write on permissions module',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Write', module: PERMISSIONS_PROTOCOL_URI })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'Protocols.Configure grant',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Protocols', method: 'Configure', module: TASKS_URI })],
      },
      protocols: [TASKS_URI],
    },
    {
      name: 'Modules.Configure grant',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Modules', method: 'Configure', module: TASKS_URI })],
      },
      protocols: [TASKS_URI],
    },
    {
      name: 'unrecognized lowercase interface name',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'records', method: 'Delete', module: TASKS_URI })],
      },
      protocols: [TASKS_URI],
    },
    {
      name: 'unreadable grant scope fails closed',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [{ recordId: 'corrupt', encodedData: '!!!not-json!!!' }],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'outer benign scope cannot shadow over-privileged encodedData',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [
          {
            recordId: 'shadowed-1',
            scope: { interface: 'Records', method: 'Read', module: BRIAND_PRIVATE_PROTOCOL_URI },
            encodedData: Buffer.from(
              JSON.stringify({ scope: { interface: 'Records', method: 'Delete', module: TASKS_URI } }),
              'utf8',
            ).toString('base64url'),
          },
        ],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'trailing-slash workspace-secrets URI rejected via normalization',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [
          encodeGrant({ interface: 'Records', method: 'Read', module: `${WORKSPACE_SECRETS_PROTOCOL_URI}/` }),
        ],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'EncryptionModule.uri grant rejected',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [encodeGrant({ interface: 'Records', method: 'Read', module: EncryptionModule.uri })],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
    {
      name: 'legacy dwn/encryption URI grant rejected',
      session: {
        delegatePortableDid: { uri: 'did:jwk:kl' },
        delegateGrants: [
          encodeGrant({ interface: 'Records', method: 'Read', module: 'https://identity.foundation/dwn/encryption' }),
        ],
      },
      protocols: [BRIAND_PRIVATE_PROTOCOL_URI],
    },
  ];
  assert.equal(ENCRYPTION_PROTOCOL_URI, EncryptionModule.uri);
  for (const tc of cases) {
    const res = validateKeyLockerDelegatedScope(tc.session, tc.protocols);
    assert.equal(res.ok, false, tc.name);
    assert.equal(res.code, 'SCOPE_EXCEEDS_LEAST_PRIVILEGE', tc.name);
  }
});

test('checkUnattendedWakeDwnOperation permits reads and briand-private catalog/review/memory commits only', () => {
  assert.equal(checkUnattendedWakeDwnOperation({ operation: 'query', module: TASKS_URI, path: 'task' }).allowed, true);
  for (const path of ['catalog', 'review', 'memory', 'trace']) {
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
  assert.equal(
    checkUnattendedWakeDwnOperation({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'catalog',
      operationId: 'op-std-briand',
      data: {},
    }).allowed,
    false,
    'unremapped standard briand/v1 commit must be rejected directly',
  );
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
