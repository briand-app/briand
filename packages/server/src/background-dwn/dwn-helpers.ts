import { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import {
  ENCRYPTION_CONTROL_AUDIENCE_PATH,
  authoredModuleDefinitionsEqual,
  getRoleAudienceContextId,
  resolveModuleGraph,
  type RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { canonicalJson, isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import { BackgroundDwnError, digest, remoteError, type OutboxContext, type RecordVersionInfo } from './types.js';

export async function decodeRecordEnvelope(
  record: {
    id: string;
    dataCid?: string;
    dateCreated: string;
    timestamp: string;
    contextId?: string;
    parentId?: string;
    data: { json: () => Promise<unknown> };
  },
  module: string,
  path: string,
): Promise<BackgroundDataRecord> {
  const data = await record.data.json();
  if (!isRecord(data)) {
    throw new BackgroundDwnError('The stored record is not an object.', 'INVALID_RECORD_DATA', 422);
  }
  const derivedParent =
    record.contextId && record.parentId ? record.contextId.split('/').slice(0, -1).join('/') : undefined;
  return {
    id: record.id,
    module,
    path,
    data,
    dataCid: record.dataCid!,
    createdAt: record.dateCreated,
    updatedAt: record.timestamp,
    ...(record.contextId
      ? { contextId: record.contextId, ...(derivedParent ? { parentContextId: derivedParent } : {}) }
      : {}),
  };
}

function preSendRemoteError(status: number): BackgroundDwnError {
  const err = remoteError(status);
  return status === 401 || status === 403 ? Object.assign(err, { unsent: true }) : err;
}

export async function readVersion(
  enbox: Enbox,
  recordId: string,
  module: string,
  modulePath: string,
  options: { unsent?: boolean } = {},
): Promise<RecordVersionInfo | undefined> {
  const result = await enbox.dwn.records.read({ from: enbox.connectedDid, filter: { recordId, module, modulePath } });
  if (result.status.code === 404) return undefined;
  if (result.status.code !== 200 || !result.record) {
    const code = result.status.code === 200 ? 503 : result.status.code;
    throw options.unsent === false ? remoteError(code) : preSendRemoteError(code);
  }
  const message = result.record.rawMessage;
  if (message.descriptor.method !== 'Write') return undefined;
  return { cid: result.record.dataCid!, descriptor: message.descriptor, contextId: result.record.contextId };
}

export async function currentWriteGrant(
  enbox: Enbox,
  module: string,
  modulePath: string,
  messageType: DwnInterface.RecordsWrite | DwnInterface.RecordsDelete,
) {
  // Both refusals here come before the write is built or sent, so it can safely be made on another session.
  const { grant, message } = await enbox.agent.permissions
    .getPermissionForRequest({
      connectedDid: enbox.connectedDid,
      delegateDid: enbox.delegateDid!,
      module,
      modulePath,
      delegate: true,
      messageType,
    })
    .catch(error => {
      if (error instanceof Error && error.name === 'PermissionGrantNotFoundError') {
        throw Object.assign(remoteError(403), { unsent: true });
      }
      throw error;
    });
  // DWN admission validates a signed message at its historical timestamp.
  // Background execution additionally requires authority NOW, even when a
  // pre-revocation signed message remains valid for historical replication.
  if (
    !(Date.parse(grant.dateGranted) <= Date.now() && Date.now() < Date.parse(grant.dateExpires)) ||
    (await enbox.agent.permissions.isGrantRevoked({
      author: enbox.delegateDid!,
      target: enbox.connectedDid,
      grantRecordId: grant.id,
      remote: true,
    }))
  ) {
    throw Object.assign(remoteError(403), { unsent: true });
  }
  return message;
}

/** Admit the SDK-created, signed role-audience controls at the owner's DWN
 * before a dependent ciphertext becomes a replayable outbox item. The seals
 * travel unchanged; only already authorized module/role/context tuples are queried. */
export async function publishAudienceControls(
  ctx: OutboxContext,
  enbox: Enbox,
  bundle: ProtocolBundle,
  write: RecordsWriteMessage,
  allowed: readonly string[],
  assertActive: () => void,
): Promise<void> {
  const entries = write.encryption?.keyEncryption.filter(key => key.derivationScheme === 'roleAudience') ?? [];
  if (!entries.length) return;
  const definitions = new Map([[bundle.definition.module, bundle.definition]]);
  const load = async (definition: ProtocolBundle['definition']) => {
    for (const uri of Object.values(definition.uses ?? {})) {
      if (definitions.has(uri)) continue;
      const dependency = await ctx.resolveBundle(uri, enbox);
      if (!dependency) {
        throw new BackgroundDwnError(
          'A sharing role provider is missing from the directory.',
          'BACKGROUND_MODULE_MISSING',
          409,
        );
      }
      definitions.set(uri, dependency.definition);
      await load(dependency.definition);
    }
  };
  await load(bundle.definition);
  const graph = resolveModuleGraph(bundle.definition, uri => definitions.get(uri), { requireKeyAgreement: false });
  const node = graph.nodesByDeclaredPath.get(write.descriptor.modulePath!);
  for (const key of entries) {
    const role = node?.actions.find(
      action =>
        action.rule.can.includes('read') &&
        action.resolvedRole?.owningModuleUri === key.module &&
        action.resolvedRole.owningModulePath === key.rolePath,
    )?.resolvedRole;
    const contextId = role && getRoleAudienceContextId(role, write.contextId);
    if (contextId === undefined || !allowed.includes(key.module)) {
      throw new BackgroundDwnError(
        'Grant the role provider access required for encrypted capture.',
        'BACKGROUND_PERMISSION_REQUIRED',
        403,
      );
    }
    const filter = {
      module: key.module,
      modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH,
      tags: { module: key.module, rolePath: key.rolePath, contextId, keyId: key.keyId },
    };
    const remote = () => enbox.dwn.records.query({ from: enbox.connectedDid, filter });
    const existing = await remote();
    if (existing.status.code !== 200) throw preSendRemoteError(existing.status.code);
    if (existing.records.length) continue;
    const local = await enbox.dwn.records.query({ filter });
    if (local.status.code !== 200) throw preSendRemoteError(local.status.code);
    const control = local.records[0];
    if (!control || control.rawMessage.descriptor.method !== 'Write') {
      throw new BackgroundDwnError(
        'The required audience seal is unavailable. Reopen the sharing context with its owner.',
        'AUDIENCE_PROVISIONING_REQUIRED',
        409,
      );
    }
    await currentWriteGrant(enbox, key.module, ENCRYPTION_CONTROL_AUDIENCE_PATH, DwnInterface.RecordsWrite);
    assertActive();
    const sent = await enbox.agent.sendDwnRequest({
      author: enbox.connectedDid,
      target: enbox.connectedDid,
      messageType: DwnInterface.RecordsWrite,
      rawMessage: control.rawMessage as RecordsWriteMessage,
      dataStream: await control.data.blob(),
    });
    if (![202, 409].includes(sent.reply.status.code)) throw preSendRemoteError(sent.reply.status.code);
    const verified = await remote();
    if (
      verified.status.code !== 200 ||
      !verified.records.some(row => row.id === control.id && row.dataCid === control.dataCid)
    ) {
      throw remoteError(503);
    }
  }
}

export async function importOwnerDefinitions(
  ctx: OutboxContext,
  enbox: Enbox,
  bundle: ProtocolBundle,
  visited: Set<string>,
): Promise<void> {
  const module = bundle.definition.module;
  if (visited.has(module)) return;
  if (visited.size >= 32) {
    throw new BackgroundDwnError('The module has too many dependencies.', 'BACKGROUND_MODULE_DEPENDENCIES', 422);
  }
  visited.add(module);
  const cacheKey = `${module}:${digest(canonicalJson(bundle.definition))}`;
  let importedForSession = ctx.importedDefinitions.get(enbox);
  if (importedForSession?.has(cacheKey)) return;
  const remote = await enbox.dwn.modules.query({ from: enbox.connectedDid, filter: { module } });
  if (remote.status.code !== 200) throw preSendRemoteError(remote.status.code);
  const configured = remote.modules.find(item => item.definition.module === module);
  if (!configured || !authoredModuleDefinitionsEqual(bundle.definition, configured.definition)) {
    throw new BackgroundDwnError(
      'The installed module differs from this directory version. Renew access after reviewing the definition.',
      'BACKGROUND_MODULE_OUTDATED',
      403,
    );
  }
  for (const uri of Object.values(bundle.definition.uses ?? {})) {
    const dependency = await ctx.resolveBundle(uri, enbox);
    if (!dependency) {
      throw new BackgroundDwnError(
        'A module dependency is missing from the directory.',
        'BACKGROUND_MODULE_MISSING',
        409,
      );
    }
    await importOwnerDefinitions(ctx, enbox, dependency, visited);
  }
  // Copy the already owner-signed configuration into the disposable local
  // crypto workspace. This neither authors nor installs a remote module.
  const imported = await enbox.dwn.importModuleConfiguration(configured.toJSON());
  if (imported.status.code >= 300 && imported.status.code !== 409) throw preSendRemoteError(imported.status.code);
  if (!importedForSession) {
    importedForSession = new Set<string>();
    ctx.importedDefinitions.set(enbox, importedForSession);
  }
  importedForSession.add(cacheKey);
}
