#!/usr/bin/env node
/**
 * Check that literal `t('…')` keys used by the till exist in the English catalogs.
 * `--unused` also reports catalog keys no source file references; `--unused=strict`
 * fails on them (after `tools/i18n-unused-allowlist.json`). Dynamic `t(`prefix.${…}`)`
 * calls mark every key under that prefix used, and exact key strings in other props
 * (e.g. `i18nKey="…"`) count as usage.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'apps/pos/src');
const CATALOGS = [
  'packages/i18n/en.json',
  'packages/i18n/office/en.json',
  'packages/i18n/admin/en.json',
  'packages/i18n/public/en.json',
];
const PLURAL = ['_zero', '_one', '_two', '_few', '_many', '_other'];

const args = process.argv.slice(2);
const unusedArg = args.find(
  (arg) => arg === '--unused' || arg.startsWith('--unused='),
);
const auditUnused = unusedArg !== undefined;
const strictUnused =
  unusedArg === '--unused=strict' || args.includes('--strict-unused');
const allowPath = join(ROOT, 'tools/i18n-unused-allowlist.json');
const allow = existsSync(allowPath)
  ? JSON.parse(readFileSync(allowPath, 'utf8'))
  : {};
const allowKeys = new Set(Array.isArray(allow.keys) ? allow.keys : []);
const allowPrefixes = Array.isArray(allow.prefixes) ? allow.prefixes : [];

function flatten(value, prefix = '', out = new Set()) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    out.add(prefix);
    return out;
  }
  for (const [key, child] of Object.entries(value))
    flatten(child, prefix ? `${prefix}.${key}` : key, out);
  return out;
}

const catalogKeys = Object.fromEntries(
  CATALOGS.map((file) => {
    const parsed = JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
    return [file, flatten(parsed)];
  }),
);
const base = catalogKeys['packages/i18n/en.json'];
const office = catalogKeys['packages/i18n/office/en.json'];
const admin = catalogKeys['packages/i18n/admin/en.json'];
const publicKeys = catalogKeys['packages/i18n/public/en.json'];

const OFFICE_DIRS = new Set([
  'dayclose',
  'day-close',
  'sales',
  'udhaar',
  'suppliers',
  'reports',
  'expenses',
  'labels',
  'settings',
  'peek',
  'quotes',
  'quotations',
  'products',
  'setup',
  'enrol',
  'stock',
]);

const ROUTES = join(SOURCE, 'routes');
const AREA_WRAPPER =
  /<(?:AreaStrings)\s+area=["'](office|admin|public)["']|useAreaStrings(?:EverReady|Status)?\(["'](office|admin|public)["']\)/gu;

/** The area a route belongs to, or null for the base/root routes. */
function routeArea(rel) {
  // Top-level route files are `setup.tsx` / `labels.tsx`, not directories. Strip
  // the route suffix so the office-directory list also covers those files.
  const first = (rel.split('/')[0] ?? '').replace(/\.(?:lazy\.)?tsx$/u, '');
  if (first === 'admin') return 'admin';
  if (first.startsWith('request')) return 'public';
  return OFFICE_DIRS.has(first) ? 'office' : null;
}

/** Resolve the relative TSX imports a route/component uses to mount its page. */
function tsxImports(file) {
  const source = readFileSync(file, 'utf8');
  const out = [];
  for (const match of source.matchAll(
    /(?:from\s+|import\(\s*)['"](\.[^'"]+\.tsx?)['"]/gu,
  )) {
    const target = resolve(dirname(file), match[1] ?? '');
    if (existsSync(target)) out.push(target);
  }
  return out;
}

/** True when a file (or a component it mounts) loads the requested area catalog. */
function wrapsArea(file, area, seen = new Set(), depth = 0) {
  // Only follow the route → page → mounted component chain, not arbitrary helper
  // imports that happen to reference a catalog.
  if (seen.has(file) || depth > 2) return false;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(AREA_WRAPPER))
    if ((match[1] ?? match[2]) === area) return true;
  // `i18n/areas.tsx` declares the helpers for every area; following it would make
  // every import look like a wrapper.
  if (file.endsWith('/i18n/areas.tsx') || file.endsWith('\\i18n\\areas.tsx'))
    return false;
  return tsxImports(file).some((target) =>
    wrapsArea(target, area, seen, depth + 1),
  );
}

