import { BRIAND_REF_COMMENT_RE, resolveSchemaNode } from '@briand/microapp-runtime/record-normalize';
import { isRecord } from '@briand/shared/record-schema';

export interface FixtureLinkRef {
  field: string;
  targetType: string;
  targetField: string;
  array: boolean;
}

export interface FixtureLinkContext {
  moduleUri: string;
  currentPath: string;
  refs: ReadonlyMap<string, FixtureLinkRef>;
  generatedValues: ReadonlyMap<string, unknown[]>;
}

export interface RecordRefSchemaInfo {
  isArray: boolean;
  targetModuleConst?: string;
  allowModuleUri: boolean;
  allowModulePath: boolean;
  allowContextId: boolean;
}

export const RECORD_REF_FIELD_TO_MODULE_IDS: Readonly<Record<string, readonly string[]>> = {
  goal: ['goals'],
  place: ['places'],
  contact: ['contacts'],
  recipient: ['contacts'],
  clinician: ['contacts'],
  clinicians: ['contacts'],
  vet: ['contacts'],
  landlordContact: ['contacts'],
  emergencyContacts: ['contacts'],
  prescriber: ['contacts'],
  traveller: ['contacts'],
  people: ['contacts'],
  trip: ['trips'],
  reservation: ['reservations'],
  project: ['personal-projects'],
  task: ['tasks'],
  tasks: ['tasks'],
  account: ['financial-accounts', 'online-accounts'],
  accounts: ['financial-accounts', 'online-accounts'],
  accountReferences: ['financial-accounts'],
  receipt: ['receipts', 'files'],
  transaction: ['transactions'],
  purchase: ['purchases'],
  bill: ['bills'],
  recipe: ['recipes'],
  pantryItem: ['pantry'],
  belonging: ['belongings'],
  event: ['events'],
  nextEvent: ['events'],
  residence: ['housing'],
  moodCheckIn: ['mood'],
  journal: ['journal'],
  workout: ['workouts'],
  device: ['devices'],
  subscription: ['subscriptions'],
  insurance: ['insurance'],
  credential: ['credentials'],
  credentials: ['credentials'],
  identityDocument: ['identity-documents'],
  watchlistEntry: ['stock-watchlists'],
  wishlistItem: ['shopping-wishlists'],
  relatedMedication: ['medications'],
  note: ['notebook', 'journal'],
  conversation: ['conversations'],
  files: ['files'],
  photos: ['files'],
  photo: ['files'],
  documents: ['files', 'documents'],
  document: ['files', 'documents'],
  manuals: ['files'],
  images: ['files'],
  attachments: ['files'],
  media: ['files'],
  evidence: ['files'],
  sources: ['files'],
  sourceFile: ['files'],
  geometryFile: ['files'],
  agreement: ['files'],
  snapshot: ['files'],
  prescription: ['files'],
  resources: ['bookmarks', 'media-library', 'notebook', 'files'],
  resource: ['bookmarks', 'media-library', 'notebook', 'files'],
  research: ['bookmarks', 'media-library', 'notebook', 'files'],
};

export const INTRA_MODULE_REF_ALIASES: Readonly<Record<string, readonly string[]>> = {
  parentTask: ['task'],
  lastReadMessage: ['message'],
  replyTo: ['message'],
  relatedTransaction: ['transaction'],
  currentContent: ['file/content', 'content'],
  extraction: ['document/extraction', 'extraction'],
  regimen: ['medication/regimen', 'regimen'],
  items: ['purchase/item', 'item'],
};

export function inspectRecordRefSchema(
  node: any,
  rootSchema?: any,
  schemas?: Record<string, any>,
): RecordRefSchemaInfo | undefined {
  const resolved = resolveSchemaNode(node, rootSchema, schemas);
  if (!isRecord(resolved)) return undefined;
  if (resolved.type === 'array' && isRecord(resolved.items)) {
    const inner = inspectRecordRefSchema(resolved.items, rootSchema, schemas);
    return inner ? { ...inner, isArray: true } : undefined;
  }
  if (!isRecord(resolved.properties)) return undefined;
  const props = resolved.properties as Record<string, any>;
  const req = Array.isArray(resolved.required) ? resolved.required : [];
  if (!isRecord(props.recordId) || !req.includes('recordId')) return undefined;
  const hasModuleUri = isRecord(props.moduleUri);
  const hasModulePath = isRecord(props.modulePath);
  if (!hasModuleUri && !hasModulePath) return undefined;
  const moduleUriProp = hasModuleUri ? resolveSchemaNode(props.moduleUri, rootSchema, schemas) : undefined;
  const targetModuleConst = typeof moduleUriProp?.const === 'string' ? moduleUriProp.const : undefined;
  return {
    isArray: false,
    ...(targetModuleConst ? { targetModuleConst } : {}),
    allowModuleUri: hasModuleUri,
    allowModulePath: hasModulePath,
    allowContextId: isRecord(props.contextId),
  };
}

export function extractSchemaRefs(schema: any): Map<string, FixtureLinkRef> {
  const refs = new Map<string, FixtureLinkRef>();
  if (!isRecord(schema) || !isRecord(schema.properties)) return refs;
  for (const [field, prop] of Object.entries(schema.properties)) {
    if (!isRecord(prop) || typeof prop.$comment !== 'string') continue;
    const match = BRIAND_REF_COMMENT_RE.exec(prop.$comment.trim());
    if (!match) continue;
    refs.set(field, {
      field,
      targetType: match[1]!,
      targetField: match[2]!,
      array: prop.type === 'array',
    });
  }
  return refs;
}
