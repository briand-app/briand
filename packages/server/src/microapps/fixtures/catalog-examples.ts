import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import {
  HISTORICAL_DATE_FIELD_RE,
  parseIsoCalendarDayMs,
  SAMPLE_DEMO_LOCATIONS,
  SCHEDULE_DATE_FIELD_RE,
  shiftIsoCalendarString,
  utcDateString,
} from './dates.js';

// Only schemas and examples shipped with the application enter this validator.
// Private imports may contain personal examples and untrusted validation rules.
const catalogByModule = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));
const catalogEngines = new WeakMap<object, Map<boolean, Ajv | Ajv2020>>();

export function getCatalogSchemaContext(module: AppBuildPackage['modules'][number], schemaUri?: string) {
  if (module.source !== 'catalog' || !schemaUri) return undefined;
  const bundle = catalogByModule.get(module.definition.module);
  const schema = bundle?.schemas[schemaUri];
  if (!bundle || !isRecord(schema) || canonicalJson(schema) !== canonicalJson(module.schemas[schemaUri])) {
    return undefined;
  }
  const engines = catalogEngines.get(bundle) ?? new Map<boolean, Ajv | Ajv2020>();
  const modern = schema.$schema?.includes('2020-12') === true;
  let engine = engines.get(modern);
  if (!engine) {
    engine = modern ? new Ajv2020({ strict: false }) : new Ajv({ strict: false });
    addFormats(engine);
    for (const [id, entry] of Object.entries(bundle.schemas)) engine.addSchema(entry, id);
    engines.set(modern, engine);
    catalogEngines.set(bundle, engines);
  }
  const validate = engine.getSchema(schemaUri);
  if (!validate) return undefined;
  return { bundle, schema, validate: (value: unknown) => Boolean(validate(value)) };
}

// Enbox 34beee78 ships these in modules/media-library/examples.json, outside the
// schemas. Use path-specific examples because works and episodes share types.
const mediaLibraryExamples: Record<string, Record<string, unknown>> = {
  work: { '@type': 'Book', name: 'The Dispossessed', creator: [{ name: 'Ursula K. Le Guin' }], intent: 'queued' },
  'work/activity': {
    kind: 'progress',
    mode: 'read',
    recordedAt: '2026-01-15T12:00:00Z',
    position: { unit: 'page', value: 80 },
  },
  'work/annotation': { kind: 'review', rating: { value: 4, scale: 5 }, body: 'I enjoyed the alternating chapters.' },
  series: {
    '@type': 'PodcastSeries',
    name: 'Field Notes',
    feedUrl: 'https://example.org/podcasts/field-notes/feed.xml',
    following: true,
  },
  'series/episode': { '@type': 'PodcastEpisode', name: 'Urban gardens', guid: 'episode-014', episodeNumber: 14 },
  'series/episode/activity': {
    kind: 'progress',
    mode: 'listen',
    recordedAt: '2026-01-15T12:00:00Z',
    position: { unit: 'seconds', value: 425 },
  },
  'series/episode/annotation': {
    kind: 'note',
    body: 'Look up the raised-bed plan.',
    position: { unit: 'seconds', value: 415 },
  },
  'series/annotation': { kind: 'review', body: 'Field recordings make the show distinctive.' },
};

