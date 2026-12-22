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
function stop(error) {
  process.stderr.write(error instanceof AppSourceError ? error.message + '\n' : String(error?.stack ?? error) + '\n');
  process.exit(1);
}
process.on('uncaughtException', stop);
process.on('unhandledRejection', stop);

const allowedImports = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@enbox/react',
  '@enbox/api',
  '@enbox/browser',
  './runtime',
  'recharts',
  'leaflet',
  'leaflet/dist/leaflet.css',
  'lucide-react',
]);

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
    const parsed = new URL(String(source.url).replace(/\{[^}]+\}/g, 'example'));
    approvedExternalHosts.add(parsed.hostname.toLowerCase());
  } catch {
    /* ignore malformed */
  }
}

function isApprovedExternalHost(hostname) {
  const lower = hostname.toLowerCase();
  if (approvedExternalHosts.has(lower)) return true;
  return CURATED_PUBLIC_SERVICE_SUFFIXES.some(suffix => lower.endsWith(suffix));
}

const appText = await readFile('src/App.tsx', 'utf8');
const appLines = appText.split('\n');
const generatedSource = ts.createSourceFile('App.tsx', appText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const lineOf = node => generatedSource.getLineAndCharacterOfPosition(node.getStart(generatedSource)).line + 1;
/** "line 12: message" with the source line beneath, which is what a repair needs to find the spot. */
const located = (line, message) =>
  `App.tsx line ${line}: ${message}\n    > ${(appLines[line - 1] ?? '').trim().slice(0, 160)}`;
function report(problems, more = 0) {
  throw new AppSourceError(problems.join('\n') + (more > 0 ? `\n…and ${more} more of the same kind.` : ''));
}

const disallowedElements = new Set(['script', 'object', 'embed']);
const blockedMapTileRules = [
  {
    pattern: /basemaps\.cartocdn\.com/i,
    reason: 'CARTO basemap tiles (basemaps.cartocdn.com) require an API key and render "API KEY REQUIRED" placeholders',
  },
  {
    pattern: /tiles\.stadiamaps\.com|stamen-tiles[a-d-]*\.a\.ssl\.fastly\.net/i,
    reason: 'Stadia/Stamen map tiles require an API key or are retired',
  },
  {
    pattern: /(?:api|tiles)\.mapbox\.com/i,
    reason: 'Mapbox map tiles require an access token',
  },
  {
    pattern: /api\.maptiler\.com/i,
    reason: 'MapTiler map tiles require an API key',
  },
  {
    pattern: /tile\.thunderforest\.com/i,
    reason: 'Thunderforest map tiles require an API key',
  },
  {
    pattern: /maps\.googleapis\.com|(?:^|\/\/)mt[0-3]\.google\.com/i,
    reason: 'Google Maps API/tile endpoints require an API key or are restricted',
  },
  {
    pattern: /maps\.wikimedia\.org/i,
    reason: 'Wikimedia map tiles block external browser requests (HTTP 403)',
  },
];
const KEYLESS_TILE_HINT =
  'Use keyless Esri ArcGIS tiles (https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x} — note {z}/{y}/{x} order) or OpenStreetMap HOT tiles (https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png) instead, and apply a CSS filter on .leaflet-tile-pane for dark mode.';
let usesLeaflet = false;
const reportedTileProblems = new Set();

function inspectUrlLiteral(node, text, problems) {
  if (!text) return;
  for (const rule of blockedMapTileRules) {
    if (rule.pattern.test(text)) {
      const line = lineOf(node);
      const key = `${line}:${rule.reason}`;
      if (!reportedTileProblems.has(key)) {
        reportedTileProblems.add(key);
        problems.push(located(line, `${rule.reason}. ${KEYLESS_TILE_HINT}`));
      }
      return;
    }
  }
  if (/arcgisonline\.com/i.test(text) && /\/tile\/\{z\}\/\{x\}\/\{y\}/i.test(text)) {
    const line = lineOf(node);
    const key = `${line}:esri-zxy`;
    if (!reportedTileProblems.has(key)) {
      reportedTileProblems.add(key);
      problems.push(
        located(
          line,
          'Esri ArcGIS tile URLs use {z}/{y}/{x} (row then column), not {z}/{x}/{y}. Change the tile URL to .../MapServer/tile/{z}/{y}/{x}.',
        ),
      );
    }
  }
  if (/geocode\.arcgis\.com/i.test(text) && /forStorage=true/i.test(text)) {
    const line = lineOf(node);
    const key = `${line}:arcgis-for-storage`;
    if (!reportedTileProblems.has(key)) {
      reportedTileProblems.add(key);
      problems.push(
        located(
          line,
          'Keyless ArcGIS World Geocoder requests must use forStorage=false and keep coordinates in memory only (never persist to localStorage or DWN).',
        ),
      );
    }
  }
}

function extractUrlString(expr) {
  if (!expr) return undefined;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) {
    return expr.head.text + expr.templateSpans.map(span => 'placeholder' + span.literal.text).join('');
  }
  if (
    ts.isNewExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'URL' &&
    expr.arguments?.length
  ) {
    return extractUrlString(expr.arguments[0]);
  }
  return undefined;
}

