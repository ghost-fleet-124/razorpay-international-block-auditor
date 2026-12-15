'use strict';

/**
 * Unit tests for src/zip.js.
 *
 * Archives are parsed back with a small embedded ZIP reader (STORE method, no external tools) to
 * prove the bytes are a real ZIP: local headers, CRC-32, sizes, central directory, EOCD, UTF-8
 * names, DOS timestamps and round-trippable contents.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Writable } = require('node:stream');

const zip = require(path.join(__dirname, '..', 'src', 'zip.js'));
const { createZip, streamZip, crc32, normalizeEntryName } = zip;

/* -------------------------------------------------------------------------- */
/* Embedded ZIP reader (STORE only)                                           */
/* -------------------------------------------------------------------------- */

function findEocd(buf) {
  // No archive comment is written, so EOCD is the last 22 bytes. Scan backwards to be lenient.
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error('EOCD not found');
}

function readZip(buf) {
  assert.ok(Buffer.isBuffer(buf), 'archive must be a Buffer');
  const eocdOffset = findEocd(buf);
  const eocd = {
    offset: eocdOffset,
    diskNumber: buf.readUInt16LE(eocdOffset + 4),
    cdStartDisk: buf.readUInt16LE(eocdOffset + 6),
    entriesOnDisk: buf.readUInt16LE(eocdOffset + 8),
    totalEntries: buf.readUInt16LE(eocdOffset + 10),
    cdSize: buf.readUInt32LE(eocdOffset + 12),
    cdOffset: buf.readUInt32LE(eocdOffset + 16),
    commentLength: buf.readUInt16LE(eocdOffset + 20),
  };
  assert.equal(eocd.totalEntries, eocd.entriesOnDisk);
  assert.equal(eocd.diskNumber, 0);
  assert.equal(eocd.cdStartDisk, 0);
  assert.equal(eocd.commentLength, 0);
  assert.equal(eocd.offset + 22, buf.length, 'EOCD must be the final 22 bytes');
  assert.equal(eocd.cdOffset + eocd.cdSize, eocd.offset, 'central directory must end at EOCD');

  const entries = [];
  let cursor = eocd.cdOffset;
  for (let i = 0; i < eocd.totalEntries; i += 1) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, 'central directory signature');
    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const versionNeeded = buf.readUInt16LE(cursor + 6);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const dosTime = buf.readUInt16LE(cursor + 12);
    const dosDate = buf.readUInt16LE(cursor + 14);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLength = buf.readUInt16LE(cursor + 28);
    const extraLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = nameBytes.toString('utf8');

    // Local header must agree with the central record.
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `local header signature for ${name}`);
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    const localTime = buf.readUInt16LE(localOffset + 10);
    const localDate = buf.readUInt16LE(localOffset + 12);
    const localCrc = buf.readUInt32LE(localOffset + 14);
    const localCompressed = buf.readUInt32LE(localOffset + 18);
    const localUncompressed = buf.readUInt32LE(localOffset + 22);
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const localExtraLength = buf.readUInt16LE(localOffset + 28);
    assert.equal(localMethod, method);
    assert.equal(localFlags, flags);
    assert.equal(localCrc, crc);
    assert.equal(localCompressed, compressedSize);
    assert.equal(localUncompressed, uncompressedSize);
    assert.equal(localTime, dosTime);
    assert.equal(localDate, dosDate);
    assert.equal(localNameLength, nameLength);
    assert.equal(buf.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8'), name);

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = buf.subarray(dataStart, dataStart + compressedSize);

    entries.push({
      name,
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      dosTime,
      dosDate,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset,
      data,
      extraLength: extraLength + localExtraLength,
      commentLength,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(cursor, eocd.offset, 'central directory records must consume exactly cdSize');

  return { eocd, entries };
}

function dosDateTimeToParts(dosTime, dosDate) {
  return {
    year: ((dosDate >> 9) & 0x7f) + 1980,
    month: (dosDate >> 5) & 0x0f,
    day: dosDate & 0x1f,
    hours: (dosTime >> 11) & 0x1f,
    minutes: (dosTime >> 5) & 0x3f,
    seconds: (dosTime & 0x1f) * 2,
  };
}

function extractMap(buf) {
  const { entries } = readZip(buf);
  const map = new Map();
  for (const entry of entries) map.set(entry.name, entry.data);
  return map;
}

async function streamToBuffer(entries) {
  const chunks = [];
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  const result = await streamZip(entries, writable);
  return { buffer: Buffer.concat(chunks), result };
}

const DATE_2026 = new Date(2026, 11, 15, 14, 30, 40, 0); // local time, used for byte-exact checks

/* -------------------------------------------------------------------------- */
/* crc32                                                                      */
/* -------------------------------------------------------------------------- */

test('crc32 matches the standard IEEE test vector and zlib.crc32', () => {
  assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
  assert.equal(crc32(Buffer.from('hello world')), zlib.crc32(Buffer.from('hello world')));
  // Deterministic pseudo-random data, including every byte value.
  const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.equal(crc32(allBytes), zlib.crc32(allBytes));
  let seed = 0x12345678;
  const random = Buffer.alloc(4096);
  for (let i = 0; i < random.length; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    random[i] = seed & 0xff;
  }
  assert.equal(crc32(random), zlib.crc32(random));
});

/* -------------------------------------------------------------------------- */
/* createZip round-trip                                                       */
/* -------------------------------------------------------------------------- */

test('createZip produces a valid STORE archive with local headers, central directory and EOCD', () => {
  const entries = [
    { name: 'manifest.json', data: '{"ok":true}', mtime: DATE_2026 },
    { name: 'results.csv', data: 'a,b\n1,2\n', mtime: DATE_2026 },
    { name: 'results.json', data: Buffer.from('{"x":1}'), mtime: DATE_2026 },
    { name: 'logs/run-1/site-1/session.json', data: '{"log":true}', mtime: DATE_2026 },
    { name: 'screenshots/run-1/site-1/screenshot.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), mtime: DATE_2026 },
    { name: 'empty.txt', data: '', mtime: DATE_2026 },
  ];
  const buf = createZip(entries);

  assert.equal(buf[0], 0x50);
  assert.equal(buf[1], 0x4b);
  assert.equal(buf[2], 0x03);
  assert.equal(buf[3], 0x04);

  const { eocd, entries: parsed } = readZip(buf);
  assert.equal(eocd.totalEntries, entries.length);
  assert.equal(parsed.length, entries.length);

  for (let i = 0; i < entries.length; i += 1) {
    const source = entries[i];
    const record = parsed[i];
    const expectedData = Buffer.isBuffer(source.data) ? source.data : Buffer.from(source.data, 'utf8');
    assert.equal(record.name, source.name);
    assert.equal(record.method, 0, 'STORE method (0)');
    assert.equal(record.extraLength, 0);
    assert.equal(record.commentLength, 0);
    assert.equal(record.versionNeeded, 20);
    assert.equal(record.versionMadeBy, 20);
    assert.equal(record.flags & 0x0800, 0x0800, 'UTF-8 name flag (bit 11) must be set');
    assert.equal(record.uncompressedSize, expectedData.length);
    assert.equal(record.compressedSize, expectedData.length);
    assert.equal(record.crc, crc32(expectedData));
    assert.equal(record.crc, zlib.crc32(expectedData));
    assert.deepEqual(record.data, expectedData, `data round-trip for ${source.name}`);
  }
});

test('DOS timestamp is encoded from mtime and includes 2-second resolution', () => {
  const buf = createZip([{ name: 'a.txt', data: 'x', mtime: DATE_2026 }]);
  const { entries } = readZip(buf);
  const parts = dosDateTimeToParts(entries[0].dosTime, entries[0].dosDate);
  assert.equal(parts.year, 2026);
  assert.equal(parts.month, 12);
  assert.equal(parts.day, 15);
  assert.equal(parts.hours, 14);
  assert.equal(parts.minutes, 30);
  assert.equal(parts.seconds, 40);

  // Odd seconds are rounded down to the 2-second DOS granularity.
  const odd = createZip([{ name: 'a.txt', data: 'x', mtime: new Date(2026, 11, 15, 14, 30, 41) }]);
  const oddParts = dosDateTimeToParts(readZip(odd).entries[0].dosTime, readZip(odd).entries[0].dosDate);
  assert.equal(oddParts.seconds, 40);

  // Dates outside the DOS range clamp to 1980-01-01 00:00:00 / 2107-12-31 23:59:58.
  const before = readZip(createZip([{ name: 'a.txt', data: 'x', mtime: new Date(1970, 0, 1) }])).entries[0];
  assert.equal(before.dosDate, ((1980 - 1980) << 9) | (1 << 5) | 1);
  assert.equal(before.dosTime, 0);
  const after = readZip(createZip([{ name: 'a.txt', data: 'x', mtime: new Date(2200, 0, 1) }])).entries[0];
  const afterParts = dosDateTimeToParts(after.dosTime, after.dosDate);
  assert.deepEqual(afterParts, { year: 2107, month: 12, day: 31, hours: 23, minutes: 59, seconds: 58 });
});

test('entries without mtime default to a fixed 1980-01-01 timestamp, making archives deterministic', () => {
  const entries = [
    { name: 'a.txt', data: 'alpha' },
    { name: 'nested/b.json', data: '{"b":2}' },
    { name: 'utf8/₹-notes.txt', data: '₹ 1,299' },
  ];
  const first = createZip(entries);
  const second = createZip(entries);
  assert.deepEqual(first, second, 'same entries must produce byte-identical archives');

  for (const entry of readZip(first).entries) {
    const parts = dosDateTimeToParts(entry.dosTime, entry.dosDate);
    assert.deepEqual(parts, { year: 1980, month: 1, day: 1, hours: 0, minutes: 0, seconds: 0 });
  }
  // Explicit mtime changes the bytes and the stored timestamp.
  const dated = createZip([{ name: 'a.txt', data: 'alpha', mtime: DATE_2026 }]);
  assert.notDeepEqual(dated, first);
  assert.equal(dosDateTimeToParts(readZip(dated).entries[0].dosTime, readZip(dated).entries[0].dosDate).year, 2026);
});

test('createZip handles UTF-8 names, binary data and nested directories', () => {
  const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 7) % 256));
  const entries = [
    { name: 'dom/run-1/site-1/dom-snapshot.html', data: '<!doctype html><html><body>₹</body></html>' },
    { name: 'logs/run-1/site-1/session.json', data: '{"ok":true}' },
    { name: 'screenshots/run-1/site-1/checkout.png', data: binary },
    { name: 'données/naïve-файл.txt', data: 'unicode content ✓' },
  ];
  const buf = createZip(entries);
  const map = extractMap(buf);
  for (const entry of entries) {
    const expected = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    assert.deepEqual(map.get(entry.name), expected);
  }
  assert.equal(readZip(buf).entries[3].flags & 0x0800, 0x0800);
  // The raw name bytes are valid UTF-8 and the archive does not contain a BOM.
  assert.equal(readZip(buf).entries[3].name, 'données/naïve-файл.txt');
});

