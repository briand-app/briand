import { useState, type ReactNode } from 'react';
import {
  BookOpen,
  CalendarDays,
  ChefHat,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  ExternalLink,
  Film,
  Gamepad2,
  MapPin,
  Music,
  Notebook,
  Search,
  Users,
} from 'lucide-react';
import { displayValue, humanize, recordFacts, recordTitle } from '@briand/shared/record-display';
import { isRecord, type ProtocolDetail } from '@briand/shared/record-schema';
import { hueClass } from '../shared/ui';
import './library-views.css';

export type LibraryRow = {
  occurrences?: import('./occurrences').Occurrence[];
  scheduleUnavailable?: boolean;
  dataCid?: string;
  id: string;
  contextId?: string;
  updatedAt?: string;
  createdAt?: string;
  data: unknown;
};
type Fields = Record<string, unknown>;

const paths = {
  tasks: 'task',
  recipes: 'recipe',
  expenses: 'expense',
  events: 'event',
  places: 'place',
  'media-library': 'work',
  notebook: 'notebook',
} as const;
type Kind = keyof typeof paths;

// Custom collections and nested records retain the normal schema-based viewer.
export function collectionKind(detail: ProtocolDetail, path: string): Kind | undefined {
  const id = detail.id as Kind;
  if (paths[id] === path && detail.protocol === `https://enbox.id/modules/${id}/v1`) return id;
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}
function fields(row: LibraryRow): Fields {
  return isRecord(row.data) ? row.data : {};
}
function dateFor(item: Fields, kind?: Kind) {
  const value = text(
    kind === 'tasks'
      ? (item.dueAt ?? item.dueOn)
      : kind === 'expenses'
        ? item.spentOn
        : (item.startsAt ?? item.startsOn),
  );
  const date = new Date(/^\d{4}-\d\d-\d\d$/.test(value) ? value + 'T00:00:00' : value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}
function taskGroup(item: Fields) {
  return item.state === 'done' || item.state === 'cancelled' ? 'Finished' : 'Open';
}
function groupFor(kind: Kind | undefined, item: Fields) {
  switch (kind) {
    case 'tasks':
      return taskGroup(item);
    case 'media-library':
      return humanize(text(item['@type']));
    case 'recipes':
      return text(item.cuisine);
    case 'expenses':
    case 'places':
      return text(item.category);
    default:
      return '';
  }
}

export function ItemBrowser({
  detail,
  path,
  records,
  focusedId,
  children,
}: {
  detail: ProtocolDetail;
  path: string;
  records: LibraryRow[];
  focusedId?: string;
  children(row: LibraryRow): ReactNode;
}) {
  const [limit, setLimit] = useState(100);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const kind = collectionKind(detail, path);
  const schema = detail.paths.find(p => p.path === path)?.schema;
  const groups = [...new Set(records.map(row => groupFor(kind, fields(row))).filter(Boolean))].sort();
  const query = search.trim().toLocaleLowerCase();
  const group = groups.includes(filter) ? filter : '';
  const visible = records.filter(row => {
    if (group && groupFor(kind, fields(row)) !== group) return false;
    if (!query) return true;
    return (
      recordTitle(row.data)?.toLocaleLowerCase().includes(query) ||
      recordFacts(row.data, schema).some(f => f.value.toLocaleLowerCase().includes(query))
    );
  });
  if (kind === 'tasks' || kind === 'events' || kind === 'expenses') {
    visible.sort((a, b) => {
      const left = fields(a),
        right = fields(b);
      if (kind === 'tasks' && taskGroup(left) !== taskGroup(right)) return taskGroup(left) === 'Open' ? -1 : 1;
      const sortDate = (row: LibraryRow, item: Fields) =>
        row.occurrences ? row.occurrences[0]?.start : dateFor(item, kind);
      const x = sortDate(a, left),
        y = sortDate(b, right);
      if (!x || !y) return Number(!!y) - Number(!!x);
      return (x.getTime() - y.getTime()) * (kind === 'expenses' ? -1 : 1);
    });
  }
  const count = Math.max(limit, focusedId ? visible.findIndex(row => row.id === focusedId) + 1 : 0);
  return (
    <>
      <div className="item-tools">
        <label className="module-search">
          <Search size={16} />
          <input
            type="search"
            aria-label={`Search ${detail.label} items`}
            placeholder="Search saved items…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </label>
        {groups.length > 1 && (
          <select aria-label={`Filter ${detail.label} items`} value={group} onChange={e => setFilter(e.target.value)}>
            <option value="">
              {kind === 'tasks'
                ? 'All tasks'
                : kind === 'recipes'
                  ? 'All cuisines'
                  : kind === 'media-library'
                    ? 'All media'
                    : 'All categories'}
            </option>
            {groups.map(name => (
              <option key={name}>{name}</option>
            ))}
          </select>
        )}
        <span aria-live="polite">
          {visible.length === records.length ? records.length : `${visible.length} of ${records.length}`}{' '}
          {records.length === 1 ? 'item' : 'items'}
        </span>
      </div>
      {kind === 'expenses' && <SpendingSummary rows={visible} />}
      {!visible.length && (
        <div className="empty-box">
          <h3>No matching items</h3>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setSearch('');
              setFilter('');
            }}
          >
            Clear filters
          </button>
        </div>
      )}
      <div className="record-list library-items" data-kind={kind}>
        {visible.slice(0, count).map(children)}
      </div>
      {visible.length > count && (
        <button type="button" className="text-button" onClick={() => setLimit(count + 100)}>
          Show more
        </button>
      )}
    </>
  );
}

