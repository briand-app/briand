import { hydrateNotebookText, NOTEBOOK_PROTOCOL_URI, type NotebookDeltaRecord } from '@briand/shared/notebook-crdt';
import type { Enbox } from '@enbox/api';
import { BrowserProtocolError } from '../browser-protocols';

// A browser-only read grant need not be transferred to the workspace to view a page.
export async function readLocalNotebook(enbox: Enbox, page: string, signal: AbortSignal, localOnly = false) {
  const deltas: NotebookDeltaRecord[] = [];
  const seen = new Set<string>();
  let cursor;
  do {
    signal.throwIfAborted();
    const result = await enbox.dwn.records.query({
      ...(localOnly ? {} : { from: enbox.connectedDid }),
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: page },
      pagination: { limit: 100, cursor },
    });
    if (result.status.code !== 200) throw new BrowserProtocolError('Unable to load this page.', result.status.code);
    if (!result.records.length) break;
    for (const record of result.records) {
      const descriptor = record.rawMessage.descriptor as { squash?: boolean; messageTimestamp?: string };
      deltas.push({
        recordId: record.id,
        bytes: new Uint8Array(await (await record.data.blob()).arrayBuffer()),
        snapshot: descriptor.squash === true,
        messageTimestamp: descriptor.messageTimestamp,
      });
    }
    cursor = result.cursor;
    if (cursor) {
      const key = JSON.stringify(cursor);
      if (seen.has(key) || seen.size >= 199) throw new Error('Could not load the complete notebook page.');
      seen.add(key);
    }
  } while (cursor);
  signal.throwIfAborted();
  return { text: hydrateNotebookText(deltas) };
}