test('createZip handles an empty archive', () => {
  const buf = createZip([]);
  assert.equal(buf.length, 22);
  const { eocd, entries } = readZip(buf);
  assert.equal(eocd.totalEntries, 0);
  assert.equal(eocd.cdSize, 0);
  assert.equal(eocd.cdOffset, 0);
  assert.deepEqual(entries, []);
});

test('createZip can read entry data from disk paths and lets explicit mtime win', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzp-zip-test-'));
  try {
    const file = path.join(dir, 'evidence.txt');
    fs.writeFileSync(file, 'evidence from disk');
    const buf = createZip([
      { name: 'evidence.txt', path: file, mtime: DATE_2026 },
      { name: 'from-data.txt', data: 'data wins', path: path.join(dir, 'does-not-exist.txt'), mtime: DATE_2026 },
    ]);
    const map = extractMap(buf);
    assert.equal(map.get('evidence.txt').toString('utf8'), 'evidence from disk');
    assert.equal(map.get('from-data.txt').toString('utf8'), 'data wins');
    const parts = dosDateTimeToParts(readZip(buf).entries[0].dosTime, readZip(buf).entries[0].dosDate);
    assert.equal(parts.year, 2026);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createZip rejects absolute/unsafe names, duplicates and malformed entries', () => {
  const cases = [
    ['not an array', () => createZip('nope'), /must be an array/],
    ['non-object entry', () => createZip([null]), /must be an object/],
    ['array entry', () => createZip([[]]), /must be an object/],
    ['missing name', () => createZip([{ data: 'x' }]), /name must be a string/],
    ['empty name', () => createZip([{ name: '   ', data: 'x' }]), /must not be empty/],
    ['NUL name', () => createZip([{ name: 'a\0b.txt', data: 'x' }]), /NUL/],
    ['absolute name', () => createZip([{ name: '/etc/passwd', data: 'x' }]), /absolute paths are not allowed/],
    ['drive letter', () => createZip([{ name: 'C:\\Windows\\win.ini', data: 'x' }]), /drive letters are not allowed/],
    ['dotdot segment', () => createZip([{ name: 'a/../b.txt', data: 'x' }]), /must not contain "\.\."/],
    ['leading dotdot', () => createZip([{ name: '../escape.txt', data: 'x' }]), /must not contain "\.\."/],
    ['backslash escape', () => createZip([{ name: '..\\escape.txt', data: 'x' }]), /must not contain "\.\."/],
    ['trailing slash', () => createZip([{ name: 'dir/', data: 'x' }]), /not a directory/],
    ['duplicate after normalisation', () => createZip([{ name: 'a/b.txt', data: '1' }, { name: 'a//b.txt', data: '2' }]), /Duplicate zip entry name/],
    ['missing data and path', () => createZip([{ name: 'a.txt' }]), /must provide either data or path/],
    ['bad data type', () => createZip([{ name: 'a.txt', data: 42 }]), /must be a Buffer, Uint8Array, or string/],
    ['path not string', () => createZip([{ name: 'a.txt', path: 42 }]), /path must be a string/],
    ['missing file', () => createZip([{ name: 'a.txt', path: path.join(os.tmpdir(), 'definitely-missing-rzp-file.txt') }]), /ENOENT/],
    ['directory path', () => createZip([{ name: 'a.txt', path: os.tmpdir() }]), /not a regular file/],
  ];
  for (const [label, fn, pattern] of cases) {
    assert.throws(fn, pattern, label);
  }
});

