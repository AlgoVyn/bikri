/** Streaming IEEE CRC-32 and Blob-part ZIP STORE writer shared by admin & shop exports. */

export const SIG_LOCAL = 0x04034b50;
export const SIG_CENTRAL = 0x02014b50;
export const SIG_EOCD = 0x06054b50;
export const FLAG_UTF8 = 0x0800;
export const VERSION = 20;
/** A corrupt/crafted archive must not inflate one entry without bound. */
export const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

const CRC_T0 = new Uint32Array(256);
const CRC_T1 = new Uint32Array(256);
const CRC_T2 = new Uint32Array(256);
const CRC_T3 = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_T0[n] = c >>> 0;
}
for (let n = 0; n < 256; n += 1) {
  const t0 = CRC_T0[n] ?? 0;
  const t1 = ((t0 >>> 8) ^ (CRC_T0[t0 & 0xff] ?? 0)) >>> 0;
  const t2 = ((t1 >>> 8) ^ (CRC_T0[t1 & 0xff] ?? 0)) >>> 0;
  const t3 = ((t2 >>> 8) ^ (CRC_T0[t2 & 0xff] ?? 0)) >>> 0;
  CRC_T1[n] = t1;
  CRC_T2[n] = t2;
  CRC_T3[n] = t3;
}

/**
 * Streaming IEEE CRC-32 (slice-by-4). Start with `0xffffffff`, feed every chunk and
 * finish with {@link crc32Final}; a table export no longer holds one contiguous buffer.
 */
export function crc32Update(state: number, data: Uint8Array): number {
  let crc = state >>> 0;
  let i = 0;
  const len = data.length;
  while (i + 4 <= len) {
    const b0 = (crc ^ (data[i] ?? 0)) & 0xff;
    const b1 = ((crc >>> 8) ^ (data[i + 1] ?? 0)) & 0xff;
    const b2 = ((crc >>> 16) ^ (data[i + 2] ?? 0)) & 0xff;
    const b3 = ((crc >>> 24) ^ (data[i + 3] ?? 0)) & 0xff;
    crc =
      ((CRC_T3[b0] ?? 0) ^
        (CRC_T2[b1] ?? 0) ^
        (CRC_T1[b2] ?? 0) ^
        (CRC_T0[b3] ?? 0)) >>>
      0;
    i += 4;
  }
  while (i < len) {
    const byte = data[i] ?? 0;
    crc = ((CRC_T0[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)) >>> 0;
    i += 1;
  }
  return crc >>> 0;
}

export function crc32Final(state: number): number {
  return (state ^ 0xffffffff) >>> 0;
}

/** IEEE CRC-32. */
export function crc32(data: Uint8Array): number {
  return crc32Final(crc32Update(0xffffffff, data));
}

export class ZipError extends Error {
  constructor(message = 'bad zip') {
    super(message);
    this.name = 'ZipError';
  }
}

export type ZipEntry = { name: string; data: Uint8Array };

export type ZipWrite = {
  name: string;
  /** Uncompressed bytes. CRC is always of these. */
  data: Uint8Array;
  method?: 0 | 8;
  /** Required when method is deflate (8). */
  compressed?: Uint8Array;
};

export function dosTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const time =
    (d.getUTCHours() << 11) |
    (d.getUTCMinutes() << 5) |
    (d.getUTCSeconds() >> 1);
  const date =
    ((d.getUTCFullYear() - 1980) << 9) |
    ((d.getUTCMonth() + 1) << 5) |
    d.getUTCDate();
  return { time, date };
}

export function write16(view: DataView, at: number, value: number): number {
  view.setUint16(at, value & 0xffff, true);
  return at + 2;
}

export function write32(view: DataView, at: number, value: number): number {
  view.setUint32(at, value >>> 0, true);
  return at + 4;
}

/**
 * Builds a STORE-method ZIP as Blob parts instead of one contiguous output buffer.
 *
 * The full-shop and server exports add one table at a time. `writeZip` needed every
 * table's bytes plus a second allocation the size of the whole archive; the writer keeps
 * the same per-file bytes as Blob parts and appends the central directory at the end, so
 * the peak is one table, not the whole shop twice.
 */
export class ZipStoreWriter {
  private readonly parts: BlobPart[] = [];
  private readonly central: {
    name: Uint8Array;
    crc: number;
    size: number;
    offset: number;
  }[] = [];
  private readonly stamp: { time: number; date: number };
  private readonly encoder = new TextEncoder();
  private offset = 0;
  private finished = false;

  constructor(now = Date.now()) {
    this.stamp = dosTime(now);
  }

