import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildHostShell } from './build-host.mjs';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import standalone from 'ajv/dist/standalone/index.js';
import ts from 'typescript';

// Application-owned build script. Generated apps supply App.tsx and styles.css;
// they cannot replace scripts, plugins, package metadata or dependencies.

/** Something the app's author must change. Reported as its message alone: the author
 * is a model repairing its own source, and a stack trace of this script only misleads it. */
class AppSourceError extends Error {}
const stop = error => {
  process.stderr.write(error instanceof AppSourceError ? `${error.message}\n` : `${String(error?.stack ?? error)}\n`);
  process.exit(1);
};
process.on('uncaughtException', stop);
process.on('unhandledRejection', stop);

const allowedImports = new Set(
  'react react/jsx-runtime react-dom react-dom/client @enbox/react @enbox/api @enbox/browser ./runtime recharts leaflet leaflet/dist/leaflet.css lucide-react'.split(
    ' ',
  ),
);

// Kept standalone for exported source.zip builds; verified 1-to-1 against
// CURATED_PUBLIC_SERVICE_HOSTS and CURATED_PUBLIC_SERVICE_SUFFIXES in @briand/shared/public-services.
const CURATED_PUBLIC_SERVICE_HOSTS = new Set([
  'server.arcgisonline.com',
  'geocode.arcgis.com',
  'photon.komoot.io',
  'geocoding-api.open-meteo.com',
  'api.open-meteo.com',
  'router.project-osrm.org',
  'api.frankfurter.dev',
  'date.nager.at',
  'en.wikipedia.org',
  'openlibrary.org',
  // Companion cover-art host documented in openlibrary-books notes (packages/shared/src/public-services.ts)
  'covers.openlibrary.org',
  'itunes.apple.com',
  'api.coinbase.com',
  'api.sunrise-sunset.org',
]);

const CURATED_PUBLIC_SERVICE_SUFFIXES = ['.tile.openstreetmap.fr', '.wikipedia.org'];

const modules = JSON.parse(await readFile('modules.json', 'utf8'));
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));

const approvedExternalHosts = new Set(CURATED_PUBLIC_SERVICE_HOSTS);
for (const source of manifest.dataSources ?? []) {
  try {
    approvedExternalHosts.add(new URL(String(source.url).replace(/\{[^}]+\}/g, 'example')).hostname.toLowerCase());
  } catch {
    /* ignore malformed */
  }
}
const isApprovedExternalHost = host => {
  const lower = host.toLowerCase();
  return approvedExternalHosts.has(lower) || CURATED_PUBLIC_SERVICE_SUFFIXES.some(s => lower.endsWith(s));
};
const report = (problems, more = 0) => {
  throw new AppSourceError(problems.join('\n') + (more > 0 ? `\n…and ${more} more of the same kind.` : ''));
};

const disallowedElements = new Set(['script', 'object', 'embed']);
const disallowedGlobals = new Set(['eval', 'Function', 'importScripts', 'XMLHttpRequest']);
const directCallOnlyNetworkGlobals = new Set(['fetch', 'Request', 'WebSocket', 'EventSource']);
const GLOBAL_CONTAINERS = new Set(['globalThis', 'window', 'self', 'top', 'parent', 'frames']);
const BLOCKED_GLOBAL_PROPS = new Set(
  'fetch Request WebSocket EventSource XMLHttpRequest sendBeacon eval Function importScripts navigator'.split(' '),
);
const NETWORK_CTORS = new Set(['Request', 'WebSocket', 'EventSource']);
const URL_MUTATION_PROPS = new Set('href origin protocol host hostname port username password'.split(' '));
const KEYLESS_TILE_HINT =
  'Use keyless Esri ArcGIS tiles (https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x} — note {z}/{y}/{x} order) or OpenStreetMap HOT tiles (https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png) instead, and apply a CSS filter on .leaflet-tile-pane for dark mode.';
const UNVERIFIABLE_URL_MSG =
  'External network request URL cannot be statically verified. Use a literal URL for an approved public service, a relative path, or fetchDataSource()/useDataSource() for dynamic URLs.';
const NESTED_COLLECTION_MSG =
  'Nested collection requires a parent contextId. Call collection.within(parentContextId) for a selected parent, or use app.children(module, path, parentContextIds) for multiple parents.';