test('normalizeEntryName normalises separators and relative segments', () => {
  assert.equal(normalizeEntryName('a/b.txt'), 'a/b.txt');
  assert.equal(normalizeEntryName('a\\b\\c.txt'), 'a/b/c.txt');
  assert.equal(normalizeEntryName('./a/./b.txt'), 'a/b.txt');
  assert.equal(normalizeEntryName('a//b///c.txt'), 'a/b/c.txt');
  assert.equal(normalizeEntryName('  a/b.txt  '), 'a/b.txt');
  assert.equal(normalizeEntryName('\uFEFFmanifest.json'), 'manifest.json');
  assert.equal(normalizeEntryName('logs/run-1/site-1/session.json'), 'logs/run-1/site-1/session.json');
  assert.throws(() => normalizeEntryName(''), /must not be empty/);
  assert.throws(() => normalizeEntryName('.'), /must not be empty/);
  assert.throws(() => normalizeEntryName('/a'), /absolute paths/);
  assert.throws(() => normalizeEntryName('a/..'), /must not contain/);
});

/* -------------------------------------------------------------------------- */
/* streamZip                                                                  */
/* -------------------------------------------------------------------------- */

test('streamZip emits the same bytes as createZip for in-memory entries', async () => {
  const entries = [
    { name: 'manifest.json', data: '{"run":1}', mtime: DATE_2026 },
    { name: 'results.csv', data: 'url,bucket\nhttps://a.example,A\n', mtime: DATE_2026 },
    { name: 'logs/run-1/site-1/session.json', data: '{"ok":true}', mtime: DATE_2026 },
    { name: 'empty.txt', data: '', mtime: DATE_2026 },
    { name: 'utf8/₹.txt', data: '₹', mtime: DATE_2026 },
  ];
  const expected = createZip(entries);
  const { buffer, result } = await streamToBuffer(entries);
  assert.deepEqual(buffer, expected);
  assert.equal(result.entryCount, entries.length);
  assert.equal(result.bytesWritten, expected.length);
  assert.deepEqual(extractMap(buffer), extractMap(expected));
});