  add(name: string, data: Uint8Array): void {
    if (this.finished) throw new ZipError('writer already finished');
    if (this.central.length >= 0xffff) throw new ZipError('too many files');
    if (data.length > 0xffffffff) throw new ZipError('file too large');
    if (this.offset > 0xffffffff) throw new ZipError('archive too large');
    const nameBytes = this.encoder.encode(name);
    if (nameBytes.length > 0xffff) throw new ZipError('name too long');
    const crc = crc32(data);
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    let at = 0;
    at = write32(view, at, SIG_LOCAL);
    at = write16(view, at, VERSION);
    at = write16(view, at, FLAG_UTF8);
    at = write16(view, at, 0);
    at = write16(view, at, this.stamp.time);
    at = write16(view, at, this.stamp.date);
    at = write32(view, at, crc);
    at = write32(view, at, data.length);
    at = write32(view, at, data.length);
    at = write16(view, at, nameBytes.length);
    write16(view, at, 0);
    header.set(nameBytes, 30);
    this.central.push({
      name: nameBytes,
      crc,
      size: data.length,
      offset: this.offset,
    });
    this.parts.push(header as BlobPart, data as BlobPart);
    this.offset += header.length + data.length;
  }

  /**
   * Adds an entry whose bytes were accumulated as per-page Blobs. `crc` and `size` must
   * cover exactly the bytes of `data` (the export computes them while streaming so the
   * table never exists as one JS string or Uint8Array).
   */
  addBlob(name: string, data: Blob, crc: number, size: number): void {
    if (this.finished) throw new ZipError('writer already finished');
    if (this.central.length >= 0xffff) throw new ZipError('too many files');
    if (size > 0xffffffff) throw new ZipError('file too large');
    if (this.offset > 0xffffffff) throw new ZipError('archive too large');
    const nameBytes = this.encoder.encode(name);
    if (nameBytes.length > 0xffff) throw new ZipError('name too long');
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    let at = 0;
    at = write32(view, at, SIG_LOCAL);
    at = write16(view, at, VERSION);
    at = write16(view, at, FLAG_UTF8);
    at = write16(view, at, 0);
    at = write16(view, at, this.stamp.time);
    at = write16(view, at, this.stamp.date);
    at = write32(view, at, crc >>> 0);
    at = write32(view, at, size);
    at = write32(view, at, size);
    at = write16(view, at, nameBytes.length);
    write16(view, at, 0);
    header.set(nameBytes, 30);
    this.central.push({
      name: nameBytes,
      crc: crc >>> 0,
      size,
      offset: this.offset,
    });
    this.parts.push(header as BlobPart, data);
    this.offset += header.length + size;
  }

  /** Appends the central directory and returns the downloadable archive. */
  finish(): Blob {
    if (this.finished) throw new ZipError('writer already finished');
    if (this.offset > 0xffffffff) throw new ZipError('archive too large');
    this.finished = true;
    const centralParts: BlobPart[] = [];
    let centralSize = 0;
    for (const file of this.central) {
      const entry = new Uint8Array(46 + file.name.length);
      const view = new DataView(entry.buffer);
      let at = 0;
      at = write32(view, at, SIG_CENTRAL);
      at = write16(view, at, VERSION);
      at = write16(view, at, VERSION);
      at = write16(view, at, FLAG_UTF8);
      at = write16(view, at, 0);
      at = write16(view, at, this.stamp.time);
      at = write16(view, at, this.stamp.date);
      at = write32(view, at, file.crc);
      at = write32(view, at, file.size);
      at = write32(view, at, file.size);
      at = write16(view, at, file.name.length);
      at = write16(view, at, 0);
      at = write16(view, at, 0);
      at = write16(view, at, 0);
      at = write16(view, at, 0);
      at = write32(view, at, 0);
      at = write32(view, at, file.offset);
      entry.set(file.name, 46);
      centralParts.push(entry as BlobPart);
      centralSize += entry.length;
    }
    if (centralSize > 0xffffffff) throw new ZipError('archive too large');
    const eocd = new Uint8Array(22);
    const view = new DataView(eocd.buffer);
    let at = 0;
    at = write32(view, at, SIG_EOCD);
    at = write16(view, at, 0);
    at = write16(view, at, 0);
    at = write16(view, at, this.central.length);
    at = write16(view, at, this.central.length);
    at = write32(view, at, centralSize);
    at = write32(view, at, this.offset);
    write16(view, at, 0);
    return new Blob([...this.parts, ...centralParts, eocd], {
      type: 'application/zip',
    });
  }
}
