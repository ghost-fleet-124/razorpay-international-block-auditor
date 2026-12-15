'use strict';

/**
 * Minimal, dependency-free STORE-method ZIP writer.
 *
 * Produces archives that Windows Explorer, Info-ZIP `unzip`, and Python's
 * `zipfile` all accept:
 *   - local file headers with known CRC-32 / sizes (no data descriptors),
 *   - one central-directory record per entry,
 *   - a 22-byte end-of-central-directory record,
 *   - STORE (method 0) — no compression, each file is copied verbatim,
 *   - UTF-8 entry names (general-purpose bit 11 set in both header copies),
 *   - MS-DOS last-modified time/date derived from the entry's `mtime`
 *     (local time per the ZIP specification; clamped to 1980–2107),
 *   - forward-slash names; absolute paths, `..` segments, and duplicate names
 *     are rejected.
 *
 * Two entry points share the same validation and byte layout:
 *   - `createZip(entries)` → Buffer (all entries held in memory).
 *   - `streamZip(entries, writable)` → Promise; validates everything up front,
 *     then reads and writes file entries one at a time so large evidence
 *     bundles do not have to fit in memory all at once. Ends the writable.
 *
 * Entry shape: `{ name, data?, path?, mtime? }`
 *   - `data`: Buffer | Uint8Array | string (UTF-8 bytes are stored).
 *   - `path`: absolute (or resolvable) file path to read the bytes from.
 *     Exactly one of `data` / `path` is used (`data` wins if both are given).
 *   - `mtime`: optional Date / epoch-ms / date string. For `path` entries it
 *     defaults to the file's modification time; for in-memory entries it
 *     defaults to a fixed 1980-01-01 00:00:00 local timestamp so repeated
 *     `createZip()` calls with the same entries are byte-for-byte identical.
 */

const fs = require('node:fs');
const path = require('node:path');

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

const VERSION_NEEDED = 20; // 2.0
const VERSION_MADE_BY = 20; // 2.0 (MS-DOS / generic)
const FLAG_UTF8 = 0x0800; // general-purpose bit 11
const METHOD_STORE = 0;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const MAX_ENTRIES = MAX_UINT16;

/** Fixed fallback timestamp: 1980-01-01 00:00:00 local (DOS epoch). */
const DEFAULT_MTIME = new Date(1980, 0, 1, 0, 0, 0, 0);

/* -------------------------------------------------------------------------- */
/* CRC-32 (IEEE 802.3, polynomial 0xEDB88320)                                 */
/* -------------------------------------------------------------------------- */

/** @type {Uint32Array | null} */
let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/**
 * Compute the standard ZIP CRC-32 of a buffer.
 *
 * @param {Buffer} buffer
 * @returns {number} Unsigned 32-bit CRC.
 */