export function exampleRows(
  module: AppBuildPackage['modules'][number],
  path: string,
  schemaUri?: string,
  anchorMs = Date.now(),
): Record<string, unknown>[] | undefined {
  const ctx = getCatalogSchemaContext(module, schemaUri);
  if (!ctx) return;
  const { bundle, schema, validate } = ctx;
  const candidates =
    Array.isArray(schema.examples) && schema.examples.length
      ? schema.examples
      : bundle.definition.module === 'https://enbox.id/modules/media-library/v1'
        ? [mediaLibraryExamples[path]]
        : [];
  if (!candidates.length) return;
  const examples = candidates.filter(value => isRecord(value) && validate(value));
  if (!examples.length) return;
  return Array.from({ length: 3 }, (_, i) => {
    const example = examples[i % examples.length]!;
    let row = structuredClone(example);
    // Several views group by state. Validate each variation against the full
    // authored schema, including conditional branches and nested references.
    for (const key of ['status', 'state']) {
      const prop = schema.properties?.[key];
      const values = isRecord(prop) ? prop.enum : undefined;
      if (Array.isArray(values) && values.length) {
        const variant = { ...row, [key]: values[i % values.length] };
        if (validate(variant)) row = variant;
      }
    }
    const variant = structuredClone(row);
    const label = ['title', 'name', 'headline', 'label'].find(key => typeof variant[key] === 'string');
    if (label && i > 0) variant[label] += ' ' + (i + 1);
    if (typeof variant.symbol === 'string') variant.symbol = `DEMO${i + 1}`;
    if (isRecord(variant.instrument) && typeof variant.instrument.symbol === 'string')
      variant.instrument.symbol = `DEMO${i + 1}`;
    // Re-anchor schedule/event dates from static catalog examples into the near future so
    // upcoming-only views (agendas, reminders, trips) always display sample items cleanly,
    // and stagger dates, venues, and coordinates across demo rows for realistic spread.
    const targetStartDate = utcDateString(2, anchorMs);
    const targetStartMs = parseIsoCalendarDayMs(targetStartDate)!;
    const scheduleEntries: Array<[string, string]> = [];
    let earliestScheduleMs: number | undefined;
    for (const [key, value] of Object.entries(variant)) {
      if (typeof value !== 'string') continue;
      const isDateField = SCHEDULE_DATE_FIELD_RE.test(key) || /(?:At|On|Date)$/.test(key);
      if (!isDateField || HISTORICAL_DATE_FIELD_RE.test(key)) continue;
      const dayMs = parseIsoCalendarDayMs(value);
      if (dayMs === undefined) continue;
      scheduleEntries.push([key, value]);
      if (earliestScheduleMs === undefined || dayMs < earliestScheduleMs) earliestScheduleMs = dayMs;
    }
    const reanchorDays =
      earliestScheduleMs !== undefined && earliestScheduleMs < targetStartMs
        ? Math.round((targetStartMs - earliestScheduleMs) / 86_400_000)
        : 0;
    for (const [key, value] of scheduleEntries) {
      const shifted = shiftIsoCalendarString(value, reanchorDays + i * 2);
      if (shifted) variant[key] = shifted;
    }
    if (i > 0) {
      const scheduleKeys = new Set(scheduleEntries.map(([key]) => key));
      for (const [key, value] of Object.entries(variant)) {
        if (typeof value === 'string') {
          if (
            !scheduleKeys.has(key) &&
            (/^(?:starts|ends|due|occurred|scheduled|published|start|end|date)/i.test(key) ||
              /(?:At|On|Date)$/.test(key))
          ) {
            const shifted = shiftIsoCalendarString(value, i);
            if (shifted) variant[key] = shifted;
          } else if (/^(?:location|venue|placeName)$/i.test(key)) {
            variant[key] = SAMPLE_DEMO_LOCATIONS[i % SAMPLE_DEMO_LOCATIONS.length];
          }
        } else if (
          key === 'coordinates' &&
          isRecord(value) &&
          typeof value.latitude === 'number' &&
          typeof value.longitude === 'number'
        ) {
          variant[key] = {
            ...value,
            latitude: Math.round(Math.max(-90, Math.min(90, value.latitude + i * 0.014)) * 1_000_000) / 1_000_000,
            longitude: Math.round(Math.max(-180, Math.min(180, value.longitude + i * 0.018)) * 1_000_000) / 1_000_000,
          };
        }
      }
    }
    if (validate(variant)) return variant;
    // If staggered date/location fields broke a strict rule, still preserve distinct titles/symbols.
    const fallback = structuredClone(row);
    if (label && i > 0) fallback[label] += ' ' + (i + 1);
    if (typeof fallback.symbol === 'string') fallback.symbol = `DEMO${i + 1}`;
    if (isRecord(fallback.instrument) && typeof fallback.instrument.symbol === 'string')
      fallback.instrument.symbol = `DEMO${i + 1}`;
    return validate(fallback) ? fallback : row;
  });
}
