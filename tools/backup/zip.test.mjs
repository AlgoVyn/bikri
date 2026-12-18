import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { crc32, createStreamingZip, zipStore } from './zip.mjs';

function dosDate(bytes) {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint16(12, true);
}

describe('STORE-only ZIP writer', () => {
  it('writes a readable local header and central directory', () => {
    const bytes = zipStore(
      [{ name: 'manifest.json', data: new TextEncoder().encode('{}') }],
      Date.UTC(2026, 10, 22, 5, 5, 5),
    );
    expect(bytes.subarray(0, 4)).toEqual(
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    );
    expect(new TextDecoder().decode(bytes)).toContain('manifest.json');
    const date = dosDate(bytes);
    expect((date >> 9) + 1980).toBe(2026);
    expect((date >> 5) & 0xf).toBe(11);
    expect(date & 0x1f).toBe(22);
  });

  it('clamps years a DOS date cannot represent', () => {
    const bytes = zipStore([{ name: 'a', data: new Uint8Array() }], 0);
    expect((dosDate(bytes) >> 9) + 1980).toBe(1980);
  });

  it('refuses more entries than ZIP32 can address', () => {
    const files = Array.from({ length: 65_536 }, () => ({
      name: 'x',
      data: new Uint8Array(),
    }));
    expect(() => zipStore(files)).toThrow(/65,535 entries/u);
  });
});

describe('streaming STORE ZIP writer', () => {
  it('writes chunked entries and patches the CRC and sizes', () => {
    const path = join(tmpdir(), `bikri-zip-${process.pid}-${Date.now()}.zip`);
    const z = createStreamingZip(path, Date.UTC(2026, 10, 22, 5, 5, 5));
    const entry = z.begin('json/items.json');
    entry.write('[');
    entry.write('{"a":1}');
    entry.write(']');
    entry.end();
    const csv = z.begin('csv/items.csv');
    csv.write('\uFEFF');
    csv.write('a\r\n1\r\n');
    csv.end();
    z.finish();
    try {
      const bytes = readFileSync(path);
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const data = '[{"a":1}]';
      expect(view.getUint32(14, true)).toBe(crc32(Buffer.from(data)));
      expect(view.getUint32(18, true)).toBe(Buffer.byteLength(data));
      expect(view.getUint32(22, true)).toBe(Buffer.byteLength(data));
      expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
      expect(new TextDecoder().decode(bytes)).toContain('json/items.json');
      expect(new TextDecoder().decode(bytes)).toContain('csv/items.csv');
    } finally {
      rmSync(path, { force: true });
    }
  });

  it('rejects a second open entry and finishing with an open entry', () => {
    const path = join(
      tmpdir(),
      `bikri-zip-open-${process.pid}-${Date.now()}.zip`,
    );
    const z = createStreamingZip(path, 0);
    try {
      const first = z.begin('a.txt');
      expect(() => z.begin('b.txt')).toThrow(/open ZIP entry/u);
      expect(() => z.add('b.txt', new Uint8Array([1]))).toThrow(
        /open ZIP entry/u,
      );
      expect(() => z.finish()).toThrow(/open ZIP entry/u);
      first.write('one');
      first.end();
      const second = z.begin('b.txt');
      second.write('two');
      second.end();
      z.finish();
      const text = readFileSync(path).toString('utf8');
      expect(text).toContain('a.txt');
      expect(text).toContain('b.txt');
    } finally {
      z.abort();
      rmSync(path, { force: true });
    }
  });
});