function crc32(buffer) {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* -------------------------------------------------------------------------- */
/* DOS timestamp                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Coerce a user-supplied mtime to a valid Date, or return null.
 *
 * @param {unknown} value
 * @returns {Date | null}
 */
function coerceMtime(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/**
 * Encode a Date as MS-DOS time/date (local time, 2-second resolution).
 * Dates before 1980 clamp to 1980-01-01 00:00:00; dates after 2107 clamp to
 * 2107-12-31 23:59:58.
 *
 * @param {Date} date
 * @returns {{ time: number, date: number }}
 */
function toDosDateTime(date) {
  let d = date;
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) d = DEFAULT_MTIME;

  let year = d.getFullYear();
  let month = d.getMonth(); // 0-11
  let day = d.getDate();
  let hours = d.getHours();
  let minutes = d.getMinutes();
  let seconds = d.getSeconds();

  if (year < 1980) {
    year = 1980;
    month = 0;
    day = 1;
    hours = 0;
    minutes = 0;
    seconds = 0;
  } else if (year > 2107) {
    year = 2107;
    month = 11;
    day = 31;
    hours = 23;
    minutes = 59;
    seconds = 58;
  }

  const time = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((Math.floor(seconds / 2)) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((month + 1) & 0x0f) << 5) | (day & 0x1f);
  return { time, date: dosDate };
}

/* -------------------------------------------------------------------------- */
/* Entry validation / preparation                                             */
/* -------------------------------------------------------------------------- */

/**
 * Normalise and validate a ZIP entry name. Backslashes are converted to forward
 * slashes; the result is a relative, forward-slash path without `.`/`..`
 * segments, empty segments, or a trailing slash. Also enforces the 65535-byte
 * UTF-8 name limit.
 *
 * @param {unknown} rawName
 * @returns {string}
 * @throws {Error} For empty names, NUL bytes, absolute paths, drive letters,
 *   `..` segments, directory-style trailing slashes, or over-long names.
 */
function normalizeEntryName(rawName) {
  if (typeof rawName !== 'string') {
    throw new Error('Zip entry name must be a string.');
  }
  let name = rawName.replace(/^\uFEFF/, '').trim();
  if (name === '') throw new Error('Zip entry name must not be empty.');
  if (name.includes('\0')) throw new Error('Zip entry name must not contain NUL characters.');
  if (/^[A-Za-z]:/.test(name)) {
    throw new Error('Zip entry name must be a relative path (drive letters are not allowed).');
  }
  if (name.startsWith('/')) {
    throw new Error('Zip entry name must be a relative path (absolute paths are not allowed).');
  }

  name = name.replace(/\\/g, '/');
  // A leading backslash becomes a leading slash and is caught above; re-check
  // after conversion for names like `\..\x`.
  if (name.startsWith('/')) {
    throw new Error('Zip entry name must be a relative path (absolute paths are not allowed).');
  }

  const rawSegments = name.split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    throw new Error('Zip entry name must not contain ".." path segments.');
  }
  const segments = rawSegments.filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) throw new Error('Zip entry name must not be empty.');
  if (name.endsWith('/')) {
    throw new Error('Zip entry name must name a file, not a directory (no trailing slash).');
  }

  const cleanName = segments.join('/');
  if (Buffer.byteLength(cleanName, 'utf8') > MAX_UINT16) {
    throw new Error('Zip entry name is too long (maximum 65535 bytes in UTF-8).');
  }
  return cleanName;
}

/**
 * Validate the entries array and return immutable descriptors (name, source
 * type, path, mtime) in the same order. No file I/O happens here.
 *
 * @param {unknown} entries
 * @returns {Array<{ name: string, data?: Buffer | Uint8Array | string, filePath?: string, mtime: Date | null }>}
 */
