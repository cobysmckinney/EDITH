// Assembles the GitHub Pages site (docs/github-releases-plan.md, 3.4 and 4):
// site/public, plus what the release-state branch says the site serves.
//
//   node scripts/release-pages.js --state <release-state checkout> --out <folder>
//        [--site site/public] [--cache <folder>] [--max-mb 900]
//
//   <out>/releases/<channel>.json              the format-3 envelopes (live/*.release.json)
//   <out>/content/channels/<channel>.json(.sig)  the format-2 bridge (live/*.json)
//   <out>/content/source/<sha256>.zip          for every bridge release (the live
//   <out>/content/modules/<file>.zip           format-2 manifests and the targets
//   <out>/content/objects/<sha256>             bridge.json still keeps): its source
//                                              archive, its win32-x64 dependencies
//                                              archive, and each file unpacked from
//                                              the source archive for copies up to 6.1
//   <out>/content/electron/signed-<sha256:12>/<archive>   the signed desktop
//                                              runtime at the address 6.4 uses
//
// Every manifest is opened with the release keys first, every file is checked
// against the size and SHA-256 its signed manifest (or the runtime pin) gives,
// and the site may not grow past --max-mb: Pages publishes at most 1 GB. The
// dictation model is not copied (plan 1.5). Downloads are kept in --cache by
// SHA-256 so a daily build does not fetch them again; files the site no
// longer needs are removed from it.
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { argument, isMain } from "./cli.js";
import { readEnvelope } from "../src/update/release-envelope.js";
import { extractZip } from "../src/update/updater.js";
import { CHANNELS, isPlainDirectory } from "../src/update/versions.js";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { bridgeReleases, livePath, readLive, sourceUrl } from "./release-state.js";

const root = fileURLToPath(new URL("../", import.meta.url));
export const MAX_SITE_MB = 900;
const SHA256 = /^[0-9a-f]{64}$/;

const sha256File = (path) => new Promise((done, fail) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", fail).on("close", () => done(hash.digest("hex"))); // once closed
});

// Downloads url to path, refusing more than size bytes. Resolves to its
// SHA-256.
export async function downloadTo(url, path, size, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(30 * 60_000) });
  if (!response.ok || !response.body) throw new Error(`${url} answered HTTP ${response.status}.`);
  const hash = createHash("sha256");
  let received = 0;
  const count = new Transform({ transform(chunk, _encoding, next) {
    received += chunk.length;
    if (received > size) { next(new Error(`${url} is larger than the ${size} bytes its manifest says.`)); return; }
    hash.update(chunk);
    next(null, chunk);
  } });
  mkdirSync(dirname(path), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), count, createWriteStream(path));
  return hash.digest("hex");
}

