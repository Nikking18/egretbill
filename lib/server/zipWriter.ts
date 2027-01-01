/**
 * Zero-dependency IEEE 802.3 CRC32 + STORE-mode (method 0) ZIP archive writer.
 * Designed for bundling already-compressed PDFs, PNG/JPEG/WebP attachments, and CSVs
 * with minimal CPU & memory overhead in Node.js serverless routes.
 */

export interface ZipEntryInput {
  name: string;
  data: Uint8Array | Buffer | string;
  mtime?: Date;
}

export interface ParsedZipEntry {
  name: string;
  data: Buffer;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function safeSlice(str: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  let sliced = str.slice(0, maxLen);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    sliced = sliced.slice(0, -1);
  }
  return sliced;
}

function truncatePreservingExtension(cleaned: string, maxLen = 240): string {
  if (cleaned.length <= maxLen) return cleaned;
  const slashIdx = cleaned.lastIndexOf('/');
  const dir = slashIdx >= 0 ? cleaned.slice(0, slashIdx + 1) : '';
  const base = slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
  const dotIdx = base.lastIndexOf('.');
  const ext = dotIdx > 0 && base.length - dotIdx <= 16 ? base.slice(dotIdx) : '';
  const stem = ext ? base.slice(0, dotIdx) : base;

  if (dir.length + ext.length < maxLen - 8) {
    const availStem = maxLen - dir.length - ext.length;
    const truncStem = safeSlice(stem, availStem) || 'f';
    return `${dir}${truncStem}${ext}`;
  }

  const availStem = Math.max(1, maxLen - ext.length);
  const truncStem = safeSlice(stem, availStem) || 'file';
  return `${truncStem}${ext}`;
}

function normalizeEntryKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * Strips path traversal segments, backslashes, leading slashes, and control characters
 * so extracted ZIP entries can never escape the extraction folder.
 */
export function sanitizeZipEntryName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[:*?"<>|]/g, '_'))
    .join('/');

  if (!cleaned) return 'file.bin';
  return truncatePreservingExtension(cleaned, 240).replace(/\/+$/, '') || 'file.bin';
}

export function sanitizeZipSegment(rawSegment: string, fallback = 'item'): string {
  const cleaned = rawSegment
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/[:*?"<>|]/g, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  const normalized = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(cleaned)
    ? `_${cleaned}`
    : cleaned;
  return truncatePreservingExtension(normalized, 120) || fallback;
}

function deduplicateEntryName(
  candidate: string,
  usedLower: Set<string>,
  nextCounterByKey?: Map<string, number>
): string {
  const candidateKey = normalizeEntryKey(candidate);
  if (!usedLower.has(candidateKey)) {
    usedLower.add(candidateKey);
    return candidate;
  }
  const slashIdx = candidate.lastIndexOf('/');
  const dir = slashIdx >= 0 ? candidate.slice(0, slashIdx + 1) : '';
  const base = slashIdx >= 0 ? candidate.slice(slashIdx + 1) : candidate;
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 && base.length - dotIdx <= 16 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 && base.length - dotIdx <= 16 ? base.slice(dotIdx) : '';

  const basePatternKey = normalizeEntryKey(`${dir}${stem}${ext}`);
  let counter = nextCounterByKey?.get(basePatternKey) ?? 2;
  while (true) {
    const suffix = ` (${counter})`;
    const maxStemLen = Math.max(1, 240 - dir.length - suffix.length - ext.length);
    const truncStem = safeSlice(stem, maxStemLen) || 'f';
    const next = `${dir}${truncStem}${suffix}${ext}`;
    const nextKey = normalizeEntryKey(next);
    if (!usedLower.has(nextKey)) {
      usedLower.add(nextKey);
      nextCounterByKey?.set(basePatternKey, counter + 1);
      return next;
    }
    counter += 1;
  }
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;

const MAX_ZIP_ENTRIES = 0xffff;
const MAX_ZIP_UINT32 = 0xffffffff;

export function createStoreZip(entries: readonly ZipEntryInput[]): Buffer {
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES}).`);
  }

  const usedNamesLower = new Set<string>();
  const nextCounterByKey = new Map<string, number>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  let centralDirSize = 0;

  for (const entry of entries) {
    const safeName = deduplicateEntryName(
      sanitizeZipEntryName(entry.name),
      usedNamesLower,
      nextCounterByKey
    );
    const nameBuf = Buffer.from(safeName, 'utf8');
    const dataBuf =
      typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data);

    const checksum = crc32(dataBuf);
    const size = dataBuf.byteLength;
    const nextOffset = offset + 30 + nameBuf.byteLength + size;
    const nextCentralDirSize = centralDirSize + 46 + nameBuf.byteLength;
    if (
      size > MAX_ZIP_UINT32 ||
      nextOffset + nextCentralDirSize + 22 > MAX_ZIP_UINT32
    ) {
      throw new Error('ZIP archive exceeds 4 GiB standard ZIP32 limit.');
    }
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date());

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(0, 8); // compression method: 0 = STORE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, dataBuf);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(0, 10); // STORE
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset = nextOffset;
    centralDirSize = nextCentralDirSize;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk where central dir starts
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Parses a STORE-mode ZIP archive and validates CRC32 checksums on every entry.
 */
export function parseStoreZipEntries(zip: Buffer): ParsedZipEntry[] {
  let eocdOffset = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 65_557); i -= 1) {
    if (zip.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: missing EOCD signature');
  }

  const totalEntries = zip.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zip.readUInt32LE(eocdOffset + 16);
  if (centralDirOffset > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory offset out of bounds');
  }
  const entries: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > eocdOffset) {
      throw new Error('Invalid ZIP archive: truncated central directory header');
    }
    if (zip.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error('Invalid ZIP archive: bad central directory header');
    }
    const method = zip.readUInt16LE(cursor + 10);
    const expectedCrc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    const localHeaderOffset = zip.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      throw new Error('Invalid ZIP archive: central directory entry exceeds bounds');
    }
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    if (localHeaderOffset + 30 > centralDirOffset) {
      throw new Error(`Invalid ZIP archive: local header offset out of bounds for ${name}`);
    }
    if (zip.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid ZIP archive: bad local header for ${name}`);
    }
    const localNameLen = zip.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zip.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > centralDirOffset) {
      throw new Error(`Invalid ZIP archive: compressed data out of bounds for ${name}`);
    }
    const data = Buffer.from(zip.subarray(dataStart, dataStart + compressedSize));

    if (method === 0 && crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 mismatch for ${name}`);
    }

    entries.push({
      name,
      data,
      crc32: expectedCrc,
      compressedSize,
      uncompressedSize,
      method,
    });

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}
