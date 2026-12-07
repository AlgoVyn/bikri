/** Minimal STORE-only ZIP writer for the backup tools. */
import { closeSync, openSync, writeSync } from 'node:fs';
import { crc32 as nodeCrc32 } from 'node:zlib';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const VERSION = 20;

export function crc32(data) {
  return nodeCrc32(data) >>> 0;
}

function u16(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n & 0xffff, true);
  return b;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function dosStamp(now) {
  const stamp = new Date(now);
  // DOS dates cannot represent years outside 1980–2107. Clamp instead of letting a
  // pre-1980 clock wrap the year field.
  const year = Math.min(127, Math.max(0, stamp.getUTCFullYear() - 1980));
  const month = Math.min(12, Math.max(1, stamp.getUTCMonth() + 1));
  const day = Math.min(31, Math.max(1, stamp.getUTCDate()));
  const time =
    (stamp.getUTCHours() << 11) |
    (stamp.getUTCMinutes() << 5) |
    (stamp.getUTCSeconds() >> 1);
  const date = (year << 9) | (month << 5) | day;
  return { time, date };
}

function buildEntryParts(nameText, data, { time, date }, offset, encoder) {
  const name = encoder.encode(nameText);
  if (name.length > 0xffff)
    throw new RangeError(`ZIP entry name is too long: ${nameText}`);
  if (data.length > 0xfffffffe)
    throw new RangeError(`ZIP entry is too large (ZIP32): ${nameText}`);
  const crc = crc32(data);
  const localHeader = concat([
    u32(SIG_LOCAL),
    u16(VERSION),
    u16(FLAG_UTF8),
    u16(0),
    u16(time),
    u16(date),
    u32(crc),
    u32(data.length),
    u32(data.length),
    u16(name.length),
    u16(0),
    name,
  ]);
  const central = concat([
    u32(SIG_CENTRAL),
    u16(VERSION),
    u16(VERSION),
    u16(FLAG_UTF8),
    u16(0),
    u16(time),
    u16(date),
    u32(crc),
    u32(data.length),
    u32(data.length),
    u16(name.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(offset),
    name,
  ]);
  return {
    localHeader,
    central,
    entryLength: localHeader.length + data.length,
  };
}

function buildEocd(count, centralLength, offset) {
  if (count > 0xffff)
    throw new RangeError('ZIP32 supports at most 65,535 entries');
  if (offset > 0xfffffffe || centralLength > 0xfffffffe)
    throw new RangeError('ZIP32 archive is too large');
  return concat([
    u32(SIG_EOCD),
    u16(0),
    u16(0),
    u16(count),
    u16(count),
    u32(centralLength),
    u32(offset),
    u16(0),
  ]);
}

export function zipStore(files, now = Date.now()) {
  if (files.length > 0xffff)
    throw new RangeError('ZIP32 supports at most 65,535 entries');
  const dos = dosStamp(now);
  const encoder = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const { localHeader, central, entryLength } = buildEntryParts(
      file.name,
      file.data,
      dos,
      offset,
      encoder,
    );
    locals.push(localHeader, file.data);
    centrals.push(central);
    offset += entryLength;
  }
  const central = concat(centrals);
  const end = buildEocd(files.length, central.length, offset);
  return concat([...locals, central, end]);
}

/** Stream STORE entries directly to a file descriptor without holding all tables in RAM (H16). */
export function createStreamingZip(outPath, now = Date.now()) {
  const fd = openSync(outPath, 'w');
  const dos = dosStamp(now);
  const encoder = new TextEncoder();
  const centrals = [];
  let offset = 0;
  let closed = false;
  const writeAll = (bytes) => {
    let at = 0;
    while (at < bytes.length) {
      at += writeSync(fd, bytes, at, bytes.length - at);
    }
  };
  return {
    add(name, data) {
      if (centrals.length >= 0xffff)
        throw new RangeError('ZIP32 supports at most 65,535 entries');
      const { localHeader, central, entryLength } = buildEntryParts(
        name,
        data,
        dos,
        offset,
        encoder,
      );
      if (offset + entryLength > 0xfffffffe)
        throw new RangeError('ZIP32 archive is too large');
      writeAll(localHeader);
      writeAll(data);
      centrals.push(central);
      offset += entryLength;
    },
    finish() {
      if (closed) return;
      closed = true;
      try {
        const central = concat(centrals);
        const end = buildEocd(centrals.length, central.length, offset);
        writeAll(central);
        writeAll(end);
      } finally {
        closeSync(fd);
      }
    },
    abort() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}
