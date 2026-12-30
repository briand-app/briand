import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DwnPermissionGrant, EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { Enbox } from '@enbox/api';
import type { ConnectPermissionRequest } from '@enbox/connect';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  BriandPrivateProtocol,
  WORKSPACE_SECRETS_PROTOCOL_URI,
} from '@briand/shared/briand-private-protocol';
import {
  assertDedicatedKeyLockerDelegateSession,
  buildKeyLockerPermissionScopes,
  stripWalletSelfRevocationGrants,
} from '@briand/shared/key-locker-scope';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  createConfidentialChannel,
  deriveUserKeyId,
  encodeBase64Url,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  unsealWorkerCredentials,
} from './confidential-channel.js';
import { SoftwareFixtureQuoteProvider } from './confidential-attestation-provider.js';
import type { SignedReleaseManifest } from './confidential-contracts.js';
import type { WebSocketLike } from './confidential-relay-client.js';
import { ConfidentialWorkerRuntime, createRamBackgroundDwnBackend } from './confidential-worker-runtime.js';
import { DelegatedDwnSessionPool } from './mcp/stores/index.js';
import { typedProtocol } from './protocols.js';
import { createInProcessDwnRpc } from './test-support/background-dwn-harness.js';
import { createDwnRevocationChecker } from '../../key-locker/src/revocation.js';
import { KeyLockerService } from '../../key-locker/src/service.js';
import {
  KEY_LOCKER_COOLING_OFF_SECONDS,
  type AttestationVerifier,
  type ConfidentialWakeCredentials,
} from '../../key-locker/src/types.js';

const NOW_MS = 1_766_800_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

const TEST_MANIFEST: SignedReleaseManifest = {
  payload: {
    schemaVersion: 1,
    releaseId: '2026.12.29-kl-sdk',
    channel: 'private-experimental',
    role: 'worker',
    imageBuildTimeSeconds: NOW_SEC - 3600,
    expiresAtSeconds: NOW_SEC + 86_400 * 30,
    measurements: {
      mrTd: '11'.repeat(48),
      rtMr0: '22'.repeat(48),
      rtMr1: '33'.repeat(48),
      rtMr2: '44'.repeat(48),
      expectedCmdline: `console=ttyS0 roothash=${'aa'.repeat(32)} briand.role=worker`,
      expectedDmVerityRootHash: 'aa'.repeat(32),
      allowedGcpProjects: ['1018323314383'],
      allowedGcpZones: ['us-central1-a'],
    },
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
      rejectMigratable: true,
    },
    trustRootsSha256: '55'.repeat(32),
    secureBootMode: 'custom-uefi',
    buildFingerprint: 'kl-sdk-test',
  },
  keyId: 'test-key-1',
  signature: 'A'.repeat(86),
};

