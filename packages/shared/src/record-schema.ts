import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export type ProtocolDefinition = ModuleDefinition;

export type JsonSchema = boolean | { [key: string]: any };
export interface InlineWorkerProposal {
  id: string;
  proposalId: string;
  runId: string;
  workerDid: string;
  slotIndex: number;
  title: string;
  summary: string;
  targetProtocol: string;
  targetPath: string;
  recordData: Record<string, unknown>;
  diffSummary: string;
  status: 'pending' | 'accepted' | 'rejected';
  workerSignature?: string;
  workerPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  createdAt: string;
}
export interface PendingRecordDraft {
  path: string;
  data: unknown;
  recordId?: string;
  parentContextId?: string;
  recipient?: string;
  protocolRole?: string;
  tags?: Record<string, unknown>;
  dataFormat?: string;
  idempotencyKey?: string;
}
export interface SubagentTraceStep {
  stepIndex: number;
  summary: string;
  content?: string;
  kind?: string;
  capabilityId?: string;
  exitCode?: number;
}
export interface SubagentSchedulePreview {
  scheduleId: string;
  name: string;
  cronExpr?: string;
  intervalMinutes?: number;
  nextRunAt?: string;
  objective?: string;
}
export interface SubagentRunTelemetry {
  runId?: string;
  status: 'completed' | 'scheduled' | 'running';
  durationMs?: number;
  turnsCount?: number;
  thinking?: SubagentTraceStep[];
  toolCalls?: SubagentTraceStep[];
  schedule?: SubagentSchedulePreview;
}
export interface ProtocolAction {
  id: string; type: 'protocol_install' | 'record_prepare' | 'worker_proposal'; protocolId: string;
  path?: string; data?: unknown; recordId?: string; parentContextId?: string;
  recipient?: string; protocolRole?: string; tags?: Record<string, unknown>; dataFormat?: string; title?: string;
  slotIndex?: number; workerName?: string; workerRole?: string; proposal?: InlineWorkerProposal;
  pendingRecord?: PendingRecordDraft;
  pendingRecords?: PendingRecordDraft[];
  moduleUri?: string;
  moduleLabel?: string;
  authorized?: boolean;
  grantWorker?: { slotIndex: number; workerName: string; allowWrite?: boolean };
  subagent?: SubagentRunTelemetry;
}
export interface ProtocolBundle {
  id: string; label: string; description: string; definition: ProtocolDefinition;
  schemas: Record<string, JsonSchema>; source: 'catalog' | 'imported';
  /** Common broker protocols store an envelope around the schema-driven fields. */
  storage?: 'broker-catalog-v1';
  /** Published list of generic capture destinations; specialized modules expose an empty list. */
  capturePaths?: readonly string[];
  workflow?: string;
  /** Application metadata; never inserted into authored DWN protocol rules. */
  capture?: import('./module-directory.js').ModuleCaptureHints;
}
export interface ProtocolPathDescriptor {
  path: string; type: string; schemaUri?: string; schema?: JsonSchema; dataFormats: string[];
  encrypted: boolean; immutable: boolean; parentPath?: string; role: boolean; roles: string[];
  tagsSchema?: JsonSchema; rules: Record<string, unknown>; supported: boolean; reason?: string;
}
export type ModuleAccess = 'read' | 'write' | 'delete';
export type ModuleAccessRequest = ModuleAccess | Readonly<Record<string, ModuleAccess>>;
export function requestedAccess(request: ModuleAccessRequest, module: string): ModuleAccess {
  return typeof request === 'string' ? request : request[module] ?? 'read';
}
export interface ProtocolSummary {
  workflow?: string;
  capturePaths?: readonly string[];
  id: string; label: string; description: string; protocol: string; source: 'catalog' | 'imported';
  authorized: boolean; writable?: boolean; installed: boolean | null; paths: string[];
  /** Newest record's timestamp, for modules this wallet can read that hold data. */
  lastWrite?: string;
}
export interface ProtocolDetail extends Omit<ProtocolSummary, 'paths'> {
  definition: ProtocolDefinition; schemas: Record<string, JsonSchema>; paths: ProtocolPathDescriptor[];
}
export interface ProtocolRecordInput {
  path: string; data: unknown; recordId?: string; parentContextId?: string; recipient?: string;
  tags?: Record<string, unknown>; protocolRole?: string; dataFormat?: string; idempotencyKey?: string;
}
export interface ProtocolRecord {
  id: string; path: string; data: unknown; createdAt: string; updatedAt: string; contextId?: string;
  parentContextId?: string; recipient?: string; tags?: Record<string, unknown>; protocolRole?: string;
  dataFormat: string; encrypted: boolean; immutable: boolean;
}
export interface FieldIssue { path: string; message: string }
export interface PreparedRecord {
  valid: boolean; issues: FieldIssue[]; protocolId: string; path: string; data: unknown;
  metadata: Omit<ProtocolRecordInput, 'data' | 'path' | 'idempotencyKey'>;
  immutable: boolean; encrypted: boolean;
}