function checkNetworkCallUrl(node, argNode, problems) {
  const raw = extractUrlString(argNode);
  if (!raw) return;
  const match = /^(https?|wss?):\/\/([^/\s?#]+)/i.exec(raw.trim());
  if (!match) return;
  let host = '';
  try {
    host = new URL(raw.replace(/\{[^}]+\}/g, 's')).hostname.toLowerCase();
  } catch {
    host = match[2].split(':')[0].toLowerCase();
  }
  if (!host || host === 'localhost' || host === '127.0.0.1') return;
  if (!isApprovedExternalHost(host)) {
    problems.push(
      located(
        lineOf(node),
        `External network request to unapproved host '${host}'. Use a declared manifest dataSource via fetchDataSource()/useDataSource() or an approved keyless public service.`,
      ),
    );
  }
}

function inspectSource(node, problems) {
  let specifier;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
  else if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  ) {
    specifier = node.arguments[0];
  }
  if (specifier) {
    if (!ts.isStringLiteral(specifier) || !allowedImports.has(specifier.text)) {
      problems.push(
        located(
          lineOf(node),
          'Generated apps may only import react, @enbox/react, @enbox/api, @enbox/browser, ./runtime, recharts, leaflet, and lucide-react.',
        ),
      );
    } else if (specifier.text === 'leaflet' || specifier.text === 'leaflet/dist/leaflet.css') {
      usesLeaflet = true;
    }
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    inspectUrlLiteral(node, node.text, problems);
  } else if (ts.isTemplateExpression(node)) {
    const combined = node.head.text + node.templateSpans.map(span => '${expr}' + span.literal.text).join('');
    inspectUrlLiteral(node, combined, problems);
  }
  // Topic 14: enforce external API consent statically while keeping CSP connect-src open for arbitrary DWNs.
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (
      (ts.isIdentifier(callee) && callee.text === 'fetch') ||
      (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch')
    ) {
      checkNetworkCallUrl(node, node.arguments[0], problems);
    }
  } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
    if (['Request', 'WebSocket', 'EventSource'].includes(node.expression.text) && node.arguments?.length) {
      checkNetworkCallUrl(node, node.arguments[0], problems);
    }
  }
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    const name = node.tagName.getText(generatedSource);
    if (/^[a-z]/.test(name) && disallowedElements.has(name.toLowerCase())) {
      problems.push(located(lineOf(node), `<${name}> is not allowed in generated app code.`));
    }
    for (const attribute of node.attributes.properties) {
      const prop = ts.isJsxAttribute(attribute) ? attribute.name.getText(generatedSource) : '';
      if (prop === 'dangerouslySetInnerHTML') {
        problems.push(
          located(
            lineOf(attribute),
            'dangerouslySetInnerHTML is not allowed in generated app code. Render text and React elements directly.',
          ),
        );
      }
    }
  }
  ts.forEachChild(node, child => inspectSource(child, problems));
}
{
  const problems = [];
  inspectSource(generatedSource, problems);
  if (problems.length) report(problems.slice(0, 12), problems.length - 12);
}

const writablePaths = new Set(
  manifest.bindings
    .filter(binding => binding.permissions.includes('write'))
    .flatMap(binding => binding.paths.map(path => binding.module + '#' + path)),
);
const validators = [];
const keys = [];
for (const module of modules) {
  for (const path of module.paths) {
    if (!writablePaths.has(module.definition.module + '#' + path.path)) continue;
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    if (!schema) continue;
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
    keys.push(`${module.definition.module}#${path.path}`);
  }
}

