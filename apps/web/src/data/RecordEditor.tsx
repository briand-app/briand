import { useId } from 'react';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { fieldShape, humanize, isTechnicalField } from '@briand/shared/record-display';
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
  const label = (
    <label htmlFor={id}>
      {humanize(name)}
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
            aria-label={`${humanize(name)} amount`}
            value={String(money.amount ?? '')}
            required={required}
            pattern="(?:0|[1-9][0-9]*)(?:\.[0-9]+)?"
            onChange={event => set('amount', event.target.value)}
          />
          <input
            aria-label={`${humanize(name)} currency`}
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
        {humanize(name)}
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
  return (
    <div className={'editor-field' + (/notes|description/i.test(name) ? ' is-wide' : '') + fieldClass}>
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

/** Returns true when a schema field supports compact inline editing in approval cards. */
export function isInlineEditableKind(schema: JsonSchema | undefined, root: JsonSchema): boolean {
  if (!schema) return false;
  return SIMPLE.has(fieldShape(schema, root).kind);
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

/**
 * A compact form for one record: the fields it already has and the ones the schema
 * requires, or every simple field once the person asks for more. Provenance, links
 * and nested lists are kept exactly as captured.
 */
export function RecordEditor({
  schema,
  value,
  onChange,
  everyField,
  highlightedFields,
}: {
  schema: JsonSchema;
  value: Fields;
  onChange(next: Fields): void;
  everyField: boolean;
  highlightedFields?: ReadonlySet<string>;
}) {
  const s = objectSchema(schema, schema);
  const required = new Set(s.required ?? []);
  const fields = Object.entries(s.properties ?? {}).filter(
    ([name, field]) =>
      !isTechnicalField(name) &&
      SIMPLE.has(fieldShape(field, schema).kind) &&
      (everyField || required.has(name) || name in value || highlightedFields?.has(name)),
  );
  const set = (name: string, next: unknown) => {
    const copy = { ...value };
    if (next === undefined) delete copy[name];
    else copy[name] = next;
    onChange(copy);
  };
  return (
    <div className="record-editor">
      {fields.map(([name, field]) => (
        <Field
          key={name}
          name={name}
          schema={field}
          root={schema}
          required={required.has(name)}
          uncertain={highlightedFields?.has(name)}
          value={value[name]}
          onChange={next => set(name, next)}
        />
      ))}
    </div>
  );
}
