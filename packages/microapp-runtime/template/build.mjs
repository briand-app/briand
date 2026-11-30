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
// This script is one top-level sequence of awaits; a failure in it arrives as either event depending on the Node version.
process.on('uncaughtException', stop);
process.on('unhandledRejection', stop);

const allowedImports = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  './bridge',
  'leaflet',
  'leaflet/dist/leaflet.css',
  'lucide-react',
]);
const appText = await readFile('src/App.tsx', 'utf8');
const appLines = appText.split('\n');
const generatedSource = ts.createSourceFile('App.tsx', appText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const lineOf = node => generatedSource.getLineAndCharacterOfPosition(node.getStart(generatedSource)).line + 1;
/** "line 12: message" with the source line beneath, which is what a repair needs to find the spot. */
const located = (line, message) => `App.tsx line ${line}: ${message}\n    > ${(appLines[line - 1] ?? '').trim().slice(0, 160)}`;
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
const KEYLESS_TILE_HINT = 'Use keyless Esri ArcGIS tiles (https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x} — note {z}/{y}/{x} order) or OpenStreetMap HOT tiles (https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png) instead, and apply a CSS filter on .leaflet-tile-pane for dark mode.';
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
      problems.push(located(line, 'Esri ArcGIS tile URLs use {z}/{y}/{x} (row then column), not {z}/{x}/{y}. Change the tile URL to .../MapServer/tile/{z}/{y}/{x}.'));
    }
  }
  if (/geocode\.arcgis\.com/i.test(text) && /forStorage=true/i.test(text)) {
    const line = lineOf(node);
    const key = `${line}:arcgis-for-storage`;
    if (!reportedTileProblems.has(key)) {
      reportedTileProblems.add(key);
      problems.push(located(line, 'Keyless ArcGIS World Geocoder requests must use forStorage=false and keep coordinates in memory only (never persist to localStorage or DWN).'));
    }
  }
}
function inspectSource(node, problems) {
  let specifier;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
  else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
  if (specifier) {
    if (!ts.isStringLiteral(specifier) || !allowedImports.has(specifier.text)) {
      problems.push(located(lineOf(node), 'Generated apps may only import react, ./bridge, leaflet, and lucide-react.'));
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
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    const name = node.tagName.getText(generatedSource);
    if (/^[a-z]/.test(name) && disallowedElements.has(name.toLowerCase())) problems.push(located(lineOf(node), `<${name}> is not allowed in generated app code.`));
    for (const attribute of node.attributes.properties) {
      const prop = ts.isJsxAttribute(attribute) ? attribute.name.getText(generatedSource) : '';
      if (prop === 'dangerouslySetInnerHTML') problems.push(located(lineOf(attribute), 'dangerouslySetInnerHTML is not allowed in generated app code. Render text and React elements directly.'));
    }
  }
  ts.forEachChild(node, child => inspectSource(child, problems));
}
{
  const problems = [];
  inspectSource(generatedSource, problems);
  if (problems.length) report(problems.slice(0, 12), problems.length - 12);
}
const modules = JSON.parse(await readFile('modules.json', 'utf8'));
const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
const writablePaths = new Set(manifest.bindings.filter(binding => binding.permissions.includes('write'))
  .flatMap(binding => binding.paths.map(path => binding.module + '#' + path)));
const validators = [];
const keys = [];
for (const module of modules) for (const path of module.paths) {
  if (!writablePaths.has(module.definition.module + '#' + path.path)) continue;
  const schema = module.schemas[path.schemaUri];
  if (!schema) continue;
  const ajv = schema.$schema?.includes('2020-12') ? new Ajv2020({ strict: false, code: { source: true }, allErrors: true }) : new Ajv({ strict: false, code: { source: true }, allErrors: true });
  addFormats(ajv);
  for (const [id, candidate] of Object.entries(module.schemas)) if (id !== schema.$id && id !== path.schemaUri) ajv.addSchema(candidate, id);
  validators.push(`(()=>{const module={exports:{}};${standalone(ajv, ajv.compile(schema))};return module.exports;})()`);
  keys.push(`${module.definition.module}#${path.path}`);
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
const bindingByModule = new Map(manifest.bindings.map(binding => [binding.module, { paths: new Set(binding.paths), writable: binding.permissions.includes('write') }]));
const sourceIds = new Set((manifest.dataSources ?? []).map(source => source.id));
for (const module of modules) for (const path of module.paths) {
  if (!path.schemaUri || !module.schemas?.[path.schemaUri]) continue;
  const schema = module.schemas[path.schemaUri];
  if (schema && typeof schema === 'object' && schema.additionalProperties === false && !schema.patternProperties) {
    const allowed = new Set();
    collectSchemaKeys(schema, module.schemas, allowed);
    if (allowed.size > 0) strictSchemaKeys.set(`${module.definition.module}#${path.path}`, allowed);
  }
}
await writeFile('src/compiled-validators.cjs', `const validators=[${validators.join(',')}];const keys=${JSON.stringify(keys)};exports.validateRecord=(module,path,data)=>{const validator=validators[keys.indexOf(module+'#'+path)];if(!validator)return{valid:false,errors:['Unknown module schema.']};return{valid:validator(data),errors:(validator.errors||[]).slice(0,10).map(e=>(e.instancePath||'/')+' '+e.message)}};`);
await writeFile('src/compiled-validators.d.cts', 'export function validateRecord(module:string,path:string,data:unknown):{valid:boolean;errors:string[]};');
const appPath = resolve('src/App.tsx');
// A generated app is checked for what would stop it running, not for type hygiene. Its author
// often narrows record types by hand ("type Goal = { id; data }"), which makes correct code
// fail strict assignability; those findings are left alone. These always break at runtime:
// names, modules and exports that do not exist, calls of things that are not functions,
// duplicate or early-used declarations, and anything the parser rejects (1xxx, 17xxx).
const breakingCodes = new Set([2304, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2593, 2503, 2307, 2305, 2306, 2614, 2724,
  2349, 2351, 2448, 2449, 2450, 2451, 2300, 2393, 2604, 2657, 2693]);
// Disallowed unsafe dynamic-code primitives.
const disallowedGlobals = new Set(['eval', 'Function', 'importScripts']);
function breaks(diagnostic) {
  if (diagnostic.category !== ts.DiagnosticCategory.Error) return false;
  const code = diagnostic.code;
  if (code < 2000 || (code >= 17000 && code < 18000) || breakingCodes.has(code)) return true;
  // "Property 'useThing' does not exist on type 'typeof React'": a call on a module or built-in that is not there.
  return code === 2339 && /does not exist on type 'typeof /.test(ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '));
}
function checkTypes(requiredWrites, checkWalletUi) {
  const config = ts.parseJsonConfigFileContent(JSON.parse(ts.sys.readFile(resolve('tsconfig.json'))), ts.sys, resolve('.'));
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
  const appFile = program.getSourceFile(appPath);
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  // The compiler's advice to install packages or change the target does not apply: the author cannot do either.
  const message = diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ').replace(/\s*(?:Do you need to|Try `npm)[\s\S]*$/, '').slice(0, 300);
  // The maintained runtime imports the app's default export; that is the one finding outside App.tsx an app can cause.
  if (diagnostics.some(diagnostic => diagnostic.file && diagnostic.file !== appFile && [2306, 1192, 2613, 2305].includes(diagnostic.code) && /App/.test(message(diagnostic)))) {
    report(['App.tsx must be a module whose default export is the React component, for example: export default function App() { … }']);
  }
  const outside = diagnostics.filter(diagnostic => diagnostic.file !== appFile && diagnostic.category === ts.DiagnosticCategory.Error);
  if (outside.length) throw new Error(ts.formatDiagnostics(outside, { getCurrentDirectory: ts.sys.getCurrentDirectory, getCanonicalFileName: name => name, getNewLine: () => '\n' }));
  const breaking = diagnostics.filter(diagnostic => diagnostic.file === appFile && breaks(diagnostic));
  const checker = program.getTypeChecker();
  const problems = breaking.map(diagnostic => located(appFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1, message(diagnostic)));
  const reported = new Set();
  const isExternalType = (type, seen = new Set()) => {
    if (!type || seen.has(type)) return false;
    seen.add(type);
    if (type.isUnionOrIntersection?.()) return type.types.some(member => isExternalType(member, seen));
    const decls = type.getSymbol()?.declarations ?? type.aliasSymbol?.declarations ?? [];
    return decls.some(declaration => declaration.getSourceFile() !== appFile);
  };
  let usesWalletUi = false;
  let referencesWalletConnect = false;
  function inspectGlobals(node) {
    if (ts.isIdentifier(node) && disallowedGlobals.has(node.text) && !reported.has(node.text)) {
      const parent = node.parent;
      const named = (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isJsxAttribute(parent) || ts.isTypeReferenceNode(parent) || ts.isTypeOfExpression(parent) || ts.isTypeQueryNode(parent) ||
        ((ts.isPropertySignature(parent) || ts.isBindingElement(parent) || ts.isParameter(parent) || ts.isVariableDeclaration(parent)) && parent.name === node);
      const declarations = named ? [] : checker.getSymbolAtLocation(node)?.declarations ?? [];
      if (declarations.length && declarations.every(declaration => declaration.getSourceFile() !== appFile)) {
        reported.add(node.text);
        problems.push(located(appFile.getLineAndCharacterOfPosition(node.getStart(appFile)).line + 1,
          `${node.text} is not allowed in generated app code.`));
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === 'connect') referencesWalletConnect = true;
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
  // Reject a definite omission. Generic components may supply the runtime
  // module or path via props. The trusted bridge enforces their actual values.
  const canMatch = (type, value) => type.isUnion() ? type.types.some(member => canMatch(member, value)) : !type.isStringLiteral() || type.value === value;
  const literalString = type => (type.isStringLiteral() ? type.value : undefined);
  const isNestedPath = type => type.isUnion() ? type.types.every(isNestedPath) : type.isStringLiteral() && type.value.includes('/');
  const callProblems = [];
  function inspectCalls(node) {
    if (ts.isCallExpression(node)) {
      const declaration = checker.getResolvedSignature(node)?.declaration;
      if (declaration && declaration.getSourceFile().fileName === resolve('src/bridge.ts')) {
        const name = declaration.name?.getText();
        if (name === 'useWallet') usesWalletUi = true;
        const callLine = appFile.getLineAndCharacterOfPosition(node.getStart(appFile)).line + 1;
        if (node.arguments.length >= 2 && ['useRecords', 'useChildRecords', 'createRecord', 'updateRecord'].includes(name ?? '')) {
          if (name === 'useRecords' && isNestedPath(checker.getTypeAtLocation(node.arguments[1]))) {
            const parent = node.arguments[2];
            if (!parent || (checker.getTypeAtLocation(parent).flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))) {
              report([located(callLine, 'Nested useRecords needs a parent contextId. Load the declared parents and use useChildRecords(module, path, parents.records) for all children, or pass a selected parent contextId to useRecords.')]);
            }
          }
          const mod = literalString(checker.getTypeAtLocation(node.arguments[0]));
          const p = literalString(checker.getTypeAtLocation(node.arguments[1]));
          if (mod !== undefined && p !== undefined) {
            const binding = bindingByModule.get(mod);
            if (!binding || !binding.paths.has(p)) {
              const available = [...bindingByModule.entries()].map(([m, b]) => `${m}: ${[...b.paths].join(', ')}`).join('; ');
              callProblems.push(located(callLine, `Unknown collection binding ('${mod}', '${p}'). Declared bindings: ${available}.`));
            } else if ((name === 'createRecord' || name === 'updateRecord') && !binding.writable) {
              callProblems.push(located(callLine, `Collection ('${mod}', '${p}') is read-only; remove ${name} or use a writable collection.`));
            }
            if ((name === 'createRecord' || name === 'updateRecord') && binding?.paths.has(p)) {
              const dataIndex = name === 'createRecord' ? 2 : 3;
              let dataArg = node.arguments[dataIndex];
              while (dataArg && ts.isParenthesizedExpression(dataArg)) dataArg = dataArg.expression;
              const allowedKeys = strictSchemaKeys.get(`${mod}#${p}`);
              if (dataArg && ts.isObjectLiteralExpression(dataArg) && allowedKeys) {
                for (const property of dataArg.properties) {
                  let fieldName;
                  if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) fieldName = property.name.text;
                  else if (ts.isShorthandPropertyAssignment(property)) fieldName = property.name.text;
                  if (fieldName !== undefined && !allowedKeys.has(fieldName)) {
                    callProblems.push(located(appFile.getLineAndCharacterOfPosition(property.getStart(appFile)).line + 1,
                      `Field '${fieldName}' is not declared in the schema for '${p}'. Valid fields: ${[...allowedKeys].join(', ')}.`));
                  }
                }
              }
            }
          }
          if (name === 'createRecord' || name === 'updateRecord') {
            const module = checker.getTypeAtLocation(node.arguments[0]);
            const path = checker.getTypeAtLocation(node.arguments[1]);
            unmet = unmet.filter(use => name !== use.operation + 'Record' || !canMatch(module, use.module) || !canMatch(path, use.path));
          }
        }
        if (node.arguments.length >= 1 && ['useDataSource', 'readDataSource', 'openSourceLink'].includes(name ?? '')) {
          const sourceId = literalString(checker.getTypeAtLocation(node.arguments[0]));
          if (sourceId !== undefined && !sourceIds.has(sourceId)) {
            callProblems.push(located(callLine, `Unknown data source '${sourceId}'. ${sourceIds.size ? 'Declared sources: ' + [...sourceIds].join(', ') : 'This app has no declared data sources.'}`));
          }
        }
      }
    }
    ts.forEachChild(node, inspectCalls);
  }
  inspectCalls(appFile);
  if (callProblems.length) report(callProblems.slice(0, 12), callProblems.length - 12);
  if (checkWalletUi && (!usesWalletUi || !referencesWalletConnect)) {
    report(["Call useWallet() from './bridge' and render a custom, app-themed splash/connect screen when !wallet.connected && !wallet.demo (with a primary Connect button calling wallet.connect())."]);
  }
  if (unmet.length) report(['Implement the planned user action with the bridge: ' + unmet.map(use => `${use.operation}Record('${use.module}', '${use.path}', …)`).join(', ') + '. Call it from the control the user activates.']);
}
const requiredWrites = process.argv.includes('--check-planned-writes') ? JSON.parse(await readFile('required-writes.json', 'utf8')) : [];
checkTypes(requiredWrites, process.argv.includes('--check-wallet-ui'));
const restrictImports = { name: 'generated-app-imports', setup(builder) {
  builder.onResolve({ filter: /.*/ }, args => {
    if (args.importer === appPath && !allowedImports.has(args.path)) return { errors: [{ text: `Generated apps may only import react, ./bridge, leaflet, and lucide-react; found ${args.path}` }] };
  });
} };
const virtualLeafletCss = { name: 'virtual-leaflet-css', setup(builder) {
  builder.onResolve({ filter: /^leaflet\/dist\/leaflet\.css$/ }, () => ({
    path: 'leaflet/dist/leaflet.css',
    namespace: 'virtual-leaflet-css',
  }));
  builder.onLoad({ filter: /.*/, namespace: 'virtual-leaflet-css' }, () => ({
    contents: '',
    loader: 'js',
  }));
} };
const options = { bundle: true, platform: 'browser', target: 'es2022', minify: true, conditions: ['browser'], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning', plugins: [restrictImports, virtualLeafletCss] };
await mkdir('dist', { recursive: true });
await build({ ...options, entryPoints: ['src/app-entry.tsx'], outfile: 'dist/app.js', format: 'esm' });
await build({ ...options, entryPoints: ['src/validator.ts'], outfile: 'dist/validator.js', format: 'iife' });
for (const name of ['manifest.json', 'modules.json', 'fixtures.json']) await writeFile(`dist/${name}`, await readFile(name));
const stylesCss = await readFile('styles.css', 'utf8');
if (usesLeaflet) {
  const leafletCss = (await readFile(resolve('node_modules/leaflet/dist/leaflet.css'), 'utf8'))
    .replace(/url\(\s*["']?images\/[^)]+\)/gi, 'none');
  await writeFile('dist/styles.css', `/* leaflet */\n${leafletCss}\n/* app */\n${stylesCss}`);
} else {
  await writeFile('dist/styles.css', stylesCss);
}
await buildHostShell({ directory: resolve('dist'), templateRoot: resolve('.') });
