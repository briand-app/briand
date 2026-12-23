import test from 'node:test';
import assert from 'node:assert/strict';
import { DidDht, DidJwk } from '@enbox/dids';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { AccountProofError, verifyWorkloadGrantProof } from './account-proof.js';
import { syntheticAccountGrant } from '@briand/shared/synthetic-account';

const verifyProof = (grant: unknown, ownerDid: string, delegateDid: string, now?: number) =>
  verifyWorkloadGrantProof(grant, ownerDid, delegateDid, [WORKSPACE_PROTOCOL_URI], now, true, 'Write');

test('owner-signed JWK and DID-DHT root workspace write grants bind browser delegates offline', async t => {
  const delegate = await DidJwk.create();
  const owners = [await DidJwk.create(), await DidDht.create({ options: { publish: false } })];
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Account verification must not perform any network I/O.');
  });
  for (const owner of owners) {
    const expiresAt = Date.now() + 60000;
    const account = await syntheticAccountGrant(delegate.uri, { owner, expiresAt, management: true });
    const verified = await verifyProof(account.grant, owner.uri, delegate.uri);
    assert.equal(verified.ownerDid, owner.uri);
    assert.equal(verified.expiresAt, expiresAt);
    assert.equal(verified.protocol, WORKSPACE_PROTOCOL_URI);
  }
});

test('forged owners, recipients, signed descriptors and data payloads cannot change account attribution', async () => {
  const owner = await DidJwk.create(),
    delegate = await DidJwk.create(),
    other = await DidJwk.create();
  const { grant } = await syntheticAccountGrant(delegate.uri, { owner, management: true });
  await assert.rejects(verifyProof(grant, other.uri, delegate.uri), AccountProofError);
  await assert.rejects(verifyProof(grant, owner.uri, other.uri), AccountProofError);
  for (const mutate of [
    (copy: any) => {
      copy.descriptor.recipient = other.uri;
    },
    (copy: any) => {
      copy.descriptor.tags.protocol = 'https://attacker.example/protocol';
    },
    (copy: any) => {
      copy.recordId = 'forged-record';
    },
    (copy: any) => {
      const data = JSON.parse(Buffer.from(copy.encodedData, 'base64url').toString());
      data.dateExpires = '2099-01-01T00:00:00.000000Z';
      copy.encodedData = Buffer.from(JSON.stringify(data)).toString('base64url');
    },
    (copy: any) => {
      copy.authorization.signature.signatures[0].signature = 'a'.repeat(86);
    },
    (copy: any) => {
      copy.privateKeys = [{ d: 'forbidden' }];
    },
    (copy: any) => {
      copy.authorization.authorDelegatedGrant = grant;
    },
  ]) {
    const copy = structuredClone(grant);
    mutate(copy);
    await assert.rejects(verifyProof(copy, owner.uri, delegate.uri), AccountProofError);
  }
});

test('expired, future, read-only, unrelated-protocol and nondelegated grants fail closed', async () => {
  const owner = await DidJwk.create(),
    delegate = await DidJwk.create();
  const now = Date.now();
  for (const options of [
    { management: true, expiresAt: now - 1 },
    { management: true, grantedAt: now + 60000 },
    { management: true, protocol: 'https://example.test/unrelated' },
    { management: true, delegated: false },
    { management: false },
  ]) {
    const account = await syntheticAccountGrant(delegate.uri, { owner, ...options });
    await assert.rejects(verifyProof(account.grant, owner.uri, delegate.uri, now), AccountProofError);
  }
  const account = await syntheticAccountGrant(delegate.uri, { owner, management: true });
  for (const badOwner of ['did:web:127.0.0.1', owner.uri + '/path', owner.uri + '#0'])
    await assert.rejects(verifyProof(account.grant, badOwner, delegate.uri), AccountProofError);
});

test('different browser delegates share the same verified owner account while different owners remain separate', async () => {
  const owner = await DidDht.create({ options: { publish: false } });
  const otherOwner = await DidJwk.create();
  const delegates = [await DidJwk.create(), await DidJwk.create()];
  const accounts = await Promise.all(
    delegates.map(async delegate => {
      const proof = await syntheticAccountGrant(delegate.uri, { owner, management: true });
      return (await verifyProof(proof.grant, owner.uri, delegate.uri)).ownerDid;
    }),
  );
  assert.deepEqual(accounts, [owner.uri, owner.uri]);
  const other = await syntheticAccountGrant(delegates[0].uri, { owner: otherOwner, management: true });
  assert.notEqual((await verifyProof(other.grant, otherOwner.uri, delegates[0].uri)).ownerDid, accounts[0]);
});
