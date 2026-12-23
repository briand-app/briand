import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  ALLOWED_BACKGROUND_TEXT_MIMES,
  attachmentFilename,
  sniffImageMimeType,
  validateBackgroundTextAttachment,
} from '@briand/shared/attachments';
import {
  detectBubblewrapAvailable,
  executeWorkerLotCommand,
  normalizeUseBwrapOption,
  resolveWorkerLotLayout,
  type UseBwrapMode,
  WorkerSandboxSecurityError,
} from './worker-sandbox.js';

export const MAX_CODE_CHARS = 24_000;
export const MAX_INPUT_DATA_BYTES = 4 * 1024 * 1024;
export const MAX_INPUT_FILES = 4;
export const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_INPUT_FILES_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_OUTPUT_FILES = 4;
export const MAX_OUTPUT_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_SVG_BYTES = 512 * 1024;
export const MAX_CHART_DIMENSION = 2400;
export const DEFAULT_CODE_TIMEOUT_MS = 8_000;
export const MAX_CODE_TIMEOUT_MS = 15_000;
export const MAX_RESULT_JSON_BYTES = 32_000;

export interface CodeSandboxInput {
  code: string;
  data?: Record<string, unknown>;
  files?: Array<{ name: string; content: string }>;
  timeoutMs?: number;
}

export interface CodeSandboxOutputFile {
  filename: string;
  mimeType: string;
  /** Base64 encoded content (PNG bytes for rasterized charts, UTF-8 bytes for text/CSV/JSON/ICS). */
  data: string;
  size: number;
}

export interface CodeSandboxOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  result?: unknown;
  files: CodeSandboxOutputFile[];
  durationMs: number;
  error?: string;
}

export interface CodeSandboxRunner {
  run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput>;
}

const SAFE_SANDBOX_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

function validateSandboxFilename(name: unknown): string {
  if (typeof name !== 'string') throw new Error('Invalid sandbox filename.');
  const trimmed = name.trim();
  if (
    !SAFE_SANDBOX_FILENAME.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    trimmed.startsWith('_')
  ) {
    throw new Error(`Invalid sandbox filename: ${String(name).slice(0, 60)}`);
  }
  return attachmentFilename(trimmed);
}

