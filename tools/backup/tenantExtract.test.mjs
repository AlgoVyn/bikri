import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32 as nodeCrc32 } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SNAPSHOT_TABLES } from '../../apps/api/src/sync/tables.ts';
import { APP_VERSION as CORE_APP_VERSION } from '../../packages/core/src/version.ts';
import { EXPORT_TABLES } from './tables.mjs';
import {
  APP_VERSION,
  backupExportedAt,
  main,
  stripRow,
  tableCsv,
} from './tenant-extract.mjs';
import { zipStore } from './zip.mjs';

afterEach(() => {
  vi.restoreAllMocks();
});

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/** Minimal independent ZIP reader: validates central/local offsets, CRC and no overlaps. */
function readZip(path) {
  const bytes = readFileSync(path);
  let eocd = -1;
  for (
    let at = bytes.length - 22;
    at >= Math.max(0, bytes.length - 65_557);
    at -= 1
  ) {
    if (bytes.readUInt32LE(at) === SIG_EOCD) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  const count = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  if (centralOffset + centralSize !== eocd)
    throw new Error('central directory bounds are wrong');
  const entries = new Map();
  const ranges = [];
  let at = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (bytes.readUInt32LE(at) !== SIG_CENTRAL)
      throw new Error(`bad central header ${index}`);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const compSize = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLen = bytes.readUInt16LE(at + 28);
    const extraLen = bytes.readUInt16LE(at + 30);
    const commentLen = bytes.readUInt16LE(at + 32);
    const localOffset = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    at += 46 + nameLen + extraLen + commentLen;
    if (bytes.readUInt32LE(localOffset) !== SIG_LOCAL)
      throw new Error(`bad local header for ${name}`);
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = bytes.subarray(dataStart, dataStart + compSize);
    if (method !== 0 || size !== compSize)
      throw new Error(`bad stored entry ${name}`);
    if (nodeCrc32(data) >>> 0 !== crc) throw new Error(`CRC mismatch ${name}`);
    const localName = bytes
      .subarray(localOffset + 30, localOffset + 30 + localNameLen)
      .toString('utf8');
    if (localName !== name) throw new Error(`local name mismatch ${name}`);
    ranges.push({ name, start: localOffset, end: dataStart + compSize });
    entries.set(name, { text: data.toString('utf8') });
  }
  if (at !== eocd) throw new Error('central directory did not end at EOCD');
  ranges.sort((a, b) => a.start - b.start);
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index];
    if (index === 0 && range.start !== 0)
      throw new Error('archive does not start at 0');
    if (index > 0 && range.start !== ranges[index - 1].end)
      throw new Error(`entries overlap or gap before ${range.name}`);
  }
  return entries;
}

