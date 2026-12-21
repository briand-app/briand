import { isRecord } from '@briand/shared/record-schema';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { plural, recordFacts, recordTitle, typeLabel } from '@briand/shared/record-display';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../protocols.js';

/**
 * How MCP results read to the model and to an inline card. Clients show the text
 * content first, so it states what happened and the one next step; the structured
 * content keeps the identifiers a follow-up call needs.
 */

export interface RequestItem {
  collection: string;
  title: string;
  facts: string[];
}

function cleanSiteBase(site: string): string {
  return site.replace(/\/+$/, '');
}

/** Canonical signed-in citation link for a confirmed or pending-review memory (opaque ID only). */
export function memoryCitationUrl(site: string, memoryId: string, pending = false): string {
  const param = pending ? 'review' : 'memory';
  return `${cleanSiteBase(site)}/?view=memory&${param}=${encodeURIComponent(memoryId)}`;
}

/** Canonical signed-in citation link for an authorized record (opaque IDs only). */
export function recordCitationUrl(
  site: string,
  moduleUri: string,
  recordId: string,
  options?: { path?: string; parentContextId?: string },
): string {
  const params = new URLSearchParams({ view: 'data', module: moduleUri, record: recordId });
  if (options?.path && options.path !== '*') params.set('path', options.path);
  if (options?.parentContextId) params.set('parent', options.parentContextId);
  return `${cleanSiteBase(site)}/?${params.toString()}`;
}

/**
 * Canonical signed-in citation link for a conversation header or a verified visible native message.
 * Only pass `messageId` after verifying the message is a visible native record in this conversation.
 */
export function conversationCitationUrl(site: string, conversationId: string, messageId?: string): string {
  const params = new URLSearchParams({ conversation: conversationId });
  if (messageId) params.set('message', messageId);
  return `${cleanSiteBase(site)}/?${params.toString()}`;
}

/** Canonical signed-in link for a pending/active job or review in the Activity inbox. */
export function jobActivityUrl(site: string, jobId: string): string {
  return `${cleanSiteBase(site)}/?view=activity&job=${encodeURIComponent(jobId)}`;
}

/** Canonical signed-in link for an exact owner undo receipt (opaque operationId only). */
export function receiptActivityUrl(site: string, operationId: string): string {
  return `${cleanSiteBase(site)}/?view=activity&receipt=${encodeURIComponent(operationId)}`;
}

/** Neutral, data-free label for a saved record receipt ("Task in Tasks"), never echoing personal values. */
export function neutralReceiptLabel(moduleUri: string, path?: string): string {
  const collection = labelFor(moduleUri);
  const item = path ? typeLabel(path) : 'Record';
  return `${item} in ${collection}`;
}

const bundleFor = (module: string) => ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === module);
const labelFor = (module: string) => bundleFor(module)?.label ?? 'a collection';

/** The records a save request holds, as a person would read them ("Rent · $3,350.00 · Monthly"). */
export function requestItems(candidates: unknown): RequestItem[] {
  if (!Array.isArray(candidates)) return [];
  return candidates
    .filter(isRecord)
    .slice(0, 20)
    .map(candidate => {
      const module = String(candidate.module ?? ''),
        path = String(candidate.path ?? '');
      const schema =
        bundleFor(module) &&
        Object.values(bundleFor(module)!.schemas).find(
          schema =>
            isRecord(schema) && typeof schema.$id === 'string' && schema.$id.endsWith('/' + path.split('/').at(-1)),
        );
      return {
        collection: labelFor(module),
        title: recordTitle(candidate.data) ?? typeLabel(path),
        facts: recordFacts(candidate.data, schema as never, { summary: true, limit: 4 }).map(fact => fact.value),
      };
    });
}

