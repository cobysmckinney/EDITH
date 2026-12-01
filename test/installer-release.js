// Test releases that carry this checkout's own installer. site/public/install.mjs
// runs the release's src/update/install-release.js from its source archive,
// so the tests that install and update (site.test.js,
// installer-update.test.js) publish that file and everything it imports, read
// from this checkout: they run the same code an installed copy's updater
// runs, and the two cannot drift apart.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { signRelease } from "../src/update/signing.js";
import { zipFiles } from "../scripts/zip.js";

export const INSTALLER_ENTRY = "src/update/install-release.js";
const root = new URL("../", import.meta.url);
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;

// { path: content } of the installer and every file it imports. Throws when
// one of them imports anything but a Node.js built-in or another of
// Wingman's files: a release has no node_modules when its installer runs.
export function installerSources(entry = INSTALLER_ENTRY) {
  const files = {};
  const visit = (path) => {
    if (files[path] !== undefined) return;
    const content = readFileSync(new URL(path, root), "utf8");
    files[path] = content;
    for (const [, specifier] of content.matchAll(IMPORT)) {
      if (specifier.startsWith("node:")) continue;
      if (!specifier.startsWith(".")) throw new Error(`${path} imports ${specifier}, which a release does not have when its installer runs.`);
      visit(posix.normalize(posix.join(posix.dirname(path), specifier)));
    }
  };
  visit(entry);
  return files;
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// What the release server holds for one release: its signed channel
// manifest and source archive (the archive holds `files`, or `archived` when
// it should differ from them). source: false publishes a release from before
// the source archive (its files one by one in objects/).
export function releaseFiles(files, { keys, channel = "stable", version = "9.9.9", commit = "abcdef1234567", releasedAt = "2026-11-20T10:00:00.000Z",
  expires = new Date(Date.now() + 30 * 86_400_000).toISOString(), modules, source = true, archived = null } = {}) {
  const zip = source ? zipFiles(Object.entries(archived ?? files).map(([path, content]) => ({ path, content: Buffer.from(content) }))) : null;
  const sourceEntry = zip ? { file: `source/${sha(zip)}.zip`, size: zip.length, sha256: sha(zip) } : undefined;
  const manifest = { format: 2, name: "EDITH", channel, version, commit, releasedAt, expires, notes: "test",
    files: Object.entries(files).map(([path, content]) => [path, sha(Buffer.from(content)), Buffer.byteLength(content)]),
    ...(modules ? { modules } : {}), ...(sourceEntry ? { source: sourceEntry } : {}) };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { [`channels/${channel}.json`]: bytes, [`channels/${channel}.json.sig`]: Buffer.from(signRelease(bytes, keys.privateKey)),
    ...(zip ? { [sourceEntry.file]: zip } : Object.fromEntries(Object.values(files).map((content) => [`objects/${sha(Buffer.from(content))}`, Buffer.from(content)]))) };
}