describe('tenant extraction', () => {
  it('removes the tenant and device secrets, and keeps snapshot tables only', () => {
    expect(
      stripRow('devices', {
        tenant_id: 't1',
        id: 'd1',
        token_hash: 'secret',
        prev_seen_at: 123,
        name: 'Counter',
      }),
    ).toEqual({ id: 'd1', name: 'Counter' });
    expect(
      stripRow('products', {
        tenant_id: 't1',
        id: 'p1',
        name_en: 'Phone',
        on_hand_milli: 5000,
        cost_changed_at: 123,
        bundle_since: 456,
        has_stock_movements: 1,
      }),
    ).toEqual({
      id: 'p1',
      name_en: 'Phone',
      bundle_since: 456,
      has_stock_movements: 1,
    });
    expect(EXPORT_TABLES).toEqual([...SNAPSHOT_TABLES]);
    for (const operational of [
      'tenant_usage',
      'change_log',
      'applied_tx',
      'enrolment_codes',
      'owner_email_codes',
    ])
      expect(EXPORT_TABLES).not.toContain(operational);
  });

  it('uses the nightly backup time and current app version', () => {
    expect(backupExportedAt('2026-10-27')).toBe(
      Date.parse('2026-10-27T05:05:00+05:00'),
    );
    expect(() => backupExportedAt('2026-02-31')).toThrow('not a real date');
    expect(() => backupExportedAt('27-10-2026')).toThrow('YYYY-MM-DD');
    expect(APP_VERSION).toBe(process.env.APP_VERSION ?? CORE_APP_VERSION);
  });

  it('hides server-only product columns from the CSV copy', () => {
    const csv = tableCsv(
      [
        {
          id: 'p1',
          name_en: 'Phone',
          bundle_since: 1_700_000_000_000,
          has_stock_movements: 1,
          on_hand_milli: 5000,
        },
      ],
      'Asia/Karachi',
      'products',
    ).replace(/^\uFEFF/u, '');
    expect(csv).not.toContain('bundle_since');
    expect(csv).not.toContain('has_stock_movements');
    expect(csv).not.toContain('on_hand_milli');
  });

  it('writes human-readable CSV with rupees, percent and shop-local event time', () => {
    const csv = tableCsv(
      [
        {
          id: 's1',
          note: '=1+1',
          business_date: '2026-10-27',
          created_at: Date.parse('2026-10-27T06:00:00Z'),
          total: -12345,
          bundle_discount_total: 500,
          card_total: 750,
          bank_total: 250,
          udhaar_given: 1000,
          discount_type: 'pct',
          discount_value: 1250,
          cost_snapshot: 500,
          default_credit_limit: 4000000,
          round_total_to: 100,
          setup_completed_at: Date.parse('2026-10-27T06:00:00Z'),
        },
      ],
      'Asia/Kathmandu',
    ).replace(/^\uFEFF/u, '');
    expect(csv).toContain("'=1+1");
    expect(csv).toContain(',-123.45,');
    expect(csv).toContain(',5.00,');
    expect(csv).toContain(',7.50,');
    expect(csv).toContain(',2.50,');
    expect(csv).toContain(',10.00,');
    expect(csv).toContain(',12.50,');
    expect(csv).toContain(',40000.00,');
    expect(csv).toContain(',1.00,');
    expect(csv).toContain('2026-10-27T11:45:00+05:45');
  });

  it('writes a STORE zip with the manifest and every JSON/CSV pair', () => {
    const encoder = new TextEncoder();
    const bytes = zipStore(
      [
        { name: 'manifest.json', data: encoder.encode('{}') },
        { name: 'json/sales.json', data: encoder.encode('[]') },
        { name: 'csv/sales.csv', data: encoder.encode('') },
      ],
      0,
    );
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('manifest.json');
    expect(text).toContain('json/sales.json');
    expect(text).toContain('csv/sales.csv');
  });

  it('extracts multiple pages and empty tables into a fully readable zip', async () => {
    const db = new DatabaseSync(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'bikri-extract-test-'));
    const out = join(dir, 'extract.zip');
    try {
      db.exec('CREATE TABLE tenants (id TEXT, slug TEXT, display_name TEXT)');
      db.exec('CREATE TABLE shop (tenant_id TEXT, id TEXT, timezone TEXT)');
      for (const table of EXPORT_TABLES) {
        if (table === 'shop') continue;
        if (table === 'sales')
          db.exec(
            'CREATE TABLE "sales" (tenant_id TEXT, id TEXT, total INTEGER, note TEXT, business_date TEXT, created_at INTEGER)',
          );
        else if (table === 'products')
          db.exec(
            'CREATE TABLE "products" (tenant_id TEXT, id TEXT, name_en TEXT)',
          );
        else if (table === 'stock_movements')
          db.exec(
            'CREATE TABLE "stock_movements" (tenant_id TEXT, id TEXT, qty_delta_milli INTEGER)',
          );
        else db.exec(`CREATE TABLE "${table}" (tenant_id TEXT, id TEXT)`);
      }
      db.exec("INSERT INTO tenants VALUES ('t1','test','Test Shop')");
      db.exec("INSERT INTO shop VALUES ('t1','shop','Asia/Karachi')");
      db.prepare(
        "INSERT INTO products (tenant_id, id, name_en) VALUES ('t1', ?, ?)",
      ).run('p1', 'Cable');
      db.prepare(
        "INSERT INTO products (tenant_id, id, name_en) VALUES ('t1', ?, ?)",
      ).run('p2', 'سلام');
      const insertSale = db.prepare(
        "INSERT INTO sales (tenant_id, id, total, note, business_date, created_at) VALUES ('t1', ?, ?, ?, ?, ?)",
      );
      const total = 2_050;
      for (let index = 0; index < total; index += 1) {
        insertSale.run(
          `sale-${String(index).padStart(4, '0')}`,
          index * 100,
          `=1+1 "note", سلام ${index}`,
          '2026-10-27',
          1_790_000_000_000 + index,
        );
      }
      const query = async ({ sql }) => db.prepare(sql).all();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const manifest = await main(
        [
          '--db',
          'unused',
          '--tenant',
          't1',
          '--backup-date',
          '2026-10-27',
          '--out',
          out,
        ],
        { query },
      );
      expect(log).toHaveBeenCalledTimes(1);
      const entries = readZip(out);
      expect(entries.size).toBe(EXPORT_TABLES.length * 2 + 1);
      expect(JSON.parse(entries.get('manifest.json')?.text ?? '')).toEqual(
        manifest,
      );
      expect(manifest.tables.sales).toBe(total);
      expect(manifest.tables.products).toBe(2);
      expect(manifest.tables.stock_movements).toBe(0);
      for (const table of EXPORT_TABLES) {
        const parsed = JSON.parse(
          entries.get(`json/${table}.json`)?.text ?? '',
        );
        expect(Array.isArray(parsed)).toBe(true);
        expect(parsed).toHaveLength(manifest.tables[table]);
        const csv = entries.get(`csv/${table}.csv`)?.text ?? '';
        expect(csv.charCodeAt(0)).toBe(0xfeff);
        if (manifest.tables[table] === 0) expect(csv).toBe('\uFEFF');
        else
          expect(csv.slice(1).trimEnd().split('\r\n')).toHaveLength(
            manifest.tables[table] + 1,
          );
        for (const row of parsed) expect(row).not.toHaveProperty('tenant_id');
      }
      const salesJson = JSON.parse(entries.get('json/sales.json')?.text ?? '');
      expect(salesJson[0]).toMatchObject({ id: 'sale-0000', total: 0 });
      expect(salesJson[total - 1]).toMatchObject({
        id: `sale-${String(total - 1).padStart(4, '0')}`,
        total: (total - 1) * 100,
      });
      expect(JSON.parse(entries.get('json/products.json')?.text ?? '')).toEqual(
        [
          { id: 'p1', name_en: 'Cable' },
          { id: 'p2', name_en: 'سلام' },
        ],
      );
      expect(entries.get('csv/sales.csv')?.text).toContain("'=1+1");
      expect(entries.get('csv/products.csv')?.text).toContain('سلام');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
