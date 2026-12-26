import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { findModule, moduleDirectory } from '@briand/shared/module-directory';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { validateCaptureInput } from './capture/index.js';
import { validateAppBuild } from './microapps/validation.js';
import { requestedModule } from './workspace/types.js';

const RESERVED_VARIANTS = [
  BRIAND_PRIVATE_PROTOCOL_URI,
  `${BRIAND_PRIVATE_PROTOCOL_URI}/`,
  `${BRIAND_PRIVATE_PROTOCOL_URI}?x=1#y`,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  `${WORKSPACE_SECRETS_PROTOCOL_URI}/`,
  `${WORKSPACE_SECRETS_PROTOCOL_URI}?x=1#y`,
];

describe('confidential vault isolation (server guards)', () => {
  it('rejects briand-private/v1 and workspace-secrets/v1 in validateCaptureInput', () => {
    for (const moduleUri of RESERVED_VARIANTS) {
      assert.throws(
        () =>
          validateCaptureInput({
            source: 'site',
            sourceId: 'src-vault-isolation-1',
            text: 'Save this note',
            candidates: [
              {
                module: moduleUri,
                path: 'conversation',
                data: { title: 'blocked' },
              },
            ],
          }),
        (err: unknown) =>
          err instanceof Error &&
          /Control records|INVALID_MODULE/i.test(`${err.message} ${(err as { code?: string }).code ?? ''}`),
      );
    }
  });

  it('rejects briand-private/v1 and workspace-secrets/v1 in requestedModule', () => {
    for (const moduleUri of RESERVED_VARIANTS) {
      assert.throws(
        () => requestedModule({ module: moduleUri }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_MODULE',
      );
    }
  });

  it('rejects briand-private/v1 and workspace-secrets/v1 in validateAppBuild and moduleDirectory', () => {
    for (const moduleUri of RESERVED_VARIANTS) {
      assert.throws(
        () =>
          validateAppBuild({
            modules: [moduleUri],
            request: 'Show my private vault data',
          }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_APP_REQUEST',
      );
    }

    const fakeImported = [BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI].map(
      (uri, i) =>
        ({
          id: `fake-reserved-${i}`,
          source: 'imported',
          label: 'Fake',
          description: 'Attempted override',
          definition: { module: uri, published: true, types: {}, structure: {} },
        }) as unknown as ProtocolBundle,
    );
    const dir = moduleDirectory(fakeImported);
    assert.equal(
      dir.some(entry => entry.bundle.definition.module === BRIAND_PRIVATE_PROTOCOL_URI),
      false,
    );
    assert.equal(
      dir.some(entry => entry.bundle.definition.module === WORKSPACE_SECRETS_PROTOCOL_URI),
      false,
    );
    assert.equal(findModule(BRIAND_PRIVATE_PROTOCOL_URI, fakeImported), undefined);
    assert.equal(findModule(WORKSPACE_SECRETS_PROTOCOL_URI, fakeImported), undefined);
  });
});
