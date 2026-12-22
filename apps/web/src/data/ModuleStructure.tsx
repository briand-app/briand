import { useState } from 'react';
import { captureDescriptors, moduleParentSetup, type ModuleParentRequirement } from '@briand/shared/module-directory';
import { ChevronRight, FileJson, Lock, Network, Users } from 'lucide-react';
import type { ProtocolDetail, ProtocolPathDescriptor } from '@briand/shared/record-schema';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { fieldShape, humanize, plural, typeLabel, usefulDescription } from '@briand/shared/record-display';
import './records.css';
import './directory.css';

const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
// Fields most module types share; listed once per type instead of row by row.
const COMMON_FIELDS = ['notes', 'source', 'labels', 'alerts'];

function properties(schema: JsonSchema | undefined, root: JsonSchema | undefined) {
  const resolved = schema && root ? resolveSchema(schema, root) : schema;
  if (!resolved || typeof resolved !== 'object')
    return { fields: [] as Array<[string, JsonSchema]>, required: new Set<string>() };
  return { fields: Object.entries(resolved.properties ?? {}), required: new Set(resolved.required ?? []) };
}

function FieldRow({
  name,
  schema,
  root,
  required,
  depth,
}: {
  name: string;
  schema: JsonSchema;
  root: JsonSchema;
  required: boolean;
  depth: number;
}) {
  const [open, setOpen] = useState(false);
  const shape = fieldShape(schema, root);
  const expandable = !!shape.fields?.length && depth < 3;
  const resolved = resolveSchema(schema, root);
  const description = usefulDescription(resolved);
  return (
    <div className="field-row">
      <dt>
        {expandable ? (
          <button type="button" className="field-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
            <ChevronRight size={13} />
            {humanize(name)}
          </button>
        ) : (
          <span>{humanize(name)}</span>
        )}
        {required && <span className="field-required">Required</span>}
      </dt>
      <dd>
        <span className="field-kind">{shape.kind}</span>
        {shape.choices && (
          <span className="field-choices">
            {shape.choices.map(choice => (
              <span key={choice}>{choice}</span>
            ))}
          </span>
        )}
        {description && <small>{description}</small>}
      </dd>
      {open && expandable && (
        <div className="field-nested">
          <FieldList
            fields={shape.fields!.map(field => [field.name, field.schema])}
            required={new Set(shape.fields!.filter(field => field.required).map(field => field.name))}
            root={root}
            depth={depth + 1}
          />
        </div>
      )}
    </div>
  );
}

function FieldList({
  fields,
  required,
  root,
  depth = 0,
}: {
  fields: Array<[string, JsonSchema]>;
  required: Set<string>;
  root: JsonSchema;
  depth?: number;
}) {
  return (
    <dl className="field-list">
      {fields.map(([name, schema]) => (
        <FieldRow key={name} name={name} schema={schema} root={root} required={required.has(name)} depth={depth} />
      ))}
    </dl>
  );
}

