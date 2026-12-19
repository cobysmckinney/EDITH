// Writes a zip of files held in memory, for the release's source archive
// (scripts/release-build.js). The same files always give the same bytes:
// entries keep the given order and share one fixed timestamp, so rebuilding a
// release (promoting a beta to stable) names the same archive and uploads
// nothing new. Installs unpack it with tar.exe or unzip (src/update/updater.js,
// site/public/install.mjs). Node.js built-ins only; no zip64, so at most
// 65,535 entries and 4 GB, far beyond a release.
import { zipEntries } from "../src/core/zip.js";

const DOS_EPOCH = Date.UTC(1980, 0, 1);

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
  return zipEntries(files, {
    ...dosDateTime(modified), level: 9, allowStored: true, utf8: true, unixMode: 0o100644,
  });
}