/** Validates generated or user-crafted SVG markup before passing it to libvips/sharp. */
export function sanitizeSvgForRaster(rawSvg: string): string {
  if (typeof rawSvg !== 'string' || !rawSvg.trim()) {
    throw new Error('SVG chart markup cannot be empty.');
  }
  if (Buffer.byteLength(rawSvg, 'utf8') > MAX_SVG_BYTES) {
    throw new Error('SVG chart markup exceeds the 512 KiB limit.');
  }
  const clean = rawSvg.trim();
  if (!/<svg\b/i.test(clean) || !/<\/svg>\s*$/i.test(clean)) {
    throw new Error('Chart markup must be a complete <svg>...</svg> document.');
  }
  const forbidden: Array<[RegExp, string]> = [
    [/<!doctype\b/i, 'DOCTYPE declarations are not allowed in SVGs.'],
    [/<!entity\b/i, 'XML entities are not allowed in SVGs.'],
    [/<script\b/i, 'Scripts are not allowed in SVGs.'],
    [/<foreignobject\b/i, 'foreignObject elements are not allowed in SVGs.'],
    [/\bon[a-z]+\s*=/i, 'Event handlers are not allowed in SVGs.'],
    [/javascript\s*:/i, 'javascript: URLs are not allowed in SVGs.'],
    [/data\s*:\s*text\/html/i, 'Embedded HTML URLs are not allowed in SVGs.'],
    [/(?:xlink:)?href\s*=\s*["']\s*(?:https?:|file:|ftp:|\/\/)/i, 'External href URLs are not allowed in SVGs.'],
    [/url\(\s*["']?\s*(?:https?:|file:|ftp:|\/\/)/i, 'External CSS url() references are not allowed in SVGs.'],
    [/<image\b/i, 'External or embedded <image> elements are not allowed in chart SVGs.'],
  ];
  for (const [pattern, reason] of forbidden) {
    if (pattern.test(clean)) throw new Error(reason);
  }
  return clean;
}

export async function rasterizeSvgToPng(svg: string): Promise<{ bytes: Buffer; width: number; height: number }> {
  const clean = sanitizeSvgForRaster(svg);
  const pngBytes = await sharp(Buffer.from(clean, 'utf8'), {
    density: 144,
    limitInputPixels: MAX_CHART_DIMENSION * MAX_CHART_DIMENSION,
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  if (!pngBytes.byteLength || pngBytes.byteLength > MAX_OUTPUT_FILE_BYTES) {
    throw new Error('Rasterized chart PNG exceeds size bounds.');
  }
  if (sniffImageMimeType(pngBytes) !== 'image/png') {
    throw new Error('Chart rasterization did not produce a valid PNG image.');
  }
  const meta = await sharp(pngBytes).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height || width > MAX_CHART_DIMENSION || height > MAX_CHART_DIMENSION) {
    throw new Error('Rasterized chart dimensions exceed bounds.');
  }
  return { bytes: pngBytes, width, height };
}

const SANDBOX_VM_BOOTSTRAP = String.raw`
(function(bridge, initialDataJson) {
  'use strict';
  const __jsonParse = JSON.parse;
  const __jsonStringify = JSON.stringify;

  function invoke(op, a, b) {
    const opStr = '' + op;
    const s1 = a === undefined ? '' : '' + a;
    const s2 = b === undefined ? '' : '' + b;
    let raw;
    try {
      raw = bridge(opStr, s1, s2);
    } catch {
      throw new Error('Sandbox I/O operation failed.');
    }
    const res = __jsonParse(raw);
    if (!res.ok) throw new Error(res.error || 'Sandbox I/O operation failed.');
    return res.value;
  }

  function formatArg(val) {
    if (typeof val === 'string') return val;
    if (val === null || val === undefined || typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint' || typeof val === 'symbol') {
      return String(val);
    }
    if (val instanceof Error) return val.stack || (val.name + ': ' + val.message);
    try {
      return __jsonStringify(val);
    } catch {
      try { return String(val); } catch { return '[Object]'; }
    }
  }
  function formatArgs(args) {
    const parts = [];
    for (let i = 0; i < args.length; i++) parts.push(formatArg(args[i]));
    return parts.join(' ');
  }

  const PALETTE = ['#2c4f7c', '#d49a2a', '#d86452', '#2f7a57', '#6d597a', '#3a7d8c', '#8b5e34', '#4a6fa5'];
  const FONT_FAMILY = 'DejaVu Sans, Arial, Helvetica, sans-serif';

  function escXml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function fmtNum(val, prefix = '', suffix = '') {
    const n = Number(val);
    if (!Number.isFinite(n)) return '0';
    const abs = Math.abs(n);
    let text;
    if (abs >= 1_000_000) text = (n / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '') + 'M';
    else if (abs >= 10_000) text = (n / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
    else if (Number.isInteger(n)) text = n.toLocaleString('en-US');
    else text = Number(n.toFixed(2)).toLocaleString('en-US');
    return prefix + text + suffix;
  }

  function parseCsvText(text, opts = {}) {
    let clean = String(text ?? '');
    if (clean.charCodeAt(0) === 0xfeff) clean = clean.slice(1);
    if (!clean.trim()) return [];
    let delimiter = opts && typeof opts.delimiter === 'string' && opts.delimiter.length === 1 ? opts.delimiter : '';
    if (!delimiter) {
      const firstLine = clean.split(/\r?\n/)[0] || '';
      const commas = (firstLine.match(/,/g) || []).length;
      const tabs = (firstLine.match(/\t/g) || []).length;
      const semis = (firstLine.match(/;/g) || []).length;
      delimiter = tabs > commas ? '\t' : (!commas && semis > 0 ? ';' : ',');
    }
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        if (clean[i + 1] === '\n') i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    const nonEmpty = rows.filter(r => r.length > 1 || (r.length === 1 && r[0].trim() !== ''));
    if (!nonEmpty.length) return [];
    if (opts && opts.header === false) return nonEmpty;
    const rawHeaders = nonEmpty[0].map((h, idx) => {
      const trimmed = String(h ?? '').trim();
      return trimmed || 'col_' + (idx + 1);
    });
    const seen = new Map();
    const headers = rawHeaders.map(h => {
      const count = (seen.get(h) || 0) + 1;
      seen.set(h, count);
      return count === 1 ? h : h + '_' + count;
    });
    const out = [];
    for (let r = 1; r < nonEmpty.length; r++) {
      const rec = {};
      for (let c = 0; c < headers.length; c++) {
        rec[headers[c]] = c < nonEmpty[r].length ? nonEmpty[r][c] : '';
      }
      out.push(rec);
    }
    return out;
  }

  function stringifyCsvRows(rows, columns) {
    if (!Array.isArray(rows) || !rows.length) return '';
    const escCell = value => {
      const s = String(value ?? '');
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    if (Array.isArray(rows[0])) {
      return rows.map(r => r.map(escCell).join(',')).join('\n') + '\n';
    }
    const cols = Array.isArray(columns) && columns.length
      ? columns.map(String)
      : [...new Set(rows.flatMap(r => (r && typeof r === 'object' ? Object.keys(r) : [])))];
    const lines = [cols.map(escCell).join(',')];
    for (const item of rows) {
      lines.push(cols.map(c => escCell(item && typeof item === 'object' ? item[c] : '')).join(','));
    }
    return lines.join('\n') + '\n';
  }

  const finiteNums = values => (Array.isArray(values) ? values.filter(v => typeof v === 'number' && Number.isFinite(v)) : []);
  const statsApi = {
    sum(values) { return finiteNums(values).reduce((a, b) => a + b, 0); },
    mean(values) { const xs = finiteNums(values); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; },
    median(values) {
      const xs = [...finiteNums(values)].sort((a, b) => a - b);
      if (!xs.length) return 0;
      const mid = Math.floor(xs.length / 2);
      return xs.length % 2 === 0 ? (xs[mid - 1] + xs[mid]) / 2 : xs[mid];
    },
    min(values) { const xs = finiteNums(values); return xs.length ? Math.min(...xs) : 0; },
    max(values) { const xs = finiteNums(values); return xs.length ? Math.max(...xs) : 0; },
    percentile(values, p) {
      const xs = [...finiteNums(values)].sort((a, b) => a - b);
      if (!xs.length) return 0;
      const clamped = Math.max(0, Math.min(100, Number(p) || 0)) / 100;
      const idx = clamped * (xs.length - 1);
      const lo = Math.floor(idx), hi = Math.ceil(idx);
      return lo === hi ? xs[lo] : xs[lo] + (xs[hi] - xs[lo]) * (idx - lo);
    },
    round(value, decimals = 2) {
      const factor = 10 ** Math.max(0, Math.min(10, Math.floor(Number(decimals) || 0)));
      return Math.round(Number(value) * factor) / factor;
    },
  };

  function normalizeSeries(opts) {
    const labels = Array.isArray(opts?.labels) ? opts.labels.map(String) : [];
    if (Array.isArray(opts?.series) && opts.series.length) {
      return {
        labels,
        series: opts.series.map((s, idx) => ({
          name: String(s?.name ?? ('Series ' + (idx + 1))),
          values: Array.isArray(s?.values) ? s.values.map(v => (Number.isFinite(Number(v)) ? Number(v) : 0)) : [],
          color: PALETTE[idx % PALETTE.length],
        })),
      };
    }
    return {
      labels,
      series: [{
        name: String(opts?.seriesName ?? 'Value'),
        values: Array.isArray(opts?.values) ? opts.values.map(v => (Number.isFinite(Number(v)) ? Number(v) : 0)) : [],
        color: PALETTE[0],
      }],
    };
  }

  function niceBounds(values) {
    const minVal = Math.min(0, ...values);
    const maxVal = Math.max(0, ...values);
    const span = maxVal - minVal || 1;
    const paddedMax = maxVal > 0 ? maxVal + span * 0.08 : 0;
    const paddedMin = minVal < 0 ? minVal - span * 0.08 : 0;
    return { min: paddedMin, max: paddedMax === paddedMin ? paddedMin + 1 : paddedMax };
  }

  function headerSvg(width, title, subtitle) {
    let out = '<rect x="0" y="0" width="' + width + '" height="100%" fill="#fbf8f2"/>';
    if (title) {
      out += '<text x="36" y="38" font-family="' + FONT_FAMILY + '" font-size="20" font-weight="700" fill="#17182b">' + escXml(title.slice(0, 90)) + '</text>';
    }
    if (subtitle) {
      out += '<text x="36" y="' + (title ? 60 : 38) + '" font-family="' + FONT_FAMILY + '" font-size="13" fill="#52556b">' + escXml(subtitle.slice(0, 110)) + '</text>';
    }
    return out;
  }

  const chartsApi = {
    bar(opts = {}) {
      const width = Math.max(480, Math.min(1200, Math.floor(Number(opts.width) || 800)));
      const { labels, series } = normalizeSeries(opts);
      const height = Math.max(360, Math.min(1200, Math.floor(Number(opts.height) || (opts.horizontal ? Math.max(420, labels.length * 42 + 120) : 480))));
      const prefix = typeof opts.valuePrefix === 'string' ? opts.valuePrefix : '';
      const suffix = typeof opts.valueSuffix === 'string' ? opts.valueSuffix : '';
      const hasLegend = series.length > 1;
      const top = (opts.title ? 48 : 18) + (opts.subtitle ? 24 : 0) + (hasLegend ? 28 : 12);
      const bottom = opts.horizontal ? 44 : 68;
      const left = opts.horizontal ? 150 : 78;
      const right = 34;
      const plotW = Math.max(120, width - left - right);
      const plotH = Math.max(120, height - top - bottom);
      const allVals = series.flatMap(s => s.values);
      const { min, max } = niceBounds(allVals);
      const parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
        headerSvg(width, opts.title, opts.subtitle),
      ];
      if (hasLegend) {
        let lx = 36;
        const ly = (opts.title ? 46 : 24) + (opts.subtitle ? 22 : 0);
        for (const s of series) {
          parts.push('<rect x="' + lx + '" y="' + (ly - 9) + '" width="11" height="11" rx="2" fill="' + s.color + '"/>');
          parts.push('<text x="' + (lx + 16) + '" y="' + ly + '" font-family="' + FONT_FAMILY + '" font-size="12" fill="#17182b">' + escXml(s.name.slice(0, 28)) + '</text>');
          lx += Math.min(160, s.name.length * 7.5 + 34);
        }
      }
      const ticks = 4;
      if (opts.horizontal) {
        const zeroX = left + ((0 - min) / (max - min)) * plotW;
        for (let t = 0; t <= ticks; t++) {
          const val = min + (t / ticks) * (max - min);
          const x = left + (t / ticks) * plotW;
          parts.push('<line x1="' + x.toFixed(1) + '" y1="' + top + '" x2="' + x.toFixed(1) + '" y2="' + (top + plotH) + '" stroke="#e6dfd1" stroke-width="1"/>');
          parts.push('<text x="' + x.toFixed(1) + '" y="' + (top + plotH + 20) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" fill="#52556b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
        }
        const groupH = plotH / Math.max(1, labels.length);
        const barH = Math.max(8, Math.min(30, (groupH * 0.72) / series.length));
        for (let i = 0; i < labels.length; i++) {
          const cy = top + i * groupH + groupH / 2;
          parts.push('<text x="' + (left - 10) + '" y="' + (cy + 4).toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="12" fill="#17182b">' + escXml(labels[i].slice(0, 22)) + '</text>');
          for (let si = 0; si < series.length; si++) {
            const val = series[si].values[i] ?? 0;
            const xVal = left + ((val - min) / (max - min)) * plotW;
            const bx = Math.min(zeroX, xVal);
            const bw = Math.max(1, Math.abs(xVal - zeroX));
            const by = top + i * groupH + (groupH - barH * series.length) / 2 + si * barH;
            const color = series.length === 1 ? PALETTE[i % PALETTE.length] : series[si].color;
            parts.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (barH - 2).toFixed(1) + '" rx="3" fill="' + color + '"/>');
          }
        }
      } else {
        const zeroY = top + plotH - ((0 - min) / (max - min)) * plotH;
        for (let t = 0; t <= ticks; t++) {
          const val = min + (t / ticks) * (max - min);
          const y = top + plotH - (t / ticks) * plotH;
          parts.push('<line x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (left + plotW) + '" y2="' + y.toFixed(1) + '" stroke="' + (Math.abs(val) < 1e-9 ? '#b8af9e' : '#e6dfd1') + '" stroke-width="1"/>');
          parts.push('<text x="' + (left - 10) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="11" fill="#52556b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
        }
        const groupW = plotW / Math.max(1, labels.length);
        const barW = Math.max(8, Math.min(54, (groupW * 0.68) / series.length));
        const maxLabels = Math.max(2, Math.floor(plotW / 70));
        const step = Math.max(1, Math.ceil(labels.length / maxLabels));
        for (let i = 0; i < labels.length; i++) {
          const gx = left + i * groupW;
          for (let si = 0; si < series.length; si++) {
            const val = series[si].values[i] ?? 0;
            const yVal = top + plotH - ((val - min) / (max - min)) * plotH;
            const by = Math.min(zeroY, yVal);
            const bh = Math.max(1, Math.abs(zeroY - yVal));
            const bx = gx + (groupW - barW * series.length) / 2 + si * barW;
            const color = series.length === 1 ? PALETTE[0] : series[si].color;
            parts.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + Math.max(2, barW - 2).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3" fill="' + color + '"/>');
            if (series.length === 1 && labels.length <= 10) {
              parts.push('<text x="' + (bx + (barW - 2) / 2).toFixed(1) + '" y="' + (by - 6).toFixed(1) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" font-weight="600" fill="#17182b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
            }
          }
          if (i % step === 0) {
            parts.push('<text x="' + (gx + groupW / 2).toFixed(1) + '" y="' + (top + plotH + 22) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" fill="#17182b">' + escXml(labels[i].slice(0, 14)) + '</text>');
          }
        }
      }
      parts.push('</svg>');
      return parts.join('\n');
    },

    line(opts = {}) {
      const width = Math.max(480, Math.min(1200, Math.floor(Number(opts.width) || 800)));
      const height = Math.max(360, Math.min(1000, Math.floor(Number(opts.height) || 480)));
      const { labels, series } = normalizeSeries(opts);
      const prefix = typeof opts.valuePrefix === 'string' ? opts.valuePrefix : '';
      const suffix = typeof opts.valueSuffix === 'string' ? opts.valueSuffix : '';
      const hasLegend = series.length > 1;
      const top = (opts.title ? 48 : 18) + (opts.subtitle ? 24 : 0) + (hasLegend ? 28 : 12);
      const bottom = 64, left = 78, right = 34;
      const plotW = Math.max(120, width - left - right);
      const plotH = Math.max(120, height - top - bottom);
      const allVals = series.flatMap(s => s.values);
      const minRaw = allVals.length ? Math.min(...allVals) : 0;
      const maxRaw = allVals.length ? Math.max(...allVals) : 1;
      const span = maxRaw - minRaw || Math.abs(maxRaw) * 0.1 || 1;
      const min = minRaw >= 0 && minRaw < maxRaw * 0.25 ? 0 : minRaw - span * 0.1;
      const max = maxRaw + span * 0.1;
      const parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
        headerSvg(width, opts.title, opts.subtitle),
      ];
      if (hasLegend) {
        let lx = 36;
        const ly = (opts.title ? 46 : 24) + (opts.subtitle ? 22 : 0);
        for (const s of series) {
          parts.push('<circle cx="' + (lx + 5) + '" cy="' + (ly - 4) + '" r="4.5" fill="' + s.color + '"/>');
          parts.push('<text x="' + (lx + 15) + '" y="' + ly + '" font-family="' + FONT_FAMILY + '" font-size="12" fill="#17182b">' + escXml(s.name.slice(0, 28)) + '</text>');
          lx += Math.min(160, s.name.length * 7.5 + 34);
        }
      }
      const ticks = 4;
      for (let t = 0; t <= ticks; t++) {
        const val = min + (t / ticks) * (max - min);
        const y = top + plotH - (t / ticks) * plotH;
        parts.push('<line x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (left + plotW) + '" y2="' + y.toFixed(1) + '" stroke="#e6dfd1" stroke-width="1"/>');
        parts.push('<text x="' + (left - 10) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="11" fill="#52556b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
      }
      const n = Math.max(1, labels.length);
      const xAt = i => n === 1 ? left + plotW / 2 : left + (i / (n - 1)) * plotW;
      const yAt = v => top + plotH - ((v - min) / (max - min)) * plotH;
      const step = Math.max(1, Math.ceil(labels.length / Math.max(2, Math.floor(plotW / 80))));
      for (let i = 0; i < labels.length; i += step) {
        parts.push('<text x="' + xAt(i).toFixed(1) + '" y="' + (top + plotH + 22) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" fill="#17182b">' + escXml(labels[i].slice(0, 14)) + '</text>');
      }
      for (const s of series) {
        const pts = s.values.map((v, i) => xAt(i).toFixed(1) + ',' + yAt(v).toFixed(1)).join(' ');
        if (s.values.length > 1) {
          parts.push('<polyline fill="none" stroke="' + s.color + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="' + pts + '"/>');
        }
        if (s.values.length <= 24) {
          for (let i = 0; i < s.values.length; i++) {
            parts.push('<circle cx="' + xAt(i).toFixed(1) + '" cy="' + yAt(s.values[i]).toFixed(1) + '" r="4" fill="#fbf8f2" stroke="' + s.color + '" stroke-width="2.5"/>');
          }
        }
      }
      parts.push('</svg>');
      return parts.join('\n');
    },

    pie(opts = {}) {
      const width = Math.max(480, Math.min(1200, Math.floor(Number(opts.width) || 800)));
      const height = Math.max(360, Math.min(1000, Math.floor(Number(opts.height) || 460)));
      const labels = Array.isArray(opts.labels) ? opts.labels.map(String) : [];
      const values = Array.isArray(opts.values) ? opts.values.map(v => Math.max(0, Number(v) || 0)) : [];
      const prefix = typeof opts.valuePrefix === 'string' ? opts.valuePrefix : '';
      const suffix = typeof opts.valueSuffix === 'string' ? opts.valueSuffix : '';
      const total = values.reduce((a, b) => a + b, 0) || 1;
      const top = (opts.title ? 48 : 20) + (opts.subtitle ? 22 : 0);
      const radius = Math.min(width * 0.24, (height - top - 32) * 0.44);
      const cx = Math.max(radius + 48, width * 0.31);
      const cy = top + (height - top) / 2;
      const innerR = opts.donut === false ? 0 : radius * 0.54;
      const parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
        headerSvg(width, opts.title, opts.subtitle),
      ];
      let angle = -Math.PI / 2;
      for (let i = 0; i < values.length; i++) {
        const val = values[i];
        if (val <= 0) continue;
        const frac = val / total;
        const sweep = Math.min(Math.PI * 2 - 0.0001, frac * Math.PI * 2);
        const a0 = angle;
        const a1 = angle + sweep;
        angle += frac * Math.PI * 2;
        const large = sweep > Math.PI ? 1 : 0;
        const x0 = cx + radius * Math.cos(a0), y0 = cy + radius * Math.sin(a0);
        const x1 = cx + radius * Math.cos(a1), y1 = cy + radius * Math.sin(a1);
        const color = PALETTE[i % PALETTE.length];
        let d;
        if (innerR > 0) {
          const ix0 = cx + innerR * Math.cos(a1), iy0 = cy + innerR * Math.sin(a1);
          const ix1 = cx + innerR * Math.cos(a0), iy1 = cy + innerR * Math.sin(a0);
          d = 'M ' + x0.toFixed(2) + ' ' + y0.toFixed(2) + ' A ' + radius.toFixed(2) + ' ' + radius.toFixed(2) + ' 0 ' + large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' L ' + ix0.toFixed(2) + ' ' + iy0.toFixed(2) + ' A ' + innerR.toFixed(2) + ' ' + innerR.toFixed(2) + ' 0 ' + large + ' 0 ' + ix1.toFixed(2) + ' ' + iy1.toFixed(2) + ' Z';
        } else {
          d = 'M ' + cx.toFixed(2) + ' ' + cy.toFixed(2) + ' L ' + x0.toFixed(2) + ' ' + y0.toFixed(2) + ' A ' + radius.toFixed(2) + ' ' + radius.toFixed(2) + ' 0 ' + large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' Z';
        }
        parts.push('<path d="' + d + '" fill="' + color + '" stroke="#fbf8f2" stroke-width="2"/>');
      }
      if (innerR > 0) {
        parts.push('<text x="' + cx.toFixed(1) + '" y="' + (cy + 5).toFixed(1) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="15" font-weight="700" fill="#17182b">' + escXml(fmtNum(total, prefix, suffix)) + '</text>');
      }
      const legX = cx + radius + 42;
      let legY = Math.max(top + 24, cy - Math.min(values.length, 10) * 14);
      for (let i = 0; i < Math.min(values.length, 10); i++) {
        const pct = ((values[i] / total) * 100).toFixed(1) + '%';
        const label = (labels[i] || ('Item ' + (i + 1))).slice(0, 22);
        parts.push('<rect x="' + legX.toFixed(1) + '" y="' + (legY - 10).toFixed(1) + '" width="12" height="12" rx="2.5" fill="' + PALETTE[i % PALETTE.length] + '"/>');
        parts.push('<text x="' + (legX + 20).toFixed(1) + '" y="' + legY.toFixed(1) + '" font-family="' + FONT_FAMILY + '" font-size="12.5" font-weight="600" fill="#17182b">' + escXml(label) + '</text>');
        parts.push('<text x="' + (width - 36) + '" y="' + legY.toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="12" fill="#52556b">' + escXml(fmtNum(values[i], prefix, suffix) + ' (' + pct + ')') + '</text>');
        legY += 28;
      }
      parts.push('</svg>');
      return parts.join('\n');
    },
  };

  class SandboxURLSearchParams {
    constructor(init = '') {
      this._entries = [];
      if (typeof init === 'string') {
        const s = init.startsWith('?') ? init.slice(1) : init;
        if (s) {
          for (const part of s.split('&')) {
            if (!part) continue;
            const eq = part.indexOf('=');
            const k = eq >= 0 ? part.slice(0, eq) : part;
            const v = eq >= 0 ? part.slice(eq + 1) : '';
            this._entries.push([decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' '))]);
          }
        }
      } else if (init && typeof init[Symbol.iterator] === 'function') {
        for (const pair of init) {
          if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError('Invalid URLSearchParams entry.');
          this._entries.push([String(pair[0]), String(pair[1])]);
        }
      } else if (init && typeof init === 'object') {
        for (const [k, v] of Object.entries(init)) this._entries.push([String(k), String(v)]);
      }
    }
    get size() { return this._entries.length; }
    append(name, value) { this._entries.push([String(name), String(value)]); }
    delete(name) { const n = String(name); this._entries = this._entries.filter(([k]) => k !== n); }
    get(name) { const n = String(name); const hit = this._entries.find(([k]) => k === n); return hit ? hit[1] : null; }
    getAll(name) { const n = String(name); return this._entries.filter(([k]) => k === n).map(([, v]) => v); }
    has(name) { const n = String(name); return this._entries.some(([k]) => k === n); }
    set(name, value) {
      const n = String(name), v = String(value);
      let replaced = false;
      this._entries = this._entries.filter(([k]) => {
        if (k !== n) return true;
        if (!replaced) { replaced = true; return true; }
        return false;
      });
      if (replaced) {
        const item = this._entries.find(([k]) => k === n);
        if (item) item[1] = v;
      } else {
        this._entries.push([n, v]);
      }
    }
    entries() { return this._entries[Symbol.iterator](); }
    keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
    values() { return this._entries.map(([, v]) => v)[Symbol.iterator](); }
    forEach(cb, thisArg) { for (const [k, v] of this._entries) cb.call(thisArg, v, k, this); }
    [Symbol.iterator]() { return this.entries(); }
    toString() {
      return this._entries
        .map(([k, v]) => encodeURIComponent(k).replace(/%20/g, '+') + '=' + encodeURIComponent(v).replace(/%20/g, '+'))
        .join('&');
    }
  }

  function readTextFile(name) {
    return invoke('read', name);
  }
  function readJson(name) {
    return __jsonParse(readTextFile(name));
  }
  function readCsv(name, opts) {
    return parseCsvText(readTextFile(name), opts);
  }
  function writeFile(filename, content) {
    const text = typeof content === 'string' ? content : __jsonStringify(content, null, 2);
    return invoke('write', filename, text);
  }
  function writeChart(filename, svgMarkup) {
    return invoke('writeChart', filename, svgMarkup);
  }

  const parsedInput = __jsonParse(initialDataJson);
  delete parsedInput.__timeoutMs;

  globalThis.input = parsedInput;
  globalThis.URLSearchParams = SandboxURLSearchParams;
  globalThis.console = Object.freeze({
    log: (...a) => { invoke('stdout', formatArgs(a)); },
    info: (...a) => { invoke('stdout', formatArgs(a)); },
    warn: (...a) => { invoke('stderr', formatArgs(a)); },
    error: (...a) => { invoke('stderr', formatArgs(a)); },
  });
  globalThis.readTextFile = readTextFile;
  globalThis.readJson = readJson;
  globalThis.readCsv = readCsv;
  globalThis.csv = Object.freeze({ parse: parseCsvText, stringify: stringifyCsvRows });
  globalThis.stats = Object.freeze(statsApi);
  globalThis.charts = Object.freeze(chartsApi);
  globalThis.writeFile = writeFile;
  globalThis.writeChart = writeChart;

  return function serializeOutcome(val) {
    return __jsonStringify({ ok: true, result: val === undefined ? null : val });
  };
})
`;

/**
 * Self-contained Node script executed inside the sandbox
 * (`--permission --allow-fs-read=<workDir> --allow-fs-write=<workDir> --disallow-code-generation-from-strings --max-old-space-size=256 --no-addons`).
 * Never exposes host-realm functions, objects, or Error instances into the VM context;
 * all helpers live inside the VM realm and talk to host I/O only through a private
 * primitive-string bridge closure.
 */
const SANDBOX_RUNNER_SCRIPT =
  String.raw`
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const workDir = process.cwd();
const inputsDir = join(workDir, 'inputs');
const outputsDir = join(workDir, 'outputs');
mkdirSync(outputsDir, { recursive: true });

const rawDataJson = readFileSync(join(workDir, '_data.json'), 'utf8');
const rawUserCode = readFileSync(join(workDir, '_user.js'), 'utf8');
const timeoutMs = Math.max(100, Math.min(15000, Number(JSON.parse(rawDataJson).__timeoutMs || 8000)));

// Remove all host environment variables before evaluating untrusted script code.
for (const key of Object.keys(process.env)) {
  delete process.env[key];
}

const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const ALLOWED_EXTS = new Set(['csv', 'json', 'txt', 'md', 'markdown', 'ics', 'svg']);
function assertSafeFilename(name) {
  if (typeof name !== 'string') throw new Error('Filename must be a string.');
  const trimmed = name.trim();
  if (!SAFE_NAME.test(trimmed) || trimmed.includes('..') || trimmed.startsWith('.') || trimmed.startsWith('_')) {
    throw new Error('Invalid filename: ' + trimmed);
  }
  return trimmed;
}

const writtenFiles = new Set();

function writeSandboxFile(filename, content) {
  const safe = assertSafeFilename(filename);
  const extMatch = /\.([a-z0-9]{1,10})$/i.exec(safe);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error('Unsupported output extension. Allowed: csv, json, txt, md, ics, svg.');
  }
  if (!writtenFiles.has(safe) && writtenFiles.size >= 4) {
    throw new Error('At most 4 output files can be written per run.');
  }
  const text = typeof content === 'string' ? content : '';
  if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) {
    throw new Error('Output file exceeds 4 MiB limit.');
  }
  writeFileSync(join(outputsDir, safe), text, 'utf8');
  writtenFiles.add(safe);
  return safe;
}

// Primitive-string-only host bridge: never returns objects/functions and never throws host Errors into the VM.
function hostCall(op, arg1, arg2) {
  try {
    if (op === 'stdout') {
      process.stdout.write(String(arg1 ?? '') + '\n');
      return '{"ok":true}';
    }
    if (op === 'stderr') {
      process.stderr.write(String(arg1 ?? '') + '\n');
      return '{"ok":true}';
    }
    if (op === 'read') {
      const safe = assertSafeFilename(arg1);
      const full = join(inputsDir, safe);
      if (!existsSync(full)) return JSON.stringify({ ok: false, error: 'Input file not found: ' + safe });
      return JSON.stringify({ ok: true, value: readFileSync(full, 'utf8') });
    }
    if (op === 'write') {
      return JSON.stringify({ ok: true, value: writeSandboxFile(arg1, arg2) });
    }
    if (op === 'writeChart') {
      const safe = assertSafeFilename(arg1);
      const target = /\.svg$/i.test(safe) ? safe : safe.replace(/\.[^.]+$/, '') + '.svg';
      return JSON.stringify({ ok: true, value: writeSandboxFile(target, arg2) });
    }
    return JSON.stringify({ ok: false, error: 'Unsupported sandbox operation.' });
  } catch (err) {
    const msg = err && typeof err === 'object' && typeof err.message === 'string' ? err.message : String(err);
    return JSON.stringify({ ok: false, error: msg.slice(0, 500) });
  }
}

const VM_BOOTSTRAP = ` +
  JSON.stringify(SANDBOX_VM_BOOTSTRAP) +
  String.raw`;

const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
const initVm = vm.runInContext(VM_BOOTSTRAP, ctx);
const serializeOutcome = initVm(hostCall, rawDataJson);

try {
  const script = new vm.Script('(async () => {\n' + rawUserCode + '\n})()', { filename: 'user.js' });
  const returned = await script.runInContext(ctx, { timeout: timeoutMs });
  const serializedResult = serializeOutcome(returned);
  writeFileSync(join(outputsDir, '_result.json'), serializedResult, 'utf8');
} catch (err) {
  let msg = 'Execution failed.';
  try {
    msg = err && typeof err === 'object' && typeof err.message === 'string' ? err.message : String(err);
  } catch {
    msg = 'Execution failed.';
  }
  writeFileSync(join(outputsDir, '_result.json'), JSON.stringify({ ok: false, error: msg.slice(0, 1000) }), 'utf8');
}
`;

export async function executeCodeLocally(
  input: CodeSandboxInput,
  options: { useBwrap?: UseBwrapMode; bwrapBinary?: string; signal?: AbortSignal } = {},
): Promise<CodeSandboxOutput> {
  const started = Date.now();
  if (!input || typeof input.code !== 'string' || !input.code.trim() || input.code.length > MAX_CODE_CHARS) {
    throw new Error(`Code must be a non-empty script of at most ${MAX_CODE_CHARS} characters.`);
  }
  const timeoutMs = Math.max(
    500,
    Math.min(MAX_CODE_TIMEOUT_MS, Math.floor(input.timeoutMs ?? DEFAULT_CODE_TIMEOUT_MS)),
  );
  const stagedData = {
    collections: input.data?.collections && typeof input.data.collections === 'object' ? input.data.collections : {},
    params: input.data?.params && typeof input.data.params === 'object' ? input.data.params : {},
    files: (input.files ?? []).map(file => ({
      name: validateSandboxFilename(file.name),
      size: Buffer.byteLength(file.content ?? '', 'utf8'),
    })),
    __timeoutMs: timeoutMs,
  };
  const dataJson = JSON.stringify(stagedData);
  if (Buffer.byteLength(dataJson, 'utf8') > MAX_INPUT_DATA_BYTES) {
    throw new Error('Input records and parameters exceed the 4 MiB sandbox limit.');
  }
  const files = input.files ?? [];
  if (files.length > MAX_INPUT_FILES) {
    throw new Error(`At most ${MAX_INPUT_FILES} input files may be staged per run.`);
  }
  let totalFileBytes = 0;
  for (const file of files) {
    validateSandboxFilename(file.name);
    if (typeof file.content !== 'string') throw new Error('Input file content must be UTF-8 text.');
    const size = Buffer.byteLength(file.content, 'utf8');
    if (size > MAX_INPUT_FILE_BYTES) throw new Error(`Input file ${file.name} exceeds 2 MiB.`);
    totalFileBytes += size;
  }
  if (totalFileBytes > MAX_INPUT_FILES_TOTAL_BYTES) {
    throw new Error('Combined input files exceed 4 MiB.');
  }

  const rawRootDir = await mkdtemp(join(tmpdir(), 'briand-code-'));
  const rootDir = await realpath(rawRootDir).catch(() => rawRootDir);
  try {
    const layout = resolveWorkerLotLayout(join(rootDir, 'lots'), 1, 'code-sandbox');
    const fsModule = await import('node:fs/promises');
    await fsModule.mkdir(join(layout.workDir, 'inputs'), { recursive: true, mode: 0o700 });
    await fsModule.mkdir(join(layout.workDir, 'outputs'), { recursive: true, mode: 0o700 });
    await writeFile(join(layout.workDir, '_data.json'), dataJson, 'utf8');
    await writeFile(join(layout.workDir, '_user.js'), input.code, 'utf8');
    await writeFile(join(layout.workDir, '_runner.mjs'), SANDBOX_RUNNER_SCRIPT, 'utf8');
    for (const file of files) {
      const safe = validateSandboxFilename(file.name);
      await writeFile(join(layout.workDir, 'inputs', safe), file.content, 'utf8');
    }

    const bwrapMode = normalizeUseBwrapOption(options.useBwrap);
    const willUseBwrap =
      bwrapMode === 'required' || (bwrapMode === 'auto' && (await detectBubblewrapAvailable(options.bwrapBinary)));
    const sandboxWorkDir = willUseBwrap ? '/workspace' : layout.workDir;

    let execResult;
    try {
      execResult = await executeWorkerLotCommand(
        layout,
        [
          process.execPath,
          '--permission',
          `--allow-fs-read=${sandboxWorkDir}`,
          `--allow-fs-write=${sandboxWorkDir}`,
          '--disallow-code-generation-from-strings',
          '--max-old-space-size=256',
          '--no-addons',
          '_runner.mjs',
        ],
        {
          timeoutMs,
          maxOutputBytes: 65_536,
          useBwrap: options.useBwrap,
          bwrapBinary: options.bwrapBinary,
          signal: options.signal,
        },
      );
    } catch (err) {
      if (err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_TIMEOUT') {
        return {
          ok: false,
          stdout: '',
          stderr: '',
          files: [],
          durationMs: Date.now() - started,
          error: `Script timed out after ${timeoutMs}ms.`,
        };
      }
      throw err;
    }

    const outputsDir = join(layout.workDir, 'outputs');
    let parsedResult: { ok?: boolean; result?: unknown; error?: string } | undefined;
    try {
      const rawRes = await readFile(join(outputsDir, '_result.json'), 'utf8');
      parsedResult = JSON.parse(rawRes) as { ok?: boolean; result?: unknown; error?: string };
    } catch {
      parsedResult = {
        ok: false,
        error: execResult.stderr.trim() || `Sandbox process exited with code ${execResult.exitCode}.`,
      };
    }

    let resultVal = parsedResult.result;
    if (resultVal !== undefined) {
      const serialized = JSON.stringify(resultVal);
      if (serialized && Buffer.byteLength(serialized, 'utf8') > MAX_RESULT_JSON_BYTES) {
        resultVal = {
          truncated: true,
          note: 'Result JSON exceeded 32 KiB; write large outputs using writeFile() instead.',
          preview: serialized.slice(0, 4000),
        };
      }
    }

    const outputFiles: CodeSandboxOutputFile[] = [];
    if (parsedResult.ok) {
      const names = (await readdir(outputsDir)).filter(name => name !== '_result.json').slice(0, MAX_OUTPUT_FILES);
      for (const name of names) {
        const bytes = await readFile(join(outputsDir, name));
        if (!bytes.byteLength || bytes.byteLength > MAX_OUTPUT_FILE_BYTES) continue;
        if (/\.svg$/i.test(name)) {
          const rasterized = await rasterizeSvgToPng(bytes.toString('utf8'));
          const stem = name.replace(/\.svg$/i, '') || 'chart';
          outputFiles.push({
            filename: attachmentFilename(`${stem}.png`),
            mimeType: 'image/png',
            data: rasterized.bytes.toString('base64'),
            size: rasterized.bytes.byteLength,
          });
        } else {
          const validatedMime = validateBackgroundTextAttachment(bytes, 'application/octet-stream', name);
          if (!validatedMime || !(ALLOWED_BACKGROUND_TEXT_MIMES as readonly string[]).includes(validatedMime)) {
            throw new Error(`Unsupported generated file type: ${name}`);
          }
          outputFiles.push({
            filename: attachmentFilename(name),
            mimeType: validatedMime,
            data: bytes.toString('base64'),
            size: bytes.byteLength,
          });
        }
      }
    }

    return {
      ok: Boolean(parsedResult.ok),
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      ...(parsedResult.ok ? { result: resultVal } : { error: parsedResult.error || 'Execution failed.' }),
      files: outputFiles,
      durationMs: Math.max(1, Date.now() - started),
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
}

export class LocalCodeSandboxRunner implements CodeSandboxRunner {
  constructor(private readonly options: { useBwrap?: UseBwrapMode; bwrapBinary?: string } = {}) {}
  run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput> {
    return executeCodeLocally(input, { ...this.options, signal });
  }
}

export class RemoteCodeSandboxRunner implements CodeSandboxRunner {
  constructor(private readonly options: { remoteUrl: string; fetch?: typeof fetch; timeoutMs?: number }) {}

  async run(input: CodeSandboxInput, signal?: AbortSignal): Promise<CodeSandboxOutput> {
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 25_000);
    const merged = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await (this.options.fetch ?? fetch)(this.options.remoteUrl, {
      method: 'POST',
      signal: merged,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    let parsed: { ok?: boolean; output?: CodeSandboxOutput; error?: string };
    try {
      parsed = JSON.parse(text) as { ok?: boolean; output?: CodeSandboxOutput; error?: string };
    } catch {
      throw new Error(`Remote code sandbox returned invalid response (${response.status}).`);
    }
    if (!response.ok || !parsed.ok || !parsed.output) {
      throw new Error(parsed.error || `Remote code sandbox failed (${response.status}).`);
    }
    return parsed.output;
  }
}
