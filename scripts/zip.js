// Writes a zip of files held in memory, for the release's source archive
// (scripts/release-build.js). The same files always give the same bytes:
// entries keep the given order and share one fixed timestamp, so rebuilding a
// release (promoting a beta to stable) names the same archive and uploads
// nothing new. Installs unpack it with tar.exe or unzip (src/update/updater.js,
// site/public/install.mjs). Node.js built-ins only; no zip64, so at most
// 65,535 entries and 4 GB, far beyond a release.
import { crc32, deflateRawSync } from "node:zlib";

const DOS_EPOCH = Date.UTC(1980, 0, 1);
const UTF8_NAMES = 1 << 11;
// Made by Unix (3), version 2.0: unzip and bsdtar then read the mode below.
const MADE_BY = (3 << 8) | 20;
const REGULAR_FILE = (0o100644 << 16) >>> 0;

// MS-DOS date and time fields of a moment, in UTC, at two-second resolution.
export function dosDateTime(when) {
  const date = new Date(Math.max(DOS_EPOCH, Date.parse(when) || DOS_EPOCH));
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    date: ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

// [{ path, content }] as one zip Buffer. Paths use forward slashes and are
// stored as given; each entry is deflated unless that does not make it smaller.
export function zipFiles(files, { modified = "2000-01-01T00:00:00Z" } = {}) {
  if (files.length > 0xffff) throw new Error("Too many files for a zip without zip64.");
  const { time, date } = dosDateTime(modified);
  const locals = [], central = [];
  let offset = 0;
  for (const { path, content } of files) {
    const name = Buffer.from(path, "utf8");
    const deflated = deflateRawSync(content, { level: 9 });
    const stored = deflated.length >= content.length;
    const data = stored ? content : deflated;
    const crc = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(MADE_BY, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(UTF8_NAMES, 8);
    header.writeUInt16LE(stored ? 0 : 8, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(content.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(REGULAR_FILE, 38);
    header.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(header, name);
    offset += local.length + name.length + data.length;
    if (offset > 0xffffffff) throw new Error("The archive is too large for a zip without zip64.");
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
