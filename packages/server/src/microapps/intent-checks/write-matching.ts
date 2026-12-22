import type { AppRuntimeCheck, AppRuntimeCheckExpectation, AppRuntimeCheckStep } from '@briand/shared/app-artifacts';
import { isRecord } from '@briand/shared/record-schema';
import type { DemoWriteLogEntry } from './snapshot.js';

interface PayloadLeaf {
  key: string;
  value: string | number | boolean;
}

function collectLeafEntries(value: unknown, out: PayloadLeaf[], key = '', depth = 0): void {
  if (depth > 5 || out.length >= 120) return;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.push({ key, value });
  } else if (Array.isArray(value)) {
    for (const item of value) collectLeafEntries(item, out, key, depth + 1);
  } else if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) collectLeafEntries(v, out, k, depth + 1);
  }
}

function splitIdentifierTokens(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length >= 2);
}

function leafKeyMatchesTarget(key: string, target: string): boolean {
  if (!key || !target) return false;
  const keyTokens = splitIdentifierTokens(key);
  const targetTokens = splitIdentifierTokens(target);
  if (keyTokens.length === 0 || targetTokens.length === 0) return false;
  const keyJoined = keyTokens.join('');
  const targetJoined = targetTokens.join('');
  if (keyJoined === targetJoined) return true;
  return keyTokens.every(token => targetTokens.includes(token));
}

const DATE_ONLY_PATTERN = /^(\d{4}-\d{2}-\d{2})$/;
const ISO_DATETIME_WITH_TZ_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL_DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

function parseTimestampMatch(leafTrim: string, needleTrim: string): boolean | undefined {
  // 1. Date-only intent (e.g. <input type="date"> "2026-12-20"): may match a date-only string
  //    or an ISO timestamp on that exact calendar date.
  const dateOnly = DATE_ONLY_PATTERN.exec(needleTrim)?.[1];
  if (dateOnly) {
    return leafTrim === dateOnly || leafTrim.startsWith(`${dateOnly}T`) || leafTrim.startsWith(`${dateOnly} `);
  }

  // 2. Explicit timezone offset intent (e.g. "2026-12-20T09:00:00Z" or "2026-12-20T04:00:00-05:00"):
  //    compare exact UTC instants; NEVER fall back to date-only matching.
  if (ISO_DATETIME_WITH_TZ_PATTERN.test(needleTrim)) {
    const needleMs = Date.parse(needleTrim.replace(' ', 'T'));
    if (!Number.isFinite(needleMs)) return false;
    if (!ISO_DATETIME_WITH_TZ_PATTERN.test(leafTrim)) return false;
    const leafMs = Date.parse(leafTrim.replace(' ', 'T'));
    return Number.isFinite(leafMs) && Math.abs(leafMs - needleMs) < 1_000;
  }

  // 3. Local clock-time intent (e.g. <input type="datetime-local"> "2026-12-20T09:00"):
  //    match identical local date+HH:MM (or exact instant in the browser/host local timezone).
  const localNeedle = LOCAL_DATETIME_PATTERN.exec(needleTrim);
  if (localNeedle) {
    const localLeaf = LOCAL_DATETIME_PATTERN.exec(leafTrim);
    if (localLeaf) {
      const sameDateAndHm = localLeaf[1] === localNeedle[1] && localLeaf[2] === localNeedle[2];
      const needleSec = localNeedle[3] ?? '00';
      const leafSec = localLeaf[3] ?? '00';
      return sameDateAndHm && needleSec === leafSec;
    }
    if (ISO_DATETIME_WITH_TZ_PATTERN.test(leafTrim)) {
      const expectedLocalMs = Date.parse(needleTrim.replace(' ', 'T'));
      const leafMs = Date.parse(leafTrim.replace(' ', 'T'));
      return Number.isFinite(expectedLocalMs) && Number.isFinite(leafMs) && Math.abs(leafMs - expectedLocalMs) < 1_000;
    }
    return false;
  }

  return undefined;
}

function leafValueMatchesExact(leaf: string | number | boolean, rawNeedle: string): boolean {
  const trimmed = rawNeedle.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const numericClean = trimmed.replace(/[$,\s]/g, '');
  const numericNeedle = /^-?\d+(?:\.\d+)?$/.test(numericClean) ? Number(numericClean) : Number.NaN;

  if (typeof leaf === 'string') {
    const leafTrim = leaf.replace(/\s+/g, ' ').trim();
    const leafNorm = leafTrim.toLowerCase();
    // Timestamp values use strict date/instant semantics before generic string equality.
    const tsMatch = parseTimestampMatch(leafTrim, trimmed);
    if (tsMatch !== undefined) return tsMatch;
    // Exact normalized equality (no arbitrary substring/prefix collisions like SEVN matching SEVNX).
    if (leafNorm === lower) return true;
    if (Number.isFinite(numericNeedle)) {
      const leafClean = leafTrim.replace(/[$,\s]/g, '');
      const leafNum = /^-?\d+(?:\.\d+)?$/.test(leafClean) ? Number(leafClean) : Number.NaN;
      if (Number.isFinite(leafNum) && Math.abs(leafNum - numericNeedle) < 1e-6) return true;
    }
  } else if (typeof leaf === 'number' && Number.isFinite(numericNeedle)) {
    if (Math.abs(leaf - numericNeedle) < 1e-6) return true;
  } else if (typeof leaf === 'boolean') {
    if ((leaf && lower === 'true') || (!leaf && lower === 'false')) return true;
  }
  return false;
}