function prepareEntryDescriptors(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('Zip entries must be an array.');
  }
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`Zip archive supports at most ${MAX_ENTRIES} entries.`);
  }

  const seen = new Set();
  const descriptors = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Zip entry at index ${i} must be an object.`);
    }

    const name = normalizeEntryName(entry.name);
    if (seen.has(name)) {
      throw new Error(`Duplicate zip entry name: "${name}".`);
    }
    seen.add(name);

    const hasData = entry.data !== undefined && entry.data !== null;
    const hasPath = entry.path !== undefined && entry.path !== null && entry.path !== '';

    if (!hasData && !hasPath) {
      throw new Error(`Zip entry "${name}" must provide either data or path.`);
    }

    const mtime = coerceMtime(entry.mtime);

    if (hasData) {
      const data = entry.data;
      if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array) && typeof data !== 'string') {
        throw new Error(`Zip entry "${name}" data must be a Buffer, Uint8Array, or string.`);
      }
      descriptors.push({ name, data, mtime });
    } else {
      if (typeof entry.path !== 'string') {
        throw new Error(`Zip entry "${name}" path must be a string.`);
      }
      descriptors.push({ name, filePath: path.resolve(entry.path), mtime });
    }
  }

  return descriptors;
}

/**
 * Turn a descriptor plus its resolved bytes into the fields needed for the
 * headers.
 *
 * @param {{ name: string, mtime: Date | null, data?: Buffer | Uint8Array | string, filePath?: string }} descriptor
 * @param {{ buffer: Buffer, mtime: Date }} resolved
 * @returns {{ name: string, nameBytes: Buffer, data: Buffer, crc: number, size: number, mtime: Date }}
 */
function buildEntryRecord(descriptor, resolved) {
  const nameBytes = Buffer.from(descriptor.name, 'utf8');
  const data = resolved.buffer;
  if (data.length > MAX_UINT32) {
    throw new Error(`Zip entry "${descriptor.name}" is too large (4 GiB limit).`);
  }
  return {
    name: descriptor.name,
    nameBytes,
    data,
    crc: crc32(data),
    size: data.length,
    mtime: resolved.mtime,
  };
}

/* -------------------------------------------------------------------------- */
/* Header serialisation                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Build a 30-byte local file header (+ name).
 *
 * @param {{ nameBytes: Buffer, crc: number, size: number, mtime: Date }} record
 * @returns {Buffer}
 */
function buildLocalHeader(record) {
  const { time, date } = toDosDateTime(record.mtime);
  const nameLength = record.nameBytes.length;
  const header = Buffer.alloc(30 + nameLength);

  header.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(VERSION_NEEDED, 4);
  header.writeUInt16LE(FLAG_UTF8, 6);
  header.writeUInt16LE(METHOD_STORE, 8);
  header.writeUInt16LE(time, 10);
  header.writeUInt16LE(date, 12);
  header.writeUInt32LE(record.crc >>> 0, 14);
  header.writeUInt32LE(record.size >>> 0, 18); // compressed size (STORE = uncompressed)
  header.writeUInt32LE(record.size >>> 0, 22); // uncompressed size
  header.writeUInt16LE(nameLength, 26);
  header.writeUInt16LE(0, 28); // extra field length
  record.nameBytes.copy(header, 30);

  return header;
}

/**
 * Build a 46-byte central-directory header (+ name).
 *
 * @param {{ nameBytes: Buffer, crc: number, size: number, mtime: Date }} record
 * @param {number} localHeaderOffset
 * @returns {Buffer}
 */
function buildCentralHeader(record, localHeaderOffset) {
  const { time, date } = toDosDateTime(record.mtime);
  const nameLength = record.nameBytes.length;
  const header = Buffer.alloc(46 + nameLength);

  header.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(VERSION_MADE_BY, 4);
  header.writeUInt16LE(VERSION_NEEDED, 6);
  header.writeUInt16LE(FLAG_UTF8, 8);
  header.writeUInt16LE(METHOD_STORE, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(record.crc >>> 0, 16);
  header.writeUInt32LE(record.size >>> 0, 20);
  header.writeUInt32LE(record.size >>> 0, 24);
  header.writeUInt16LE(nameLength, 28);
  header.writeUInt16LE(0, 30); // extra field length
  header.writeUInt16LE(0, 32); // file comment length
  header.writeUInt16LE(0, 34); // disk number start
  header.writeUInt16LE(0, 36); // internal file attributes
  header.writeUInt32LE(0, 38); // external file attributes
  header.writeUInt32LE(localHeaderOffset >>> 0, 42);
  record.nameBytes.copy(header, 46);

  return header;
}

/**
 * Build the 22-byte end-of-central-directory record (no archive comment).
 *
 * @param {number} entryCount
 * @param {number} centralDirectorySize
 * @param {number} centralDirectoryOffset
 * @returns {Buffer}
 */
function buildEocd(entryCount, centralDirectorySize, centralDirectoryOffset) {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entryCount, 8); // records on this disk
  eocd.writeUInt16LE(entryCount, 10); // total records
  eocd.writeUInt32LE(centralDirectorySize >>> 0, 12);
  eocd.writeUInt32LE(centralDirectoryOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // comment length
  return eocd;
}

/* -------------------------------------------------------------------------- */
/* File reading helpers                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Convert in-memory data to a Buffer.
 *
 * @param {Buffer | Uint8Array | string} data
 * @returns {Buffer}
 */
function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new Error('Unsupported zip entry data type.');
}

/**
 * Read one file entry's bytes and modification time (sync, used by createZip).
 *
 * @param {{ filePath: string, mtime: Date | null }} descriptor
 * @returns {{ buffer: Buffer, mtime: Date }}
 */
function readFileEntrySync(descriptor) {
  const stat = fs.statSync(descriptor.filePath);
  if (!stat.isFile()) {
    throw new Error(`Zip entry path is not a regular file: ${descriptor.filePath}`);
  }
  const buffer = fs.readFileSync(descriptor.filePath);
  const statMtime = coerceMtime(stat.mtime);
  return { buffer, mtime: descriptor.mtime || statMtime || DEFAULT_MTIME };
}

/**
 * Read one file entry's bytes and modification time (async, used by streamZip).
 *
 * @param {{ filePath: string, mtime: Date | null }} descriptor
 * @returns {Promise<{ buffer: Buffer, mtime: Date }>}
 */
async function readFileEntry(descriptor) {
  const stat = await fs.promises.stat(descriptor.filePath);
  if (!stat.isFile()) {
    throw new Error(`Zip entry path is not a regular file: ${descriptor.filePath}`);
  }
  const buffer = await fs.promises.readFile(descriptor.filePath);
  const statMtime = coerceMtime(stat.mtime);
  return { buffer, mtime: descriptor.mtime || statMtime || DEFAULT_MTIME };
}

/* -------------------------------------------------------------------------- */
/* createZip                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Create a STORE-method ZIP archive in memory.
 *
 * Deterministic: the same entries (names, data, mtimes) always produce the same
 * bytes. Entries without an `mtime` use a fixed 1980-01-01 local timestamp
 * (file-backed entries default to the file's modification time).
 *
 * @param {Array<{ name: string, data?: Buffer | Uint8Array | string, path?: string, mtime?: Date | number | string }>} entries
 * @returns {Buffer} Complete ZIP archive.
 * @throws {Error} On invalid names, duplicate names, missing data/path, or
 *   archives exceeding ZIP32 limits (65535 entries / 4 GiB).
 */
function createZip(entries) {
  const descriptors = prepareEntryDescriptors(entries);

  /** @type {Buffer[]} */
  const parts = [];
  const centralRecords = [];
  let offset = 0;

  for (const descriptor of descriptors) {
    let resolved;
    if (descriptor.data !== undefined) {
      resolved = { buffer: toBuffer(descriptor.data), mtime: descriptor.mtime || DEFAULT_MTIME };
    } else {
      resolved = readFileEntrySync(descriptor);
    }

    const record = buildEntryRecord(descriptor, resolved);
    const localHeader = buildLocalHeader(record);

    if (offset + localHeader.length + record.size > MAX_UINT32) {
      throw new Error('Zip archive exceeds the 4 GiB ZIP32 limit.');
    }

    parts.push(localHeader, record.data);
    centralRecords.push({ record, localHeaderOffset: offset });
    offset += localHeader.length + record.size;
  }

  const centralParts = [];
  let centralSize = 0;
  for (const { record, localHeaderOffset } of centralRecords) {
    const header = buildCentralHeader(record, localHeaderOffset);
    centralParts.push(header);
    centralSize += header.length;
  }

  if (offset + centralSize + 22 > MAX_UINT32) {
    throw new Error('Zip archive exceeds the 4 GiB ZIP32 limit.');
  }

  const eocd = buildEocd(centralRecords.length, centralSize, offset);
  return Buffer.concat([...parts, ...centralParts, eocd]);
}

/* -------------------------------------------------------------------------- */
/* streamZip                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Write a chunk to a writable, respecting backpressure.
 *
 * @param {import('node:stream').Writable} writable
 * @param {Buffer} chunk
 * @returns {Promise<void>}
 */
function writeChunk(writable, chunk) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      writable.removeListener('error', onError);
      writable.removeListener('drain', onDrain);
      writable.removeListener('close', onClose);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Writable stream closed before the ZIP archive finished writing.'));
    };

    writable.once('error', onError);
    writable.once('close', onClose);
    let ok;
    try {
      ok = writable.write(chunk);
    } catch (err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
      return;
    }
    if (ok) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    } else {
      writable.once('drain', onDrain);
    }
  });
}

/**
 * End a writable and resolve once it has finished flushing.
 *
 * @param {import('node:stream').Writable} writable
 * @returns {Promise<void>}
 */
function endWritable(writable) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      writable.removeListener('error', onError);
      writable.removeListener('finish', onFinish);
      writable.removeListener('close', onClose);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onFinish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onClose = () => {
      // `close` before `finish` means the consumer went away mid-archive.
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Writable stream closed before the ZIP archive finished writing.'));
    };

    writable.once('error', onError);
    writable.once('finish', onFinish);
    writable.once('close', onClose);
    try {
      writable.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }
  });
}

/**
 * Stream a STORE-method ZIP archive to a writable (for example an Express
 * response) and end it.
 *
 * All entry names, duplicates, and entry shapes are validated before the first
 * byte is written. File-backed entries are then read one at a time, so only a
 * single file's bytes are buffered at once. The writable is ended on success;
 * on failure the returned promise rejects and the writable is left for the
 * caller to destroy/close.
 *
 * @param {Array<{ name: string, data?: Buffer | Uint8Array | string, path?: string, mtime?: Date | number | string }>} entries
 * @param {import('node:stream').Writable} writable Destination writable stream.
 * @returns {Promise<{ entryCount: number, bytesWritten: number }>}
 * @throws {Error} On invalid entries or an unusable writable.
 */
async function streamZip(entries, writable) {
  if (!writable || typeof writable.write !== 'function' || typeof writable.end !== 'function' || typeof writable.once !== 'function') {
    throw new TypeError('streamZip requires a Node writable stream.');
  }

  const descriptors = prepareEntryDescriptors(entries);

  const centralRecords = [];
  let offset = 0;

  for (const descriptor of descriptors) {
    let resolved;
    if (descriptor.data !== undefined) {
      resolved = { buffer: toBuffer(descriptor.data), mtime: descriptor.mtime || DEFAULT_MTIME };
    } else {
      resolved = await readFileEntry(descriptor);
    }

    const record = buildEntryRecord(descriptor, resolved);
    const localHeader = buildLocalHeader(record);

    if (offset + localHeader.length + record.size > MAX_UINT32) {
      throw new Error('Zip archive exceeds the 4 GiB ZIP32 limit.');
    }

    await writeChunk(writable, localHeader);
    if (record.size > 0) await writeChunk(writable, record.data);

    centralRecords.push({ record, localHeaderOffset: offset });
    offset += localHeader.length + record.size;
  }

  let centralSize = 0;
  const centralHeaders = [];
  for (const { record, localHeaderOffset } of centralRecords) {
    const header = buildCentralHeader(record, localHeaderOffset);
    centralHeaders.push(header);
    centralSize += header.length;
  }

  if (offset + centralSize + 22 > MAX_UINT32) {
    throw new Error('Zip archive exceeds the 4 GiB ZIP32 limit.');
  }

  for (const header of centralHeaders) {
    await writeChunk(writable, header);
  }
  await writeChunk(writable, buildEocd(centralRecords.length, centralSize, offset));
  await endWritable(writable);

  return { entryCount: centralRecords.length, bytesWritten: offset + centralSize + 22 };
}

module.exports = {
  createZip,
  streamZip,
  crc32,
  normalizeEntryName,
};
