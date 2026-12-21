import { useEffect, useId, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { localOffsetIso } from '@briand/microapp-runtime/record-normalize';
export { resolveSchema, type JsonSchema };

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

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const title = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]/g, ' ')
    .replace(/^./, c => c.toUpperCase());

export function schemaDefault(schema: JsonSchema | undefined, root = schema, depth = 0): unknown {
  if (!schema || typeof schema === 'boolean' || depth > 8) return undefined;
  const resolved = resolveSchema(schema, root ?? schema);
  if (typeof resolved === 'boolean') return undefined;
  if ('default' in resolved) return structuredClone(resolved.default);
  if ('const' in resolved) return structuredClone(resolved.const);
  if (resolved.type === 'object' || resolved.properties) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(resolved.properties ?? {})) {
      if (
        !resolved.required?.includes(key) &&
        (typeof child !== 'object' || (!('default' in child) && !('const' in child)))
      )
        continue;
      const value = schemaDefault(child, root, depth + 1);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }
  if (resolved.type === 'array' && resolved.minItems)
    return Array.from(
      { length: Math.min(resolved.minItems, 20) },
      () => schemaDefault(resolved.items, root, depth + 1) ?? '',
    );
  return undefined;
}

export function JsonInput({
  value,
  onChange,
  label = 'Record JSON',
  disabled = false,
  required = false,
  expectedType,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
  label?: string;
  disabled?: boolean;
  required?: boolean;
  expectedType?: 'object';
}) {
  const id = useId();
  const [text, setText] = useState(() => (value === undefined ? '' : JSON.stringify(value, null, 2)));
  const [invalid, setInvalid] = useState('');
  const lastValue = useRef(value === undefined ? '' : JSON.stringify(value, null, 2));
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const encoded = value === undefined ? '' : JSON.stringify(value, null, 2);
    if (encoded !== lastValue.current) {
      lastValue.current = encoded;
      setText(encoded);
      setInvalid('');
      input.current?.setCustomValidity('');
    }
  }, [value]);
  return (
    <div className="schema-field schema-json">
      <label htmlFor={id}>
        {label}
        {required && <span aria-label="required"> *</span>}
      </label>
      <textarea
        ref={input}
        id={id}
        value={text}
        rows={Math.min(14, Math.max(4, text.split('\n').length))}
        spellCheck={false}
        disabled={disabled}
        required={required}
        aria-invalid={!!invalid}
        onChange={event => {
          const next = event.target.value;
          setText(next);
          if (!next.trim() && !required) {
            event.target.setCustomValidity('');
            setInvalid('');
            lastValue.current = '';
            onChange(undefined);
            return;
          }
          try {
            const data: unknown = JSON.parse(next);
            if (expectedType === 'object' && (!data || typeof data !== 'object' || Array.isArray(data))) {
              event.target.setCustomValidity('Enter a JSON object.');
              setInvalid('Enter a JSON object.');
              return;
            }
            event.target.setCustomValidity('');
            setInvalid('');
            lastValue.current = JSON.stringify(data, null, 2);
            onChange(data);
          } catch {
            const message = 'Enter valid JSON before saving.';
            event.target.setCustomValidity(message);
            setInvalid(message);
          }
        }}
      />
      {invalid && <small className="field-error">{invalid}</small>}
    </div>
  );
}