const strictSchemaKeys = new Map();
function collectSchemaKeys(node, schemas, target, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (typeof node.$ref === 'string') {
    const hashRef = /^#\/(definitions|\$defs)\/([^/]+)$/.exec(node.$ref);
    if (hashRef) {
      const root = [...seen][0];
      if (root?.[hashRef[1]]?.[hashRef[2]]) collectSchemaKeys(root[hashRef[1]][hashRef[2]], schemas, target, seen);
    } else if (schemas[node.$ref]) {
      collectSchemaKeys(schemas[node.$ref], schemas, target, seen);
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const key of Object.keys(node.properties)) target.add(key);
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(node[key])) for (const branch of node[key]) collectSchemaKeys(branch, schemas, target, seen);
  }
}
const bindingByModule = new Map(
  manifest.bindings.map(binding => [
    binding.module,
    {
      paths: new Set(binding.paths),
      writable: binding.permissions.includes('write'),
      deletable: binding.permissions.includes('delete'),
    },
  ]),
);
const sourceIds = new Set((manifest.dataSources ?? []).map(source => source.id));
for (const module of modules) {
  for (const path of module.paths) {
    if (!path.schemaUri || !module.schemas?.[path.schemaUri]) continue;
    const schema = module.schemas[path.schemaUri];
    if (schema && typeof schema === 'object' && schema.additionalProperties === false && !schema.patternProperties) {
      const allowed = new Set();
      collectSchemaKeys(schema, module.schemas, allowed);
      if (allowed.size > 0) strictSchemaKeys.set(`${module.definition.module}#${path.path}`, allowed);
    }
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

const appPath = resolve('src/App.tsx');
const breakingCodes = new Set([
  2304, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2593, 2503, 2307, 2305, 2306, 2614, 2724, 2349, 2351, 2448, 2449,
  2450, 2451, 2300, 2393, 2604, 2657, 2693,
]);
const disallowedGlobals = new Set(['eval', 'Function', 'importScripts']);
function breaks(diagnostic) {
  if (diagnostic.category !== ts.DiagnosticCategory.Error) return false;
  const code = diagnostic.code;
  if (code < 2000 || (code >= 17000 && code < 18000) || breakingCodes.has(code)) return true;
  return (
    code === 2339 &&
    /does not exist on type 'typeof /.test(ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '))
  );
}