// A file of known size and SHA-256 in the cache (<cache>/<sha256>),
// downloaded when it is not there whole. download(url, path, size) resolves
// to the SHA-256 of what it wrote.
export async function cachedFile({ url, size, sha256 }, cache, { download = downloadTo, used = new Set() } = {}) {
  if (!SHA256.test(sha256) || !Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid size or SHA-256 for ${url}.`);
  mkdirSync(cache, { recursive: true });
  if (!isPlainDirectory(cache)) throw new Error("The Pages cache must be a directory without a link or junction.");
  const path = join(cache, sha256);
  const cached = lstatSync(path, { throwIfNoEntry: false });
  if (cached && !cached.isFile()) throw new Error(`Expected a regular file at ${path}.`);
  used.add(sha256);
  if (cached?.size === size && await sha256File(path) === sha256) return path;
  const work = mkdtempSync(join(cache, ".download-"));
  try {
    const partial = join(work, sha256);
    const got = await download(url, partial, size);
    if (statSync(partial).size !== size || got !== sha256) {
      throw new Error(`${url} does not match its signed size and SHA-256. Nothing was deployed.`);
    }
    renameSync(partial, path);
    return path;
  } finally { removeTreeSync(work, { maxRetries: 3 }); }
}

// Remove only completed downloads in the cache's own naming scheme.
export function pruneCache(cache, used) {
  if (!isPlainDirectory(cache)) return;
  for (const entry of readdirSync(cache, { withFileTypes: true })) {
    if (entry.isFile() && SHA256.test(entry.name) && !used.has(entry.name)) rmSync(join(cache, entry.name), { force: true });
  }
}

const place = (from, out, path) => {
  const target = join(out, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(from, target);
};

// Every file of a format-2 manifest, unpacked from its source archive and
// checked, as content/objects/<sha256>.
export async function writeObjects(raw, archive, content, { extract = extractZip } = {}) {
  const work = mkdtempSync(join(tmpdir(), "orion-pages-objects-"));
  try {
    extract(archive, work);
    for (const [path, hash, size] of raw.files) {
      const file = join(work, ...path.split("/"));
      if (!existsSync(file) || statSync(file).size !== size || await sha256File(file) !== hash) {
        throw new Error(`${path} in ${raw.source.file} does not match the ${raw.commit} manifest. Nothing was deployed.`);
      }
      const target = join(content, "objects", hash);
      if (!existsSync(target)) place(file, content, `objects/${hash}`);
    }
  } finally { removeTreeSync(work); }
}

function folderBytes(folder) {
  let total = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    total += entry.isDirectory() ? folderBytes(join(folder, entry.name)) : statSync(join(folder, entry.name)).size;
  }
  return total;
}

export const runtimePin = () => JSON.parse(readFileSync(join(root, "src", "desktop", "electron-runtime.json"), "utf8"));

// Builds the site in out. Returns { bytes, releases }.
export async function assembleSite({ state, site = join(root, "site", "public"), out, cache, maxBytes = MAX_SITE_MB * 1_000_000, runtime = runtimePin(),
  publicKeys, download = downloadTo, extract = extractZip, now = Date.now(), log = console.log }) {
  if (!state || !out || !cache) throw new Error("--state, --out and --cache are required.");
  removeTreeSync(out);
  cpSync(site, out, { recursive: true });
  const used = new Set();
  const content = join(out, "content");
  for (const channel of CHANNELS) {
    // Envelopes: copied as they are, after the same checks copies make.
    const envelope = existsSync(livePath(state, channel, "releases")) ? readFileSync(livePath(state, channel, "releases")) : null;
    if (envelope) {
      const manifest = readEnvelope(envelope, channel, { publicKeys });
      place(livePath(state, channel, "releases"), out, `releases/${channel}.json`);
      log(`releases/${channel}.json: ${manifest.version} (${manifest.commit}).`);
    }
    const live = readLive(state, channel, "content", { publicKeys });
    if (live) {
      place(livePath(state, channel, "content"), out, `content/channels/${channel}.json`);
      place(`${livePath(state, channel, "content")}.sig`, out, `content/channels/${channel}.json.sig`);
      log(`content/channels/${channel}.json: ${live.raw.version} (${live.raw.commit}).`);
    }
  }
  const releases = bridgeReleases(state, { now, publicKeys });
  for (const { raw } of releases) {
    if (!raw.source) throw new Error(`${raw.commit} has no source archive: /content/ serves only releases from 6.2 on.`);
    const source = await cachedFile({ url: sourceUrl(state, raw.commit, raw.source.file), size: raw.source.size, sha256: raw.source.sha256 }, cache, { download, used });
    place(source, content, raw.source.file);
    await writeObjects(raw, source, content, { extract });
    // Only the Windows dependencies: elsewhere copies run npm ci (plan 1.1).
    const build = raw.modules?.builds?.["win32-x64"];
    if (build) place(await cachedFile({ url: sourceUrl(state, raw.commit, build.file), size: build.size, sha256: build.sha256 }, cache, { download, used }), content, build.file);
    log(`content/: ${raw.version} (${raw.commit}), ${raw.files.length} files.`);
  }
  const archive = await cachedFile({ url: runtime.url, size: runtime.size, sha256: runtime.sha256 }, cache, { download, used });
  place(archive, content, `electron/signed-${runtime.sha256.slice(0, 12)}/${runtime.archive}`);
  pruneCache(cache, used);
  const bytes = folderBytes(out);
  if (bytes > maxBytes) throw new Error(`The site is ${(bytes / 1_000_000).toFixed(0)} MB, over the ${(maxBytes / 1_000_000).toFixed(0)} MB limit. Nothing was deployed.`);
  log(`Site: ${(bytes / 1_000_000).toFixed(1)} MB in ${out}.`);
  return { bytes, releases: releases.map(({ channel, raw }) => ({ channel, commit: raw.commit, version: raw.version })) };
}

async function main(argv = process.argv.slice(2)) {
  const max = argument(argv, "--max-mb");
  if (max !== null && !/^\d{1,4}$/.test(max)) throw new Error("--max-mb takes a number of megabytes.");
  await assembleSite({ state: argument(argv, "--state"), site: argument(argv, "--site") ?? undefined, out: argument(argv, "--out"),
    cache: argument(argv, "--cache"), ...(max === null ? {} : { maxBytes: Number(max) * 1_000_000 }) });
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(`Pages build failed: ${error.message}`); process.exitCode = 1; });
}

