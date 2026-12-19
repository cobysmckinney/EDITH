// The ZIP container of an OOXML package (.docx, .xlsx): deflated members
// with their CRC and sizes in the headers, no data descriptors, extra fields,
// comments or ZIP64, so the strict readers (src/ooxml-package.js) accept
// what Orion writes. Parts are given as { name: string | Buffer } in the
// order they are stored.
import { zipEntries } from "../core/zip.js";
import { MAX_PACKAGE_PARTS, isPackagePartName } from "../ooxml-package.js";

// MS-DOS date and time, local time, two-second resolution.
function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export function zipPackage(parts, { date = new Date() } = {}) {
  const entries = Object.entries(parts);
  if (entries.length > MAX_PACKAGE_PARTS) throw new Error(`A package holds at most ${MAX_PACKAGE_PARTS} parts.`);
  for (const [name] of entries) {
    if (!isPackagePartName(name)) throw new Error(`Invalid package part name ${name}.`);
  }
  return zipEntries(entries.map(([path, content]) => ({ path, content })), dosDateTime(date));
}