/** "Save 2 bills and a budget" / "Update a task in Tasks". */
export function requestHeadline(candidates: unknown): string | undefined {
  if (!Array.isArray(candidates) || !candidates.length) return undefined;
  const rows = candidates.filter(isRecord);
  if (!rows.length) return undefined;
  const modules = [...new Set(rows.map(row => String(row.module)))];
  const allUpdates = rows.every(row => row.operation === 'update');
  const hasUpdates = rows.some(row => row.operation === 'update');
  const verb = allUpdates ? 'Update' : hasUpdates ? 'Save and update' : 'Save';
  const prep = allUpdates ? ' in ' : ' to ';
  const kinds = [...new Set(rows.map(row => String(row.path)))].map(path => {
    const count = rows.filter(row => row.path === path).length,
      name = typeLabel(path).toLowerCase();
    return count === 1 ? `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name}` : `${count} ${plural(name)}`;
  });
  const list = kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}` : kinds[0];
  return `${verb} ${list}${modules.length === 1 ? prep + labelFor(modules[0]) : ''}`;
}

/** The sentence a model needs about a background job's state. */
export function statusSentence(job: {
  status: string;
  kind?: string;
  result?: unknown;
  error?: { message?: string };
}): string {
  const result = isRecord(job.result) ? job.result : {};
  switch (job.status) {
    case 'queued':
    case 'running':
      return 'Briand is working on this in the background.';
    case 'waiting_permission': {
      if (!isRecord(result.permissionRequest))
        return 'Waiting for the user to refresh Briand’s access to their Enbox wallet.';
      const request = result.permissionRequest;
      const names = Array.isArray(request.modules) ? request.modules.map(module => labelFor(String(module))) : [];
      return `Waiting for the user to let Briand use ${names.length ? names.join(' and ') : 'this collection'} in their Enbox wallet.`;
    }
    case 'waiting_review': {
      if (isRecord(result.moduleProposal)) {
        const title =
          typeof result.moduleProposal.title === 'string' && result.moduleProposal.title.trim()
            ? `“${result.moduleProposal.title.trim()}”`
            : 'a proposed private collection';
        return `Waiting for the user to review and approve ${title} in Briand.`;
      }
      if (Array.isArray(result.sharingApprovals)) {
        const sharing = Array.isArray(result.sharing) ? result.sharing.filter(isRecord) : [];
        const fields = [...new Set(sharing.map(item => String(item.field)))];
        const destinations = [
          ...new Set(
            sharing.map(item => {
              const host = String(item.host);
              const purpose = typeof item.purpose === 'string' && item.purpose.trim() ? item.purpose.trim() : '';
              return purpose ? `${host} (${purpose})` : host;
            }),
          ),
        ];
        return fields.length && destinations.length
          ? `Waiting for the user to decide in Briand whether this app may send ${fields.join(', ')} to ${destinations.join(' and ')}.`
          : 'Waiting for the user to decide in Briand whether this app may share information with an outside service.';
      }
      if (typeof result.question === 'string') return `The app builder asks: “${result.question}”`;
      const count = Array.isArray(result.reviewIds) ? result.reviewIds.length : 1;
      return count > 1
        ? `Waiting for the user to review ${count} records in Briand.`
        : 'Waiting for the user to review this in Briand.';
    }
    case 'succeeded': {
      if (job.kind === 'capture.records' && Array.isArray(result.records)) {
        const saved = result.records.filter(row => isRecord(row) && row.status === 'saved').length;
        const kept = result.records.filter(row => isRecord(row) && row.status === 'duplicate').length;
        const skipped = result.records.length - saved - kept;
        return (
          [
            saved && `Saved ${saved} ${saved === 1 ? 'record' : 'records'}.`,
            kept && `${kept} already existed.`,
            skipped && `${skipped} not saved (dismissed or saving is off).`,
          ]
            .filter(Boolean)
            .join(' ') || 'Nothing needed saving.'
        );
      }
      return 'Done.';
    }
    case 'waiting_configuration':
      return `Paused until Briand’s operator finishes setting up a service${job.error?.message ? `: ${job.error.message}` : '.'}`;
    case 'cancelled':
      return 'The user declined or cancelled this request.';
    case 'failed':
      return `It failed: ${job.error?.message ?? 'unknown error'}`;
    default:
      return `Status: ${job.status}.`;
  }
}

/**
 * Text content for a tool result:
 * - For UI/job tools (`uiCard: true` or responses carrying a `jobId`), emits a concise plain
 *   summary, actionable URLs/IDs, and any fetched records — NEVER duplicating the entire JSON
 *   envelope that already travels in `structuredContent`.
 * - For pure data tools (`memory_recall`, `protocol_list`, `record_search`, `session_search`,
 *   `app_list`), emits compact JSON once.
 */
export function resultText(output: Record<string, unknown>, options?: { uiCard?: boolean }): string {
  if (output.status === 'batch-staged' && Array.isArray(output.results)) {
    const summaryLines = [
      typeof output.message === 'string'
        ? output.message
        : `Staged ${output.results.length} memories for review in Briand.`,
    ];
    for (const [idx, item] of output.results.entries()) {
      if (!isRecord(item)) continue;
      const state =
        typeof item.memoryState === 'string'
          ? item.memoryState
          : typeof item.status === 'string'
            ? item.status
            : 'staged';
      const idPart =
        typeof item.jobId === 'string'
          ? `jobId: ${item.jobId}`
          : isRecord(item.memory) && typeof item.memory.id === 'string'
            ? `memoryId: ${item.memory.id}`
            : `item ${idx + 1}`;
      const urlPart =
        typeof item.citationUrl === 'string'
          ? ` (${item.citationUrl})`
          : typeof item.reviewUrl === 'string'
            ? ` (review: ${item.reviewUrl})`
            : '';
      summaryLines.push(`- ${idPart} · ${state}${urlPart}`);
    }
    return summaryLines.join('\n');
  }
  const lines: string[] = [];
  if (typeof output.headline === 'string')
    lines.push(
      output.headline +
        (Array.isArray(output.items) && output.items.length
          ? ': ' + (output.items as RequestItem[]).map(item => [item.title, ...item.facts].join(', ')).join('; ')
          : '') +
        '.',
    );
  if (typeof output.message === 'string') lines.push(output.message);
  if (typeof output.memoryState === 'string') {
    const stateLabel =
      output.memoryState === 'confirmed'
        ? `Confirmed memory${typeof output.citationUrl === 'string' ? `: ${output.citationUrl}` : ''}`
        : output.memoryState === 'saved_for_review'
          ? `Saved for owner review${typeof output.reviewUrl === 'string' ? `: ${output.reviewUrl}` : ''}`
          : output.memoryState === 'dismissed'
            ? 'Dismissed in Briand.'
            : `Queued for review${typeof output.reviewUrl === 'string' ? `: ${output.reviewUrl}` : ''}`;
    lines.push(stateLabel);
  }
  const ownerOnlyDecision = isRecord(output.moduleProposal) || Array.isArray(output.sharingApprovals);
  if (!ownerOnlyDecision && typeof output.question === 'string' && typeof output.jobId === 'string') {
    lines.push(
      `Ask the user this, then call job_respond with jobId "${output.jobId}", action "answer", and their answer.${typeof output.approvalUrl === 'string' ? ` They can also answer in Briand: ${output.approvalUrl}` : ''}`,
    );
  } else if (typeof output.approvalUrl === 'string') {
    lines.push(`Give the user this link to approve in Briand: ${output.approvalUrl}`);
    if (typeof output.jobId === 'string')
      lines.push(`Then call job_status with jobId "${output.jobId}" and waitSeconds 30 to get the result.`);
  } else if (typeof output.jobId === 'string' && ['queued', 'running'].includes(String(output.status))) {
    lines.push(`Call job_status with jobId "${output.jobId}" and waitSeconds 30 for the result.`);
  }
  if (typeof output.publishedUrl === 'string') lines.push(`Published URL: ${output.publishedUrl}`);
  else if (typeof output.previewUrl === 'string') lines.push(`Preview URL: ${output.previewUrl}`);
  if (Array.isArray(output.records) && output.records.length && typeof output.jobId === 'string') {
    // Include compact record results for text-only hosts (e.g. records.read or capture.records completion)
    // without echoing the whole job metadata envelope.
    lines.push(
      JSON.stringify({
        records: output.records,
        ...(typeof output.totalRecordsAtPath === 'number' ? { totalRecordsAtPath: output.totalRecordsAtPath } : {}),
        ...(typeof output.hasMore === 'boolean' ? { hasMore: output.hasMore } : {}),
        ...(typeof output.nextCursor === 'string' ? { nextCursor: output.nextCursor } : {}),
      }),
    );
  } else if (isRecord(output.record) && typeof output.jobId === 'string') {
    lines.push(JSON.stringify({ record: output.record }));
  }
  if (lines.length) {
    if (options?.uiCard || typeof output.jobId === 'string') {
      if (typeof output.jobId === 'string' && !lines.some(line => line.includes(String(output.jobId)))) {
        lines.push(`jobId: ${output.jobId} (status: ${String(output.status ?? 'unknown')})`);
      }
      return lines.join('\n');
    }
    if (output.status === 'access_needed') {
      const nextStep =
        typeof output.nextStep === 'string' ? output.nextStep : 'Collection access is required before reading records.';
      return `${nextStep}\n${JSON.stringify({
        status: output.status,
        protocol: output.protocol,
        access: output.access,
        ...(typeof output.nextTool === 'string' ? { nextTool: output.nextTool } : {}),
        ...(typeof output.activityUrl === 'string' ? { activityUrl: output.activityUrl } : {}),
      })}`;
    }
    // Non-job tools that carry a short status message (e.g. conversation_sync): return concise text + key IDs.
    const meta: Record<string, unknown> = {};
    for (const key of ['status', 'sessionId', 'externalId', 'draftId', 'approvalUrl', 'stagedCount']) {
      if (output[key] !== undefined) meta[key] = output[key];
    }
    return Object.keys(meta).length ? `${lines.join('\n')}\n${JSON.stringify(meta)}` : lines.join('\n');
  }
  if (output.status === 'access_needed' && typeof output.nextStep === 'string') {
    return `${output.nextStep}\n${JSON.stringify({
      status: output.status,
      protocol: output.protocol,
      access: output.access,
      ...(typeof output.nextTool === 'string' ? { nextTool: output.nextTool } : {}),
      ...(typeof output.activityUrl === 'string' ? { activityUrl: output.activityUrl } : {}),
    })}`;
  }
  return JSON.stringify(output);
}

/** Schema errors as instructions a model can act on: "state must be one of due, paid; remove unknown field note". */
export function schemaProblems(
  errors: ReadonlyArray<{ instancePath: string; keyword: string; params: Record<string, any>; message?: string }>,
): string {
  const where = (path: string) => path.replace(/^\//, '').replaceAll('/', '.') || 'the record';
  const said = errors.slice(0, 8).map(error => {
    if (error.keyword === 'required')
      return `${error.instancePath ? where(error.instancePath) + '.' : ''}${error.params.missingProperty} is required`;
    if (error.keyword === 'additionalProperties')
      return `remove unknown field ${error.instancePath ? where(error.instancePath) + '.' : ''}${error.params.additionalProperty}`;
    if (error.keyword === 'enum')
      return `${where(error.instancePath)} must be one of ${(error.params.allowedValues ?? []).join(', ')}`;
    if (error.keyword === 'format')
      return `${where(error.instancePath)} must be a ${error.params.format} (for example ${error.params.format === 'date' ? '2026-12-01' : '2026-12-01T09:00:00Z'})`;
    return `${where(error.instancePath)} ${error.message ?? 'is invalid'}`;
  });
  return [...new Set(said)].join('; ') + '.';
}

/**
 * A record type's fields as compact JSON shapes ("amount": {"amount": "decimal string",
 * "currency": "3-letter code"}). Provenance and links to other records are left out;
 * Enbox fills them in.
 */
export function recordShape(schema: JsonSchema): { required: string[]; fields: Record<string, string> } {
  const root = schema;
  const resolved = resolveSchema(schema, root);
  const object = typeof resolved === 'object' ? resolved : {};
  const fields: Record<string, string> = {};
  for (const [name, field] of Object.entries(object.properties ?? {})) {
    if (['source', 'alerts'].includes(name)) continue;
    const shape = fieldSignature(field, root, 0);
    if (shape) fields[name] = shape;
  }
  return { required: object.required ?? [], fields };
}

function fieldSignature(schema: JsonSchema, root: JsonSchema, depth: number): string | undefined {
  const s = resolveSchema(schema, root);
  if (typeof s !== 'object') return undefined;
  const props = s.properties ?? {};
  if ('recordId' in props) return undefined;
  if ('amount' in props && 'currency' in props)
    return '{"amount": "decimal string, e.g. 12.50", "currency": "3-letter code, e.g. USD"}';
  if (s.enum) return 'one of: ' + s.enum.map(value => JSON.stringify(value)).join(' | ');
  if ('const' in s) return 'always ' + JSON.stringify(s.const);
  const type = Array.isArray(s.type) ? s.type.find(item => item !== 'null') : s.type;
  const note = typeof s.description === 'string' && s.description.length < 160 ? ` (${s.description})` : '';
  if (type === 'array' || s.items) {
    const item = s.items ? fieldSignature(s.items, root, depth + 1) : 'any';
    return item ? `list of ${item}${note}` : undefined;
  }
  if (type === 'object' || s.properties) {
    if (depth > 1) return 'object';
    const required = new Set(s.required ?? []);
    const inner = Object.entries(props).flatMap(([name, child]) => {
      const sig = fieldSignature(child, root, depth + 1);
      return sig ? [`"${name}"${required.has(name) ? '' : '?'}: ${sig}`] : [];
    });
    return `{${inner.join(', ')}}${note}`;
  }
  if (type === 'boolean') return 'true or false' + note;
  if (type === 'integer' || type === 'number') {
    const range = s.minimum !== undefined || s.maximum !== undefined ? ` ${s.minimum ?? ''}–${s.maximum ?? ''}` : '';
    return (type === 'integer' ? 'whole number' : 'number') + range + note;
  }
  if (s.format === 'date') return 'date YYYY-MM-DD' + note;
  if (s.format === 'date-time') return 'date-time with timezone, e.g. 2026-12-01T09:00:00Z' + note;
  if (s.format === 'uri' || s.format === 'url') return 'URL' + note;
  if (s.format === 'email') return 'email address' + note;
  return 'text' + (typeof s.pattern === 'string' && s.pattern.length < 40 ? ` matching ${s.pattern}` : '') + note;
}
