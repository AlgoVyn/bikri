/** Tiny ZIP (STORE writer, STORE + deflate-raw reader). No dependencies. */

import {
  crc32,
  crc32Final,
  crc32Update,
  dosTime,
  FLAG_UTF8,
  MAX_ENTRY_BYTES,
  SIG_CENTRAL,
  SIG_EOCD,
  SIG_LOCAL,
  VERSION,
  write16,
  write32,
  type ZipEntry,
  ZipError,
  ZipStoreWriter,
  type ZipWrite,
} from '../lib/zipStore.ts';

export {
  crc32,
  crc32Final,
  crc32Update,
  MAX_ENTRY_BYTES,
  SIG_CENTRAL,
  SIG_LOCAL,
  type ZipEntry,
  ZipError,
  ZipStoreWriter,
  type ZipWrite,
};

/**
 * Writes a ZIP. `zipStore` is the STORE-only helper the export uses.
 * Method 8 exists so tests (and a hand-built archive) can exercise the reader.
 *
 * One allocation, one pass for sizes and one for bytes: the previous version copied
 * every table into a local chunk and then copied all chunks again, which tripled the
 * memory needed for a large shop export.
 */
export function writeZip(
  files: readonly ZipWrite[],
  now = Date.now(),
): Uint8Array {
  if (files.length > 0xffff) throw new ZipError('too many files');
  const stamp = dosTime(now);
  const encoder = new TextEncoder();
  const prepared = files.map((file) => {
    const method = file.method ?? 0;
    const compressed = method === 0 ? file.data : file.compressed;
    if (compressed === undefined) throw new ZipError('missing deflate bytes');
    if (file.data.length > 0xffffffff || compressed.length > 0xffffffff) {
      throw new ZipError('file too large');
    }
    const name = encoder.encode(file.name);
    if (name.length > 0xffff) throw new ZipError('name too long');
    return {
      method,
      compressed,
      rawSize: file.data.length,
      crc: crc32(file.data),
      name,
      offset: 0,
    };
  });
  const localSize = prepared.reduce(
    (sum, file) => sum + 30 + file.name.length + file.compressed.length,
    0,
  );
  const centralSize = prepared.reduce(
    (sum, file) => sum + 46 + file.name.length,
    0,
  );
  if (localSize > 0xffffffff || centralSize > 0xffffffff) {
    throw new ZipError('archive too large');
  }
  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let at = 0;
  for (const file of prepared) {
    file.offset = at;
    at = write32(view, at, SIG_LOCAL);
    at = write16(view, at, VERSION);
    at = write16(view, at, FLAG_UTF8);
    at = write16(view, at, file.method);
    at = write16(view, at, stamp.time);
    at = write16(view, at, stamp.date);
    at = write32(view, at, file.crc);
    at = write32(view, at, file.compressed.length);
    at = write32(view, at, file.rawSize);
    at = write16(view, at, file.name.length);
    at = write16(view, at, 0);
    out.set(file.name, at);
    at += file.name.length;
    out.set(file.compressed, at);
    at += file.compressed.length;
  }
  const centralStart = at;
  for (const file of prepared) {
    at = write32(view, at, SIG_CENTRAL);
    at = write16(view, at, VERSION);
    at = write16(view, at, VERSION);
    at = write16(view, at, FLAG_UTF8);
    at = write16(view, at, file.method);
    at = write16(view, at, stamp.time);
    at = write16(view, at, stamp.date);
    at = write32(view, at, file.crc);
    at = write32(view, at, file.compressed.length);
    at = write32(view, at, file.rawSize);
    at = write16(view, at, file.name.length);
    at = write16(view, at, 0);
    at = write16(view, at, 0);
    at = write16(view, at, 0);
    at = write16(view, at, 0);
    at = write32(view, at, 0);
    at = write32(view, at, file.offset);
    out.set(file.name, at);
    at += file.name.length;
  }
  at = write32(view, at, SIG_EOCD);
  at = write16(view, at, 0);
  at = write16(view, at, 0);
  at = write16(view, at, files.length);
  at = write16(view, at, files.length);
  at = write32(view, at, at - 12 - centralStart);
  at = write32(view, at, centralStart);
  write16(view, at, 0);
  return out;
}

/** STORE-method ZIP used for small archives and tests. */
export function zipStore(
  files: readonly ZipEntry[],
  now = Date.now(),
): Uint8Array {
  return writeZip(
    files.map((file) => ({ name: file.name, data: file.data, method: 0 })),
    now,
  );
}

