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

/**
 * Routes that mount a component directly (not under an AreaStrings parent), so the
 * component itself must load its area catalog. Keep this list in sync with new direct
 * office routes; the stock-count cold-load regression was exactly this gap.
 */
const DIRECT_AREA_ROUTES = [
  {
    route: 'routes/stock/count.tsx',
    component: 'products/StockCount.tsx',
    area: 'office',
  },
];

/** Which catalogs a source file may use: base + its feature area. */
function allowedKeys(file) {
  const rel = relative(SOURCE, file).replaceAll('\\', '/');
  if (rel.startsWith('admin/') || rel.startsWith('routes/admin/'))
    return new Set([...base, ...admin]);
  if (rel.startsWith('public/') || rel.startsWith('routes/request'))
    return new Set([...base, ...publicKeys]);
  const area = rel.split('/')[0];
  // A few shared components are only mounted from office screens.
  const officeComponent =
    rel === 'components/PastDatePicker.tsx' ||
    rel === 'components/ListPager.tsx' ||
    rel === 'components/SalesTabs.tsx' ||
    // These formatters moved out of their feature directories so the shell and
    // cross-feature imports no longer pull the whole feature chunk (D-310).
    rel === 'lib/salesFormat.ts' ||
    rel === 'lib/udhaarFormat.ts' ||
    rel === 'lib/reportFormat.ts';
  if (
    officeComponent ||
    OFFICE_DIRS.has(area) ||
    (rel.startsWith('routes/') &&
      OFFICE_DIRS.has(rel.split('/')[1]?.replace(/\.tsx?$/u, '') ?? ''))
  )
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

for (const { route, component, area } of DIRECT_AREA_ROUTES) {
  const routePath = join(SOURCE, route);
  const componentPath = join(SOURCE, component);
  if (!existsSync(routePath) || !existsSync(componentPath)) {
    missing.push(`${route}: direct area route or component is missing`);
    continue;
  }
  const source = readFileSync(componentPath, 'utf8');
  const wraps =
    new RegExp(`<AreaStrings\\s+area=["']${area}["']`, 'u').test(source) ||
    new RegExp(`useAreaStrings\\(["']${area}["']\\)`, 'u').test(source);
  if (!wraps)
    missing.push(
      `${component}: direct ${area} route component must load its area strings`,
    );
}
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
