// The ZIP container of an OOXML package (.docx, .xlsx): deflated members
// with their CRC and sizes in the headers, no data descriptors, extra fields,
// comments or ZIP64, so the strict readers in src/docx-extraction.js accept
// what EDITH writes. Parts are given as { name: string | Buffer } in the
// order they are stored.
import { deflateRawSync, crc32 } from "node:zlib";

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_DIRECTORY = 0x06054b50;
const VERSION = 20;
const DEFLATE = 8;
// The readers refuse more members than this, and so does the writer.
const MAX_MEMBERS = 2_048;

// MS-DOS date and time, local time, two-second resolution.
function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

// The fields the local and central headers share, written at `at`: version
// needed, flags (none), method, time, date, CRC, sizes, name length and
// extra field length (none).
function writeCommonFields(bytes, at, { stamp, crc, packed, size, nameLength }) {
  bytes.writeUInt16LE(VERSION, at);
  bytes.writeUInt16LE(0, at + 2);
  bytes.writeUInt16LE(DEFLATE, at + 4);
  bytes.writeUInt16LE(stamp.time, at + 6);
  bytes.writeUInt16LE(stamp.day, at + 8);
  bytes.writeUInt32LE(crc, at + 10);
  bytes.writeUInt32LE(packed, at + 14);
  bytes.writeUInt32LE(size, at + 18);
  bytes.writeUInt16LE(nameLength, at + 22);
  bytes.writeUInt16LE(0, at + 24);
}

function member(name, content, offset, stamp) {
  const filename = Buffer.from(name, "ascii");
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const packed = deflateRawSync(data);
  const fields = { stamp, crc: crc32(data), packed: packed.length, size: data.length, nameLength: filename.length };
  const local = Buffer.alloc(30);
  local.writeUInt32LE(LOCAL_HEADER, 0);
  writeCommonFields(local, 4, fields);
  // The central header adds "version made by" before the shared fields and,
  // after them, comment length, disk, attributes (all zero) and the offset.
  const central = Buffer.alloc(46);
  central.writeUInt32LE(CENTRAL_HEADER, 0);
  central.writeUInt16LE(VERSION, 4);
  writeCommonFields(central, 6, fields);
  central.writeUInt32LE(offset, 42);
  return { bytes: [local, filename, packed], size: local.length + filename.length + packed.length, central: [central, filename] };
}

export function zipPackage(parts, { date = new Date() } = {}) {
  const entries = Object.entries(parts);
  if (entries.length > MAX_MEMBERS) throw new Error(`A package holds at most ${MAX_MEMBERS} parts.`);
  const stamp = dosDateTime(date);
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    if (!/^[A-Za-z0-9_\[\]./-]+$/.test(name) || name.startsWith("/") || name.includes("..")) throw new Error(`Invalid package part name ${name}.`);
    const written = member(name, content, offset, stamp);
    locals.push(...written.bytes);
    central.push(...written.central);
    offset += written.size;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_DIRECTORY, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
