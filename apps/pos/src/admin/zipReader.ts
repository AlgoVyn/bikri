import {
  crc32,
  decodeEntry,
  findEocd,
  MAX_ARCHIVE_BYTES,
  MAX_ENTRY_BYTES,
  SIG_CENTRAL,
  SIG_LOCAL,
  viewOf,
  ZipError,
} from './zip.ts';

/** A central directory larger than this is not a Bikri backup. */
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;

/** One central-directory record, read without loading the archive. */
export type ZipDirectoryEntry = {
  name: string;
  method: number;
  crc: number;
  compSize: number;
  rawSize: number;
  localOffset: number;
};

/**
 * Reads a ZIP through `Blob.slice` instead of loading it into one `Uint8Array`.
 * The central directory is small; each table's compressed bytes are read only when
 * `read()` is called. This is what lets the operator restore validate and upload one
 * table at a time.
 *
 * It lives outside `zip.ts` so the export writer's shared chunk does not also carry
 * the reader (H12/H2).
 */
export class ZipFileReader {
  private readonly entries = new Map<string, ZipDirectoryEntry>();
  private readonly file: Blob;
  private readonly maxEntryBytes: number;
  private readonly maxArchiveBytes: number;
  private declaredBytes = 0;
  private opened = false;

  constructor(
    file: Blob,
    maxEntryBytes = MAX_ENTRY_BYTES,
    maxArchiveBytes = MAX_ARCHIVE_BYTES,
  ) {
    this.file = file;
    this.maxEntryBytes = maxEntryBytes;
    this.maxArchiveBytes = maxArchiveBytes;
  }

  async open(): Promise<this> {
    if (this.opened) return this;
    if (this.file.size < 22) throw new ZipError();
    const tailStart = Math.max(0, this.file.size - 22 - 0xffff);
    const tail = new Uint8Array(await this.file.slice(tailStart).arrayBuffer());
    const eocd = findEocd(tail);
    const view = viewOf(tail);
    const count = view.getUint16(eocd + 8, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    if (
      cdOffset > this.file.size ||
      cdSize > this.file.size - cdOffset ||
      cdSize > MAX_CENTRAL_DIRECTORY_BYTES
    ) {
      throw new ZipError();
    }
    const directory = new Uint8Array(
      await this.file.slice(cdOffset, cdOffset + cdSize).arrayBuffer(),
    );
    const directoryView = viewOf(directory);
    let p = 0;
    const decoder = new TextDecoder();
    for (let i = 0; i < count; i += 1) {
      if (p + 46 > directory.length) throw new ZipError();
      if (directoryView.getUint32(p, true) !== SIG_CENTRAL)
        throw new ZipError();
      const method = directoryView.getUint16(p + 10, true);
      const crc = directoryView.getUint32(p + 16, true);
      const compSize = directoryView.getUint32(p + 20, true);
      const rawSize = directoryView.getUint32(p + 24, true);
      const nameLen = directoryView.getUint16(p + 28, true);
      const extraLen = directoryView.getUint16(p + 30, true);
      const commentLen = directoryView.getUint16(p + 32, true);
      const localOffset = directoryView.getUint32(p + 42, true);
      if (
        compSize === 0xffffffff ||
        rawSize === 0xffffffff ||
        localOffset === 0xffffffff
      ) {
        throw new ZipError('zip64');
      }
      if (
        rawSize > this.maxEntryBytes ||
        compSize > this.maxEntryBytes ||
        (method === 0 && compSize !== rawSize)
      ) {
        throw new ZipError('entry too large');
      }
      const nameStart = p + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > directory.length) throw new ZipError();
      const name = decoder.decode(directory.subarray(nameStart, nameEnd));
      p = nameEnd + extraLen + commentLen;
      if (this.entries.has(name)) throw new ZipError('duplicate entry');
      this.entries.set(name, {
        name,
        method,
        crc,
        compSize,
        rawSize,
        localOffset,
      });
      this.declaredBytes += rawSize;
    }
    if (this.declaredBytes > this.maxArchiveBytes) {
      throw new ZipError('archive too large');
    }
    this.opened = true;
    return this;
  }

  names(): string[] {
    if (!this.opened) throw new ZipError('zip not opened');
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  async read(name: string): Promise<Uint8Array> {
    if (!this.opened) throw new ZipError('zip not opened');
    const entry = this.entries.get(name);
    if (entry === undefined) throw new ZipError('missing entry');
    if (entry.localOffset + 30 > this.file.size) throw new ZipError();
    const header = new Uint8Array(
      await this.file
        .slice(entry.localOffset, entry.localOffset + 30)
        .arrayBuffer(),
    );
    const view = viewOf(header);
    if (view.getUint32(0, true) !== SIG_LOCAL) throw new ZipError();
    const nameLen = view.getUint16(26, true);
    const extraLen = view.getUint16(28, true);
    const start = entry.localOffset + 30 + nameLen + extraLen;
    const end = start + entry.compSize;
    if (end > this.file.size) throw new ZipError();
    const compressed = new Uint8Array(
      await this.file.slice(start, end).arrayBuffer(),
    );
    // STORED entries already own their buffer, so hand it over instead of copying
    // a second time; the restore re-reads tables and cannot afford the extra copy.
    if (entry.method === 0) {
      if (compressed.length !== entry.rawSize)
        throw new ZipError('size mismatch');
      if (crc32(compressed) !== entry.crc) throw new ZipError('crc mismatch');
      return compressed;
    }
    return decodeEntry(compressed, entry.method, entry.rawSize, entry.crc);
  }
}