/** STORE-method ZIP as a Blob, for the export path. */
export function zipStoreBlob(
  files: readonly ZipEntry[],
  now = Date.now(),
): Blob {
  const writer = new ZipStoreWriter(now);
  for (const file of files) writer.add(file.name, file.data);
  return writer.finish();
}

export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function findEocd(bytes: Uint8Array): number {
  const view = viewOf(bytes);
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) !== SIG_EOCD) continue;
    const comment = view.getUint16(i + 20, true);
    if (i + 22 + comment === bytes.length) return i;
  }
  throw new ZipError();
}

async function inflateRaw(
  data: Uint8Array,
  expected: number,
): Promise<Uint8Array> {
  if (expected > MAX_ENTRY_BYTES) throw new ZipError('entry too large');
  let transform: DecompressionStream;
  try {
    transform = new DecompressionStream('deflate-raw');
  } catch {
    throw new ZipError('deflate unavailable');
  }
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  // Start the write but do not await it before reading: a full transform buffer would
  // leave writer.write() pending forever.
  const writing = writer
    .write(data as Uint8Array<ArrayBuffer>)
    .then(() => writer.close());
  void writing.catch(() => undefined);
  // Grow with the real output instead of trusting the (untrusted) declared size: a
  // 1 KB entry must not reserve 64 MB just because the central directory says so.
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (
        total + value.length > expected ||
        total + value.length > MAX_ENTRY_BYTES
      ) {
        await reader.cancel().catch(() => undefined);
        throw new ZipError('entry too large');
      }
      chunks.push(value);
      total += value.length;
    }
    await writing;
  } catch (error) {
    await writer.abort().catch(() => undefined);
    if (error instanceof ZipError) throw error;
    throw new ZipError('bad deflate');
  } finally {
    reader.releaseLock();
  }
  if (total !== expected) throw new ZipError('size mismatch');
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export async function decodeEntry(
  compressed: Uint8Array,
  method: number,
  rawSize: number,
  crc: number,
): Promise<Uint8Array> {
  let data: Uint8Array;
  if (method === 0) data = compressed.slice();
  else if (method === 8) data = await inflateRaw(compressed, rawSize);
  else throw new ZipError('unsupported method');
  if (data.length !== rawSize) throw new ZipError('size mismatch');
  if (crc32(data) !== crc) throw new ZipError('crc mismatch');
  return data;
}

async function readEntry(
  bytes: Uint8Array,
  view: DataView,
  localOffset: number,
  method: number,
  compSize: number,
  rawSize: number,
  crc: number,
): Promise<Uint8Array> {
  if (localOffset + 30 > bytes.length) throw new ZipError();
  if (view.getUint32(localOffset, true) !== SIG_LOCAL) throw new ZipError();
  const nameLen = view.getUint16(localOffset + 26, true);
  const extraLen = view.getUint16(localOffset + 28, true);
  const start = localOffset + 30 + nameLen + extraLen;
  const end = start + compSize;
  if (end > bytes.length) throw new ZipError();
  return decodeEntry(bytes.subarray(start, end), method, rawSize, crc);
}

/** Total decompressed bytes one archive may produce (a restore is all JSON tables). */
export const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;

export type UnzipOptions = {
  /** Refuse the archive once this many decompressed bytes have been produced. */
  maxTotalBytes?: number;
  /** Entries that do not match are skipped without inflating them. */
  include?: (name: string) => boolean;
};

/** Reads STORE and deflate-raw entries. ZIP64 is refused. */
export async function unzip(
  bytes: Uint8Array,
  options: UnzipOptions = {},
): Promise<ZipEntry[]> {
  const maxTotal = options.maxTotalBytes ?? MAX_ARCHIVE_BYTES;
  const eocd = findEocd(bytes);
  const view = viewOf(bytes);
  const count = view.getUint16(eocd + 8, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset > bytes.length || cdSize > bytes.length - cdOffset) {
    throw new ZipError();
  }
  const out: ZipEntry[] = [];
  let p = cdOffset;
  let total = 0;
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > bytes.length) throw new ZipError();
    if (view.getUint32(p, true) !== SIG_CENTRAL) throw new ZipError();
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const rawSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    if (
      compSize === 0xffffffff ||
      rawSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new ZipError('zip64');
    }
    const nameStart = p + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) throw new ZipError();
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    p = nameEnd + extraLen + commentLen;
    if (options.include && !options.include(name)) continue;
    if (total + rawSize > maxTotal) throw new ZipError('archive too large');
    const data = await readEntry(
      bytes,
      view,
      localOffset,
      method,
      compSize,
      rawSize,
      crc,
    );
    total += data.length;
    out.push({ name, data });
  }
  return out;
}