export const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isRecord(value)) {
    return (
      '{' +
      Object.keys(value)
        .filter(key => value[key] !== undefined)
        .sort()
        .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}

/** Preserve the broker's schema field order before computing its envelope digest. */
export function orderBySchema(schema: JsonSchema | undefined, value: unknown): any {
  if (!schema || typeof schema !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => orderBySchema(schema.items, item));
  if (isRecord(value) && schema.properties) {
    return Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([key]) => Object.hasOwn(value, key))
        .map(([key, child]) => [key, orderBySchema(child as JsonSchema, value[key])]),
    );
  }
  return value;
}

/** Walk structural paths; directives are policy metadata, never record fields. */
/** A nested DWN collection is scoped to the context of its direct parent. */
export function validRecordParent(path: string, value: unknown): boolean {
  const depth = path.split('/').length - 1;
  if (depth === 0) return value === undefined;
  return typeof value === 'string' && value.length <= 600 && value.split('/').length === depth && /^[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)*$/.test(value);
}

export function protocolPaths(bundle: Pick<ProtocolBundle, 'definition' | 'schemas'>): ProtocolPathDescriptor[] {
  const result: ProtocolPathDescriptor[] = [];
  const walk = (node: Record<string, any>, prefix = '') => {
    for (const [name, value] of Object.entries(node)) {
      if (name.startsWith('$') || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      const type = bundle.definition.types[name];
      const rules = Object.fromEntries(Object.entries(value).filter(([key]) => key.startsWith('$')));
      const dataFormats = type?.dataFormats ?? ['application/json'];
      const encryptedRole = value.$role === true && Object.values(bundle.definition.types).some(type => type.encryptionRequired === true);
      const supported = !value.$ref && !encryptedRole && dataFormats.some(format => format === 'application/json' || format === 'text/plain');
      const tags = value.$tags;
      const properties = tags && Object.fromEntries(Object.entries(tags).filter(([key]) => !key.startsWith('$')));
      const tagsSchema: JsonSchema | undefined = tags ? { type: 'object', properties,
        required: tags.$requiredTags ?? [], additionalProperties: tags.$allowUndefinedTags === true } : undefined;
      result.push({ path, type: name, schemaUri: type?.schema, schema: type?.schema ? bundle.schemas[type.schema] : undefined,
        dataFormats, encrypted: type?.encryptionRequired === true, immutable: value.$immutable === true,
        ...(prefix ? { parentPath: prefix } : {}), role: value.$role === true,
        roles: (value.$actions ?? []).flatMap((action: any) => typeof action.role === 'string' ? [action.role] : []),
        tagsSchema, rules, supported,
        ...(!supported ? { reason: value.$ref ? 'Cross-protocol attachment paths require a specialized application.' : encryptedRole ? 'Encrypted sharing roles require a dedicated membership and key-delivery workflow.' : 'This editor supports JSON and plain-text records; binary formats require a file application.' } : {}),
      });
      walk(value, path);
    }
  };
  walk(bundle.definition.structure);
  return result;
}
