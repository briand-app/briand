import { SANDBOX_VM_CHARTS_SCRIPT } from './vm-charts.js';

const SANDBOX_VM_BOOTSTRAP =
  String.raw`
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
` +
  SANDBOX_VM_CHARTS_SCRIPT +
  String.raw`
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

  function readTextFile(name) { return invoke('read', name); }
  function readJson(name) { return __jsonParse(readTextFile(name)); }
  function readCsv(name, opts) { return parseCsvText(readTextFile(name), opts); }
  function writeFile(filename, content) {
    const text = typeof content === 'string' ? content : __jsonStringify(content, null, 2);
    return invoke('write', filename, text);
  }
  function writeChart(filename, svgMarkup) { return invoke('writeChart', filename, svgMarkup); }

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
export const SANDBOX_RUNNER_SCRIPT =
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