describe('Key Locker real Enbox wallet SDK & unattended worker integration', () => {
  it('mints a dedicated narrow Key Locker delegate via real wallet SDK, strips self-revocations, wakes via KeyLockerService + DelegatedDwnSessionPool, and enforces read-only user collections + private catalog/memory writes on DWN', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-kl-sdk-'));
    const endpoint = 'https://dwn.kl-sdk.test';
    const harness = await PlatformAgentTestHarness.setup({
      agentClass: EnboxUserAgent,
      agentStores: 'memory',
      testDataLocation: join(dir, 'agent'),
    });
    try {
      await harness.createAgentDid({ publish: false });
      const rpc = createInProcessDwnRpc(harness);
      harness.agent.rpc = rpc;
      const owner = await harness.createIdentity({
        name: 'Key Locker SDK Owner',
        publish: false,
        testDwnUrls: [endpoint],
      });
      const ownerEnbox = new Enbox({ agent: harness.agent, connectedDid: owner.did.uri });

      const goalsBundle = PROTOCOL_CATALOG.find(b => b.id === 'goals')!;
      assert.ok(goalsBundle, 'goals bundle must exist in catalog');
      const goalsUri = goalsBundle.definition.module;

      // Also create a custom, unpublished (`published: false`) user collection NOT in PROTOCOL_CATALOG
      // to verify both `Modules.Query` on read modules and preserved `moduleRequests` work on wake!
      const customUri = 'https://custom.briand.test/modules/private-journal/v1';
      const customDef = {
        module: customUri,
        published: false,
        types: {
          entry: {
            schema: 'https://custom.briand.test/schemas/entry/v1',
            dataFormats: ['application/json'],
            encryptionRequired: true,
          },
        },
        structure: {
          entry: { $size: { max: 65_536 } },
        },
      } as const;

      // Configure BriandPrivateProtocol, Goals, and custom unpublished module on the owner's DWN.
      const privConfig = await ownerEnbox.dwn.modules.configure({ definition: BriandPrivateProtocol.definition });
      assert.ok(privConfig.status.code < 300);

      const goalsTyped = typedProtocol(goalsBundle);
      const goalsConfig = await ownerEnbox.dwn.modules.configure({ definition: goalsTyped.definition });
      assert.ok(goalsConfig.status.code < 300);

      const customConfig = await ownerEnbox.dwn.modules.configure({ definition: customDef as any });
      assert.ok(customConfig.status.code < 300);

      const seedGoal = await ownerEnbox.dwn.records.write({
        from: owner.did.uri,
        module: goalsUri,
        modulePath: 'goal',
        schema: goalsBundle.definition.types.goal?.schema,
        dataFormat: 'application/json',
        data: new Blob([JSON.stringify({ name: 'Ship Key Locker safely', state: 'active' })], {
          type: 'application/json',
        }),
      });
      assert.equal(seedGoal.status.code, 202);

      const seedCustom = await ownerEnbox.dwn.records.write({
        module: customUri,
        modulePath: 'entry',
        schema: customDef.types.entry.schema,
        dataFormat: 'application/json',
        data: new Blob([JSON.stringify({ note: 'Private unpublished custom collection entry' })], {
          type: 'application/json',
        }),
      });
      assert.equal(seedCustom.status.code, 202);

      // 1. Mint a dedicated Key Locker delegateDid through the REAL Enbox wallet SDK using buildKeyLockerPermissionScopes!
      const narrowScopes = buildKeyLockerPermissionScopes([goalsUri, customUri]);
      const byModule = new Map<string, typeof narrowScopes>();
      for (const scope of narrowScopes) {
        const list = byModule.get(scope.module) ?? [];
        list.push(scope);
        byModule.set(scope.module, list);
      }
      const permissionRequests: ConnectPermissionRequest[] = [
        {
          moduleDefinition: BriandPrivateProtocol.definition as ConnectPermissionRequest['moduleDefinition'],
          permissionScopes: (byModule.get(BRIAND_PRIVATE_PROTOCOL_URI) ??
            []) as ConnectPermissionRequest['permissionScopes'],
        },
        {
          moduleDefinition: goalsTyped.definition as ConnectPermissionRequest['moduleDefinition'],
          permissionScopes: (byModule.get(goalsUri) ?? []) as ConnectPermissionRequest['permissionScopes'],
        },
        {
          moduleDefinition: customDef as unknown as ConnectPermissionRequest['moduleDefinition'],
          permissionScopes: (byModule.get(customUri) ?? []) as ConnectPermissionRequest['permissionScopes'],
        },
      ];

      const approval = await executeConnectApproval({
        agent: harness.agent,
        providerDid: owner.did.uri,
        transport: 'relay',
        verifiedRequesterOrigin: 'https://private.briand.app',
        request: { appName: 'Private Briand Key Locker', permissionRequests },
      });
      assert.ok(approval.delegatePortableDid);
      assert.ok(approval.delegateGrants && approval.delegateGrants.length > 0);
      assert.ok((approval.sessionRevocations?.length ?? 0) > 0, 'real wallet SDK attaches self-revocation grants');

      const rawSession = {
        ownerDid: owner.did.uri,
        providerDid: owner.did.uri,
        delegatePortableDid: approval.delegatePortableDid!,
        delegateGrants: approval.delegateGrants!,
        sessionRevocations: approval.sessionRevocations ?? [],
        moduleRequests: [
          { module: BriandPrivateProtocol.definition, permissions: ['read', 'write'] },
          { module: goalsTyped.definition, permissions: ['read'] },
          { module: customDef, permissions: ['read'] },
        ],
        dwnEndpoints: [endpoint],
        scopeProtocols: [BRIAND_PRIVATE_PROTOCOL_URI, goalsUri, customUri],
        createdAt: new Date(NOW_MS).toISOString(),
      };
      const rawBytes = Buffer.byteLength(JSON.stringify(rawSession), 'utf8');

      // 2. Strip self-revocation grants + sessionRevocations together; verify ~45% shrink & strict allowlist pass!
      const compactSession = stripWalletSelfRevocationGrants(rawSession);
      const compactBytes = Buffer.byteLength(JSON.stringify(compactSession), 'utf8');
      assert.ok(compactBytes < rawBytes, `expected compact (${compactBytes}) < raw (${rawBytes})`);
      assert.deepEqual(
        assertDedicatedKeyLockerDelegateSession(compactSession, compactSession.scopeProtocols, 'did:jwk:browser-tab'),
        { ok: true },
      );

      // 3. Store in KeyLockerService and unwrap to an attested worker!
      const verifier: AttestationVerifier = {
        async verify({ evidence, expectedRole, referenceTimeSeconds }) {
          return {
            ok: true,
            quoteHash: createHash('sha256').update(evidence.quote).digest('hex'),
            verifiedKeyIds: ['cosign-1', 'cosign-2'],
            rekorIntegratedTimeSeconds: referenceTimeSeconds - KEY_LOCKER_COOLING_OFF_SECONDS - 60,
            verifiedRole: expectedRole,
            verifiedPkB: encodeBase64Url(Buffer.alloc(32, 0x33)),
          };
        },
      };
      const kl = new KeyLockerService({
        zone: 'us-central1-a',
        role: 'active',
        verifier,
        revocationChecker: createDwnRevocationChecker({
          resolveEndpoints: async () => [endpoint],
          transport: {
            async sendDwnRequest(req) {
              return rpc.sendDwnRequest({
                dwnUrl: req.dwnUrl,
                targetDid: req.targetDid,
                message: req.message as any,
              });
            },
          },
        }),
        nowMs: () => NOW_MS,
      });
      const kUser = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const stored = await kl.putBundle(
        {
          ownerDid: owner.did.uri,
          keyId: 'kid-sdk-1',
          kUser,
          delegatedDwnSession: compactSession as unknown as Record<string, unknown>,
          allowedProtocols: compactSession.scopeProtocols,
          grantGeneration: 1,
          issuedAt: NOW_MS - 1_000,
          expiresAt: NOW_MS + 3_600_000,
          permittedWakeReasons: ['routine', 'memory.dream'],
        },
        { interactiveDelegateDid: 'did:jwk:browser-tab' },
      );
      assert.equal(stored.stored, true);

      // Server-side dedicated-delegate separation rejects reusing the interactive browser delegate DID.
      await assert.rejects(
        () =>
          kl.putBundle(
            {
              ownerDid: owner.did.uri,
              keyId: 'kid-sdk-1',
              kUser,
              delegatedDwnSession: compactSession as unknown as Record<string, unknown>,
              allowedProtocols: compactSession.scopeProtocols,
              grantGeneration: 2,
              issuedAt: NOW_MS - 1_000,
              expiresAt: NOW_MS + 3_600_000,
              permittedWakeReasons: ['routine', 'memory.dream'],
            },
            { interactiveDelegateDid: compactSession.delegatePortableDid.uri },
          ),
        { code: 'SHARED_DELEGATE_FORBIDDEN' },
      );

      const workerKeys = await generateX25519RawKeyPair();
      const chal = kl.issueChallenge('wake');
      const wake = await kl.wakeUnwrap({
        ownerDid: owner.did.uri,
        wakeReason: 'routine',
        challengeB: chal.challengeB,
        workerEvidence: {
          quote: Buffer.from('sdk-tdx-quote').toString('base64url'),
          mrOwner: 'aa'.repeat(48),
          mrTd: 'bb'.repeat(48),
          pkW: workerKeys.publicKeyBase64Url,
          sessionId: 'sess-kl-sdk-1',
          role: 'worker',
          challengeB: chal.challengeB,
          guestTimeSeconds: NOW_SEC,
          imageBuildTimeSeconds: NOW_SEC - 3600,
        },
      });
      const wakeBinding: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: wake.sealedBundle.sessionId,
        quoteHash: wake.sealedBundle.quoteHash,
        challengeB: wake.sealedBundle.challengeB,
        pkB: wake.sealedBundle.pkB,
        pkW: workerKeys.publicKeyBase64Url,
        role: 'key-locker',
        peerRole: 'worker',
      };
      const unwrapped = await unsealWorkerCredentials<ConfidentialWakeCredentials>(
        wake.sealedBundle,
        workerKeys.privateKey,
        wakeBinding,
      );

      // 4. Restore the unwrapped session via the REAL worker DelegatedDwnSessionPool WITHOUT passing
      //    additionalModules for customUri — proves preserved `moduleRequests` + `Modules.Query` work!
      const pool = new DelegatedDwnSessionPool({
        didResolver: harness.agent.did,
        rpcClient: rpc,
        backgroundWrites: true,
      });
      const dwnBackend = createRamBackgroundDwnBackend({
        ownerDid: owner.did.uri,
        workDir: dir,
        acquire: async (_op, verify = false) => {
          const handle = await pool.acquireHandle(
            {
              ownerDid: unwrapped.ownerDid,
              contextId: 'key-locker-sdk',
              grantGeneration: unwrapped.grantGeneration,
              allowedProtocols: [...unwrapped.allowedProtocols],
              session: unwrapped.delegatedDwnSession as any,
            },
            { verify },
          );
          return { enbox: handle.enbox, allowedModules: [...unwrapped.allowedProtocols] };
        },
        verifyDeviceDelegate: async () => ({ valid: true }),
        probeRecordVersion: async () => ({ status: 'missing' }),
      });
      try {
        const noop = () => {};
        // 4a. Check-access (verify=true) succeeds on catalog Goals!
        const access = await dwnBackend.execute({ operation: 'check-access', module: goalsUri, access: 'read' }, noop);
        assert.equal(access.ready, true);

        // 4b. Dedicated Key Locker delegate CAN read both user Goals and custom published:false collection
        //     directly via `dwnBackend.execute` (proving `resolveCatalogBundleFromEnbox` queries `briand-private/v1`
        //     + falls back to `Modules.Query` for custom unpublished collections!).
        const goalsRead = await dwnBackend.execute({ operation: 'query', module: goalsUri, path: 'goal' }, noop);
        assert.equal(goalsRead.records?.length, 1);
        assert.equal((goalsRead.records?.[0]?.data as { name?: string })?.name, 'Ship Key Locker safely');
        const customRead = await dwnBackend.execute({ operation: 'query', module: customUri, path: 'entry' }, noop);
        assert.equal(customRead.records?.length, 1);
        assert.deepEqual(customRead.records?.[0]?.data, {
          note: 'Private unpublished custom collection entry',
        });

        // 4c. Dedicated Key Locker delegate CAN write to briand-private/catalog & memory (Modules.Query works!).
        const catWrite = await dwnBackend.execute(
          {
            operation: 'commit',
            module: BRIAND_PRIVATE_PROTOCOL_URI,
            path: 'catalog',
            operationId: 'op-kl-catalog-1',
            tags: { key: 'briefings' },
            data: { kind: 'briefings', version: 1, items: [] },
          },
          noop,
        );
        assert.equal(catWrite.committed, true);

        const memWrite = await dwnBackend.execute(
          {
            operation: 'commit',
            module: BRIAND_PRIVATE_PROTOCOL_URI,
            path: 'memory',
            operationId: 'op-kl-memory-1',
            data: { kind: 'fact', content: 'Dreamed overnight safely', confidence: 0.9 },
          },
          noop,
        );
        assert.equal(memWrite.committed, true);

        // 4d. Dedicated Key Locker delegate CANNOT write to user Goals on the real DWN (permission denied)!
        await assert.rejects(
          () =>
            dwnBackend.execute(
              {
                operation: 'commit',
                module: goalsUri,
                path: 'goal',
                operationId: 'op-evil-goal',
                data: { name: 'Unauthorized write', state: 'active' },
              },
              noop,
            ),
          (err: unknown) => {
            const e = err as { code?: string; name?: string; message?: string };
            return (
              e?.code === 'BACKGROUND_PERMISSION_REQUIRED' ||
              e?.name === 'PermissionGrantNotFoundError' ||
              /permission|grant|401|403/i.test(e?.message ?? '')
            );
          },
        );

        // 4e. Dedicated Key Locker delegate CANNOT write to disallowed briand-private/message path on the real DWN (permission denied)!
        await assert.rejects(
          () =>
            dwnBackend.execute(
              {
                operation: 'commit',
                module: BRIAND_PRIVATE_PROTOCOL_URI,
                path: 'message',
                operationId: 'op-evil-msg',
                data: { role: 'assistant', text: 'Unauthorized chat write' },
              },
              noop,
            ),
          (err: unknown) => {
            const e = err as { code?: string; name?: string; message?: string };
            return (
              e?.code === 'BACKGROUND_PERMISSION_REQUIRED' ||
              e?.name === 'PermissionGrantNotFoundError' ||
              /permission|grant|401|403/i.test(e?.message ?? '')
            );
          },
        );
        // 4f. Live Enbox 0.5.2 DWN revocation (`createRevocation` with recipient === grantee) immediately
        //     fails both `renewLease` and `wakeUnwrap` through real `createDwnRevocationChecker`!
        const firstGrantMsg = compactSession.delegateGrants[0] as any;
        const rev = await harness.agent.permissions.createRevocation({
          author: owner.did.uri,
          grant: DwnPermissionGrant.parse(firstGrantMsg),
          store: true,
        });
        assert.equal(rev.message.descriptor.recipient, firstGrantMsg.descriptor.recipient);
        const renewAfterRevoke = await kl.renewLease({
          ownerDid: owner.did.uri,
          sessionId: 'sess-kl-sdk-1',
          leaseId: wake.leaseId,
        });
        assert.deepEqual(renewAfterRevoke, { ok: false, reason: 'delegation_revoked' });
        assert.equal(kl.getOwnerStatus({ ownerDid: owner.did.uri }).enrolled, false);

        const chalRevoked = kl.issueChallenge('wake');
        await assert.rejects(
          () =>
            kl.wakeUnwrap({
              ownerDid: owner.did.uri,
              wakeReason: 'routine',
              challengeB: chalRevoked.challengeB,
              workerEvidence: {
                quote: Buffer.from('sdk-tdx-quote-revoked').toString('base64url'),
                mrOwner: 'aa'.repeat(48),
                mrTd: 'bb'.repeat(48),
                pkW: workerKeys.publicKeyBase64Url,
                sessionId: 'sess-kl-sdk-2',
                role: 'worker',
                challengeB: chalRevoked.challengeB,
                guestTimeSeconds: NOW_SEC,
                imageBuildTimeSeconds: NOW_SEC - 3600,
              },
            }),
          { code: 'BUNDLE_NOT_FOUND' },
        );
      } finally {
        await dwnBackend.zeroize();
        await pool.close();
      }
    } finally {
      await harness.clearStorage();
      await harness.closeStorage();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects over-broad credentials and blocks disallowed DWN writes inside ConfidentialWorkerRuntime during unattended wakes', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'briand-wake-runtime-'));
    const executedOps: string[] = [];
    let refreshCalls = 0;
    const ownerDid = 'did:dht:unattendedowner';
    const kUser = crypto.getRandomValues(new Uint8Array(32));
    const keyId = await deriveUserKeyId(kUser);
    class DummyWs {
      readyState = 1;
      addEventListener() {}
      removeEventListener() {}
      send() {}
      close() {}
    }
    const runtime = new ConfidentialWorkerRuntime({
      sessionId: 'sess-wake-scope-1',
      instanceId: 'bw-wakescope1',
      zone: 'us-central1-a',
      relayUrl: 'wss://private-api.briand.app/v1/sessions/sess-wake-scope-1/worker',
      workDir,
      manifest: TEST_MANIFEST,
      quoteProvider: new SoftwareFixtureQuoteProvider({ allowTestFixture: true }),
      dwnBackend: {
        async initializeSession() {},
        async refreshSession(creds) {
          refreshCalls += 1;
          return { modules: [...creds.allowedProtocols] };
        },
        async verifyDeviceDelegate() {
          return { valid: true };
        },
        async execute(op) {
          executedOps.push(`${op.operation}:${'module' in op ? op.module : ''}:${'path' in op ? (op.path ?? '') : ''}`);
          return { ok: true, records: [] };
        },
        async probeRecordVersion() {
          return { status: 'missing' };
        },
        async zeroize() {},
      },
      inferenceProvider: {
        model: 'tinfoil/test-model',
        async run() {
          return {
            content: 'ok',
            reasoningDetails: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'tinfoil/test-model',
            durationMs: 1,
            generationIds: [],
            finishReason: 'stop',
            toolRuns: [],
          };
        },
        async generate() {
          return {
            content: 'ok',
            reasoningDetails: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            finishReason: 'stop',
            model: 'tinfoil/test-model',
          };
        },
      },
      webSocketCtor: DummyWs as unknown as new (
        url: string,
        opts?: string | string[] | { headers?: Record<string, string> },
      ) => WebSocketLike,
      nowMs: () => NOW_MS,
      hardening: { env: {}, readMounts: () => `tmpfs ${workDir} tmpfs rw 0 0\n`, probeMetadata: async () => false },
      poweroff: async () => {},
    });

    try {
      await runtime.start();
      const workerPkW = (runtime as unknown as { workerKeys: { publicKeyBase64Url: string } }).workerKeys
        .publicKeyBase64Url;
      const klKeys = await generateX25519RawKeyPair();
      const binding: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: 'sess-wake-scope-1',
        quoteHash: 'ab'.repeat(32),
        challengeB: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        pkB: klKeys.publicKeyBase64Url,
        pkW: workerPkW,
        role: 'key-locker',
        peerRole: 'worker',
      };

      const overbroadSealed = await sealWorkerCredentials(binding, workerPkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [WORKSPACE_SECRETS_PROTOCOL_URI, BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:wake' }, delegateGrants: [] },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      await assert.rejects(() => runtime.activateFromWakeGrant({ sealedBundle: overbroadSealed }), {
        code: 'UNATTENDED_SCOPE_FORBIDDEN',
      });

      const scopedSealed = await sealWorkerCredentials(binding, workerPkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:wake' },
          delegateGrants: buildKeyLockerPermissionScopes([]).map((scope, idx) => ({
            recordId: `g-${idx}`,
            encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
          })),
        },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      await runtime.activateFromWakeGrant({ sealedBundle: scopedSealed });

      const guarded = (runtime as unknown as { dwnBackend: { execute: Function } }).dwnBackend;
      await guarded.execute(
        { operation: 'query', module: 'https://schemas.enbox.org/tasks/v1', path: 'task' },
        () => {},
      );
      await guarded.execute(
        {
          operation: 'commit',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'catalog',
          operationId: 'op-cat',
          data: {},
        },
        () => {},
      );
      await assert.rejects(
        () =>
          guarded.execute(
            {
              operation: 'commit',
              module: 'https://schemas.enbox.org/tasks/v1',
              path: 'task',
              operationId: 'op-user-task',
              data: {},
            },
            () => {},
          ),
        { code: 'UNATTENDED_WRITE_FORBIDDEN' },
      );
      await assert.rejects(
        () =>
          guarded.execute(
            {
              operation: 'commit',
              module: BRIAND_PRIVATE_PROTOCOL_URI,
              path: 'message',
              operationId: 'op-priv-msg',
              data: {},
            },
            () => {},
          ),
        { code: 'UNATTENDED_WRITE_FORBIDDEN' },
      );
      assert.ok(executedOps.some(op => op.startsWith('query:https://schemas.enbox.org/tasks/v1:task')));
      assert.ok(executedOps.some(op => op.startsWith(`commit:${BRIAND_PRIVATE_PROTOCOL_URI}:catalog`)));
      assert.equal(
        executedOps.some(op => op.includes(':message')),
        false,
      );

      // When an interactive browser later attaches via session.seal (even with the SAME grantGeneration=1
      // and same allowedProtocols), the runtime must refresh into the interactive delegate and clear
      // isUnattendedWake so interactive writes succeed.
      const browserKeys = await generateX25519RawKeyPair();
      const workerBinding: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: 'sess-wake-scope-1',
        quoteHash: 'cd'.repeat(32),
        challengeB: encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        pkB: browserKeys.publicKeyBase64Url,
        pkW: workerPkW,
        role: 'worker',
        peerRole: 'browser',
      };
      const browserBinding: ConfidentialChannelBinding = {
        ...workerBinding,
        role: 'browser',
        peerRole: 'worker',
      };
      const workerChannel = await createConfidentialChannel({
        binding: workerBinding,
        localPrivateKey: (runtime as unknown as { workerKeys: { privateKey: CryptoKey } }).workerKeys.privateKey,
        isInitiator: false,
      });
      const browserChannel = await createConfidentialChannel({
        binding: browserBinding,
        localPrivateKey: browserKeys.privateKey,
        isInitiator: true,
      });
      (runtime as unknown as { devices: Map<string, unknown> }).devices.set('dev-browser-1', {
        deviceId: 'dev-browser-1',
        channel: workerChannel,
        binding: workerBinding,
        verifiedOwner: false,
        zeroized: false,
        recvChain: Promise.resolve(),
        sendChain: Promise.resolve(),
        inFlightRpcs: new Map(),
      });
      const interactiveEnvelope = await sealWorkerCredentials(browserBinding, workerPkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: [BRIAND_PRIVATE_PROTOCOL_URI],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:browser-interactive' }, delegateGrants: [] },
        kUser: encodeBase64Url(kUser),
        keyId,
        peerTimeSeconds: NOW_SEC,
      });
      const sealFrame = await browserChannel.sealFrame('session.seal', {
        requestId: 'req-seal-upgrade',
        envelope: interactiveEnvelope,
      });
      await (
        runtime as unknown as { handleChannelFrame: (id: string, f: unknown) => Promise<void> }
      ).handleChannelFrame('dev-browser-1', sealFrame);
      assert.equal(
        refreshCalls,
        1,
        'attaching interactive browser must force refreshSession even on same grantGeneration',
      );
      await guarded.execute(
        {
          operation: 'commit',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'message',
          operationId: 'op-interactive-msg',
          data: {},
        },
        () => {},
      );
      assert.ok(executedOps.includes(`commit:${BRIAND_PRIVATE_PROTOCOL_URI}:message`));
    } finally {
      await runtime.initiateShutdown('explicit_stop');
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