function TypeNode({
  detail,
  descriptor,
  types,
  targets,
  parentReqs,
}: {
  detail: ProtocolDetail;
  descriptor: ProtocolPathDescriptor;
  types: ProtocolPathDescriptor[];
  targets: ReadonlySet<string>;
  parentReqs: ReadonlyMap<string, ModuleParentRequirement>;
}) {
  const [open, setOpen] = useState(false);
  const children = types.filter(type => parentPath(type.path) === descriptor.path);
  // A composed module borrows a type from another module ("belongings:item") to hang its own records on.
  const ref = detail.definition.structure[descriptor.path]?.$ref;
  const borrowed = typeof ref === 'string' && ref.includes(':') ? humanize(ref.split(':')[0]) : undefined;
  const { fields, required } = properties(descriptor.schema, descriptor.schema);
  const own = fields.filter(([name]) => !COMMON_FIELDS.includes(name));
  const common = fields.filter(([name]) => COMMON_FIELDS.includes(name)).map(([name]) => humanize(name).toLowerCase());
  const label = typeLabel(descriptor.path);
  const contains = children.map(child => plural(typeLabel(child.path)).toLowerCase());
  const canOpen = !borrowed && fields.length > 0;
  const chatTarget = targets.has(descriptor.path);
  const parentReq = parentReqs.get(descriptor.path);
  return (
    <li>
      <button
        type="button"
        className="type-node"
        aria-expanded={canOpen ? open : undefined}
        disabled={!canOpen}
        onClick={() => setOpen(value => !value)}
      >
        {canOpen ? <ChevronRight size={15} className="type-chevron" /> : <span className="type-chevron" />}
        <span className="type-name">
          <strong>{label}</strong>
          <small>
            {borrowed
              ? `Your ${plural(label).toLowerCase()} from ${borrowed}`
              : [
                  `${own.length} ${own.length === 1 ? 'field' : 'fields'}`,
                  contains.length ? `holds ${contains.join(' and ')}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </small>
        </span>
        <span className="type-badges">
          {chatTarget && <span className="pill success">Saved from chat</span>}
          {descriptor.immutable && <span className="pill muted">Can’t be edited after saving</span>}
          {!descriptor.supported && !borrowed && <span className="pill muted">Needs its own app</span>}
          {descriptor.encrypted && <Lock size={13} aria-label="Encrypted" />}
        </span>
      </button>
      {open && canOpen && (
        <div className="type-detail">
          {usefulDescription(descriptor.schema) && <p>{usefulDescription(descriptor.schema)}</p>}
          {parentReq && <p className="background-muted">{parentReq.explanation}</p>}
          <FieldList fields={own} required={required} root={descriptor.schema!} />
          {common.length > 0 && (
            <p className="type-common">
              Every {label.toLowerCase()} can also have {common.join(', ')}.
            </p>
          )}
        </div>
      )}
      {children.length > 0 && (
        <ul className="type-tree">
          {children.map(child => (
            <TypeNode
              key={child.path}
              detail={detail}
              descriptor={child}
              types={types}
              targets={targets}
              parentReqs={parentReqs}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** How a module organises its records: each type, what it holds, what nests beneath it, and who it can be shared with. Folded away until someone asks. */
export function ModuleStructure({ detail }: { detail: ProtocolDetail }) {
  const types = detail.paths.filter(path => !path.role);
  const targets = new Set(captureDescriptors(detail).map(p => p.path));
  const parentSetup = moduleParentSetup(detail);
  const parentReqs = new Map(parentSetup.requirements.map(req => [req.childPath, req]));
  const roots = types.filter(type => !types.some(other => other.path === parentPath(type.path)));
  // Roles are declared under the type they share ("watchlist/editor"): group them by that type.
  const sharing = [...new Set(detail.paths.filter(path => path.role).map(path => parentPath(path.path)))].map(
    owner => ({
      owner,
      roles: detail.paths
        .filter(path => path.role && parentPath(path.path) === owner)
        .map(path => typeLabel(path.path)),
    }),
  );
  const summary = [
    `${types.length} ${types.length === 1 ? 'record type' : 'record types'}`,
    sharing.length ? 'can be shared' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <details className="module-structure">
      <summary>
        <span className="module-structure-icon">
          <Network size={16} />
        </span>
        <span className="module-structure-title">
          <strong>Module structure</strong>
          <small>{summary}</small>
        </span>
        <ChevronRight size={16} className="module-structure-chevron" />
      </summary>
      <div className="module-structure-body" role="region" aria-label={`How ${detail.label} is organised`}>
        <p className="background-muted">
          The kinds of records {detail.label} keeps and how they nest. Open a type to see its fields.
        </p>
        {parentSetup.summary && <p className="background-muted">{parentSetup.summary}</p>}
        <ul className="type-tree is-root">
          {roots.map(root => (
            <TypeNode
              key={root.path}
              detail={detail}
              descriptor={root}
              types={types}
              targets={targets}
              parentReqs={parentReqs}
            />
          ))}
        </ul>
        {sharing.length > 0 && (
          <div className="module-sharing">
            {sharing.map(({ owner, roles }) => (
              <div className="module-sharing-row" key={owner}>
                <Users size={15} aria-hidden="true" />
                <span>
                  {owner
                    ? `Share ${/^[aeiou]/i.test(typeLabel(owner)) ? 'an' : 'a'} ${typeLabel(owner).toLowerCase()} as`
                    : 'Share as'}
                </span>
                <span className="module-sharing-roles">
                  {roles.map(role => (
                    <span className="pill muted" key={role}>
                      {role}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        )}
        <details className="module-definition">
          <summary>
            <FileJson size={15} /> Developer view
          </summary>
          <code>{detail.protocol}</code>
          <pre>{JSON.stringify({ definition: detail.definition, schemas: detail.schemas }, null, 2)}</pre>
        </details>
      </div>
    </details>
  );
}