test('streamZip supports path entries, rejects bad input before writing, and validates the writable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rzp-zip-stream-'));
  try {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'from disk');
    const { buffer, result } = await streamToBuffer([
      { name: 'a.txt', path: file, mtime: DATE_2026 },
      { name: 'b.txt', data: 'in memory', mtime: DATE_2026 },
    ]);
    assert.equal(result.entryCount, 2);
    const map = extractMap(buffer);
    assert.equal(map.get('a.txt').toString('utf8'), 'from disk');
    assert.equal(map.get('b.txt').toString('utf8'), 'in memory');
    assert.deepEqual(buffer, createZip([{ name: 'a.txt', path: file, mtime: DATE_2026 }, { name: 'b.txt', data: 'in memory', mtime: DATE_2026 }]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Invalid entries reject before anything is written/ended.
  const written = [];
  let ended = false;
  const writable = new Writable({
    write(chunk, _enc, cb) {
      written.push(Buffer.from(chunk));
      cb();
    },
    final(cb) {
      ended = true;
      cb();
    },
  });
  await assert.rejects(
    () => streamZip([{ name: 'ok.txt', data: 'x' }, { name: '../bad.txt', data: 'y' }], writable),
    /must not contain "\.\."/,
  );
  assert.equal(written.length, 0, 'nothing may be written when validation fails');
  assert.equal(ended, false, 'writable must not be ended on validation failure');

  await assert.rejects(() => streamZip([], null), /requires a Node writable stream/);
  await assert.rejects(() => streamZip([], {}), /requires a Node writable stream/);
});