/** Generic presentation only. The server validates the complete payload and DWN rules. */
export function SchemaFields({
  schema,
  value,
  onChange,
  root = schema,
  name = 'Record',
  required = false,
  disabled = false,
  depth = 0,
}: {
  schema: JsonSchema;
  value: unknown;
  onChange: (value: unknown) => void;
  root?: JsonSchema;
  name?: string;
  required?: boolean;
  disabled?: boolean;
  depth?: number;
}) {
  const id = useId();
  const resolved = resolveSchema(schema, root);
  if (
    typeof resolved === 'boolean' ||
    depth > 10 ||
    resolved.$ref ||
    resolved.allOf ||
    resolved.anyOf ||
    resolved.oneOf
  ) {
    return (
      <div className="schema-advanced">
        <p className="field-hint">
          {name}: this schema uses rules best edited as JSON. The complete schema is checked before saving.
        </p>
        <JsonInput
          key={name}
          label={`${name} JSON`}
          value={value}
          onChange={onChange}
          required={required}
          disabled={disabled}
        />
      </div>
    );
  }
  const s = resolved;
  const label = s.title || title(name);
  const isDisabled = disabled || s.readOnly === true;
  const types = Array.isArray(s.type) ? s.type.filter(type => type !== 'null') : s.type ? [s.type] : [];
  const type =
    types.length === 1 ? types[0] : s.properties ? 'object' : s.enum ? typeof s.enum.find(v => v !== null) : undefined;
  const change = (next: unknown) => onChange(next);
  const labelNode = (
    <label htmlFor={id}>
      {label}
      {required && <span aria-label="required"> *</span>}
    </label>
  );
  const hint = s.description ? <p className="field-hint">{s.description}</p> : null;
  if ('const' in s)
    return (
      <div className="schema-field">
        {labelNode}
        <input id={id} value={typeof s.const === 'object' ? JSON.stringify(s.const) : String(s.const)} readOnly />
        {hint}
        <small>Fixed by the schema.</small>
      </div>
    );
  if (s.enum)
    return (
      <div className="schema-field">
        {labelNode}
        <select
          id={id}
          value={
            value === undefined ? '' : String(s.enum.findIndex(item => JSON.stringify(item) === JSON.stringify(value)))
          }
          required={required}
          disabled={isDisabled}
          onChange={e => change(e.target.value === '' ? undefined : s.enum![Number(e.target.value)])}
        >
          <option value="">Choose an option</option>
          {s.enum.map((option, index) => (
            <option key={index} value={index}>
              {typeof option === 'object' ? JSON.stringify(option) : String(option)}
            </option>
          ))}
        </select>
        {hint}
      </div>
    );
  if (type === 'object') {
    if (depth > 0 && !required && value === undefined)
      return (
        <div className="schema-field">
          <span className="schema-label">{label}</span>
          {hint}
          <button
            type="button"
            className="button secondary"
            disabled={isDisabled}
            onClick={() => change(schemaDefault(s, root) ?? {})}
          >
            <Plus size={14} />
            Add {label.toLowerCase()}
          </button>
        </div>
      );
    const data = record(value);
    const properties = s.properties || {};
    const update = (key: string, next: unknown) => {
      const copy = { ...data };
      if (next === undefined) delete copy[key];
      else copy[key] = next;
      change(copy);
    };
    const extras = Object.fromEntries(Object.entries(data).filter(([key]) => !(key in properties)));
    return (
      <fieldset className={`schema-object ${depth ? 'schema-nested' : ''}`} disabled={isDisabled}>
        <legend>
          {label}
          {required && ' *'}
        </legend>
        {hint}
        {depth > 0 && !required && (
          <button type="button" className="text-button" disabled={isDisabled} onClick={() => change(undefined)}>
            Omit {label.toLowerCase()}
          </button>
        )}
        {Object.entries(properties).map(([key, child]) => (
          <SchemaFields
            key={key}
            schema={child}
            root={root}
            value={data[key]}
            onChange={next => update(key, next)}
            name={key}
            required={s.required?.includes(key)}
            disabled={isDisabled}
            depth={depth + 1}
          />
        ))}
        {s.additionalProperties !== false && (
          <details className="schema-extra">
            <summary>Additional fields</summary>
            <JsonInput
              label={`${label} additional fields JSON`}
              value={extras}
              expectedType="object"
              onChange={next => {
                const extra = record(next);
                const clean = Object.fromEntries(Object.entries(data).filter(([key]) => key in properties));
                // Explicit schema properties are edited by their own fields, never overwritten here.
                change({
                  ...Object.fromEntries(Object.entries(extra).filter(([key]) => !(key in properties))),
                  ...clean,
                });
              }}
              disabled={isDisabled}
            />
          </details>
        )}
        {!Object.keys(properties).length && s.additionalProperties === false && (
          <p className="field-hint">This record has no editable payload fields.</p>
        )}
      </fieldset>
    );
  }
  if (type === 'array' && s.items && !Array.isArray(s.items)) {
    const values = Array.isArray(value) ? value : [];
    return (
      <fieldset className="schema-array" disabled={isDisabled}>
        <legend>
          {label}
          {required && ' *'}
        </legend>
        {hint}
        {values.map((item, index) => (
          <div className="schema-array-item" key={index}>
            <SchemaFields
              schema={s.items!}
              root={root}
              value={item}
              onChange={next => change(values.map((current, i) => (i === index ? next : current)))}
              name={`${label} ${index + 1}`}
              required
              disabled={isDisabled}
              depth={depth + 1}
            />
            <button
              className="icon-button"
              type="button"
              aria-label={`Remove ${label} ${index + 1}`}
              disabled={isDisabled || values.length <= (s.minItems ?? 0)}
              onClick={() => change(values.filter((_, i) => i !== index))}
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}
        <button
          className="button secondary"
          type="button"
          disabled={isDisabled || values.length >= Math.min(s.maxItems ?? 100, 100)}
          onClick={() =>
            change([
              ...values,
              schemaDefault(s.items, root) ?? (typeof s.items === 'object' && s.items.type === 'object' ? {} : ''),
            ])
          }
        >
          <Plus size={14} />
          Add {label.toLowerCase()} item
        </button>
        {(s.minItems !== undefined || s.maxItems !== undefined) && (
          <small className="field-hint">
            {s.minItems !== undefined ? `At least ${s.minItems}. ` : ''}
            {s.maxItems !== undefined ? `At most ${s.maxItems}.` : ''}
          </small>
        )}
      </fieldset>
    );
  }
  if (type === 'boolean')
    return (
      <div className="schema-field">
        {labelNode}
        <select
          id={id}
          value={value === undefined ? '' : String(value)}
          required={required}
          disabled={isDisabled}
          onChange={e => change(e.target.value === '' ? undefined : e.target.value === 'true')}
        >
          <option value="">Not specified</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
        {hint}
      </div>
    );
  if (type === 'number' || type === 'integer')
    return (
      <div className="schema-field">
        {labelNode}
        <input
          id={id}
          type="number"
          value={typeof value === 'number' ? value : ''}
          required={required}
          disabled={isDisabled}
          min={s.minimum}
          max={s.maximum}
          step={s.multipleOf ?? (type === 'integer' ? 1 : 'any')}
          onChange={e => change(e.target.value === '' ? undefined : Number(e.target.value))}
        />
        {hint}
      </div>
    );
  if (type === 'string') {
    if (s.format === 'date-time') {
      return (
        <div className="schema-field">
          {labelNode}
          <input
            id={id}
            type="datetime-local"
            value={toDateTimeLocalValue(value)}
            required={required}
            disabled={isDisabled}
            onChange={e =>
              change(e.target.value === '' ? (!required ? undefined : '') : localOffsetIso(e.target.value))
            }
          />
          {hint}
          <small className="field-hint">Uses your local time zone.</small>
        </div>
      );
    }
    const multiline =
      s.format === 'textarea' || (s.maxLength ?? 0) > 500 || /description|notes|content|body/i.test(name);
    const attributes = {
      id,
      value: typeof value === 'string' ? value : '',
      required,
      disabled: isDisabled,
      minLength: s.minLength,
      maxLength: s.maxLength,
      onChange: (e: { target: { value: string } }) =>
        change(e.target.value === '' && !required ? undefined : e.target.value),
    };
    return (
      <div className="schema-field">
        {labelNode}
        {multiline ? (
          <textarea {...attributes} rows={3} />
        ) : (
          <input
            {...attributes}
            type={
              s.format === 'date'
                ? 'date'
                : s.format === 'email'
                  ? 'email'
                  : ['uri', 'url'].includes(s.format || '')
                    ? 'url'
                    : 'text'
            }
          />
        )}
        {hint}
      </div>
    );
  }
  return (
    <JsonInput label={`${label} JSON`} value={value} onChange={change} required={required} disabled={isDisabled} />
  );
}
