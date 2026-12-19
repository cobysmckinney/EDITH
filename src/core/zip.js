// Build an in-memory ZIP in input order. The caller owns the name policy
// (OOXML parts or release paths) and the timestamp’s time zone. No ZIP64,
// extra fields, descriptors or comments.
import { crc32, deflateRawSync } from "node:zlib";

export function zipEntries(entries, { date, time, utf8 = false, unixMode, level, allowStored = false }) {
  if (entries.length > 0xffff) throw new Error("Too many files for a zip without zip64.");
  const locals = [], central = [];
  let offset = 0;
  for (const { path, content } of entries) {
    const name = Buffer.from(path, utf8 ? "utf8" : "ascii");
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    const compressed = deflateRawSync(bytes, { level });
    const stored = allowStored && compressed.length >= bytes.length;
    const data = stored ? bytes : compressed;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(utf8 ? 1 << 11 : 0, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);

    // Both headers have identical fields from the required version to
    // the length of the extra field. The directory also records the OS
    // and file mode, which unzip and bsdtar use for release archives.
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(unixMode ? (3 << 8) | 20 : 20, 4);
    local.copy(header, 6, 4);
    if (unixMode) header.writeUInt32LE((unixMode << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(header, name);
    offset += local.length + name.length + data.length;
    if (offset > 0xffffffff) throw new Error("The archive is too large for a zip without zip64.");
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