const blockedMapTileRules = [
  [
    /basemaps\.cartocdn\.com/i,
    'CARTO basemap tiles (basemaps.cartocdn.com) require an API key and render "API KEY REQUIRED" placeholders',
  ],
  [
    /tiles\.stadiamaps\.com|stamen-tiles[a-d-]*\.a\.ssl\.fastly\.net/i,
    'Stadia/Stamen map tiles require an API key or are retired',
  ],
  [/(?:api|tiles)\.mapbox\.com/i, 'Mapbox map tiles require an access token'],
  [/api\.maptiler\.com/i, 'MapTiler map tiles require an API key'],
  [/tile\.thunderforest\.com/i, 'Thunderforest map tiles require an API key'],
  [
    /maps\.googleapis\.com|(?:^|\/\/)mt[0-3]\.google\.com/i,
    'Google Maps API/tile endpoints require an API key or are restricted',
  ],
  [/maps\.wikimedia\.org/i, 'Wikimedia map tiles block external browser requests (HTTP 403)'],
];
const breakingCodes = new Set([
  2304, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2593, 2503, 2307, 2305, 2306, 2614, 2724, 2349, 2351, 2448, 2449,
  2450, 2451, 2300, 2393, 2604, 2657, 2693,
]);

// Compile standalone Ajv validators for writable bindings + collect strict schema property sets.
const writablePaths = new Set(
  manifest.bindings.filter(b => b.permissions.includes('write')).flatMap(b => b.paths.map(p => `${b.module}#${p}`)),
);
const validators = [];
const keys = [];
const strictSchemaKeys = new Map();
function collectSchemaKeys(node, schemas, target, rootSchema = node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (typeof node.$ref === 'string') {
    const [baseUri, fragment] = node.$ref.split('#');
    const targetRoot = baseUri ? schemas[baseUri] : rootSchema;
    if (targetRoot && typeof targetRoot === 'object') {
      const m = fragment ? /^\/(definitions|\$defs)\/([^/]+)$/.exec(fragment) : null;
      const refTarget = fragment ? (m ? targetRoot[m[1]]?.[decodeURIComponent(m[2])] : undefined) : targetRoot;
      if (refTarget) collectSchemaKeys(refTarget, schemas, target, targetRoot, seen);
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const key of Object.keys(node.properties)) target.add(key);
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(node[key]))
      for (const branch of node[key]) collectSchemaKeys(branch, schemas, target, rootSchema, seen);
  }
}

for (const module of modules) {
  for (const path of module.paths) {
    const schema = path.schemaUri ? module.schemas?.[path.schemaUri] : undefined;
    const key = `${module.definition.module}#${path.path}`;
    if (schema && typeof schema === 'object' && schema.additionalProperties === false && !schema.patternProperties) {
      const allowed = new Set();
      collectSchemaKeys(schema, module.schemas, allowed);
      if (allowed.size > 0) strictSchemaKeys.set(key, allowed);
    }
    if (!writablePaths.has(key) || !schema) continue;
    const ajv = schema.$schema?.includes('2020-12')
      ? new Ajv2020({ strict: false, code: { source: true }, allErrors: true })
      : new Ajv({ strict: false, code: { source: true }, allErrors: true });
    addFormats(ajv);
    for (const [id, candidate] of Object.entries(module.schemas)) {
      if (id !== schema.$id && id !== path.schemaUri) ajv.addSchema(candidate, id);
    }
    validators.push(
      `(()=>{const module={exports:{}};${standalone(ajv, ajv.compile(schema))};return module.exports;})()`,
    );
    keys.push(key);
  }
}

await writeFile(
  'src/compiled-validators.cjs',
  `const validators=[${validators.join(',')}];const keys=${JSON.stringify(keys)};exports.validateRecord=(module,path,data)=>{const validator=validators[keys.indexOf(module+'#'+path)];if(!validator)return{valid:false,errors:['Unknown module schema.']};return{valid:validator(data),errors:(validator.errors||[]).slice(0,10).map(e=>(e.instancePath||'/')+' '+e.message)}};`,
);
await writeFile(
  'src/compiled-validators.d.cts',
  'export function validateRecord(module:string,path:string,data:unknown):{valid:boolean;errors:string[]};',
);

const bindingByModule = new Map(
  manifest.bindings.map(b => [
    b.module,
    { paths: new Set(b.paths), writable: b.permissions.includes('write'), deletable: b.permissions.includes('delete') },
  ]),
);
const sourceIds = new Set((manifest.dataSources ?? []).map(s => s.id));

const unwrapExpr = expr => {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
};

const getGlobalOrNavigatorName = expr => {
  const u = unwrapExpr(expr);
  if (!u) return undefined;
  if (ts.isIdentifier(u)) return GLOBAL_CONTAINERS.has(u.text) || u.text === 'navigator' ? u.text : undefined;
  if (ts.isPropertyAccessExpression(u)) {
    const base = getGlobalOrNavigatorName(u.expression);
    if (base && (GLOBAL_CONTAINERS.has(u.name.text) || u.name.text === 'navigator')) return `${base}.${u.name.text}`;
  }
  return undefined;
};