function checkTypes(requiredWrites, checkWalletUi) {
  const config = ts.parseJsonConfigFileContent(
    JSON.parse(ts.sys.readFile(resolve('tsconfig.json'))),
    ts.sys,
    resolve('.'),
  );
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
  const appFile = program.getSourceFile(appPath);
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  const message = diagnostic =>
    ts
      .flattenDiagnosticMessageText(diagnostic.messageText, ' ')
      .replace(/\s*(?:Do you need to|Try `npm)[\s\S]*$/, '')
      .slice(0, 300);

  if (
    diagnostics.some(
      diagnostic =>
        diagnostic.file &&
        diagnostic.file !== appFile &&
        [2306, 1192, 2613, 2305].includes(diagnostic.code) &&
        /App/.test(message(diagnostic)),
    )
  ) {
    report([
      'App.tsx must be a module whose default export is the React component, for example: export default function App() { … }',
    ]);
  }
  const outside = diagnostics.filter(
    diagnostic => diagnostic.file !== appFile && diagnostic.category === ts.DiagnosticCategory.Error,
  );
  if (outside.length) {
    throw new Error(
      ts.formatDiagnostics(outside, {
        getCurrentDirectory: ts.sys.getCurrentDirectory,
        getCanonicalFileName: name => name,
        getNewLine: () => '\n',
      }),
    );
  }
  const breaking = diagnostics.filter(diagnostic => diagnostic.file === appFile && breaks(diagnostic));
  const checker = program.getTypeChecker();
  const problems = breaking.map(diagnostic =>
    located(appFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1, message(diagnostic)),
  );
  const reported = new Set();
  let usesWalletUi = false;
  let referencesWalletConnect = false;

  function inspectGlobals(node) {
    if (ts.isIdentifier(node) && disallowedGlobals.has(node.text) && !reported.has(node.text)) {
      const parent = node.parent;
      const named =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isJsxAttribute(parent) ||
        ts.isTypeReferenceNode(parent) ||
        ts.isTypeOfExpression(parent) ||
        ts.isTypeQueryNode(parent) ||
        ((ts.isPropertySignature(parent) ||
          ts.isBindingElement(parent) ||
          ts.isParameter(parent) ||
          ts.isVariableDeclaration(parent)) &&
          parent.name === node);
      const declarations = named ? [] : (checker.getSymbolAtLocation(node)?.declarations ?? []);
      if (declarations.length && declarations.every(declaration => declaration.getSourceFile() !== appFile)) {
        reported.add(node.text);
        problems.push(
          located(
            appFile.getLineAndCharacterOfPosition(node.getStart(appFile)).line + 1,
            `${node.text} is not allowed in generated app code.`,
          ),
        );
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'connect') {
      referencesWalletConnect = true;
    }
    if (ts.isBindingElement(node)) {
      const boundName = node.propertyName ? node.propertyName.getText(appFile) : node.name.getText(appFile);
      if (boundName === 'connect') referencesWalletConnect = true;
    }
    ts.forEachChild(node, inspectGlobals);
  }
  inspectGlobals(appFile);
  if (problems.length) report(problems.slice(0, 12), problems.length - 12);

  let unmet = requiredWrites;
  const canMatch = (type, value) =>
    type.isUnion()
      ? type.types.some(member => canMatch(member, value))
      : !type.isStringLiteral() || type.value === value;
  const literalString = type => (type.isStringLiteral() ? type.value : undefined);
  const isNestedPath = type =>
    type.isUnion() ? type.types.every(isNestedPath) : type.isStringLiteral() && type.value.includes('/');

  // Track variable bindings, props, destructuring, and helper returns pointing to collections/families:
  // const col = app.collection(mod, path) [.within(...)], <Modal eventsCol={eventsCol} />, props.eventsCol, etc.
  const collectionMeta = new Map();
  const objectPropsMeta = new Map();
  const functionReturnMeta = new Map();

  const metaKey = meta => `${meta.mod ?? ''}#${meta.path ?? ''}#${meta.hasWithin ? '1' : '0'}`;
  const addMetas = (list, items) => {
    let added = false;
    for (const meta of items) {
      if (!meta) continue;
      const key = metaKey(meta);
      if (!list.some(existing => metaKey(existing) === key)) {
        list.push(meta);
        added = true;
      }
    }
    return added;
  };
  const bindCollectionSym = (sym, items) => {
    if (!sym || !items.length) return false;
    let list = collectionMeta.get(sym);
    if (!list) {
      list = [];
      collectionMeta.set(sym, list);
    }
    return addMetas(list, items);
  };
  const bindObjectPropSym = (sym, propName, items) => {
    if (!sym || !propName || !items.length) return false;
    let propMap = objectPropsMeta.get(sym);
    if (!propMap) {
      propMap = new Map();
      objectPropsMeta.set(sym, propMap);
    }
    let list = propMap.get(propName);
    if (!list) {
      list = [];
      propMap.set(propName, list);
    }
    return addMetas(list, items);
  };
  const bindObjectPropsSym = (sym, sourceMap) => {
    if (!sym || !sourceMap || sourceMap.size === 0) return false;
    let changed = false;
    for (const [propName, items] of sourceMap) {
      if (bindObjectPropSym(sym, propName, items)) changed = true;
    }
    return changed;
  };
  const unwrapExpr = expr => {
    while (
      expr &&
      (ts.isParenthesizedExpression(expr) ||
        ts.isNonNullExpression(expr) ||
        ts.isAsExpression(expr) ||
        ts.isSatisfiesExpression(expr))
    ) {
      expr = expr.expression;
    }
    return expr;
  };
  const getPropertyNameText = nameNode => {
    if (!nameNode) return undefined;
    if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
      return nameNode.text;
    }
    return undefined;
  };
  const unwrapFunctionLike = (node, depth = 0) => {
    if (!node || depth > 5) return undefined;
    const expr = unwrapExpr(node);
    if (ts.isFunctionDeclaration(expr) || ts.isFunctionExpression(expr) || ts.isArrowFunction(expr)) {
      return expr;
    }
    if (ts.isCallExpression(expr) && expr.arguments.length >= 1) {
      const callee = unwrapExpr(expr.expression);
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (calleeName === 'memo' || calleeName === 'forwardRef') {
        return unwrapFunctionLike(expr.arguments[0], depth + 1);
      }
    }
    return undefined;
  };
  const resolveSymbolFunction = sym => {
    if (!sym) return undefined;
    const decls = sym.getDeclarations?.() ?? [];
    for (const decl of decls) {
      if (ts.isFunctionDeclaration(decl)) return decl;
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        const fn = unwrapFunctionLike(decl.initializer);
        if (fn) return fn;
      }
    }
    return undefined;
  };
  const collectReturnExpressions = body => {
    if (!body) return [];
    if (!ts.isBlock(body)) return [body];
    const out = [];
    const walk = node => {
      if (ts.isReturnStatement(node) && node.expression) {
        out.push(node.expression);
        return;
      }
      if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
        return;
      }
      ts.forEachChild(node, walk);
    };
    ts.forEachChild(body, walk);
    return out;
  };

  const resolveCollectionExprs = (rawExpr, depth = 0) => {
    if (!rawExpr || depth > 8) return [];
    const expr = unwrapExpr(rawExpr);
    if (!expr) return [];
    if (ts.isConditionalExpression(expr)) {
      const merged = [];
      addMetas(merged, resolveCollectionExprs(expr.whenTrue, depth + 1));
      addMetas(merged, resolveCollectionExprs(expr.whenFalse, depth + 1));
      return merged;
    }
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        const merged = [];
        addMetas(merged, resolveCollectionExprs(expr.right, depth + 1));
        addMetas(merged, resolveCollectionExprs(expr.left, depth + 1));
        return merged;
      }
    }
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      return sym ? [...(collectionMeta.get(sym) ?? [])] : [];
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const base = unwrapExpr(expr.expression);
      const propName = expr.name.text;
      if (ts.isIdentifier(base)) {
        const sym = checker.getSymbolAtLocation(base);
        const propList = sym ? objectPropsMeta.get(sym)?.get(propName) : undefined;
        if (propList?.length) return [...propList];
      }
      const baseProps = resolveObjectProps(base, depth + 1);
      const found = baseProps.get(propName);
      if (found?.length) return [...found];
    }
    if (ts.isCallExpression(expr)) {
      // Unwrap useMemo(() => app.collection(...), [...])
      const callee = unwrapExpr(expr.expression);
      const isMemo =
        (ts.isIdentifier(callee) && callee.text === 'useMemo') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useMemo');
      if (
        isMemo &&
        expr.arguments[0] &&
        (ts.isArrowFunction(expr.arguments[0]) || ts.isFunctionExpression(expr.arguments[0]))
      ) {
        const merged = [];
        for (const retExpr of collectReturnExpressions(expr.arguments[0].body)) {
          addMetas(merged, resolveCollectionExprs(retExpr, depth + 1));
        }
        return merged;
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === 'collection' && expr.arguments.length >= 2) {
          const modType = checker.getTypeAtLocation(expr.arguments[0]);
          const pathType = checker.getTypeAtLocation(expr.arguments[1]);
          return [
            {
              modType,
              pathType,
              mod: literalString(modType),
              path: literalString(pathType),
              isNested: isNestedPath(pathType),
              hasWithin: false,
            },
          ];
        }
        if (method === 'within') {
          const bases = resolveCollectionExprs(callee.expression, depth + 1);
          return bases.map(base => ({ ...base, hasWithin: true }));
        }
      }
      if (ts.isIdentifier(callee)) {
        const fnSym = checker.getSymbolAtLocation(callee);
        const ret = fnSym ? functionReturnMeta.get(fnSym) : undefined;
        if (ret?.direct?.length) return [...ret.direct];
      }
    }
    return [];
  };

  const resolveObjectProps = (rawExpr, depth = 0) => {
    const out = new Map();
    if (!rawExpr || depth > 6) return out;
    const expr = unwrapExpr(rawExpr);
    if (!expr) return out;
    const mergeProp = (name, items) => {
      if (!name || !items.length) return;
      let list = out.get(name);
      if (!list) {
        list = [];
        out.set(name, list);
      }
      addMetas(list, items);
    };
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      const existing = sym ? objectPropsMeta.get(sym) : undefined;
      if (existing) {
        for (const [k, v] of existing) mergeProp(k, v);
      }
      return out;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const name = getPropertyNameText(prop.name);
          mergeProp(name, resolveCollectionExprs(prop.initializer, depth + 1));
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          const valSym = checker.getShorthandAssignmentValueSymbol(prop);
          const direct = valSym ? [...(collectionMeta.get(valSym) ?? [])] : [];
          mergeProp(prop.name.text, direct.length ? direct : resolveCollectionExprs(prop.name, depth + 1));
        } else if (ts.isSpreadAssignment(prop)) {
          for (const [k, v] of resolveObjectProps(prop.expression, depth + 1)) mergeProp(k, v);
        }
      }
      return out;
    }
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpr(expr.expression);
      const isMemo =
        (ts.isIdentifier(callee) && callee.text === 'useMemo') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useMemo');
      if (
        isMemo &&
        expr.arguments[0] &&
        (ts.isArrowFunction(expr.arguments[0]) || ts.isFunctionExpression(expr.arguments[0]))
      ) {
        for (const retExpr of collectReturnExpressions(expr.arguments[0].body)) {
          for (const [k, v] of resolveObjectProps(retExpr, depth + 1)) mergeProp(k, v);
        }
        return out;
      }
      if (ts.isIdentifier(callee)) {
        const fnSym = checker.getSymbolAtLocation(callee);
        const ret = fnSym ? functionReturnMeta.get(fnSym) : undefined;
        if (ret?.props) {
          for (const [k, v] of ret.props) mergeProp(k, v);
        }
      }
    }
    return out;
  };

  const bindParamFromObjectProps = (paramName, propMap) => {
    if (!paramName || !propMap || propMap.size === 0) return false;
    let changed = false;
    if (ts.isIdentifier(paramName)) {
      const sym = checker.getSymbolAtLocation(paramName);
      if (bindObjectPropsSym(sym, propMap)) changed = true;
    } else if (ts.isObjectBindingPattern(paramName)) {
      for (const el of paramName.elements) {
        if (el.dotDotDotToken && ts.isIdentifier(el.name)) {
          const restSym = checker.getSymbolAtLocation(el.name);
          if (bindObjectPropsSym(restSym, propMap)) changed = true;
          continue;
        }
        if (!ts.isIdentifier(el.name)) continue;
        const propName = getPropertyNameText(el.propertyName) ?? el.name.text;
        const metas = propMap.get(propName);
        if (metas?.length) {
          const elSym = checker.getSymbolAtLocation(el.name);
          if (bindCollectionSym(elSym, metas)) changed = true;
        }
      }
    }
    return changed;
  };

  // Fixed-point propagation across variables, destructuring, custom hooks, helper calls, and JSX component props.
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    const propagate = node => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) {
          const sym = checker.getSymbolAtLocation(node.name);
          const direct = resolveCollectionExprs(node.initializer);
          if (bindCollectionSym(sym, direct)) changed = true;
          const propsMap = resolveObjectProps(node.initializer);
          if (bindObjectPropsSym(sym, propsMap)) changed = true;
          const fn = unwrapFunctionLike(node.initializer);
          if (fn && sym) {
            const retDirect = [];
            const retProps = new Map();
            for (const retExpr of collectReturnExpressions(fn.body)) {
              addMetas(retDirect, resolveCollectionExprs(retExpr));
              for (const [k, v] of resolveObjectProps(retExpr)) {
                let list = retProps.get(k);
                if (!list) {
                  list = [];
                  retProps.set(k, list);
                }
                addMetas(list, v);
              }
            }
            if (retDirect.length || retProps.size) {
              let entry = functionReturnMeta.get(sym);
              if (!entry) {
                entry = { direct: [], props: new Map() };
                functionReturnMeta.set(sym, entry);
              }
              if (addMetas(entry.direct, retDirect)) changed = true;
              for (const [k, v] of retProps) {
                let list = entry.props.get(k);
                if (!list) {
                  list = [];
                  entry.props.set(k, list);
                }
                if (addMetas(list, v)) changed = true;
              }
            }
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          const propsMap = resolveObjectProps(node.initializer);
          if (bindParamFromObjectProps(node.name, propsMap)) changed = true;
        }
      }
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        const sym = checker.getSymbolAtLocation(node.name);
        if (sym) {
          const retDirect = [];
          const retProps = new Map();
          for (const retExpr of collectReturnExpressions(node.body)) {
            addMetas(retDirect, resolveCollectionExprs(retExpr));
            for (const [k, v] of resolveObjectProps(retExpr)) {
              let list = retProps.get(k);
              if (!list) {
                list = [];
                retProps.set(k, list);
              }
              addMetas(list, v);
            }
          }
          if (retDirect.length || retProps.size) {
            let entry = functionReturnMeta.get(sym);
            if (!entry) {
              entry = { direct: [], props: new Map() };
              functionReturnMeta.set(sym, entry);
            }
            if (addMetas(entry.direct, retDirect)) changed = true;
            for (const [k, v] of retProps) {
              let list = entry.props.get(k);
              if (!list) {
                list = [];
                entry.props.set(k, list);
              }
              if (addMetas(list, v)) changed = true;
            }
          }
        }
      }
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName)) {
        const tagSym = checker.getSymbolAtLocation(node.tagName);
        const fn = resolveSymbolFunction(tagSym);
        if (fn && fn.parameters.length >= 1) {
          const jsxProps = new Map();
          const mergeJsxProp = (name, items) => {
            if (!name || !items.length) return;
            let list = jsxProps.get(name);
            if (!list) {
              list = [];
              jsxProps.set(name, list);
            }
            addMetas(list, items);
          };
          for (const attr of node.attributes.properties) {
            if (
              ts.isJsxAttribute(attr) &&
              attr.initializer &&
              ts.isJsxExpression(attr.initializer) &&
              attr.initializer.expression
            ) {
              const attrName = ts.isIdentifier(attr.name) ? attr.name.text : attr.name.getText(appFile);
              mergeJsxProp(attrName, resolveCollectionExprs(attr.initializer.expression));
            } else if (ts.isJsxSpreadAttribute(attr)) {
              for (const [k, v] of resolveObjectProps(attr.expression)) mergeJsxProp(k, v);
            }
          }
          if (bindParamFromObjectProps(fn.parameters[0].name, jsxProps)) changed = true;
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length > 0) {
        const fnSym = checker.getSymbolAtLocation(node.expression);
        const fn = resolveSymbolFunction(fnSym);
        if (fn) {
          for (let i = 0; i < Math.min(node.arguments.length, fn.parameters.length); i++) {
            const arg = node.arguments[i];
            const param = fn.parameters[i];
            if (ts.isIdentifier(param.name)) {
              const pSym = checker.getSymbolAtLocation(param.name);
              if (bindCollectionSym(pSym, resolveCollectionExprs(arg))) changed = true;
              if (bindObjectPropsSym(pSym, resolveObjectProps(arg))) changed = true;
            } else if (ts.isObjectBindingPattern(param.name)) {
              if (bindParamFromObjectProps(param.name, resolveObjectProps(arg))) changed = true;
            }
          }
        }
      }
      ts.forEachChild(node, propagate);
    };
    propagate(appFile);
    if (!changed) break;
  }

  const checkObjectFields = (dataArg, mod, p, callProblems) => {
    if (!dataArg || !mod || !p) return;
    while (ts.isParenthesizedExpression(dataArg)) dataArg = dataArg.expression;
    const allowedKeys = strictSchemaKeys.get(`${mod}#${p}`);
    if (ts.isObjectLiteralExpression(dataArg) && allowedKeys) {
      for (const property of dataArg.properties) {
        let fieldName;
        if (
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
        ) {
          fieldName = property.name.text;
        } else if (ts.isShorthandPropertyAssignment(property)) {
          fieldName = property.name.text;
        }
        if (fieldName !== undefined && !allowedKeys.has(fieldName)) {
          callProblems.push(
            located(
              appFile.getLineAndCharacterOfPosition(property.getStart(appFile)).line + 1,
              `Field '${fieldName}' is not declared in the schema for '${p}'. Valid fields: ${[...allowedKeys].join(', ')}.`,
            ),
          );
        }
      }
    }
  };

  const callProblems = [];
  function inspectCalls(node) {
    if (ts.isCallExpression(node)) {
      const callLine = appFile.getLineAndCharacterOfPosition(node.getStart(appFile)).line + 1;
      const declaration = checker.getResolvedSignature(node)?.declaration;
      const declFile = declaration?.getSourceFile().fileName ?? '';
      const declName = declaration?.name?.getText();

      if (declName === 'useEnboxConnection' && declFile.includes('@enbox/react')) {
        usesWalletUi = true;
      }

      if (declName === 'useStore' && declFile.includes('@enbox/react') && node.arguments.length >= 1) {
        const metas = resolveCollectionExprs(node.arguments[0]);
        if (metas.some(meta => meta.isNested && !meta.hasWithin)) {
          callProblems.push(
            located(
              callLine,
              'Nested collection requires a parent contextId. Call collection.within(parentContextId) for a selected parent, or use app.children(module, path, parentContextIds) for multiple parents.',
            ),
          );
        }
      }

      // Check app.collection(mod, path) and app.children(mod, path, parents)
      if (ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if ((method === 'collection' || method === 'children') && node.arguments.length >= 2) {
          const mod = literalString(checker.getTypeAtLocation(node.arguments[0]));
          const p = literalString(checker.getTypeAtLocation(node.arguments[1]));
          if (mod !== undefined && p !== undefined) {
            const binding = bindingByModule.get(mod);
            if (!binding || !binding.paths.has(p)) {
              const available = [...bindingByModule.entries()]
                .map(([m, b]) => `${m}: ${[...b.paths].join(', ')}`)
                .join('; ');
              callProblems.push(
                located(callLine, `Unknown collection binding ('${mod}', '${p}'). Declared bindings: ${available}.`),
              );
            }
          }
        }
        // Check col.create.run(data), col.patch.run({ id, patch }), col.delete.run(id)
        if (method === 'run' && ts.isPropertyAccessExpression(node.expression.expression)) {
          const opName = node.expression.expression.name.text;
          if (['create', 'patch', 'delete'].includes(opName)) {
            const metas = resolveCollectionExprs(node.expression.expression.expression);
            for (const meta of metas) {
              const binding = meta.mod ? bindingByModule.get(meta.mod) : undefined;
              if (meta.mod && meta.path && binding?.paths.has(meta.path)) {
                if ((opName === 'create' || opName === 'patch') && !binding.writable) {
                  callProblems.push(
                    located(
                      callLine,
                      `Collection ('${meta.mod}', '${meta.path}') is read-only; remove ${opName}.run() or use a writable collection.`,
                    ),
                  );
                }
                if (opName === 'delete' && !binding.deletable) {
                  callProblems.push(
                    located(
                      callLine,
                      `Collection ('${meta.mod}', '${meta.path}') does not grant delete permission; remove delete.run().`,
                    ),
                  );
                }
                if (opName === 'create' && node.arguments[0]) {
                  checkObjectFields(node.arguments[0], meta.mod, meta.path, callProblems);
                } else if (opName === 'patch' && node.arguments[0]) {
                  let arg = node.arguments[0];
                  while (ts.isParenthesizedExpression(arg)) arg = arg.expression;
                  if (ts.isObjectLiteralExpression(arg)) {
                    const patchProp = arg.properties.find(
                      prop => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'patch',
                    );
                    if (patchProp && ts.isPropertyAssignment(patchProp)) {
                      checkObjectFields(patchProp.initializer, meta.mod, meta.path, callProblems);
                    }
                  }
                }
              }
              const expectedOp = opName === 'patch' ? 'update' : opName;
              unmet = unmet.filter(
                use =>
                  use.operation !== expectedOp ||
                  !canMatch(meta.modType, use.module) ||
                  !canMatch(meta.pathType, use.path),
              );
            }
          }
        }
      }

      if (
        declFile === resolve('src/runtime.ts') &&
        node.arguments.length >= 1 &&
        ['useDataSource', 'fetchDataSource', 'openSourceLink'].includes(declName ?? '')
      ) {
        const sourceId = literalString(checker.getTypeAtLocation(node.arguments[0]));
        if (sourceId !== undefined && !sourceIds.has(sourceId)) {
          callProblems.push(
            located(
              callLine,
              `Unknown data source '${sourceId}'. ${sourceIds.size ? 'Declared sources: ' + [...sourceIds].join(', ') : 'This app has no declared data sources.'}`,
            ),
          );
        }
      }
    }
    ts.forEachChild(node, inspectCalls);
  }
  inspectCalls(appFile);
  if (callProblems.length) report(callProblems.slice(0, 12), callProblems.length - 12);

  if (checkWalletUi && (!usesWalletUi || !referencesWalletConnect)) {
    report([
      "Call useEnboxConnection() from '@enbox/react' and render a custom, app-themed splash/connect screen when !connection.isConnected (with a primary Connect button calling connection.connect()).",
    ]);
  }
  if (unmet.length) {
    report([
      'Implement the planned user action with ModuleStore: ' +
        unmet
          .map(
            use =>
              `${use.operation === 'update' ? 'patch' : use.operation}.run(...) on ('${use.module}', '${use.path}')`,
          )
          .join(', ') +
        '. Call it from the control the user activates.',
    ]);
  }
  return { hasCustomWalletUi: usesWalletUi && referencesWalletConnect };
}