// Add decimal strings at a common scale without converting currencies or rounding cents.
function SpendingSummary({ rows }: { rows: LibraryRow[] }) {
  const currencies = new Map<string, { scale: number; amounts: Map<string, bigint> }>();
  for (const row of rows) {
    const { amount, category } = fields(row);
    if (!isRecord(amount)) continue;
    const currency = text(amount.currency),
      raw = text(amount.amount);
    if (!/^[A-Z]{3}$/.test(currency) || raw.length > 80 || !/^\d+(?:\.\d+)?$/.test(raw)) continue;
    const [whole, fraction = ''] = raw.split('.');
    const totals = currencies.get(currency) ?? { scale: 0, amounts: new Map<string, bigint>() };
    if (fraction.length > totals.scale) {
      const multiplier = 10n ** BigInt(fraction.length - totals.scale);
      for (const [name, n] of totals.amounts) totals.amounts.set(name, n * multiplier);
      totals.scale = fraction.length;
    }
    const name = text(category) || 'Other';
    const n = BigInt(whole + fraction.padEnd(totals.scale, '0'));
    totals.amounts.set(name, (totals.amounts.get(name) ?? 0n) + n);
    currencies.set(currency, totals);
  }
  return (
    <>
      {[...currencies].map(([currency, { scale, amounts }]) => {
        const sum = [...amounts.values()].reduce((total, n) => total + n, 0n);
        const format = (n: bigint) => {
          const digits = n.toString().padStart(scale + 1, '0');
          const whole = scale ? digits.slice(0, -scale) : digits;
          return BigInt(whole).toLocaleString('en-US') + (scale ? '.' + digits.slice(-scale) : '');
        };
        return (
          <section className="library-spending" key={currency} aria-label={`Spending in ${currency}`}>
            <div>
              <span>Matching expenses</span>
              <strong>
                {currency} {format(sum)}
              </strong>
            </div>
            <ul>
              {[...amounts]
                .sort((a, b) => Number(b[1] - a[1]))
                .map(([name, n]) => (
                  <li key={name} className={hueClass(name)}>
                    <span>{name}</span>
                    <i aria-hidden="true">
                      <i style={{ width: `${sum ? Number((n * 10000n) / sum) / 100 : 0}%` }} />
                    </i>
                    <span>{format(n)}</span>
                  </li>
                ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

export function ItemPreview({ kind, item, title, row }: { row: LibraryRow; kind: Kind; item: Fields; title: string }) {
  const className = 'library-symbol ' + hueClass(title);
  switch (kind) {
    case 'tasks': {
      const Icon =
        item.state === 'done'
          ? CircleCheck
          : item.state === 'cancelled'
            ? CircleX
            : item.state === 'in-progress'
              ? CircleDashed
              : Circle;
      const due = text(item.dueAt ?? item.dueOn);
      return (
        <>
          <Icon className={'task-status ' + (taskGroup(item) === 'Open' ? 'active' : '')} size={21} />
          <span className="record-card-title">
            <strong>{title}</strong>
            <span className="item-caption">
              {[item.state === 'todo' ? 'To do' : humanize(text(item.state)), due && 'Due ' + displayValue(due)]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
          {(item.priority === 'high' || item.priority === 'urgent') && (
            <span className="priority">{humanize(item.priority)}</span>
          )}
        </>
      );
    }
    case 'events': {
      const next = row.occurrences?.[0];
      const date = next?.start ?? dateFor(item, kind);
      return (
        <>
          <span className="calendar-leaf" aria-hidden="true">
            {date ? (
              <>
                <span>{date.toLocaleDateString(undefined, { month: 'short' })}</span>
                {date.getDate()}
              </>
            ) : (
              <CalendarDays size={22} />
            )}
          </span>
          <span className="record-card-title">
            <strong>{title}</strong>
            <span className="item-caption">
              {[
                next
                  ? 'Next ' +
                    (next.allDay
                      ? next.start.toLocaleDateString()
                      : next.start.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))
                  : displayValue(item.startsAt ?? item.startsOn),
                humanize(text(item.state)),
                item.recurrence ? 'Repeats' : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
        </>
      );
    }
    case 'recipes': {
      const minutes =
        (typeof item.prepMinutes === 'number' ? item.prepMinutes : 0) +
        (typeof item.cookMinutes === 'number' ? item.cookMinutes : 0);
      return (
        <>
          <span className={className}>
            <ChefHat size={24} />
          </span>
          <span className="record-card-title">
            <strong>{title}</strong>
            <span className="recipe-hints">
              {text(item.cuisine)}
              {minutes > 0 && (
                <span>
                  <Clock size={14} />
                  {minutes} min
                </span>
              )}
              {typeof item.servings === 'number' && (
                <span>
                  <Users size={14} />
                  Serves {item.servings}
                </span>
              )}
            </span>
          </span>
        </>
      );
    }
    case 'media-library': {
      const CoverIcon =
        item['@type'] === 'Movie'
          ? Film
          : item['@type'] === 'VideoGame'
            ? Gamepad2
            : item['@type'] === 'MusicAlbum' || item['@type'] === 'MusicRecording'
              ? Music
              : BookOpen;
      const creators = Array.isArray(item.creator)
        ? item.creator
            .filter(isRecord)
            .map(v => text(v.name))
            .filter(Boolean)
            .join(', ')
        : '';
      return (
        <>
          <span aria-hidden="true" className={'library-cover ' + hueClass(title)}>
            <CoverIcon size={21} />
            <span>{title}</span>
          </span>
          <span className="record-card-title">
            <strong>{title}</strong>
            <span className="item-caption">
              {[creators, humanize(text(item['@type'])), humanize(text(item.intent))].filter(Boolean).join(' · ')}
            </span>
          </span>
        </>
      );
    }
    case 'places': {
      const address = isRecord(item.address)
        ? text(item.address.formatted) ||
          [text(item.address.street), text(item.address.locality)].filter(Boolean).join(', ')
        : '';
      return (
        <>
          <span className={className}>
            <MapPin size={22} />
          </span>
          <span className="record-card-title">
            <strong>{title}</strong>
            <span className="item-caption">{[text(item.category), address].filter(Boolean).join(' · ')}</span>
          </span>
        </>
      );
    }
    case 'expenses':
      return (
        <>
          <span className={className}>{title.slice(0, 1).toUpperCase()}</span>
          <span className="record-card-title">
            <strong>{title}</strong>
            <span className="item-caption">
              {[text(item.category), displayValue(item.spentOn)].filter(Boolean).join(' · ')}
            </span>
          </span>
          <b className="expense-amount">{displayValue(item.amount)}</b>
        </>
      );
    case 'notebook':
      return (
        <>
          <span className={className}>
            <Notebook size={23} />
          </span>
          <span className="record-card-title">
            <strong>{title}</strong>
          </span>
        </>
      );
  }
}

function ingredientText(value: unknown) {
  if (!isRecord(value)) return text(value);
  if (text(value.text)) return text(value.text);
  const amount = isRecord(value.quantity) ? [text(value.quantity.value), text(value.quantity.unit)].join(' ') : '';
  return [
    [amount, text(value.name)].filter(Boolean).join(' '),
    text(value.preparation),
    value.optional ? 'optional' : '',
  ]
    .filter(Boolean)
    .join(', ');
}

export function RecipeInstructions({ item }: { item: Fields }) {
  const ingredients = Array.isArray(item.ingredients) ? item.ingredients.map(ingredientText).filter(Boolean) : [];
  const steps = Array.isArray(item.steps)
    ? item.steps
        .map(step =>
          isRecord(step)
            ? [text(step.instruction), typeof step.minutes === 'number' ? `${step.minutes} min` : '']
                .filter(Boolean)
                .join(' · ')
            : text(step),
        )
        .filter(Boolean)
    : [];
  return (
    <div className="recipe-method">
      {!!ingredients.length && (
        <section>
          <h4>Ingredients</h4>
          {ingredients.map((value, i) => (
            <label key={i + value}>
              <input type="checkbox" />
              <span>{value}</span>
            </label>
          ))}
        </section>
      )}
      {!!steps.length && (
        <section>
          <h4>Method</h4>
          <ol>
            {steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

export function MapLink({ item }: { item: Fields }) {
  if (!isRecord(item.coordinates)) return null;
  const { latitude, longitude } = item.coordinates;
  if (
    typeof latitude !== 'number' ||
    typeof longitude !== 'number' ||
    !(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)
  )
    return null;
  return (
    <a
      className="text-button place-link"
      href={`https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`}
      target="_blank"
      rel="noopener noreferrer"
    >
      <ExternalLink size={15} />
      Open in OpenStreetMap<span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