function routeSources() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const file = join(dir, entry);
      if (statSync(file).isDirectory()) walk(file);
      else if (entry.endsWith('.tsx')) out.push(file);
    }
  };
  walk(ROUTES);
  return out;
}

const routeFiles = routeSources();
/** A top-level route that wraps an area also covers its child routes. */
const layoutAreas = new Map();
for (const file of routeFiles) {
  const rel = relative(ROUTES, file).replaceAll('\\', '/');
  if (rel.includes('/')) continue;
  const area = routeArea(rel);
  if (area !== null && wrapsArea(file, area))
    layoutAreas.set(rel.split('.')[0], area);
}

function routePath(file) {
  return (
    /create(?:Lazy)?FileRoute\(['"]([^'"]+)['"]\)/u.exec(
      readFileSync(file, 'utf8'),
    )?.[1] ?? null
  );
}

function hasOutlet(file, seen = new Set(), depth = 0) {
  if (seen.has(file) || depth > 4) return false;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  if (/<Outlet\b/u.test(source)) return true;
  return tsxImports(file).some((target) => hasOutlet(target, seen, depth + 1));
}

/** Wrapped parent routes that render an `<Outlet />` cover their child routes. */
const wrappedLayouts = [];
for (const file of routeFiles) {
  const rel = relative(ROUTES, file).replaceAll('\\', '/');
  const area = routeArea(rel);
  const path = routePath(file);
  if (area !== null && path !== null && hasOutlet(file)) {
    if (wrapsArea(file, area)) wrappedLayouts.push({ path, area });
  }
}

function coveredByWrappedLayout(path, area) {
  return wrappedLayouts.some(
    (layout) =>
      layout.area === area &&
      path.startsWith(`${layout.path.replace(/\/$/u, '')}/`),
  );
}

/** Direct area routes must load their own catalog instead of relying on a parent. */
function findDirectAreaGaps() {
  const missing = [];
  for (const file of routeFiles) {
    const rel = relative(ROUTES, file).replaceAll('\\', '/');
    if (rel === '__root.tsx' || rel.startsWith('$') || rel.startsWith('dev.'))
      continue;
    const area = routeArea(rel);
    if (area === null) continue;
    const path = routePath(file);
    if (path !== null && coveredByWrappedLayout(path, area)) continue;
    const layout = rel.split('/')[0]?.split('.')[0] ?? '';
    if (rel.includes('/') && layoutAreas.get(layout) === area) continue;
    const source = readFileSync(file, 'utf8');
    // Path-only routes and layout wrappers do not mount a page of their own.
    if (!/(?:lazyRouteComponent|component:|element:)/u.test(source)) continue;
    if (/<Outlet\b/u.test(source)) continue;
    if (wrapsArea(file, area)) continue;
    missing.push(
      `${relative(ROOT, file)}: ${area} route must load its area strings`,
    );
  }
  return missing;
}

/** Which catalogs a source file may use: base + its feature area. */
function allowedKeys(file) {
  const rel = relative(SOURCE, file).replaceAll('\\', '/');
  const route = rel.startsWith('routes/')
    ? routeArea(rel.slice('routes/'.length))
    : null;
  if (rel.startsWith('admin/') || route === 'admin')
    return new Set([...base, ...admin]);
  if (rel.startsWith('public/') || route === 'public')
    return new Set([...base, ...publicKeys]);
  const area = rel.split('/')[0];
  // A few shared components are only mounted from office screens.
  const officeComponent =
    rel === 'components/PastDatePicker.tsx' ||
    rel === 'components/ListPager.tsx' ||
    rel === 'components/SalesTabs.tsx' ||
    rel === 'components/PaymentDetails.tsx' ||
    // These formatters moved out of their feature directories so the shell and
    // cross-feature imports no longer pull the whole feature chunk (D-310).
    rel === 'lib/salesFormat.ts' ||
    rel === 'lib/udhaarFormat.ts' ||
    rel === 'lib/reportFormat.ts';
  if (officeComponent || OFFICE_DIRS.has(area) || route === 'office')
    return new Set([...base, ...office]);
  return base;
}

const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry);
    if (statSync(file).isDirectory()) walk(file);
    else if (
      /\.(ts|tsx)$/u.test(entry) &&
      !entry.includes('.test.') &&
      !entry.endsWith('.d.ts')
    )
      files.push(file);
  }
}
walk(SOURCE);