const getCtorName = expr => {
  const ctor = unwrapExpr(expr);
  if (ts.isIdentifier(ctor)) return ctor.text;
  if (ts.isPropertyAccessExpression(ctor) && getGlobalOrNavigatorName(ctor.expression)) return ctor.name.text;
  return undefined;
};

const isTypeOnlyPosition = node => {
  for (let cur = node; cur?.parent; ) {
    const p = cur.parent;
    if (
      ts.isTypeNode(p) ||
      ts.isTypeReferenceNode(p) ||
      ts.isTypeQueryNode(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isExpressionWithTypeArguments(p)
    ) {
      return true;
    }
    if (ts.isQualifiedName(p) || ts.isPropertyAccessExpression(p)) cur = p;
    else break;
  }
  return false;
};

const breaks = d =>
  d.category === ts.DiagnosticCategory.Error &&
  (d.code < 2000 ||
    (d.code >= 17000 && d.code < 18000) ||
    breakingCodes.has(d.code) ||
    (d.code === 2339 &&
      /does not exist on type '(?:typeof |GuardedModuleStore')/.test(
        ts.flattenDiagnosticMessageText(d.messageText, ' '),
      )));

const appPath = resolve('src/App.tsx');

function analyzeApp(requiredWrites, checkWalletUi) {
  const config = ts.parseJsonConfigFileContent(
    JSON.parse(ts.sys.readFile(resolve('tsconfig.json'))),
    ts.sys,
    resolve('.'),
  );
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
  const appFile = program.getSourceFile(appPath);
  const checker = program.getTypeChecker();
  const appLines = appFile.text.split('\n');
  const lineOf = node => appFile.getLineAndCharacterOfPosition(node.getStart(appFile)).line + 1;
  const located = (line, msg) =>
    `App.tsx line ${line}: ${msg}\n    > ${(appLines[line - 1] ?? '').trim().slice(0, 160)}`;
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  const msgOf = d =>
    ts
      .flattenDiagnosticMessageText(d.messageText, ' ')
      .replace(/\s*(?:Do you need to|Try `npm)[\s\S]*$/, '')
      .slice(0, 300);

  if (
    diagnostics.some(
      d => d.file && d.file !== appFile && [2306, 1192, 2613, 2305].includes(d.code) && /App/.test(msgOf(d)),
    )
  ) {
    report([
      'App.tsx must be a module whose default export is the React component, for example: export default function App() { … }',
    ]);
  }
  const outside = diagnostics.filter(d => d.file !== appFile && d.category === ts.DiagnosticCategory.Error);
  if (outside.length) {
    throw new Error(
      ts.formatDiagnostics(outside, {
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getCanonicalFileName: name => name,
        getNewLine: () => '\n',
      }),
    );
  }

  const breakingProblems = [];
  const nestedErrorLines = new Set();
  for (const d of diagnostics) {
    if (d.file !== appFile) continue;
    const line = appFile.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
    if (breaks(d)) breakingProblems.push(located(line, msgOf(d)));
    else if (d.code === 2345 && /StoreCollectionFamily/.test(msgOf(d))) {
      nestedErrorLines.add(line);
      breakingProblems.push(located(line, NESTED_COLLECTION_MSG));
    }
  }

  const walkProblems = [];
  const fail = (node, msg) => walkProblems.push(located(lineOf(node), msg));
  const reportedTileProblems = new Set();
  const reportedGlobals = new Set();
  const mutatedUrlSymbols = new Set();
  const pendingNetworkChecks = [];
  let usesLeaflet = false;
  let usesWalletUi = false;
  let referencesWalletConnect = false;
  let unmet = requiredWrites;

  const getConstInit = sym => {
    const decl = sym?.valueDeclaration;
    return decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.isVariableDeclarationList(decl.parent) &&
      (decl.parent.flags & ts.NodeFlags.Const) !== 0 &&
      decl.getSourceFile() === appFile
      ? decl.initializer
      : undefined;
  };

  const isExternalGlobal = (node, isGlobalProp) => {
    if (isGlobalProp) return true;
    const decls = checker.getSymbolAtLocation(node)?.declarations ?? [];
    return decls.length > 0 && decls.every(d => d.getSourceFile() !== appFile);
  };

  const markMutatedUrl = rawTarget => {
    const seen = new Set();
    let cur = unwrapExpr(rawTarget);
    let sym = cur && ts.isIdentifier(cur) ? checker.getSymbolAtLocation(cur) : undefined;
    while (sym && !seen.has(sym)) {
      seen.add(sym);
      mutatedUrlSymbols.add(sym);
      cur = unwrapExpr(getConstInit(sym));
      sym = cur && ts.isIdentifier(cur) ? checker.getSymbolAtLocation(cur) : undefined;
    }
  };

  const combinePrefix = (left, right) =>
    !left
      ? null
      : left.dynamic
        ? left
        : right
          ? { prefix: left.prefix + right.prefix, dynamic: right.dynamic }
          : { prefix: left.prefix, dynamic: true };

  const resolveStaticPrefix = (rawExpr, seen = new Set(), depth = 0) => {
    if (!rawExpr || depth > 12) return null;
    const expr = unwrapExpr(rawExpr);
    if (!expr) return null;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { prefix: expr.text, dynamic: false };
    }
    if (ts.isTemplateExpression(expr)) {
      let acc = { prefix: expr.head.text, dynamic: false };
      for (const span of expr.templateSpans) {
        acc = combinePrefix(acc, resolveStaticPrefix(span.expression, seen, depth + 1));
        if (span.literal.text) acc = combinePrefix(acc, { prefix: span.literal.text, dynamic: false });
      }
      return acc;
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return combinePrefix(
        resolveStaticPrefix(expr.left, seen, depth + 1),
        resolveStaticPrefix(expr.right, seen, depth + 1),
      );
    }
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      const init = sym && !seen.has(sym) && !mutatedUrlSymbols.has(sym) ? getConstInit(sym) : undefined;
      return init ? resolveStaticPrefix(init, new Set(seen).add(sym), depth + 1) : null;
    }
    if (ts.isNewExpression(expr) && expr.arguments?.length) {
      const ctorName = getCtorName(expr.expression);
      if (ctorName === 'URL') {
        const first = resolveStaticPrefix(expr.arguments[0], seen, depth + 1);
        if (!first || expr.arguments.length === 1) return first;
        const trimmed = first.prefix.trimStart();
        if (/^(https?|wss?):\/\//i.test(trimmed)) return first;
        const base = resolveStaticPrefix(expr.arguments[1], seen, depth + 1);
        if (trimmed.startsWith('//') || !base || base.dynamic) return null;
        try {
          return { prefix: new URL(trimmed, base.prefix).href, dynamic: first.dynamic };
        } catch {
          return null;
        }
      }
      if (ctorName === 'Request') return resolveStaticPrefix(expr.arguments[0], seen, depth + 1);
    }
    if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
      const m = expr.expression.name.text;
      if (m === 'toString' && expr.arguments.length === 0) {
        return resolveStaticPrefix(expr.expression.expression, seen, depth + 1);
      }
      if (m === 'concat') {
        let acc = resolveStaticPrefix(expr.expression.expression, seen, depth + 1);
        for (const arg of expr.arguments) acc = combinePrefix(acc, resolveStaticPrefix(arg, seen, depth + 1));
        return acc;
      }
    }
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'href') {
      return resolveStaticPrefix(expr.expression, seen, depth + 1);
    }
    return null;
  };

  const resolveStaticString = expr => {
    const res = resolveStaticPrefix(expr);
    return res && !res.dynamic ? res.prefix : undefined;
  };

  const validateUrlPrefix = (node, rawPrefix, hasDynamic) => {
    const prefix = rawPrefix.trimStart();
    if (!prefix) return fail(node, UNVERIFIABLE_URL_MSG);
    if (
      prefix.startsWith('./') ||
      prefix.startsWith('../') ||
      /^\/[^/\\]/.test(prefix) ||
      (!hasDynamic && (prefix === '/' || /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*(?:\?[^#]*)?(?:#.*)?$/.test(prefix)))
    ) {
      return;
    }
    if (prefix.startsWith('//')) {
      return fail(
        node,
        'Protocol-relative external URLs are not allowed. Use an explicit https:// URL for an approved keyless public service or fetchDataSource()/useDataSource().',
      );
    }
    const absMatch = /^(https?|wss?):\/\/([^/\s?#]*)(.*)$/i.exec(prefix);
    if (!absMatch) return fail(node, UNVERIFIABLE_URL_MSG);
    if (!absMatch[2] || (hasDynamic && !/^[/#?]/.test(absMatch[3]))) {
      return fail(
        node,
        'External network request host must be statically fixed to an approved service. Use fetchDataSource()/useDataSource() for dynamic external URLs.',
      );
    }
    let host = '';
    try {
      host = new URL(prefix.replace(/\{[^}]+\}/g, 's')).hostname.toLowerCase();
    } catch {
      /* malformed */
    }
    if (!host) {
      return fail(node, 'External network request URL is malformed or cannot be verified against an approved host.');
    }
    if (host !== 'localhost' && host !== '127.0.0.1' && !isApprovedExternalHost(host)) {
      fail(
        node,
        `External network request to unapproved host '${host}'. Use a declared manifest dataSource via fetchDataSource()/useDataSource() or an approved keyless public service.`,
      );
    }
  };

  const checkNetworkCallUrl = (node, argNode, seen = new Set(), depth = 0) => {
    if (!argNode || depth > 8) return fail(node, UNVERIFIABLE_URL_MSG);
    let expr = unwrapExpr(argNode);
    let nextSeen = seen;
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      const init = sym && !seen.has(sym) && !mutatedUrlSymbols.has(sym) ? unwrapExpr(getConstInit(sym)) : undefined;
      if (init && ts.isConditionalExpression(init)) {
        expr = init;
        nextSeen = new Set(seen).add(sym);
      }
    }
    if (ts.isConditionalExpression(expr)) {
      checkNetworkCallUrl(node, expr.whenTrue, nextSeen, depth + 1);
      checkNetworkCallUrl(node, expr.whenFalse, nextSeen, depth + 1);
      return;
    }
    const resolved = resolveStaticPrefix(expr);
    if (!resolved) return fail(node, UNVERIFIABLE_URL_MSG);
    validateUrlPrefix(node, resolved.prefix, resolved.dynamic);
  };

  const inspectUrlLiteral = (node, text) => {
    if (!text) return;
    const pushOnce = (key, msg) => {
      const k = `${lineOf(node)}:${key}`;
      if (!reportedTileProblems.has(k)) {
        reportedTileProblems.add(k);
        fail(node, msg);
      }
    };
    for (const [pattern, reason] of blockedMapTileRules) {
      if (pattern.test(text)) return pushOnce(reason, `${reason}. ${KEYLESS_TILE_HINT}`);
    }
    if (/arcgisonline\.com/i.test(text) && /\/tile\/\{z\}\/\{x\}\/\{y\}/i.test(text)) {
      pushOnce(
        'esri-zxy',
        'Esri ArcGIS tile URLs use {z}/{y}/{x} (row then column), not {z}/{x}/{y}. Change the tile URL to .../MapServer/tile/{z}/{y}/{x}.',
      );
    }
    if (/geocode\.arcgis\.com/i.test(text) && /forStorage=true/i.test(text)) {
      pushOnce(
        'arcgis-for-storage',
        'Keyless ArcGIS World Geocoder requests must use forStorage=false and keep coordinates in memory only (never persist to localStorage or DWN).',
      );
    }
  };

  const canMatch = (t, v) => (t.isUnion() ? t.types.some(m => canMatch(m, v)) : !t.isStringLiteral() || t.value === v);
  const literalString = t => (t.isStringLiteral() ? t.value : undefined);
  const isNestedPath = t => (t.isUnion() ? t.types.every(isNestedPath) : t.isStringLiteral() && t.value.includes('/'));

  const resolveCollectionExpr = (rawExpr, depth = 0, seen = new Set()) => {
    const expr = depth <= 8 ? unwrapExpr(rawExpr) : undefined;
    if (!expr) return undefined;
    if (ts.isConditionalExpression(expr)) {
      return (
        resolveCollectionExpr(expr.whenTrue, depth + 1, seen) ?? resolveCollectionExpr(expr.whenFalse, depth + 1, seen)
      );
    }
    if (
      ts.isBinaryExpression(expr) &&
      [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(
        expr.operatorToken.kind,
      )
    ) {
      return resolveCollectionExpr(expr.right, depth + 1, seen) ?? resolveCollectionExpr(expr.left, depth + 1, seen);
    }
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      const decl = sym?.valueDeclaration;
      return sym &&
        !seen.has(sym) &&
        decl &&
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        decl.getSourceFile() === appFile
        ? resolveCollectionExpr(decl.initializer, depth + 1, new Set(seen).add(sym))
        : undefined;
    }
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpr(expr.expression);
      const fn = expr.arguments[0];
      const isMemo =
        (ts.isIdentifier(callee) && callee.text === 'useMemo') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useMemo');
      if (isMemo && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
        if (!ts.isBlock(fn.body)) return resolveCollectionExpr(fn.body, depth + 1, seen);
        for (const s of fn.body.statements) {
          const found =
            ts.isReturnStatement(s) && s.expression ? resolveCollectionExpr(s.expression, depth + 1, seen) : undefined;
          if (found) return found;
        }
        return undefined;
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text;
        if (m === 'collection' && expr.arguments.length >= 2) {
          const modType = checker.getTypeAtLocation(expr.arguments[0]);
          const pathType = checker.getTypeAtLocation(expr.arguments[1]);
          return {
            modType,
            pathType,
            mod: literalString(modType),
            path: literalString(pathType),
            isNested: isNestedPath(pathType),
            hasWithin: false,
          };
        }
        if (m === 'within') {
          const base = resolveCollectionExpr(callee.expression, depth + 1, seen);
          return base ? { ...base, hasWithin: true } : undefined;
        }
      }
    }
    return undefined;
  };

  const checkObjectFields = (dataArg, mod, p) => {
    const target = unwrapExpr(dataArg);
    const allowedKeys = mod && p ? strictSchemaKeys.get(`${mod}#${p}`) : undefined;
    if (!target || !ts.isObjectLiteralExpression(target) || !allowedKeys) return;
    for (const prop of target.properties) {
      const fieldName =
        ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ? prop.name.text
          : ts.isShorthandPropertyAssignment(prop)
            ? prop.name.text
            : undefined;
      if (fieldName !== undefined && !allowedKeys.has(fieldName)) {
        fail(
          prop,
          `Field '${fieldName}' is not declared in the schema for '${p}'. Valid fields: ${[...allowedKeys].join(', ')}.`,
        );
      }
    }
  };

  // Single TypeChecker-backed AST walk over App.tsx: imports, URL literals, egress/global guards, JSX, and ModuleStore calls.
  function visit(node) {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
          ? node.moduleReference.expression
          : ts.isCallExpression(node) &&
              (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
            ? node.arguments[0]
            : undefined;
    if (specifier) {
      if (!ts.isStringLiteral(specifier) || !allowedImports.has(specifier.text)) {
        fail(
          node,
          'Generated apps may only import react, @enbox/react, @enbox/api, @enbox/browser, ./runtime, recharts, leaflet, and lucide-react.',
        );
      } else if (specifier.text === 'leaflet' || specifier.text === 'leaflet/dist/leaflet.css') {
        usesLeaflet = true;
      }
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      inspectUrlLiteral(node, node.text);
    } else if (ts.isTemplateExpression(node)) {
      inspectUrlLiteral(node, node.head.text + node.templateSpans.map(s => '${expr}' + s.literal.text).join(''));
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapExpr(node.left);
      if (
        (ts.isPropertyAccessExpression(lhs) && URL_MUTATION_PROPS.has(lhs.name.text)) ||
        ts.isElementAccessExpression(lhs)
      ) {
        markMutatedUrl(lhs.expression);
      }
    }

    if (ts.isElementAccessExpression(node)) {
      const targetName = getGlobalOrNavigatorName(node.expression);
      if (targetName) {
        const propName = resolveStaticString(node.argumentExpression);
        if (propName === undefined || BLOCKED_GLOBAL_PROPS.has(propName)) {
          fail(
            node,
            `Bracket access on '${targetName}'${propName ? ` for '${propName}'` : ''} is not allowed in generated app code. Call fetch() directly with an approved URL or use fetchDataSource()/useDataSource().`,
          );
        }
      }
    }

    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const targetName = getGlobalOrNavigatorName(node.initializer);
      if (targetName) {
        for (const el of node.name.elements) {
          if (!ts.isBindingElement(el)) continue;
          const propName = !el.propertyName
            ? ts.isIdentifier(el.name)
              ? el.name.text
              : undefined
            : ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
              ? el.propertyName.text
              : ts.isComputedPropertyName(el.propertyName)
                ? resolveStaticString(el.propertyName.expression)
                : undefined;
          if (el.propertyName && ts.isComputedPropertyName(el.propertyName) && propName === undefined) {
            fail(el, `Computed destructuring from '${targetName}' is not allowed in generated app code.`);
          } else if (propName && BLOCKED_GLOBAL_PROPS.has(propName)) {
            fail(
              el,
              `Destructuring '${propName}' from '${targetName}' is not allowed in generated app code. Call fetch() directly with an approved URL or use fetchDataSource()/useDataSource().`,
            );
          }
        }
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === 'sendBeacon') {
        fail(
          node,
          'navigator.sendBeacon is not allowed in generated app code. Use fetchDataSource()/useDataSource() for declared external sources.',
        );
      } else if (node.name.text === 'connect') {
        referencesWalletConnect = true;
      }
    } else if (ts.isBindingElement(node)) {
      if ((node.propertyName ? node.propertyName.getText(appFile) : node.name.getText(appFile)) === 'connect') {
        referencesWalletConnect = true;
      }
    }

    if (ts.isIdentifier(node)) {
      const p = node.parent;
      const isGlobalProp =
        ts.isPropertyAccessExpression(p) && p.name === node && Boolean(getGlobalOrNavigatorName(p.expression));
      const nonGlobalNamed =
        (ts.isPropertyAccessExpression(p) && p.name === node && !isGlobalProp) ||
        (ts.isPropertyAssignment(p) && p.name === node) ||
        ts.isJsxAttribute(p) ||
        isTypeOnlyPosition(node) ||
        ts.isTypeOfExpression(p) ||
        ((ts.isPropertySignature(p) || ts.isBindingElement(p) || ts.isParameter(p) || ts.isVariableDeclaration(p)) &&
          p.name === node);

      if (!nonGlobalNamed && disallowedGlobals.has(node.text) && !reportedGlobals.has(node.text)) {
        if (isExternalGlobal(node, isGlobalProp)) {
          reportedGlobals.add(node.text);
          fail(node, `${node.text} is not allowed in generated app code.`);
        }
      }

      if (
        !nonGlobalNamed &&
        directCallOnlyNetworkGlobals.has(node.text) &&
        !(ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === node)
      ) {
        const refNode = isGlobalProp ? p : node;
        const refParent = refNode.parent;
        const isDirectCall =
          (node.text === 'fetch' ? ts.isCallExpression(refParent) : ts.isNewExpression(refParent)) &&
          unwrapExpr(refParent.expression) === refNode;
        if (!isDirectCall && isExternalGlobal(node, isGlobalProp)) {
          fail(
            node,
            `Do not alias or indirectly invoke '${node.text}'. Call ${node.text === 'fetch' ? 'fetch()' : `new ${node.text}()`} directly with an approved URL or use fetchDataSource()/useDataSource().`,
          );
        }
      }
    }

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = node.tagName.getText(appFile);
      if (/^[a-z]/.test(name) && disallowedElements.has(name.toLowerCase())) {
        fail(node, `<${name}> is not allowed in generated app code.`);
      }
      for (const attr of node.attributes.properties) {
        if (ts.isJsxAttribute(attr) && attr.name.getText(appFile) === 'dangerouslySetInnerHTML') {
          fail(
            attr,
            'dangerouslySetInnerHTML is not allowed in generated app code. Render text and React elements directly.',
          );
        }
      }
    }

    if (ts.isNewExpression(node)) {
      const ctorName = getCtorName(node.expression);
      if (ctorName && NETWORK_CTORS.has(ctorName)) pendingNetworkChecks.push({ node, argNode: node.arguments?.[0] });
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'sendBeacon') {
        fail(
          node,
          'sendBeacon is not allowed in generated app code. Use fetchDataSource()/useDataSource() for declared external sources.',
        );
      } else if (
        (ts.isIdentifier(callee) && callee.text === 'fetch') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch')
      ) {
        pendingNetworkChecks.push({ node, argNode: node.arguments[0] });
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'Object' &&
        (callee.name.text === 'assign' || callee.name.text === 'defineProperty') &&
        node.arguments.length >= 1
      ) {
        markMutatedUrl(node.arguments[0]);
      }

      const decl = checker.getResolvedSignature(node)?.declaration;
      const declFile = decl?.getSourceFile().fileName ?? '';
      const declName = decl?.name?.getText();
      if (declName === 'useEnboxConnection' && declFile.includes('@enbox/react')) usesWalletUi = true;
      if (
        declName === 'useStore' &&
        declFile.includes('@enbox/react') &&
        node.arguments.length >= 1 &&
        !nestedErrorLines.has(lineOf(node))
      ) {
        const meta = resolveCollectionExpr(node.arguments[0]);
        if (meta?.isNested && !meta.hasWithin) fail(node, NESTED_COLLECTION_MSG);
      }
      if (
        declFile === resolve('src/runtime.ts') &&
        node.arguments.length >= 1 &&
        ['useDataSource', 'fetchDataSource'].includes(declName ?? '')
      ) {
        const sourceId = literalString(checker.getTypeAtLocation(node.arguments[0]));
        if (sourceId !== undefined && !sourceIds.has(sourceId)) {
          fail(
            node,
            `Unknown data source '${sourceId}'. ${sourceIds.size ? `Declared sources: ${[...sourceIds].join(', ')}` : 'This app has no declared data sources.'}`,
          );
        }
      }

      if (ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if ((method === 'collection' || method === 'children') && node.arguments.length >= 2) {
          const mod = literalString(checker.getTypeAtLocation(node.arguments[0]));
          const p = literalString(checker.getTypeAtLocation(node.arguments[1]));
          if (mod !== undefined && p !== undefined && !bindingByModule.get(mod)?.paths.has(p)) {
            const avail = [...bindingByModule.entries()].map(([m, b]) => `${m}: ${[...b.paths].join(', ')}`).join('; ');
            fail(node, `Unknown collection binding ('${mod}', '${p}'). Declared bindings: ${avail}.`);
          }
        }
        if (method === 'run' && ts.isPropertyAccessExpression(node.expression.expression)) {
          const opName = node.expression.expression.name.text;
          if (['create', 'patch', 'delete'].includes(opName)) {
            const meta = resolveCollectionExpr(node.expression.expression.expression);
            if (meta) {
              const binding = meta.mod ? bindingByModule.get(meta.mod) : undefined;
              if (meta.mod && meta.path && binding?.paths.has(meta.path)) {
                if ((opName === 'create' || opName === 'patch') && !binding.writable) {
                  fail(
                    node,
                    `Collection ('${meta.mod}', '${meta.path}') is read-only; remove ${opName}.run() or use a writable collection.`,
                  );
                }
                if (opName === 'delete' && !binding.deletable) {
                  fail(
                    node,
                    `Collection ('${meta.mod}', '${meta.path}') does not grant delete permission; remove delete.run().`,
                  );
                }
                if (opName === 'create' && node.arguments[0]) {
                  checkObjectFields(node.arguments[0], meta.mod, meta.path);
                } else if (opName === 'patch' && node.arguments[0]) {
                  const arg = unwrapExpr(node.arguments[0]);
                  const patchProp =
                    arg && ts.isObjectLiteralExpression(arg)
                      ? arg.properties.find(
                          pr => ts.isPropertyAssignment(pr) && ts.isIdentifier(pr.name) && pr.name.text === 'patch',
                        )
                      : undefined;
                  if (patchProp && ts.isPropertyAssignment(patchProp)) {
                    checkObjectFields(patchProp.initializer, meta.mod, meta.path);
                  }
                }
              }
              const expectedOp = opName === 'patch' ? 'update' : opName;
              unmet = unmet.filter(
                u =>
                  u.operation !== expectedOp || !canMatch(meta.modType, u.module) || !canMatch(meta.pathType, u.path),
              );
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }
  visit(appFile);

  for (const { node, argNode } of pendingNetworkChecks) checkNetworkCallUrl(node, argNode);

  const allProblems = [...walkProblems, ...breakingProblems];
  if (allProblems.length) report(allProblems.slice(0, 12), allProblems.length - 12);

  if (checkWalletUi && (!usesWalletUi || !referencesWalletConnect)) {
    report([
      "Call useEnboxConnection() from '@enbox/react' and render a custom, app-themed splash/connect screen when !connection.isConnected (with a primary Connect button calling connection.connect()).",
    ]);
  }
  if (unmet.length) {
    report([
      `Implement the planned user action with ModuleStore: ${unmet
        .map(u => `${u.operation === 'update' ? 'patch' : u.operation}.run(...) on ('${u.module}', '${u.path}')`)
        .join(', ')}. Call it from the control the user activates.`,
    ]);
  }
  return { hasCustomWalletUi: usesWalletUi && referencesWalletConnect, usesLeaflet };
}

const requiredWrites = process.argv.includes('--check-planned-writes')
  ? JSON.parse(await readFile('required-writes.json', 'utf8'))
  : [];
const { hasCustomWalletUi, usesLeaflet } = analyzeApp(requiredWrites, process.argv.includes('--check-wallet-ui'));

const virtualLeafletCss = {
  name: 'virtual-leaflet-css',
  setup(builder) {
    builder.onResolve({ filter: /^leaflet\/dist\/leaflet\.css$/ }, () => ({
      path: 'leaflet/dist/leaflet.css',
      namespace: 'virtual-leaflet-css',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'virtual-leaflet-css' }, () => ({ contents: '', loader: 'js' }));
  },
};

await mkdir('dist', { recursive: true });
await build({
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  minify: true,
  conditions: ['browser'],
  define: {
    'process.env.NODE_ENV': '"production"',
    __APP_CUSTOM_WALLET_UI__: JSON.stringify(hasCustomWalletUi),
  },
  logLevel: 'warning',
  plugins: [virtualLeafletCss],
  entryPoints: ['src/app-entry.tsx'],
  outfile: 'dist/app.js',
  format: 'esm',
});
for (const name of ['manifest.json', 'modules.json', 'fixtures.json'])
  await writeFile(`dist/${name}`, await readFile(name));
const stylesCss = await readFile('styles.css', 'utf8');
if (usesLeaflet) {
  const leafletCss = (await readFile(resolve('node_modules/leaflet/dist/leaflet.css'), 'utf8')).replace(
    /url\(\s*["']?images\/[^)]+\)/gi,
    'none',
  );
  await writeFile('dist/styles.css', `/* leaflet */\n${leafletCss}\n/* app */\n${stylesCss}`);
} else {
  await writeFile('dist/styles.css', stylesCss);
}
await buildHostShell({ directory: resolve('dist'), templateRoot: resolve('.') });
