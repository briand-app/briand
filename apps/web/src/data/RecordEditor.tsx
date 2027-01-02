import { useId } from 'react';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import {
  fieldShape,
  formatAddressParts,
  formatFieldPath,
  getAtPath,
  humanize,
  isTechnicalField,
  resolvePathSchema,
  setAtPath,
} from '@briand/shared/record-display';
import { localOffsetIso } from '@briand/shared/record-temporal';
import './records.css';

function toDateTimeLocalValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value.trim()) && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value.trim())) {
    return value.trim().slice(0, 16);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const objectSchema = (schema: JsonSchema, root: JsonSchema) => {
  const resolved = resolveSchema(schema, root);
  return typeof resolved === 'object' ? resolved : {};
};
// Kinds a person can sensibly type into; anything else stays as captured.
const SIMPLE = new Set([
  'Amount and currency',
  'Repeat schedule',
  'Choice',
  'Date',
  'Date and time',
  'Text',
  'Long text',
  'Web address',
  'Email address',
  'Number',
  'Whole number',
  'Yes or no',
]);

function Field({
  name,
  schema,
  root,
  required,
  uncertain,
  value,
  onChange,
}: {
  name: string;
  schema: JsonSchema;
  root: JsonSchema;
  required: boolean;
  uncertain?: boolean;
  value: unknown;
  onChange(next: unknown): void;
}) {
  const id = useId();
  const shape = fieldShape(schema, root);
  const s = objectSchema(schema, root);
  const displayName = formatFieldPath(name);
  const label = (
    <label htmlFor={id}>
      {displayName}
      {required && <span aria-label="required"> *</span>}
      {uncertain && <span className="editor-verify-tag">Verify</span>}
    </label>
  );
  const fieldClass = uncertain ? ' is-uncertain' : '';
  const text = (next: string) => onChange(next === '' && !required ? undefined : next);
  if (shape.kind === 'Amount and currency') {
    const money = isFields(value) ? value : {};
    const set = (key: 'amount' | 'currency', next: string) => {
      const updated = { ...money, [key]: key === 'currency' ? next.toUpperCase() : next.trim() };
      onChange(!updated.amount && !updated.currency && !required ? undefined : updated);
    };
    return (
      <div className={`editor-field is-money${fieldClass}`}>
        {label}
        <div className="editor-money">
          <input
            id={id}
            inputMode="decimal"
            aria-label={`${displayName} amount`}
            value={String(money.amount ?? '')}
            required={required}
            pattern="(?:0|[1-9][0-9]*)(?:\.[0-9]+)?"
            onChange={event => set('amount', event.target.value)}
          />
          <input
            aria-label={`${displayName} currency`}
            value={String(money.currency ?? '')}
            maxLength={3}
            placeholder="USD"
            required={required || !!money.amount}
            onChange={event => set('currency', event.target.value)}
          />
        </div>
      </div>
    );
  }
  if (shape.kind === 'Repeat schedule') {
    const options = objectSchema(s.properties?.frequency ?? {}, root).enum ?? [];
    const current = isFields(value) ? String(value.frequency ?? '') : '';
    return (
      <div className={`editor-field${fieldClass}`}>
        {label}
        <select
          id={id}
          value={current}
          required={required}
          onChange={event =>
            onChange(
              event.target.value ? { ...(isFields(value) ? value : {}), frequency: event.target.value } : undefined,
            )
          }
        >
          {!required && <option value="">Doesn’t repeat</option>}
          {options.map(option => (
            <option key={String(option)} value={String(option)}>
              {humanize(String(option))}
            </option>
          ))}
        </select>
      </div>
    );
  }
  if (shape.kind === 'Choice') {
    return (
      <div className={`editor-field${fieldClass}`}>
        {label}
        <select
          id={id}
          value={value === undefined ? '' : String(value)}
          required={required}
          onChange={event => text(event.target.value)}
        >
          {!required || value === undefined ? <option value="">Choose…</option> : null}
          {(s.enum ?? []).map(option => (
            <option key={String(option)} value={String(option)}>
              {humanize(String(option))}
            </option>
          ))}
        </select>
      </div>
    );
  }
  if (shape.kind === 'Yes or no') {
    return (
      <label className={`editor-field is-check${fieldClass}`}>
        <input type="checkbox" checked={value === true} onChange={event => onChange(event.target.checked)} />
        {displayName}
        {uncertain && <span className="editor-verify-tag">Verify</span>}
      </label>
    );
  }
  if (shape.kind === 'Number' || shape.kind === 'Whole number') {
    return (
      <div className={`editor-field${fieldClass}`}>
        {label}
        <input
          id={id}
          type="number"
          step={shape.kind === 'Whole number' ? 1 : 'any'}
          value={typeof value === 'number' ? value : ''}
          required={required}
          onChange={event => onChange(event.target.value === '' ? undefined : Number(event.target.value))}
        />
      </div>
    );
  }
  if (shape.kind === 'Long text') {
    return (
      <div className={`editor-field is-wide${fieldClass}`}>
        {label}
        <textarea
          id={id}
          rows={3}
          value={typeof value === 'string' ? value : ''}
          required={required}
          onChange={event => text(event.target.value)}
        />
      </div>
    );
  }
  if (shape.kind === 'Date and time') {
    return (
      <div className={`editor-field${fieldClass}`}>
        {label}
        <input
          id={id}
          type="datetime-local"
          value={toDateTimeLocalValue(value)}
          required={required}
          onChange={event => onChange(event.target.value ? localOffsetIso(event.target.value) : undefined)}
        />
      </div>
    );
  }
  const type =
    shape.kind === 'Date'
      ? 'date'
      : shape.kind === 'Email address'
        ? 'email'
        : shape.kind === 'Web address'
          ? 'url'
          : 'text';
  const wide = /notes|description|(?:^|\.)formatted$/i.test(name) ? ' is-wide' : '';
  return (
    <div className={`editor-field${wide}${fieldClass}`}>
      {label}
      <input
        id={id}
        type={type}
        value={typeof value === 'string' ? value : ''}
        required={required}
        maxLength={s.maxLength}
        onChange={event => text(event.target.value)}
      />
    </div>
  );
}

const MAX_EDITOR_DEPTH = 5;
const ADDRESS_PART_SET = new Set(['street', 'locality', 'region', 'postalCode', 'countryCode']);
const isAddressSchema = (s: { properties?: Record<string, JsonSchema> }) =>
  !!s.properties && 'formatted' in s.properties && ['street', 'locality', 'postalCode'].some(k => k in s.properties!);
const matchesHighlight = (path: string, highlighted?: ReadonlySet<string>, includeDescendants = false) =>
  !!highlighted?.size &&
  [...highlighted].some(
    u => u === '*' || path === u || path.startsWith(`${u}.`) || (includeDescendants && u.startsWith(`${path}.`)),
  );

function collectEditorFields(
  schema: JsonSchema,
  root: JsonSchema,
  value: Fields,
  everyField: boolean,
  highlightedFields?: ReadonlySet<string>,
) {
  const out: Array<{ path: string; schema: JsonSchema; required: boolean; uncertain: boolean }> = [];
  const walk = (cur: JsonSchema, prefix: string, depth: number, parentPresent: boolean) => {
    const s = objectSchema(cur, root);
    const required = new Set(s.required ?? []);
    const isAddr = isAddressSchema(s);
    const addrObj = isAddr ? (prefix ? getAtPath(value, prefix) : value) : undefined;
    const hasStructuredAddr =
      isAddr &&
      isFields(addrObj) &&
      [...ADDRESS_PART_SET].some(key => typeof addrObj[key] === 'string' && addrObj[key].trim().length > 0);
    for (const [name, prop] of Object.entries(s.properties ?? {})) {
      if (isTechnicalField(name) || (name === 'formatted' && hasStructuredAddr)) continue;
      const path = prefix ? `${prefix}.${name}` : name;
      const kind = fieldShape(prop, root).kind;
      const req = parentPresent && required.has(name);
      if (SIMPLE.has(kind)) {
        const uncertain = matchesHighlight(path, highlightedFields);
        if (everyField || req || getAtPath(value, path) !== undefined || uncertain) {
          out.push({ path, schema: prop, required: req, uncertain });
        }
      } else if (kind === 'Group of fields' && depth < MAX_EDITOR_DEPTH) {
        const present = isFields(getAtPath(value, path));
        if (everyField || req || present || matchesHighlight(path, highlightedFields, true)) {
          walk(prop, path, depth + 1, present || req);
        }
      }
    }
  };
  walk(schema, '', 0, true);
  return out;
}

/** Returns true when a schema field supports compact inline editing in approval cards. */
export function isInlineEditableKind(schema: JsonSchema | undefined, root: JsonSchema): boolean {
  if (!schema) return false;
  const kind = fieldShape(schema, root).kind;
  if (SIMPLE.has(kind)) return true;
  return kind === 'Group of fields' && collectEditorFields(schema, root, {}, true).length > 0;
}

/** Reuses Field directly for single-field inline popovers inside approval cards. */
export function InlineFieldControl({
  name,
  schema,
  root,
  required,
  uncertain,
  value,
  onChange,
}: {
  name: string;
  schema: JsonSchema;
  root: JsonSchema;
  required: boolean;
  uncertain?: boolean;
  value: unknown;
  onChange(next: unknown): void;
}) {
  return (
    <Field
      name={name}
      schema={schema}
      root={root}
      required={required}
      uncertain={uncertain}
      value={value}
      onChange={onChange}
    />
  );
}

/** Updates a leaf field immutably, keeping structured address parts and `formatted` in sync. */
export function updateRecordField(
  schema: JsonSchema,
  root: JsonSchema,
  value: Fields,
  path: string,
  next: unknown,
): Fields {
  let updated = setAtPath(value, path, next);
  const dot = path.lastIndexOf('.');
  const parentPath = dot === -1 ? '' : path.slice(0, dot);
  const leaf = dot === -1 ? path : path.slice(dot + 1);
  const parentSchema = objectSchema(parentPath ? (resolvePathSchema(schema, parentPath) ?? {}) : schema, root);
  if (isAddressSchema(parentSchema)) {
    const sibling = (key: string) => (parentPath ? `${parentPath}.${key}` : key);
    if (ADDRESS_PART_SET.has(leaf)) {
      const addr = parentPath ? getAtPath(updated, parentPath) : updated;
      updated = setAtPath(updated, sibling('formatted'), isFields(addr) ? formatAddressParts(addr) : undefined);
    } else if (leaf === 'formatted' && typeof next === 'string' && next.trim()) {
      for (const part of ADDRESS_PART_SET) updated = setAtPath(updated, sibling(part), undefined);
    }
  }
  return updated;
}

/**
 * A compact form for one record: the fields it already has and the ones the schema
 * requires, or every simple field once the person asks for more. Provenance, links
 * and nested lists are kept exactly as captured.
 */
export function RecordEditor({
  schema,
  rootSchema,
  value,
  onChange,
  everyField,
  highlightedFields,
}: {
  schema: JsonSchema;
  rootSchema?: JsonSchema;
  value: Fields;
  onChange(next: Fields): void;
  everyField: boolean;
  highlightedFields?: ReadonlySet<string>;
}) {
  const root = rootSchema ?? schema;
  const fields = collectEditorFields(schema, root, value, everyField, highlightedFields);
  return (
    <div className="record-editor">
      {fields.map(field => (
        <Field
          key={field.path}
          name={field.path}
          schema={field.schema}
          root={root}
          required={field.required}
          uncertain={field.uncertain}
          value={getAtPath(value, field.path)}
          onChange={next => onChange(updateRecordField(schema, root, value, field.path, next))}
        />
      ))}
    </div>
  );
}