function writePayloadMatchesValue(data: Record<string, unknown>, rawNeedle: string, targetHint?: string): boolean {
  const trimmed = rawNeedle.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;

  const entries: PayloadLeaf[] = [];
  collectLeafEntries(data, entries);

  const arrayMatchesSplitNeedle = (arr: unknown[]): boolean => {
    const parts = trimmed
      .split(/[,;\n]+/)
      .map(part => part.trim())
      .filter(Boolean);
    if (parts.length < 2) return false;
    return parts.every(part =>
      arr.some(
        item =>
          (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') &&
          leafValueMatchesExact(item, part),
      ),
    );
  };

  const findMatchingArrays = (
    value: unknown,
    key = '',
    depth = 0,
    out: Array<{ key: string; items: unknown[] }> = [],
  ): Array<{ key: string; items: unknown[] }> => {
    if (depth > 5 || out.length >= 40) return out;
    if (Array.isArray(value)) {
      out.push({ key, items: value });
    } else if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) findMatchingArrays(v, k, depth + 1, out);
    }
    return out;
  };

  // When the payload includes keys matching the filled input's target label (e.g. target "Symbol" -> key "symbol"),
  // require the value in a matching field rather than letting an unrelated field (e.g. notes) satisfy the check.
  if (targetHint) {
    const matchingKeyEntries = entries.filter(entry => leafKeyMatchesTarget(entry.key, targetHint));
    if (matchingKeyEntries.length > 0) {
      if (matchingKeyEntries.some(entry => leafValueMatchesExact(entry.value, trimmed))) return true;
      const matchingArrays = findMatchingArrays(data).filter(arr => leafKeyMatchesTarget(arr.key, targetHint));
      return matchingArrays.some(arr => arrayMatchesSplitNeedle(arr.items));
    }
  }

  if (entries.some(entry => leafValueMatchesExact(entry.value, trimmed))) return true;
  return findMatchingArrays(data).some(arr => arrayMatchesSplitNeedle(arr.items));
}

export function demoWriteMatchesCheck(
  entry: DemoWriteLogEntry,
  check: AppRuntimeCheck,
  requiredOp: 'create' | 'update' | 'delete' | 'any_write',
  effectiveFillValues?: ReadonlyMap<number, string>,
): boolean {
  if (requiredOp === 'delete') {
    if (entry.operation !== 'delete') return false;
    if (check.expectedModule && entry.module !== check.expectedModule) return false;
    if (check.expectedPath && entry.path !== check.expectedPath) return false;
    return true;
  }
  // Accept both create and update on the exact expected module/path when submitted values match:
  // demo fixtures pre-seed records (including nested paths like event/response), so legitimate
  // upsert flows (e.g. RSVP reply) call patch even when a planner labeled expectedOperation:"create".
  if (entry.operation !== 'create' && entry.operation !== 'update') return false;
  if (check.expectedModule && entry.module !== check.expectedModule) return false;
  if (check.expectedPath && entry.path !== check.expectedPath) return false;

  const fillSteps = check.steps
    .map((step, index) => ({ step, index }))
    .filter(
      (item): item is { step: Extract<AppRuntimeCheckStep, { action: 'fill' }>; index: number } =>
        item.step.action === 'fill',
    )
    .map(({ step, index }) => ({
      target: step.target,
      rawValue: step.value.replace(/\s+/g, ' ').trim(),
      value: (effectiveFillValues?.get(index) ?? step.value).replace(/\s+/g, ' ').trim(),
    }))
    .filter(step => step.value.length >= 2);
  const expectedTexts = check.expect
    .filter((exp): exp is Extract<AppRuntimeCheckExpectation, { kind: 'text_visible' }> => exp.kind === 'text_visible')
    .map(exp => exp.text.replace(/\s+/g, ' ').trim())
    .filter(text => text.length >= 2);

  // Pair expected visible texts with the matching fill step so both exact normalized value
  // and (when a payload key matches the input target) field placement are verified.
  const primaryChecks: Array<{ value: string; target?: string }> = [];
  for (const text of expectedTexts) {
    const matchedFill = fillSteps.find(
      fill =>
        fill.value.toLowerCase() === text.toLowerCase() ||
        fill.rawValue.toLowerCase() === text.toLowerCase() ||
        fill.value.toLowerCase().includes(text.toLowerCase()) ||
        fill.rawValue.toLowerCase().includes(text.toLowerCase()) ||
        text.toLowerCase().includes(fill.value.toLowerCase()) ||
        text.toLowerCase().includes(fill.rawValue.toLowerCase()),
    );
    if (matchedFill) {
      primaryChecks.push({ value: matchedFill.value, target: matchedFill.target });
    }
  }
  if (primaryChecks.length > 0) {
    return primaryChecks.every(item => writePayloadMatchesValue(entry.data, item.value, item.target));
  }
  if (fillSteps.length > 0) {
    return fillSteps.some(item => writePayloadMatchesValue(entry.data, item.value, item.target));
  }
  return true;
}