const requiredWrites = process.argv.includes('--check-planned-writes')
  ? JSON.parse(await readFile('required-writes.json', 'utf8'))
  : [];
const { hasCustomWalletUi } = checkTypes(requiredWrites, process.argv.includes('--check-wallet-ui'));

const restrictImports = {
  name: 'generated-app-imports',
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => {
      if (args.importer === appPath && !allowedImports.has(args.path)) {
        return {
          errors: [
            {
              text: `Generated apps may only import react, @enbox/react, @enbox/api, @enbox/browser, ./runtime, recharts, leaflet, and lucide-react; found ${args.path}`,
            },
          ],
        };
      }
    });
  },
};

const virtualLeafletCss = {
  name: 'virtual-leaflet-css',
  setup(builder) {
    builder.onResolve({ filter: /^leaflet\/dist\/leaflet\.css$/ }, () => ({
      path: 'leaflet/dist/leaflet.css',
      namespace: 'virtual-leaflet-css',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'virtual-leaflet-css' }, () => ({
      contents: '',
      loader: 'js',
    }));
  },
};

const options = {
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
  plugins: [restrictImports, virtualLeafletCss],
};
await mkdir('dist', { recursive: true });
await build({ ...options, entryPoints: ['src/app-entry.tsx'], outfile: 'dist/app.js', format: 'esm' });
await build({ ...options, entryPoints: ['src/validator.ts'], outfile: 'dist/validator.js', format: 'iife' });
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
