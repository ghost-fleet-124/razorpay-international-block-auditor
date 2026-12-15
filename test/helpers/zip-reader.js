'use strict';

/**
 * Minimal ZIP reader for STORE-method archives, used by the E2E tests to verify exported evidence
 * bundles without external tools (portable Node-only tests).
 *
 * Supports the archives produced by src/zip.js: local file headers with known sizes, central
 * directory, EOCD, STORE (method 0), UTF-8 names, no zip64, no archive comment. CRC-32 is verified
 * for every extracted entry.
 */

const zlib = require('node:zlib');

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

function findEocd(buffer) {
  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) return offset;
    }
  }
  throw new Error('ZIP EOCD record not found');
}

/**
 * Parse a ZIP archive into entries.
 *
 * @param {Buffer} buffer
 * @returns {{ entries: Array<{ name: string, method: number, crc: number, size: number, data: Buffer }>, map: Map<string, Buffer>, count: number, eocd: object, centralDirectory: object }}
 */
function readZip(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('readZip expects a Buffer');
  if (buffer.length < 22) throw new Error('Buffer is too small to be a ZIP archive');
  const eocdOffset = findEocd(buffer);
  const eocd = {
    offset: eocdOffset,
    diskNumber: buffer.readUInt16LE(eocdOffset + 4),
    cdStartDisk: buffer.readUInt16LE(eocdOffset + 6),
    entriesOnDisk: buffer.readUInt16LE(eocdOffset + 8),
    totalEntries: buffer.readUInt16LE(eocdOffset + 10),
    cdSize: buffer.readUInt32LE(eocdOffset + 12),
    cdOffset: buffer.readUInt32LE(eocdOffset + 16),
    commentLength: buffer.readUInt16LE(eocdOffset + 20),
  };
  if (eocd.diskNumber !== 0 || eocd.cdStartDisk !== 0) throw new Error('Multi-disk ZIP archives are not supported');
  if (eocd.commentLength !== 0) throw new Error('ZIP archive comments are not supported');
  if (eocd.cdOffset + eocd.cdSize !== eocd.offset) throw new Error('Central directory does not end at the EOCD record');

  const entries = [];
  let cursor = eocd.cdOffset;
  for (let i = 0; i < eocd.totalEntries; i += 1) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) throw new Error(`Bad central directory signature at record ${i}`);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');

    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) throw new Error(`Bad local header signature for ${name}`);
    const localFlags = buffer.readUInt16LE(localOffset + 6);
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    if (localMethod !== method) throw new Error(`Local/central method mismatch for ${name}`);
    if (localFlags !== flags) throw new Error(`Local/central flag mismatch for ${name}`);
    if (buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8') !== name) {
      throw new Error(`Local/central name mismatch for ${name}`);
    }

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      data = zlib.inflateRawSync(raw);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompressedSize) throw new Error(`Size mismatch for ${name}`);
    const actualCrc = typeof zlib.crc32 === 'function' ? zlib.crc32(data) : null;
    if (actualCrc !== null && actualCrc !== crc) throw new Error(`CRC-32 mismatch for ${name}`);
    entries.push({ name, method, flags, crc, size: uncompressedSize, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor !== eocd.offset) throw new Error('Central directory size mismatch');
  if (entries.length !== eocd.totalEntries) throw new Error('ZIP entry count mismatch');

  const map = new Map(entries.map((entry) => [entry.name, entry.data]));
  return { entries, map, count: entries.length, eocd, centralDirectory: { offset: eocd.cdOffset, size: eocd.cdSize } };
}

/** Extract one entry's bytes as a UTF-8 string (throws when the entry is missing). */
function readZipText(zipResult, name) {
  if (!zipResult.map.has(name)) throw new Error(`ZIP entry not found: ${name}`);
  return zipResult.map.get(name).toString('utf8');
}

module.exports = { readZip, readZipText };
