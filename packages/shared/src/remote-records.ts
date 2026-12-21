import { DwnResponseError, type Enbox, type Record as DwnRecord } from '@enbox/api';

/** Record.update({from: connectedDid}) currently chooses local dispatch in the
 * SDK. The public raw write API honors an explicitly remote own-tenant target.
 * Preserve immutable coordinates and let the agent apply current encryption. */
export async function updateRemoteRecord(
  enbox: Enbox,
  record: DwnRecord,
  data: Blob,
  options: {
    tags?: Record<string, any>;
    protocolRole?: string;
    published?: boolean;
  } = {},
): Promise<DwnRecord> {
  const message = record.rawMessage;
  if (message.descriptor.method !== 'Write') throw new Error('A deleted record cannot be updated.');
  const descriptor = message.descriptor;
  if (!descriptor.module || !descriptor.modulePath) throw new Error('The record is not bound to a protocol.');
  const parentContextId = descriptor.parentId ? record.contextId?.split('/').slice(0, -1).join('/') : undefined;
  const tags = options.tags ?? descriptor.tags;
  const published = options.published ?? descriptor.published;
  const result = await enbox.dwn.records.write({
    from: enbox.connectedDid,
    recordId: record.id,
    data,
    module: descriptor.module,
    modulePath: descriptor.modulePath,
    schema: descriptor.schema,
    dataFormat: descriptor.dataFormat,
    dateCreated: descriptor.dateCreated,
    recipient: descriptor.recipient,
    parentContextId,
    published,
    datePublished: published ? descriptor.datePublished : undefined,
    tags: tags && Object.keys(tags).length ? tags : undefined,
    moduleRole: options.protocolRole ?? record.moduleRole,
  });
  if (result.status.code < 200 || result.status.code >= 300)
    throw new DwnResponseError('Remote record update', result.status);
  if (!result.record) throw new Error('The DWN accepted the update without returning a record.');
  return result.record;
}
