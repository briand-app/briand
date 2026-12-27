import assert from 'node:assert/strict';
import test from 'node:test';
import { ModulesConfigure } from '@enbox/dwn-sdk-js';
import { DidJwk } from '@enbox/dids';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from './briand-protocol.js';
import { RESERVED_MODULE_URIS, isReservedModule } from './reserved-modules.js';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  BriandPrivateApplication,
  BriandPrivateProtocol,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  WorkspaceSecretsProtocol,
  deriveUserKeyId,
  generateWorkspaceUserKey,
  isConfidentialVaultModule,
  isPrivateReservedModule,
  privateInternalWorkspaceBundle,
  selectCanonicalUserKeyRecord,
  standardAppHasSharedAccessWarning,
  validateWorkspaceUserKeyRecord,
} from './briand-private-protocol.js';

test('briand-private/v1 is strictly separate from standard briand/v1 and enforces encryption', () => {
  assert.notEqual(BRIAND_PRIVATE_PROTOCOL_URI, BRIAND_PROTOCOL_URI);
  assert.notEqual(WORKSPACE_SECRETS_PROTOCOL_URI, BRIAND_PROTOCOL_URI);
  assert.notEqual(WORKSPACE_SECRETS_PROTOCOL_URI, BRIAND_PRIVATE_PROTOCOL_URI);

  assert.equal(BriandPrivateProtocol.definition.published, false);
  assert.equal(WorkspaceSecretsProtocol.definition.published, false);

  const stdTypes = Object.keys(BriandProtocol.definition.types).sort();
  const privTypes = Object.keys(BriandPrivateProtocol.definition.types).sort();
  assert.deepEqual(privTypes, stdTypes);

  for (const [name, meta] of Object.entries(BriandPrivateProtocol.definition.types)) {
    assert.equal(meta.encryptionRequired, true, `${name} must require encryption`);
    assert.match(meta.schema, /^https:\/\/briand\.app\/schemas\/private\//);
  }

  assert.equal(WorkspaceSecretsProtocol.definition.types.userKey.encryptionRequired, true);
  assert.deepEqual(WorkspaceSecretsProtocol.definition.structure.userKey.$recordLimit, { max: 1 });
  assert.equal(WorkspaceSecretsProtocol.definition.structure.userKey.$size.max, 4096);

  const manifestModules: string[] = BriandPrivateApplication.modules.map(m => m.module.definition.module);
  assert.deepEqual([...manifestModules].sort(), [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI].sort());
  assert.ok(!manifestModules.includes(BRIAND_PROTOCOL_URI));

  assert.equal(
    privateInternalWorkspaceBundle(BRIAND_PRIVATE_PROTOCOL_URI)?.definition.module,
    BRIAND_PRIVATE_PROTOCOL_URI,
  );
  assert.equal(
    privateInternalWorkspaceBundle(WORKSPACE_SECRETS_PROTOCOL_URI)?.definition.module,
    WORKSPACE_SECRETS_PROTOCOL_URI,
  );
  assert.equal(privateInternalWorkspaceBundle(BRIAND_PROTOCOL_URI), undefined);
});

test('BriandPrivateProtocol and WorkspaceSecretsProtocol pass DWN SDK ModulesConfigure validation', async () => {
  const did = await DidJwk.create({ options: { algorithm: 'Ed25519' } });
  const bearerSigner = await did.getSigner();
  const signer = {
    algorithm: bearerSigner.algorithm,
    keyId: bearerSigner.keyId,
    sign: (data: Uint8Array) => bearerSigner.sign({ data }),
  };

  // Enbox wallet injects the owner's derived X25519 `$keyAgreement` public key at install time.
  const kaPair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const kaJwk = (await crypto.subtle.exportKey('jwk', kaPair.publicKey)) as {
    kty: 'OKP';
    crv: 'X25519';
    x: string;
  };
  const keyAgreement = { publicKeyJwk: { kty: 'OKP' as const, crv: 'X25519' as const, x: kaJwk.x } };

  const withNodeKeyAgreement = (structure: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(structure).map(([key, value]) => [
        key,
        value && typeof value === 'object'
          ? { ...(value as Record<string, unknown>), $keyAgreement: keyAgreement }
          : value,
      ]),
    );

  const privConfigure = await ModulesConfigure.create({
    definition: {
      ...BriandPrivateProtocol.definition,
      $keyAgreement: keyAgreement,
      structure: withNodeKeyAgreement(BriandPrivateProtocol.definition.structure),
    } as never,
    signer,
  });
  assert.equal(privConfigure.message.descriptor.definition.module, BRIAND_PRIVATE_PROTOCOL_URI);

  const secretsConfigure = await ModulesConfigure.create({
    definition: {
      ...WorkspaceSecretsProtocol.definition,
      $keyAgreement: keyAgreement,
      structure: withNodeKeyAgreement(WorkspaceSecretsProtocol.definition.structure),
    } as never,
    signer,
  });
  assert.deepEqual(
    (secretsConfigure.message.descriptor.definition.structure.userKey as { $recordLimit?: { max: number } })
      .$recordLimit,
    { max: 1 },
  );
});

test('workspace K_user generation, keyId derivation, validation, and singleton convergence', async () => {
  const generated = await generateWorkspaceUserKey('2026-12-26T00:00:00.000Z');
  assert.equal(generated.keyBytes.byteLength, 32);
  assert.match(generated.keyId, /^[a-f0-9]{16}$/);
  assert.equal(generated.keyId, await deriveUserKeyId(generated.keyBytes));

  const validated = await validateWorkspaceUserKeyRecord(generated.record);
  assert.equal(validated.keyId, generated.keyId);
  assert.deepEqual(validated.keyBytes, generated.keyBytes);

  await assert.rejects(
    () => validateWorkspaceUserKeyRecord({ ...generated.record, keyId: '0000000000000000' }),
    /keyId does not match/,
  );
  await assert.rejects(() => validateWorkspaceUserKeyRecord({ ...generated.record, kUser: 'AAAA' }), /32 bytes/);
  await assert.rejects(
    () => validateWorkspaceUserKeyRecord({ ...generated.record, schemaVersion: 2 }),
    /schemaVersion/,
  );

  // Concurrent first-setup devices converge on oldest dateCreated, then lexicographic id.
  const k1 = await generateWorkspaceUserKey('2026-12-26T01:00:00.000Z');
  const k2 = await generateWorkspaceUserKey('2026-12-26T00:00:00.000Z');
  const k3 = await generateWorkspaceUserKey('2026-12-26T00:00:00.000Z');

  const winner = selectCanonicalUserKeyRecord([
    { id: 'rec-z', dateCreated: '2026-12-26T01:00:00.000Z', data: k1.record },
    { id: 'rec-b', dateCreated: '2026-12-26T00:00:00.000Z', data: k2.record },
    { id: 'rec-a', dateCreated: '2026-12-26T00:00:00.000Z', data: k3.record },
  ]);
  assert.equal(winner?.id, 'rec-a');
  assert.equal(selectCanonicalUserKeyRecord([]), undefined);
});

test('reserved-module guards and shared-collection warning detection', () => {
  assert.equal(isConfidentialVaultModule(BRIAND_PRIVATE_PROTOCOL_URI), true);
  assert.equal(isConfidentialVaultModule(`${WORKSPACE_SECRETS_PROTOCOL_URI}/?foo=bar`), true);
  assert.equal(isConfidentialVaultModule(BRIAND_PROTOCOL_URI), false);

  assert.equal(isPrivateReservedModule(BRIAND_PRIVATE_PROTOCOL_URI), true);
  assert.equal(isPrivateReservedModule(WORKSPACE_SECRETS_PROTOCOL_URI), true);
  assert.equal(isPrivateReservedModule(BRIAND_PROTOCOL_URI), true);
  assert.equal(isPrivateReservedModule('https://enbox.id/modules/tasks/v1'), false);

  // Global RESERVED_MODULE_URIS / isReservedModule must also block both confidential modules.
  assert.ok(RESERVED_MODULE_URIS.includes(BRIAND_PRIVATE_PROTOCOL_URI));
  assert.ok(RESERVED_MODULE_URIS.includes(WORKSPACE_SECRETS_PROTOCOL_URI));
  assert.equal(isReservedModule(BRIAND_PRIVATE_PROTOCOL_URI), true);
  assert.equal(isReservedModule(`${BRIAND_PRIVATE_PROTOCOL_URI}/?x=1#y`), true);
  assert.equal(isReservedModule(WORKSPACE_SECRETS_PROTOCOL_URI), true);
  assert.equal(isReservedModule(`${WORKSPACE_SECRETS_PROTOCOL_URI}/`), true);
  assert.equal(isReservedModule('https://enbox.id/modules/tasks/v1'), false);

  const standardGrants = [BRIAND_PROTOCOL_URI, 'https://enbox.id/modules/tasks/v1'];
  assert.equal(standardAppHasSharedAccessWarning('https://enbox.id/modules/tasks/v1/', standardGrants), true);
  assert.equal(standardAppHasSharedAccessWarning('https://enbox.id/modules/notes/v1', standardGrants), false);
  assert.equal(standardAppHasSharedAccessWarning(BRIAND_PRIVATE_PROTOCOL_URI, standardGrants), false);
  assert.equal(standardAppHasSharedAccessWarning(WORKSPACE_SECRETS_PROTOCOL_URI, standardGrants), false);
});
