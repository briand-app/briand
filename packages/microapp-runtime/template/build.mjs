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

const GLOBAL_CONTAINER_NAMES = new Set(['globalThis', 'window', 'self', 'top', 'parent', 'frames']);
const BLOCKED_BRACKET_GLOBAL_PROPS = new Set([
  'fetch',
  'Request',
  'WebSocket',
  'EventSource',
  'XMLHttpRequest',
  'sendBeacon',
  'eval',
  'Function',
  'importScripts',
  'navigator',
]);
const NETWORK_CONSTRUCTOR_NAMES = new Set(['Request', 'WebSocket', 'EventSource']);
const URL_MUTATION_PROPS = new Set(['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'username', 'password']);

function unwrapSyntaxExpr(expr) {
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
}

function getGlobalOrNavigatorName(expr) {
  const unwrapped = unwrapSyntaxExpr(expr);
  if (!unwrapped) return undefined;
  if (ts.isIdentifier(unwrapped)) {
    if (GLOBAL_CONTAINER_NAMES.has(unwrapped.text) || unwrapped.text === 'navigator') return unwrapped.text;
    return undefined;
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const base = getGlobalOrNavigatorName(unwrapped.expression);
    if (base && (GLOBAL_CONTAINER_NAMES.has(unwrapped.name.text) || unwrapped.name.text === 'navigator')) {
      return `${base}.${unwrapped.name.text}`;
    }
  }
  return undefined;
}

function collectMutatedUrlIdentifiers(root) {
  const mutated = new Set();
  const visit = node => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapSyntaxExpr(node.left);
      if (
        ts.isPropertyAccessExpression(lhs) &&
        ts.isIdentifier(lhs.expression) &&
        URL_MUTATION_PROPS.has(lhs.name.text)
      ) {
        mutated.add(lhs.expression.text);
      } else if (ts.isElementAccessExpression(lhs) && ts.isIdentifier(lhs.expression)) {
        mutated.add(lhs.expression.text);
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Object' &&
      (node.expression.name.text === 'assign' || node.expression.name.text === 'defineProperty') &&
      node.arguments.length >= 1 &&
      ts.isIdentifier(unwrapSyntaxExpr(node.arguments[0]))
    ) {
      mutated.add(unwrapSyntaxExpr(node.arguments[0]).text);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return mutated;
}

const mutatedUrlIdentifiers = collectMutatedUrlIdentifiers(generatedSource);

function normalizeSegments(segments) {
  const merged = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if ('static' in seg && prev && 'static' in prev) {
      prev.static += seg.static;
    } else if ('dynamic' in seg && prev && 'dynamic' in prev) {
      continue;
    } else if ('static' in seg && seg.static === '') {
      continue;
    } else {
      merged.push('static' in seg ? { static: seg.static } : { dynamic: true });
    }
  }
  return merged.length ? merged : [{ static: '' }];
}

function combineSegmentBranches(leftBranches, rightBranches) {
  const out = [];
  for (const l of leftBranches) {
    for (const r of rightBranches) {
      out.push(normalizeSegments([...l, ...r]));
      if (out.length >= 8) return out;
    }
  }
  return out;
}

function resolveFullyStaticString(expr, scope, seen = new Set(), depth = 0) {
  const branches = resolveUrlBranches(expr, scope, seen, depth);
  if (!branches || branches.length !== 1) return undefined;
  const segs = branches[0];
  if (segs.length === 1 && 'static' in segs[0]) return segs[0].static;
  return undefined;
}

function resolveUrlBranches(rawExpr, scope, seen = new Set(), depth = 0) {
  if (!rawExpr || depth > 12) return null;
  const expr = unwrapSyntaxExpr(rawExpr);
  if (!expr) return null;

  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return [[{ static: expr.text }]];
  }
  if (ts.isTemplateExpression(expr)) {
    let branches = [[{ static: expr.head.text }]];
    for (const span of expr.templateSpans) {
      const spanBranches = resolveUrlBranches(span.expression, scope, seen, depth + 1);
      const nextPart = spanBranches ?? [[{ dynamic: true }]];
      branches = combineSegmentBranches(branches, nextPart);
      if (span.literal.text) {
        branches = combineSegmentBranches(branches, [[{ static: span.literal.text }]]);
      }
    }
    return branches;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const leftBranches = resolveUrlBranches(expr.left, scope, seen, depth + 1);
    const rightBranches = resolveUrlBranches(expr.right, scope, seen, depth + 1);
    if (!leftBranches) return null;
    return combineSegmentBranches(leftBranches, rightBranches ?? [[{ dynamic: true }]]);
  }
  if (ts.isConditionalExpression(expr)) {
    const whenTrue = resolveUrlBranches(expr.whenTrue, scope, seen, depth + 1);
    const whenFalse = resolveUrlBranches(expr.whenFalse, scope, seen, depth + 1);
    if (!whenTrue || !whenFalse) return null;
    return [...whenTrue, ...whenFalse].slice(0, 8);
  }
  if (ts.isIdentifier(expr)) {
    if (seen.has(expr.text)) return null;
    const init = scope.get(expr.text);
    if (!init) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(expr.text);
    if (
      ts.isNewExpression(unwrapSyntaxExpr(init)) &&
      ts.isIdentifier(unwrapSyntaxExpr(init).expression) &&
      unwrapSyntaxExpr(init).expression.text === 'URL' &&
      mutatedUrlIdentifiers.has(expr.text)
    ) {
      return null;
    }
    return resolveUrlBranches(init, scope, nextSeen, depth + 1);
  }
  if (ts.isNewExpression(expr)) {
    const ctor = unwrapSyntaxExpr(expr.expression);
    const ctorName = ts.isIdentifier(ctor)
      ? ctor.text
      : ts.isPropertyAccessExpression(ctor) && getGlobalOrNavigatorName(ctor.expression)
        ? ctor.name.text
        : undefined;
    if (ctorName === 'URL' && expr.arguments?.length) {
      if (expr.arguments.length === 1) {
        return resolveUrlBranches(expr.arguments[0], scope, seen, depth + 1);
      }
      const firstBranches = resolveUrlBranches(expr.arguments[0], scope, seen, depth + 1);
      const baseBranches = resolveUrlBranches(expr.arguments[1], scope, seen, depth + 1);
      if (!firstBranches) return null;
      const resolved = [];
      for (const segs of firstBranches) {
        const firstSeg = segs[0];
        if (!firstSeg || !('static' in firstSeg)) return null;
        const trimmed = firstSeg.static.trimStart();
        if (/^(https?|wss?):\/\//i.test(trimmed)) {
          resolved.push(segs);
          continue;
        }
        if (trimmed.startsWith('//') || !baseBranches) return null;
        for (const baseSegs of baseBranches) {
          const baseFirst = baseSegs[0];
          if (!baseFirst || !('static' in baseFirst) || baseSegs.some(s => 'dynamic' in s)) return null;
          try {
            const combined = new URL(trimmed, baseFirst.static).href;
            resolved.push(normalizeSegments([{ static: combined }, ...segs.slice(1)]));
          } catch {
            return null;
          }
        }
      }
      return resolved.length ? resolved.slice(0, 8) : null;
    }
    if (ctorName === 'Request' && expr.arguments?.length) {
      return resolveUrlBranches(expr.arguments[0], scope, seen, depth + 1);
    }
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const method = expr.expression.name.text;
    if (method === 'toString' && expr.arguments.length === 0) {
      return resolveUrlBranches(expr.expression.expression, scope, seen, depth + 1);
    }
    if (method === 'concat') {
      let branches = resolveUrlBranches(expr.expression.expression, scope, seen, depth + 1);
      if (!branches) return null;
      for (const arg of expr.arguments) {
        const argBranches = resolveUrlBranches(arg, scope, seen, depth + 1);
        branches = combineSegmentBranches(branches, argBranches ?? [[{ dynamic: true }]]);
      }
      return branches;
    }
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'href') {
    const target = unwrapSyntaxExpr(expr.expression);
    if (ts.isIdentifier(target) && mutatedUrlIdentifiers.has(target.text)) return null;
    return resolveUrlBranches(target, scope, seen, depth + 1);
  }
  return null;
}

function validateUrlSegments(node, segments, problems) {
  const first = segments[0];
  const hasDynamic = segments.some(seg => 'dynamic' in seg);
  if (!first || !('static' in first)) {
    problems.push(
      located(
        lineOf(node),
        'External network request URL cannot be statically verified. Use a literal URL for an approved public service, a relative path, or fetchDataSource()/useDataSource() for declared manifest dataSources.',
      ),
    );
    return;
  }
  const prefix = first.static.trimStart();
  if (!prefix) {
    problems.push(
      located(
        lineOf(node),
        'External network request URL cannot be statically verified. Use a literal URL for an approved public service, a relative path, or fetchDataSource()/useDataSource() for declared manifest dataSources.',
      ),
    );
    return;
  }
  // Relative same-origin paths (strictly disallowing protocol-relative '//' and '/' + dynamic).
  if (
    prefix.startsWith('./') ||
    prefix.startsWith('../') ||
    /^\/[^/\\]/.test(prefix) ||
    (!hasDynamic && prefix === '/') ||
    (!hasDynamic && /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*(?:\?[^#]*)?(?:#.*)?$/.test(prefix))
  ) {
    return;
  }
  if (prefix.startsWith('//')) {
    problems.push(
      located(
        lineOf(node),
        'Protocol-relative external URLs are not allowed. Use an explicit https:// URL for an approved keyless public service or fetchDataSource()/useDataSource().',
      ),
    );
    return;
  }
  const absMatch = /^(https?|wss?):\/\/([^/\s?#]*)(.*)$/i.exec(prefix);
  if (!absMatch) {
    problems.push(
      located(
        lineOf(node),
        'External network request URL cannot be statically verified. Use a literal https:// URL for an approved public service, a relative path, or fetchDataSource()/useDataSource().',
      ),
    );
    return;
  }
  const rawAuthority = absMatch[2];
  const afterAuthority = absMatch[3];
  // When dynamic segments follow, require a fixed authority terminated by '/', '?', or '#' in the static prefix.
  if (!rawAuthority || (hasDynamic && !/^[/#?]/.test(afterAuthority))) {
    problems.push(
      located(
        lineOf(node),
        'External network request host must be statically fixed to an approved service. Use fetchDataSource()/useDataSource() for dynamic external URLs.',
      ),
    );
    return;
  }
  let host = '';
  try {
    host = new URL(prefix.replace(/\{[^}]+\}/g, 's')).hostname.toLowerCase();
  } catch {
    host = '';
  }
  if (!host) {
    problems.push(
      located(
        lineOf(node),
        'External network request URL is malformed or cannot be verified against an approved host.',
      ),
    );
    return;
  }
  if (host === 'localhost' || host === '127.0.0.1') return;
  if (!isApprovedExternalHost(host)) {
    problems.push(
      located(
        lineOf(node),
        `External network request to unapproved host '${host}'. Use a declared manifest dataSource via fetchDataSource()/useDataSource() or an approved keyless public service.`,
      ),
    );
  }
}

function checkNetworkCallUrl(node, argNode, scope, problems) {
  if (!argNode) {
    problems.push(
      located(
        lineOf(node),
        'External network request URL cannot be statically verified. Use a literal URL for an approved public service, a relative path, or fetchDataSource()/useDataSource().',
      ),
    );
    return;
  }
  const branches = resolveUrlBranches(argNode, scope);
  if (!branches || !branches.length) {
    problems.push(
      located(
        lineOf(node),
        'External network request URL cannot be statically verified. Use a literal URL for an approved public service, a relative path, or fetchDataSource()/useDataSource() for dynamic URLs.',
      ),
    );
    return;
  }
  for (const segments of branches) {
    validateUrlSegments(node, segments, problems);
  }
}

function collectBoundNames(nameNode, out) {
  if (ts.isIdentifier(nameNode)) {
    out.push(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBoundNames(el.name, out);
    }
  }
}

function extendScopeForContainer(node, parentScope) {
  const needsScope =
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isFunctionLike(node);
  if (!needsScope) return parentScope;

  const childScope = new Map(parentScope);
  if (ts.isFunctionLike(node)) {
    for (const param of node.parameters) {
      const names = [];
      collectBoundNames(param.name, names);
      for (const n of names) childScope.set(n, null);
    }
  }
  const statements =
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node)
      ? node.statements
      : undefined;
  if (statements) {
    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt)) {
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            childScope.set(decl.name.text, isConst && decl.initializer ? decl.initializer : null);
          } else {
            const names = [];
            collectBoundNames(decl.name, names);
            for (const n of names) childScope.set(n, null);
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        childScope.set(stmt.name.text, null);
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        childScope.set(stmt.name.text, null);
      }
    }
  }
  return childScope;
}

function inspectSource(node, problems, parentScope = new Map()) {
  const scope = extendScopeForContainer(node, parentScope);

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
  // Block computed/bracket access on global containers and navigator (prevents globalThis['fetch'], window['fe'+'tch'], etc.).
  if (ts.isElementAccessExpression(node)) {
    const targetName = getGlobalOrNavigatorName(node.expression);
    if (targetName) {
      const propName = resolveFullyStaticString(node.argumentExpression, scope);
      if (propName === undefined || BLOCKED_BRACKET_GLOBAL_PROPS.has(propName)) {
        problems.push(
          located(
            lineOf(node),
            `Bracket access on '${targetName}'${propName ? ` for '${propName}'` : ''} is not allowed in generated app code. Call fetch() directly with an approved URL or use fetchDataSource()/useDataSource().`,
          ),
        );
      }
    }
  }
  // Block destructuring network/code globals directly from globalThis/window/self/navigator.
  if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
    const targetName = getGlobalOrNavigatorName(node.initializer);
    if (targetName) {
      for (const el of node.name.elements) {
        if (!ts.isBindingElement(el)) continue;
        let propName;
        if (!el.propertyName) {
          propName = ts.isIdentifier(el.name) ? el.name.text : undefined;
        } else if (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)) {
          propName = el.propertyName.text;
        } else if (ts.isComputedPropertyName(el.propertyName)) {
          propName = resolveFullyStaticString(el.propertyName.expression, scope);
          if (propName === undefined) {
            problems.push(
              located(lineOf(el), `Computed destructuring from '${targetName}' is not allowed in generated app code.`),
            );
            continue;
          }
        }
        if (propName && BLOCKED_BRACKET_GLOBAL_PROPS.has(propName)) {
          problems.push(
            located(
              lineOf(el),
              `Destructuring '${propName}' from '${targetName}' is not allowed in generated app code. Call fetch() directly with an approved URL or use fetchDataSource()/useDataSource().`,
            ),
          );
        }
      }
    }
  }
  // Block navigator.sendBeacon / sendBeacon and XMLHttpRequest across all call/property/new forms.
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text === 'sendBeacon') {
      problems.push(
        located(
          lineOf(node),
          'navigator.sendBeacon is not allowed in generated app code. Use fetchDataSource()/useDataSource() for declared external sources.',
        ),
      );
    } else if (node.name.text === 'XMLHttpRequest' && getGlobalOrNavigatorName(node.expression)) {
      problems.push(
        located(
          lineOf(node),
          'XMLHttpRequest is not allowed in generated app code. Use fetch() with an approved public service or fetchDataSource()/useDataSource().',
        ),
      );
    }
  }
  // Topic 14: enforce external API consent statically while keeping CSP connect-src open for arbitrary DWNs.
  if (ts.isCallExpression(node)) {
    const callee = unwrapSyntaxExpr(node.expression);
    if (ts.isIdentifier(callee) && callee.text === 'sendBeacon') {
      problems.push(
        located(
          lineOf(node),
          'sendBeacon is not allowed in generated app code. Use fetchDataSource()/useDataSource() for declared external sources.',
        ),
      );
    } else if (
      (ts.isIdentifier(callee) && callee.text === 'fetch') ||
      (ts.isPropertyAccessExpression(callee) && callee.name.text === 'fetch')
    ) {
      checkNetworkCallUrl(node, node.arguments[0], scope, problems);
    }
  } else if (ts.isNewExpression(node)) {
    const ctor = unwrapSyntaxExpr(node.expression);
    const ctorName = ts.isIdentifier(ctor)
      ? ctor.text
      : ts.isPropertyAccessExpression(ctor) && getGlobalOrNavigatorName(ctor.expression)
        ? ctor.name.text
        : undefined;
    if (ctorName === 'XMLHttpRequest') {
      problems.push(
        located(
          lineOf(node),
          'XMLHttpRequest is not allowed in generated app code. Use fetch() with an approved public service or fetchDataSource()/useDataSource().',
        ),
      );
    } else if (ctorName && NETWORK_CONSTRUCTOR_NAMES.has(ctorName)) {
      checkNetworkCallUrl(node, node.arguments?.[0], scope, problems);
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
  ts.forEachChild(node, child => inspectSource(child, problems, scope));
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
function collectSchemaKeys(node, schemas, target, rootSchema = node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (typeof node.$ref === 'string') {
    const hashRef = /^#\/(definitions|\$defs)\/([^/]+)$/.exec(node.$ref);
    if (hashRef) {
      const refTarget = rootSchema?.[hashRef[1]]?.[decodeURIComponent(hashRef[2])];
      if (refTarget) collectSchemaKeys(refTarget, schemas, target, rootSchema, seen);
    } else {
      const [baseUri, fragment] = node.$ref.split('#');
      const externalRoot = baseUri ? schemas[baseUri] : rootSchema;
      if (externalRoot && typeof externalRoot === 'object') {
        if (!fragment) {
          collectSchemaKeys(externalRoot, schemas, target, externalRoot, seen);
        } else {
          const fragMatch = /^\/(definitions|\$defs)\/([^/]+)$/.exec(fragment);
          const refTarget = fragMatch ? externalRoot?.[fragMatch[1]]?.[decodeURIComponent(fragMatch[2])] : undefined;
          if (refTarget) collectSchemaKeys(refTarget, schemas, target, externalRoot, seen);
        }
      }
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const key of Object.keys(node.properties)) target.add(key);
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(node[key])) {
      for (const branch of node[key]) collectSchemaKeys(branch, schemas, target, rootSchema, seen);
    }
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
const disallowedGlobals = new Set(['eval', 'Function', 'importScripts', 'XMLHttpRequest']);
const directCallOnlyNetworkGlobals = new Set(['fetch', 'Request', 'WebSocket', 'EventSource']);
function breaks(diagnostic) {
  if (diagnostic.category !== ts.DiagnosticCategory.Error) return false;
  const code = diagnostic.code;
  if (code < 2000 || (code >= 17000 && code < 18000) || breakingCodes.has(code)) return true;
  return (
    code === 2339 &&
    /does not exist on type '(?:typeof |GuardedModuleStore')/.test(
      ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
    )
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
  // Catch nested StoreCollectionFamily passed directly to useStore() via native TS2345.
  for (const diagnostic of diagnostics) {
    if (diagnostic.file !== appFile || diagnostic.code !== 2345) continue;
    if (!/StoreCollectionFamily/.test(message(diagnostic))) continue;
    problems.push(
      located(
        appFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
        'Nested collection requires a parent contextId. Call collection.within(parentContextId) for a selected parent, or use app.children(module, path, parentContextIds) for multiple parents.',
      ),
    );
  }
  const reported = new Set();
  let usesWalletUi = false;
  let referencesWalletConnect = false;

  function isTypeOnlyPosition(node) {
    let cur = node;
    while (cur && cur.parent) {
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
      if (ts.isQualifiedName(p) || ts.isPropertyAccessExpression(p)) {
        cur = p;
        continue;
      }
      break;
    }
    return false;
  }

  function inspectGlobals(node) {
    if (ts.isIdentifier(node) && disallowedGlobals.has(node.text) && !reported.has(node.text)) {
      const parent = node.parent;
      const named =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isJsxAttribute(parent) ||
        isTypeOnlyPosition(node) ||
        ts.isTypeOfExpression(parent) ||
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
    if (ts.isIdentifier(node) && directCallOnlyNetworkGlobals.has(node.text)) {
      const parent = node.parent;
      const isGlobalProp =
        ts.isPropertyAccessExpression(parent) &&
        parent.name === node &&
        Boolean(getGlobalOrNavigatorName(parent.expression));
      const nonGlobalNamed =
        (ts.isPropertyAccessExpression(parent) && parent.name === node && !isGlobalProp) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isJsxAttribute(parent) ||
        isTypeOnlyPosition(node) ||
        ts.isTypeOfExpression(parent) ||
        (ts.isBinaryExpression(parent) &&
          parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
          parent.right === node) ||
        ((ts.isPropertySignature(parent) ||
          ts.isBindingElement(parent) ||
          ts.isParameter(parent) ||
          ts.isVariableDeclaration(parent)) &&
          parent.name === node);
      if (!nonGlobalNamed) {
        const refNode = isGlobalProp ? parent : node;
        const refParent = refNode.parent;
        const isDirectCall =
          (node.text === 'fetch' &&
            ts.isCallExpression(refParent) &&
            unwrapSyntaxExpr(refParent.expression) === refNode) ||
          (node.text !== 'fetch' &&
            ts.isNewExpression(refParent) &&
            unwrapSyntaxExpr(refParent.expression) === refNode);
        if (!isDirectCall) {
          const declarations = checker.getSymbolAtLocation(node)?.declarations ?? [];
          if (declarations.length && declarations.every(declaration => declaration.getSourceFile() !== appFile)) {
            problems.push(
              located(
                appFile.getLineAndCharacterOfPosition(node.getStart(appFile)).line + 1,
                `Do not alias or indirectly invoke '${node.text}'. Call ${node.text === 'fetch' ? 'fetch()' : `new ${node.text}()`} directly with an approved URL or use fetchDataSource()/useDataSource().`,
              ),
            );
          }
        }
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

  // Single-pass direct and local-variable resolution for `app.collection(mod, path)` / `.within(...)`.
  const localCollections = new Map();
  const resolveCollectionExpr = (rawExpr, depth = 0) => {
    if (!rawExpr || depth > 6) return undefined;
    const expr = unwrapExpr(rawExpr);
    if (!expr) return undefined;
    if (ts.isConditionalExpression(expr)) {
      return resolveCollectionExpr(expr.whenTrue, depth + 1) ?? resolveCollectionExpr(expr.whenFalse, depth + 1);
    }
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        return resolveCollectionExpr(expr.right, depth + 1) ?? resolveCollectionExpr(expr.left, depth + 1);
      }
    }
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      return sym ? localCollections.get(sym) : undefined;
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
        const body = expr.arguments[0].body;
        if (!ts.isBlock(body)) return resolveCollectionExpr(body, depth + 1);
        for (const stmt of body.statements) {
          if (ts.isReturnStatement(stmt) && stmt.expression) {
            const found = resolveCollectionExpr(stmt.expression, depth + 1);
            if (found) return found;
          }
        }
        return undefined;
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === 'collection' && expr.arguments.length >= 2) {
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
        if (method === 'within') {
          const base = resolveCollectionExpr(callee.expression, depth + 1);
          return base ? { ...base, hasWithin: true } : undefined;
        }
      }
    }
    return undefined;
  };

  const collectLocals = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const meta = resolveCollectionExpr(node.initializer);
      const sym = meta ? checker.getSymbolAtLocation(node.name) : undefined;
      if (sym && meta) localCollections.set(sym, meta);
    }
    ts.forEachChild(node, collectLocals);
  };
  collectLocals(appFile);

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
        const meta = resolveCollectionExpr(node.arguments[0]);
        if (meta?.isNested && !meta.hasWithin) {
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
            const meta = resolveCollectionExpr(node.expression.expression.expression);
            if (meta) {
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
        ['useDataSource', 'fetchDataSource'].includes(declName ?? '')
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