const missing = [];
const used = new Set();
const literal = /\bt\(\s*(['"`])((?:\\.|(?!\1).)+)\1/gu;
/** Any quoted string that exactly names a catalog key (i18nKey props, constants). */
const quoted = /(['"`])([A-Za-z0-9_.-]+)\1/gu;

missing.push(...findDirectAreaGaps());
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const keys = allowedKeys(file);
  const mark = (key) => {
    used.add(key);
    for (const suffix of PLURAL) used.add(`${key}${suffix}`);
  };
  for (const match of source.matchAll(literal)) {
    const key = match[2];
    if (key.includes('${')) {
      // Dynamic keys (`stock.reason.${code}`) cannot be checked exactly. At least
      // require the static prefix to name a real catalog branch, so a renamed area
      // or a typo in the prefix still fails.
      const prefix = key.slice(0, key.indexOf('${'));
      // A bare namespace root (`payment.`, `unit.`) would mark every key in that
      // namespace as used and blind the unused-key audit. Require a typed key map (or
      // at least a field prefix) instead of expanding a whole root namespace here.
      const bareRoot =
        prefix.endsWith('.') && !prefix.slice(0, -1).includes('.');
      if (bareRoot) {
        missing.push(
          `${relative(ROOT, file)}: ${key} uses a bare namespace root; use a literal key map instead`,
        );
        continue;
      }
      if (
        prefix.includes('.') &&
        ![...keys].some((candidate) => candidate.startsWith(prefix))
      )
        missing.push(
          `${relative(ROOT, file)}: ${key} (no key starts with ${prefix})`,
        );
      for (const candidate of keys)
        if (candidate.startsWith(prefix)) used.add(candidate);
      continue;
    }
    if (keys.has(key) || PLURAL.some((suffix) => keys.has(`${key}${suffix}`))) {
      mark(key);
      continue;
    }
    missing.push(`${relative(ROOT, file)}: ${key}`);
  }
  for (const match of source.matchAll(quoted)) {
    const value = match[2];
    if (keys.has(value)) {
      mark(value);
      continue;
    }
    // A quoted key stored in an object/constant must belong to this file's area. This
    // catches e.g. an office-only `count.title` left on HomePage, which a literal
    // `t('…')` scan never sees.
    if (
      typeof value === 'string' &&
      value.includes('.') &&
      (office.has(value) || admin.has(value) || publicKeys.has(value)) &&
      !base.has(value)
    )
      missing.push(
        `${relative(ROOT, file)}: ${value} belongs to another area catalog`,
      );
  }
  // Dynamic keys built outside a direct `t(\`…\`)` call (a ternary, a helper argument,
  // an object field) still name a catalog branch. Mark that branch used so the unused
  // audit does not propose deleting live translations.
  for (const match of source.matchAll(/`([A-Za-z0-9_.-]+)\$\{/gu)) {
    const prefix = match[1];
    if (prefix === undefined || prefix === '') continue;
    // A bare namespace root (`printer.`) would blind the unused-key audit to a whole
    // catalog branch; require a real key prefix with a namespace and a field name.
    if (!prefix.includes('.') || prefix.endsWith('.')) continue;
    for (const key of keys) if (key.startsWith(prefix)) used.add(key);
  }
}
if (missing.length > 0) {
  console.error(`i18n key usage: ${missing.length} missing key(s)`);
  for (const line of missing) console.error(`  ${line}`);
  process.exit(1);
}
if (auditUnused) {
  const catalog = new Set([...base, ...office, ...admin, ...publicKeys]);
  const unused = [...catalog]
    .filter((key) => !used.has(key))
    .filter((key) => !allowKeys.has(key))
    .filter((key) => !allowPrefixes.some((prefix) => key.startsWith(prefix)))
    .sort();
  console.log(`i18n unused keys: ${unused.length} (report mode)`);
  for (const key of unused) console.log(`  ${key}`);
  if (strictUnused && unused.length > 0) {
    console.error(
      `i18n unused keys: FAIL (${unused.length}); add a real usage, remove the key, or allow-list it in tools/i18n-unused-allowlist.json`,
    );
    process.exit(1);
  }
}
console.log('i18n key usage: pass');
