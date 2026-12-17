// Also isolate the launcher and update records when run outside the lanes.
import "./helpers/machine-guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { downloadBuffer } from "../src/update/transport.js";
import { generateReleaseKeyPair, signRelease, verifyRelease } from "../src/update/signing.js";
import { RELEASE_PUBLIC_KEYS } from "../src/update/release-key.js";
import { currentRelease, isNewer, parseChannelManifest, safeReleasePath, sameCommit } from "../src/update/release.js";
import { activateVersion, channelManifest, checkChannel, downloadRelease, extractZip, hashFile, installBlocker, lockFingerprint, pruneVersions, removeTree, selectChannel, stageVersion } from "../src/update/updater.js";
import { activeVersionEntry, channelCommit, homeTag, installRoot, lockStaging, readActive, registerRunningVersion, registerThisRelease, releaseCommitOf, runningCommits, runningRecordsKnown, versionPath, writeActive } from "../src/update/versions.js";
import { runningPointerText } from "../src/update/running-folder.js";
import { createUpdateController } from "../src/desktop/updates.js";
import { zipFiles } from "../scripts/zip.js";

test("HTTP downloads stream with limits, report missing files, and never downgrade HTTPS", async (t) => {
  const payload = Buffer.alloc(200_000, 7);
  const server = http.createServer((request, response) => {
    if (request.url === "/pub/file.bin") return response.end(payload);
    if (request.url === "/old") { response.writeHead(308, { location: "/pub/file.bin" }); return response.end(); }
    response.writeHead(404); response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await downloadBuffer(`${base}/pub/file.bin`), payload);
  assert.deepEqual(await downloadBuffer(`${base}/old`), payload, "redirects within HTTP are followed");
  await assert.rejects(downloadBuffer(`${base}/pub/file.bin`, { maxBytes: 1000 }), /larger than expected/);
  await assert.rejects(downloadBuffer(`${base}/missing`), (error) => error.notFound === true);
  const downgrade = async () => new Response(null, { status: 302, headers: { location: "http://evil.invalid/latest.json" } });
  await assert.rejects(downloadBuffer("https://ftp.example/latest.json", { fetchImpl: downgrade }), /insecure address/);
  await assert.rejects(downloadBuffer("file:///etc/passwd"), /https:\/\/ or http:\/\//);
  await assert.rejects(downloadBuffer("ftp://127.0.0.1/channels/stable.json"), /https:\/\/ or http:\/\//, "FTP is not an update transport");
  // A stale kept-alive connection is retried once on a fresh one.
  let attempts = 0;
  const stale = async () => {
    if (attempts++ === 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    return new Response("fresh");
  };
  assert.equal((await downloadBuffer("https://ftp.example/latest.json", { fetchImpl: stale })).toString(), "fresh");
  assert.equal(attempts, 2);
});

const keys = generateReleaseKeyPair();
const stamp = { version: "4.3.0", commit: "abcdef123456", releasedAt: "2026-11-25T10:00:00Z" };
// A signed blob and what a manifest says about it.
function release(zip, overrides = {}) {
  const manifest = { ...stamp, file: `modules/${stamp.commit}.zip`, size: zip.length,
    sha256: createHash("sha256").update(zip).digest("hex"), notes: "Faster replies", ...overrides };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { manifest, bytes, signature: signRelease(bytes, keys.privateKey) };
}

test("only releases signed by a trusted key verify, and manifests are validated", () => {
  const { bytes, signature } = release(Buffer.from("zip"));
  assert.equal(verifyRelease(bytes, signature, [keys.publicKey]), true);
  assert.equal(verifyRelease(Buffer.from(bytes.toString().replace("Faster", "Evil")), signature, [keys.publicKey]), false);
  assert.equal(verifyRelease(bytes, signature, RELEASE_PUBLIC_KEYS), false, "a different key is not trusted");
  assert.equal(verifyRelease(bytes, "not base64!", [keys.publicKey]), false);
  assert.equal(RELEASE_PUBLIC_KEYS.length >= 1, true, "the app ships a release key");
  assert.equal(sameCommit("abcdef1", "abcdef123456"), true);
  assert.equal(isNewer({ commit: "bbbbbbb", releasedAt: "2026-11-25T00:00:00Z" }, { commit: "aaaaaaa", releasedAt: "2026-11-24T00:00:00Z" }), true);
  assert.equal(isNewer({ commit: "bbbbbbb", releasedAt: "2026-11-23T00:00:00Z" }, { commit: "aaaaaaa", releasedAt: "2026-11-24T00:00:00Z" }), false, "never a downgrade");
  assert.equal(isNewer({ commit: "aaaaaaa1", releasedAt: "2026-11-25T00:00:00Z" }, { commit: "aaaaaaa", releasedAt: "2026-11-24T00:00:00Z" }), false);
});

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lockText = (dependency = "1.0.0") => JSON.stringify({ name: "EDITH", version: "4.2.1", lockfileVersion: 3,
  packages: { "": { name: "EDITH", version: "4.2.1" }, "node_modules/x": { version: dependency } } });

// An installed copy (the install folder): release.json, sources, node_modules.
function installedCopy(root, { commit = "0123456789ab", releasedAt = "2026-11-24T00:00:00Z", lock = lockText(), files = {} } = {}) {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "x"), { recursive: true });
  writeFileSync(join(root, "node_modules", "x", "index.js"), "// dependency");
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "4.2.1" }));
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "4.2.1", commit, releasedAt }));
  writeFileSync(join(root, "package-lock.json"), lock);
  writeFileSync(join(root, "src", "main.js"), "// old main");
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); }
}

// A signed format-2 channel manifest for files { path: content }.
function channelRelease(files, { channel = "stable", commit = "abcdef123456", releasedAt = "2026-11-25T10:00:00Z", expires = "2027-05-01T00:00:00Z", modules = null, ...rest } = {}) {
  const manifest = { format: 2, name: "EDITH", channel, version: "5.2.0", commit, releasedAt, expires, notes: "- Faster updates",
    files: Object.entries(files).map(([path, content]) => [path, sha(Buffer.from(content)), Buffer.byteLength(content)]), modules, ...rest };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { bytes, signature: signRelease(bytes, keys.privateKey), objects: Object.fromEntries(Object.values(files).map((content) => [`objects/${sha(Buffer.from(content))}`, Buffer.from(content)])) };
}

// Serves files { "relative/path": Buffer } under /pub/edith/ and records requests.
async function releaseServer(t, files) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/pub\/edith\//, "");
    requests.push(path);
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { baseUrl: `http://127.0.0.1:${server.address().port}/pub/edith/`, requests, files };
}

const published = (release, channel = "stable") => ({ [`channels/${channel}.json`]: release.bytes, [`channels/${channel}.json.sig`]: Buffer.from(release.signature), ...release.objects });

test("channel manifests list every file safely and expire", () => {
  const release = channelRelease({ "src/main.js": "// new", "README": "docs" });
  const parsed = parseChannelManifest(release.bytes, "stable");
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.size, 10);
  assert.throws(() => parseChannelManifest(release.bytes, "beta"), /invalid values/, "a stable manifest is not accepted as beta");
  for (const bad of ["../evil.js", "/etc/passwd", "src\\main.js", "node_modules/x/index.js", "src/CON", "src/aux.txt", ".git/config", "release.json", "src/trailing.", "src//x", "a/./b"]) {
    assert.equal(safeReleasePath(bad), false, bad);
  }
  for (const good of ["src/main.js", ".gitattributes", "src/desktop/renderer/fonts/x.woff2", "test/fixtures/a b.pdf"]) assert.equal(safeReleasePath(good), true, good);
  const duplicate = channelRelease({ "src/main.js": "a" }, { files: [["src/main.js", sha(Buffer.from("a")), 1], ["SRC/Main.js", sha(Buffer.from("a")), 1]] });
  assert.throws(() => parseChannelManifest(duplicate.bytes, "stable"), /twice/);
  const noMain = channelRelease({ "README": "docs" });
  assert.throws(() => parseChannelManifest(noMain.bytes, "stable"), /does not contain Wingman/);
  const badModules = channelRelease({ "src/main.js": "a" }, { modules: { fingerprint: "a".repeat(64), builds: { "win32-x64": { file: "../x.zip", size: 1, sha256: "b".repeat(64) } } } });
  assert.throws(() => parseChannelManifest(badModules.bytes, "stable"), /invalid values/);
  // The source archive is optional, and named by its own SHA-256.
  assert.equal(parsed.source, null);
  const archived = { file: `source/${"c".repeat(64)}.zip`, size: 10, sha256: "c".repeat(64) };
  assert.deepEqual(parseChannelManifest(channelRelease({ "src/main.js": "a" }, { source: archived }).bytes, "stable").source, archived);
  for (const source of [{ ...archived, file: "source/other.zip" }, { ...archived, file: `../${"c".repeat(64)}.zip` }, { ...archived, size: 0 }, "source.zip", null]) {
    assert.throws(() => parseChannelManifest(channelRelease({ "src/main.js": "a" }, { source }).bytes, "stable"), /invalid values/, JSON.stringify(source));
  }
});

// A release with its source archive: the manifest names the zip of
// `archived` (the release's own files unless a test plants others).
function archivedRelease(files, { archived = files, ...options } = {}) {
  const zip = zipFiles(Object.entries(archived).map(([path, content]) => ({ path, content: Buffer.from(content) })));
  const source = { file: `source/${sha(zip)}.zip`, size: zip.length, sha256: sha(zip) };
  const release = channelRelease(files, { ...options, source });
  return { ...release, objects: { [source.file]: zip } };
}

test("a release with a source archive stages from that one download, checked file by file", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root, { files: { "src/same.js": "// unchanged" } });
  const files = { "src/main.js": "// new main", "src/same.js": "// unchanged", "src/empty.txt": "", "docs/a b.txt": "spaced",
    "scripts/run.cmd": "@echo off\r\n", "package-lock.json": lockText(), "package.json": JSON.stringify({ version: "5.2.0" }) };
  const staged = archivedRelease(files);
  const server = await releaseServer(t, published(staged));
  const phases = [], records = [];
  const options = { root, baseUrl: server.baseUrl, env: { EDITH_NODE: process.execPath }, record: (name, data) => records.push(data), onProgress: (value) => phases.push(value.phase) };
  const result = await stageVersion(parseChannelManifest(staged.bytes, "stable"), options);
  for (const [path, content] of Object.entries(files)) assert.equal(readFileSync(join(result.directory, ...path.split("/")), "utf8"), content, path);
  assert.deepEqual(server.requests.filter((path) => !path.startsWith("channels/")), [Object.keys(staged.objects)[0]], "one download, no objects");
  assert.ok(phases.includes("downloading") && phases.includes("unpacking"));
  assert.deepEqual(records[0], { phase: "files", duration_ms: records[0].duration_ms, count: 1, items: 0, bytes: Object.values(staged.objects)[0].length });
  assert.equal(existsSync(`${join(root, "versions", ".staging-abcdef123456")}.zip`), false, "the archive is not kept");

  // An archive that holds more, less or other than the signed list stops the
  // update and leaves nothing half-staged.
  const cases = [
    [{ ...files, "src/planted.js": "// planted" }, /holds src\/planted\.js, which its signed manifest does not list/],
    [{ ...files, "src/main.js": "// evil main" }, /file src\/main\.js did not match its signed checksum/],
    [Object.fromEntries(Object.entries(files).filter(([path]) => path !== "docs/a b.txt")), /is missing docs\/a b\.txt/],
  ];
  for (const [index, [archived, error]] of cases.entries()) {
    const commit = `bad${index}bad01234`;
    const bad = archivedRelease(files, { archived, commit });
    Object.assign(server.files, published(bad));
    await assert.rejects(stageVersion(parseChannelManifest(bad.bytes, "stable"), options), error);
    assert.equal(existsSync(versionPath(root, commit)), false);
    assert.equal(existsSync(join(root, "versions", `.staging-${commit}`)), false);
  }
  // An archive that is not the one the manifest names never gets unpacked.
  const swapped = archivedRelease(files, { commit: "5a5a5a5a5a5a" });
  Object.assign(server.files, published(swapped), { [Object.keys(swapped.objects)[0]]: zipFiles([{ path: "src/main.js", content: Buffer.from("x") }]) });
  await assert.rejects(stageVersion(parseChannelManifest(swapped.bytes, "stable"), options), /did not match its signed checksum/);
});

test("checking a channel verifies its manifest and picks the newer of beta and stable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const stable = channelRelease({ "src/main.js": "// stable" });
  const beta = channelRelease({ "src/main.js": "// beta" }, { channel: "beta", commit: "beefbeef1234", releasedAt: "2026-11-26T10:00:00Z" });
  const server = await releaseServer(t, { ...published(stable), ...published(beta, "beta") });
  const options = { baseUrl: server.baseUrl, publicKeys: [keys.publicKey] };
  const onStable = await checkChannel(root, "stable", options);
  assert.equal(onStable.available, true);
  assert.equal(onStable.latest.commit, "abcdef123456");
  assert.equal(onStable.installed.commit, "0123456789ab");
  assert.equal((await checkChannel(root, "beta", options)).latest.commit, "beefbeef1234", "beta is newer than stable");
  server.files["channels/beta.json"] = channelRelease({ "src/main.js": "// old beta" }, { channel: "beta", commit: "beefbeef1234", releasedAt: "2026-11-20T10:00:00Z" }).bytes;
  server.files["channels/beta.json.sig"] = Buffer.from(signRelease(server.files["channels/beta.json"], keys.privateKey));
  assert.equal((await checkChannel(root, "beta", options)).latest.commit, "abcdef123456", "a newer stable reaches beta users too");
  await assert.rejects(checkChannel(root, "stable", { ...options, publicKeys: RELEASE_PUBLIC_KEYS, signatureRetryMs: 0 }), /not signed by the Wingman release key/);
  await assert.rejects(channelManifest("stable", { ...options, now: Date.parse("2027-06-01T00:00:00Z") }), /expired on 2027-05-01/);
  // A server with no channel manifest has no release.
  const empty = await releaseServer(t, {});
  assert.equal(await channelManifest("stable", { baseUrl: empty.baseUrl, publicKeys: [keys.publicKey] }), null);
  assert.equal(await channelManifest("beta", { baseUrl: empty.baseUrl, publicKeys: [keys.publicKey] }), null);
  await assert.rejects(checkChannel(root, "stable", { baseUrl: empty.baseUrl, publicKeys: [keys.publicKey] }), /No Wingman release has been published/);
  assert.match(installBlocker({ checkout: true }, { EDITH_NODE: "node" }), /git checkout/);
  assert.match(installBlocker({ checkout: false }, {}), /shortcut/);
});

test("a download that does not match the signed checksum is discarded", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "edith-update-download-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { manifest } = release(Buffer.from("expected bytes"));
  const retrieve = async (_url, onChunk) => { onChunk(Buffer.from("tampered bytes")); };
  await assert.rejects(downloadRelease(manifest, join(directory, "r.zip"), { baseUrl: "https://x/", retrieve }), /did not match its signed checksum/);
  assert.equal(existsSync(join(directory, "r.zip")) || existsSync(join(directory, "r.zip.part")), false);
});

test("a download cancelled at the last chunk cannot replace the earlier file", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wingman-update-cancel-"));
  t.after(() => removeTree(directory));
  const target = join(directory, "r.zip");
  const bytes = Buffer.from("valid new copy");
  const { manifest } = release(bytes);
  for (const direct of [true, false]) {
    writeFileSync(target, "previous");
    const controller = new AbortController();
    const options = direct
      ? { downloadFile: async (_url, part) => { writeFileSync(part, bytes); controller.abort(new Error("cancelled")); } }
      : { retrieve: async (_url, onChunk) => { onChunk(bytes); controller.abort(new Error("cancelled")); } };
    await assert.rejects(downloadRelease(manifest, target, { ...options, signal: controller.signal }), /cancelled/);
    assert.equal(readFileSync(target, "utf8"), "previous");
    assert.deepEqual(readdirSync(directory), ["r.zip"]);
  }
});

test("cancelling a file hash closes the file before reporting the cancellation", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wingman-hash-cancel-"));
  t.after(() => removeTree(directory));
  const file = join(directory, "pending.zip");
  writeFileSync(file, "file to verify");
  const controller = new AbortController();
  const hashing = hashFile(file, { signal: controller.signal });
  controller.abort(new Error("Cancelled during verification"));
  await assert.rejects(hashing, error => error === controller.signal.reason);
  unlinkSync(file);
  assert.deepEqual(readdirSync(directory), []);
  await assert.rejects(hashFile(file), error => error.code === "ENOENT");
});

test("staging downloads only changed files, reuses dependencies and prepares the runtime", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root, { files: { "src/same.js": "// unchanged", "src/old-only.js": "// removed in the release" } });
  const files = { "src/main.js": "// new main", "src/same.js": "// unchanged", "src/added.js": "// added", "src/empty.txt": "",
    "src/copy.js": "// added", "package-lock.json": lockText(), "package.json": JSON.stringify({ version: "5.2.0" }),
    "src/desktop/electron-runtime.json": "{}" };
  const staged = channelRelease(files);
  const server = await releaseServer(t, published(staged));
  const runtimes = [], progress = [];
  const options = { root, baseUrl: server.baseUrl, env: { EDITH_NODE: process.execPath }, record: () => {},
    onProgress: (value) => progress.push(value.phase), prepareRuntime: async (path) => { runtimes.push(path); } };
  const manifest = parseChannelManifest(staged.bytes, "stable");
  const result = await stageVersion(manifest, options);
  const directory = versionPath(root, "abcdef123456");
  assert.equal(result.directory, directory);
  assert.equal(readFileSync(join(directory, "src", "main.js"), "utf8"), "// new main");
  assert.equal(readFileSync(join(directory, "src", "copy.js"), "utf8"), "// added");
  assert.equal(existsSync(join(directory, "src", "old-only.js")), false, "files the release removed are gone");
  assert.equal(currentRelease(directory).commit, "abcdef123456");
  const objects = server.requests.filter((path) => path.startsWith("objects/"));
  assert.deepEqual(objects.sort(), [sha(Buffer.from("// new main")), sha(Buffer.from("// added")), sha(Buffer.from(JSON.stringify({ version: "5.2.0" }))), sha(Buffer.from("{}"))]
    .map((hash) => `objects/${hash}`).sort(), "unchanged files are copied, duplicates downloaded once, empty files written");
  assert.equal(realpathSync(join(directory, "node_modules")), realpathSync(join(root, "node_modules")), "the same lockfile reuses the install's dependencies");
  assert.deepEqual(runtimes, [join(root, "versions", ".staging-abcdef123456", "src", "desktop", "electron-runtime.json")]);
  assert.ok(progress.includes("downloading"));
  assert.equal((await stageVersion(manifest, options)).reused, true, "a release already on disk is not staged again");

  // New dependencies come from the release's prebuilt archive, shared by fingerprint.
  const newLock = lockText("2.0.0");
  writeFileSync(join(root, "probe.json"), newLock);
  const fingerprint = lockFingerprint(join(root, "probe.json"));
  const archive = Buffer.from("modules zip");
  const withModules = channelRelease({ ...files, "package-lock.json": newLock }, { commit: "c0ffee123456",
    modules: { fingerprint, builds: { "test-x64": { file: `modules/${fingerprint}-test-x64.zip`, size: archive.length, sha256: sha(archive) } } } });
  Object.assign(server.files, published(withModules), { [`modules/${fingerprint}-test-x64.zip`]: archive });
  const extract = (_archive, destination) => { mkdirSync(join(destination, "node_modules", "x"), { recursive: true }); writeFileSync(join(destination, "node_modules", "x", "index.js"), "// v2"); };
  const second = await stageVersion(parseChannelManifest(withModules.bytes, "stable"), { ...options, extract, platformKey: "test-x64" });
  assert.equal(readFileSync(join(second.directory, "node_modules", "x", "index.js"), "utf8"), "// v2");
  assert.equal(realpathSync(join(second.directory, "node_modules")), realpathSync(join(root, "versions", "modules", fingerprint, "node_modules")));
  // Without an archive for this platform, npm ci installs them.
  const installs = [];
  const third = channelRelease({ ...files, "package-lock.json": lockText("3.0.0") }, { commit: "decade123456" });
  Object.assign(server.files, published(third));
  const install = (folder) => { installs.push(folder); mkdirSync(join(folder, "node_modules"), { recursive: true }); };
  await stageVersion(parseChannelManifest(third.bytes, "stable"), { ...options, install });
  assert.equal(installs.length, 1);

  // A tampered file stops the update and leaves nothing half-staged.
  const tampered = channelRelease({ ...files, "src/main.js": "// tampered main" }, { commit: "bad0bad01234" });
  Object.assign(server.files, published(tampered), { [`objects/${sha(Buffer.from("// tampered main"))}`]: Buffer.from("// evil") });
  await assert.rejects(stageVersion(parseChannelManifest(tampered.bytes, "stable"), options), /did not match its signed checksum/);
  assert.equal(existsSync(versionPath(root, "bad0bad01234")), false);
  assert.equal(existsSync(join(root, "versions", ".staging-bad0bad01234")), false);
});

// #630: the dependencies archive is unpacked into the folder that already
// holds the checked release. Windows' programs stand in as `run`.
test("when tar.exe fails, the fallback unpack keeps what the folder already held", (t) => {
  const staging = mkdtempSync(join(tmpdir(), "edith-update-unpack-"));
  t.after(() => rmSync(staging, { recursive: true, force: true }));
  mkdirSync(join(staging, "src"));
  writeFileSync(join(staging, "src", "main.js"), "// Wingman");
  const windows = { env: { SystemRoot: String.raw`C:\Windows` }, platform: "win32", exists: () => true };
  const failingTar = (leaves) => (command, args) => {
    if (!command.endsWith("tar.exe")) return { status: 0 };
    writeFileSync(join(args.at(-1), leaves), "half");
    return { status: 1, stderr: "tar.exe: Can't unlink already-existing object" };
  };
  assert.equal(extractZip("modules.zip", staging, { ...windows, run: failingTar("half-unpacked") }), "Expand-Archive");
  assert.equal(readFileSync(join(staging, "src", "main.js"), "utf8"), "// Wingman");

  // A folder that was empty is still cleared of what tar.exe left.
  const empty = join(staging, "empty");
  assert.equal(extractZip("source.zip", empty, { ...windows, run: failingTar("half-unpacked") }), "Expand-Archive");
  assert.deepEqual(readdirSync(empty), []);
});

test("one failed download stops the others, and staging fails with its error once they have ended", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-parallel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const staged = channelRelease({ "src/main.js": "// new main", "src/a.js": "// a", "src/b.js": "// b", "src/c.js": "// c" }, { commit: "feedfeed1234" });
  const wrong = `objects/${sha(Buffer.from("// new main"))}`;
  const running = new Set();
  let started = 0;
  // Stands in for curl.exe: the other files are still being written when one arrives wrong.
  const downloadFile = (url, partial, { signal }) => new Promise((done, fail) => {
    started++;
    if (url.endsWith(wrong)) return setTimeout(() => { writeFileSync(partial, "// evil"); done(); }, 20);
    writeFileSync(partial, "half a file");
    running.add(url);
    signal.addEventListener("abort", () => setTimeout(() => { running.delete(url); fail(signal.reason); }, 20), { once: true });
  });
  const options = { root, baseUrl: "http://update.invalid/", downloadFile, record: () => {} };
  await assert.rejects(stageVersion(parseChannelManifest(staged.bytes, "stable"), options), /\(src\/main\.js\) did not match its signed checksum/);
  assert.equal(started, 4);
  assert.equal(running.size, 0, "no download is still writing when staging has failed");
  assert.equal(existsSync(join(root, "versions", ".staging-feedfeed1234")), false);

  // Cancelling from outside stops every download the same way.
  const cancel = new AbortController();
  const hanging = (url, partial, { signal }) => new Promise((_done, fail) => {
    running.add(url);
    signal.addEventListener("abort", () => { running.delete(url); fail(signal.reason); }, { once: true });
    if (running.size === 4) cancel.abort(new Error("closed"));
  });
  await assert.rejects(stageVersion(parseChannelManifest(staged.bytes, "stable"), { ...options, downloadFile: hanging, signal: cancel.signal }), /closed/);
  assert.equal(running.size, 0);
});

test("cancellation during runtime preparation cannot publish or restamp a release", async t => {
  const root = mkdtempSync(join(tmpdir(), "wingman-stage-abort-"));
  t.after(() => removeTree(root));
  installedCopy(root);
  const staged = channelRelease({ "src/main.js": "// new", "src/desktop/electron-runtime.json": "{}" });
  const manifest = parseChannelManifest(staged.bytes, "stable");
  const server = await releaseServer(t, published(staged));
  const controller = new AbortController();
  const options = { root, baseUrl: server.baseUrl, record: () => {} };
  const folder = versionPath(root, manifest.commit);
  await assert.rejects(stageVersion(manifest, { ...options, signal: controller.signal,
    prepareRuntime: async () => { controller.abort(new Error("closed during preparation")); } }), /closed during preparation/);
  assert.equal(existsSync(folder), false);
  assert.equal(existsSync(join(root, "versions", `.staging-${manifest.commit}`)), false);
  await stageVersion(manifest, options);
  const original = readFileSync(join(folder, "release.json"), "utf8");
  await assert.rejects(stageVersion({ ...manifest, channel: "beta" }, { ...options, signal: controller.signal }), /closed during preparation/);
  assert.equal(readFileSync(join(folder, "release.json"), "utf8"), original);
});

test("channels keep their own release, the launcher picks the active one, and unused releases are pruned", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-versions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const fakeVersion = (commit) => {
    const directory = versionPath(root, commit);
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "main.js"), "");
    writeFileSync(join(directory, ".complete"), "");
    return directory;
  };
  assert.equal(activeVersionEntry(root), null, "no update yet: the install folder runs itself");
  const stableDir = fakeVersion("aaaaaaaaaaaa");
  const betaDir = fakeVersion("bbbbbbbbbbbb");
  const resultPath = join(root, "last.json");
  activateVersion(root, "stable", { commit: "aaaaaaaaaaaa", channel: "stable", version: "5.2.0" }, { resultPath });
  assert.equal(activeVersionEntry(root), join(stableDir, "src", "main.js"));
  selectChannel(root, "beta");
  assert.equal(channelCommit(readActive(root)), "aaaaaaaaaaaa", "beta without its own release runs stable's");
  activateVersion(root, "beta", { commit: "bbbbbbbbbbbb", channel: "beta", version: "5.3.0-beta.1" }, { resultPath });
  assert.equal(activeVersionEntry(root), join(betaDir, "src", "main.js"));
  selectChannel(root, "stable");
  assert.equal(activeVersionEntry(root), join(stableDir, "src", "main.js"), "back to stable without downloading");
  assert.equal(installRoot(stableDir), resolve(root));
  assert.equal(installRoot(root), resolve(root));

  // A release a live process runs is kept; one nothing uses is removed,
  // without following its link into shared dependencies.
  const oldDir = fakeVersion("cccccccccccc");
  const usedDir = fakeVersion("dddddddddddd");
  const linked = join(root, "versions", "modules", "f".repeat(64), "node_modules");
  mkdirSync(linked, { recursive: true });
  writeFileSync(join(linked, "keep.js"), "");
  symlinkSync(linked, join(usedDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  mkdirSync(join(root, "versions", "running"), { recursive: true });
  writeFileSync(join(root, "versions", "running", "424242.json"), JSON.stringify({ pid: 424242, commit: "dddddddddddd" }));
  writeFileSync(join(root, "versions", "running", "434343.json"), JSON.stringify({ pid: 434343, commit: "cccccccccccc" }));
  const isAlive = (pid) => pid === 424242;
  assert.deepEqual([...runningCommits(root, { isAlive })], ["dddddddddddd"]);
  const remaining = pruneVersions(root, { isAlive });
  assert.equal(existsSync(oldDir), false);
  assert.ok(existsSync(usedDir) && existsSync(stableDir) && existsSync(betaDir));
  assert.equal(remaining.length, 3);
  assert.ok(existsSync(join(linked, "keep.js")), "a set a kept release links to stays");
  removeTree(usedDir);
  assert.ok(existsSync(join(linked, "keep.js")), "removing a release never follows its node_modules link");
  pruneVersions(root, { isAlive: () => false });
  assert.equal(existsSync(join(root, "versions", "modules", "f".repeat(64))), false, "an unused set is removed");

  assert.equal(typeof lockStaging(root), "function");
  writeFileSync(join(root, "versions", ".staging.lock"), "999999");
  assert.equal(lockStaging(root, { isAlive: () => true }), null, "another live process is staging");
  assert.equal(typeof lockStaging(root, { isAlive: () => false }), "function", "a stale lock is taken over");
  const lockFile = join(root, "versions", ".staging.lock");
  writeFileSync(lockFile, "");
  assert.equal(lockStaging(root, { isAlive: () => false }), null, "a lock whose holder is still writing its pid is held");
  assert.equal(readFileSync(lockFile, "utf8"), "", "and is left in place");
  const longAgo = new Date(Date.now() - 120_000);
  utimesSync(lockFile, longAgo, longAgo);
  assert.equal(typeof lockStaging(root, { isAlive: () => false }), "function", "an empty lock left by a crash is taken over");
  registerRunningVersion(root, "not a commit");
  assert.equal(existsSync(join(root, "versions", "running", `${process.pid}.json`)), false);
});

// Owner decision on #965: a copy with no running records it can rely on
// (a running pointer naming no folder: under Program Files outside
// Program Files\Wingman, or the shared folder could not be made; or naming a
// folder that is no longer the recorded one) removes no release in that run.
test("without running records to rely on, pruning removes no release", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wingman unknown running "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = (commit) => {
    const directory = versionPath(root, commit);
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "main.js"), "");
    writeFileSync(join(directory, ".complete"), "");
    return directory;
  };
  const old = release("aaaaaaaaaaaa"), older = release("cccccccccccc"), current = release("bbbbbbbbbbbb");
  writeActive(root, { channel: "stable", stable: "bbbbbbbbbbbb", beta: null });
  mkdirSync(join(root, "versions", ".staging-1"), { recursive: true });
  const pointer = join(root, "versions", "running");
  const elsewhere = mkdtempSync(join(tmpdir(), "wingman records "));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  for (const [what, text] of [["a pointer naming no folder", runningPointerText(null)],
    ["a pointer naming a folder that is no longer the recorded one", runningPointerText({ folder: elsewhere, id: "0:1" })],
    ["a pointer in a format this release does not know", JSON.stringify({ format: 99, folder: elsewhere, id: "0:1" })]]) {
    writeFileSync(pointer, text);
    assert.equal(runningRecordsKnown(root), false, what);
    const remaining = pruneVersions(root, { isAlive: () => false });
    assert.ok(existsSync(old) && existsSync(older) && existsSync(current), `${what}: every release is kept`);
    assert.equal(remaining.length, 3, what);
  }
  assert.equal(existsSync(join(root, "versions", ".staging-1")), false, "a half-staged folder is no release: it still goes");
  // With records to rely on (#924's folder of records), the same prune removes them.
  rmSync(pointer);
  mkdirSync(pointer);
  assert.equal(runningRecordsKnown(root), true);
  pruneVersions(root, { isAlive: () => false });
  assert.equal(existsSync(old) || existsSync(older), false, "unused releases go once the records can be relied on");
  assert.ok(existsSync(current));
});

test("a desktop process started detached keeps its release installed until it exits (#381)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith detached "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = (commit) => {
    const directory = versionPath(root, commit);
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "main.js"), "");
    writeFileSync(join(directory, ".complete"), "");
    return directory;
  };
  const oldRelease = release("aaaaaaaaaaaa");
  const newRelease = release("bbbbbbbbbbbb");
  assert.equal(releaseCommitOf(oldRelease), "aaaaaaaaaaaa");
  assert.equal(releaseCommitOf(`${oldRelease}/`), "aaaaaaaaaaaa");
  assert.equal(releaseCommitOf(root), null, "the install folder's own copy is no release");
  assert.equal(releaseCommitOf(join(root, "elsewhere", "aaaaaaaaaaaa")), null);

  // Restart to update: the old release's desktop process goes on in the
  // background; its launcher, which registered the release, has exited.
  const desktopPid = 515151;
  registerThisRelease(oldRelease, desktopPid);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "versions", "running", `${desktopPid}.json`), "utf8")), { pid: desktopPid, commit: "aaaaaaaaaaaa", home: homeTag() });
  writeActive(root, { channel: "stable", stable: "bbbbbbbbbbbb", beta: null });
  pruneVersions(root, { isAlive: (pid) => pid === desktopPid });
  assert.ok(existsSync(oldRelease), "the release a live desktop process runs is not removed");
  assert.ok(existsSync(newRelease));
  // Once it has exited, the next prune removes it.
  pruneVersions(root, { isAlive: () => false });
  assert.equal(existsSync(oldRelease), false);
  assert.equal(existsSync(join(root, "versions", "running", `${desktopPid}.json`)), false, "its record goes too");
  // A copy that is not a release registers nothing.
  registerThisRelease(root, desktopPid);
  assert.equal(existsSync(join(root, "versions", "running", `${desktopPid}.json`)), false);
});

// #924: every user may add records to versions/running under Program Files,
// and an update run as an administrator reads and removes them. A junction
// there (or a record that is not one) must never have it read, write or
// remove anything elsewhere. Junctions need no administrator.
test("running records are read, written and removed only in the folder itself, and only records", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wingman running records "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const link = process.platform === "win32" ? "junction" : "dir";
  const victim = join(root, "admin-only");
  mkdirSync(victim);
  const victimFiles = { "active.json": "{}", "settings.json": JSON.stringify({ pid: "x" }), "424242.json": JSON.stringify({ pid: 424242, commit: "dddddddddddd" }) };
  for (const [name, text] of Object.entries(victimFiles)) writeFileSync(join(victim, name), text);
  const victimUnchanged = (why) => assert.deepEqual(Object.fromEntries(readdirSync(victim).map((name) => [name, readFileSync(join(victim, name), "utf8")])), victimFiles, why);
  const running = join(root, "versions", "running");
  mkdirSync(join(root, "versions"));

  // The folder itself is a junction: nothing is read, removed or written through it.
  symlinkSync(victim, running, link);
  assert.deepEqual([...runningCommits(root, { isAlive: () => false })], []);
  assert.deepEqual([...runningCommits(root, { isAlive: () => true })], [], "a record seen through the link is not one");
  registerRunningVersion(root, "abcdef123456", 515151);
  victimUnchanged("nothing removed or written through the junction");

  // A plain folder: only <pid>.json files holding that pid are records.
  unlinkSync(running);
  mkdirSync(running);
  const write = (name, value) => writeFileSync(join(running, name), typeof value === "string" ? value : JSON.stringify(value));
  write("424242.json", { pid: 424242, commit: "dddddddddddd" });
  write("434343.json", { pid: 434343, commit: "cccccccccccc" });
  write("555.json", { pid: 556, commit: "eeeeeeeeeeee" });
  write("notes.json", { commit: "ffffffffffff" });
  write(".keep-1", "keeps the folder");
  symlinkSync(victim, join(running, "777.json"), link);
  assert.deepEqual([...runningCommits(root, { isAlive: (pid) => pid === 424242 || pid === 556 })], ["dddddddddddd"]);
  assert.deepEqual(readdirSync(running).sort(), [".keep-1", "424242.json", "555.json", "777.json", "notes.json"],
    "the exited process's record is removed; what is not a record is left alone");
  victimUnchanged("a link named like a record is never followed or emptied");

  // A record is created new: never written through a link under this pid,
  // and a record left by an earlier process with this pid is replaced.
  registerRunningVersion(root, "abcdef123456", 777);
  victimUnchanged("nothing is written through a link under the record's name");
  write("888.json", { pid: 888, commit: "000000000000" });
  registerRunningVersion(root, "abcdef123456", 888);
  assert.deepEqual(JSON.parse(readFileSync(join(running, "888.json"), "utf8")), { pid: 888, commit: "abcdef123456", home: homeTag() });
});

test("the launcher starts the active release, and the install folder's copy when it cannot load", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith launcher "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src", "update"), { recursive: true });
  cpSync(new URL("../src/main.js", import.meta.url), join(root, "src", "main.js"));
  cpSync(new URL("../src/entry-point.js", import.meta.url), join(root, "src", "entry-point.js"));
  cpSync(new URL("../src/update/versions.js", import.meta.url), join(root, "src", "update", "versions.js"));
  cpSync(new URL("../src/update/boot-guard.js", import.meta.url), join(root, "src", "update", "boot-guard.js"));
  cpSync(new URL("../src/data-dir.js", import.meta.url), join(root, "src", "data-dir.js"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(root, "src", "cli.js"), "export function runCli(argv) { console.log(`install folder ${argv[2]}`); }\n");
  const run = () => spawnSync(process.execPath, [join(root, "src", "main.js"), "desktop"], { encoding: "utf8" });
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "5.2.0", commit: "abcdef123456", releasedAt: "2026-11-25T00:00:00Z" }));
  assert.equal(run().stdout.trim(), "install folder desktop");
  const releaseDir = join(root, "versions", "abcdef123456");
  mkdirSync(join(releaseDir, "src"), { recursive: true });
  writeFileSync(join(releaseDir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(releaseDir, "src", "main.js"), "export function run(argv) { console.log(`release ${argv[2]}`); }\n");
  writeFileSync(join(releaseDir, ".complete"), "");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: "abcdef123456", beta: null }));
  assert.equal(run().stdout.trim(), "release desktop");
  writeFileSync(join(releaseDir, "src", "main.js"), "export function run( {\n");
  const broken = run();
  assert.equal(broken.stdout.trim(), "install folder desktop");
  assert.match(broken.stderr, /could not load/);
  // With a release before it on disk, that one runs instead of the install folder's copy.
  const previousDir = join(root, "versions", "0123456789ab");
  mkdirSync(join(previousDir, "src"), { recursive: true });
  writeFileSync(join(previousDir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(previousDir, "release.json"), JSON.stringify({ version: "5.1.0", commit: "0123456789ab", releasedAt: "2026-11-20T00:00:00Z" }));
  writeFileSync(join(previousDir, "src", "main.js"), "export function run(argv) { console.log(`previous ${argv.slice(2).join(' ')}`); }\n");
  writeFileSync(join(previousDir, ".complete"), "");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: "abcdef123456", beta: null, previous: { stable: "0123456789ab" } }));
  const fellBack = run();
  assert.equal(fellBack.stdout.trim(), "previous desktop");
  assert.match(fellBack.stderr, /could not load .*; starting Wingman 5\.1\.0\./);
  const update = spawnSync(process.execPath, [join(root, "src", "main.js"), "update", "--channel", "stable", "--future-flag", "1"], { encoding: "utf8" });
  assert.equal(update.stdout.trim(), "previous update --channel stable", "an older release gets only the update options it knows");
});

test("a failed release selection leaves the previous destination alone and no partial file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wingman-release-selection-"));
  t.after(() => removeTree(root));
  const versions = join(root, "versions");
  mkdirSync(join(versions, "active.json"), { recursive: true });
  assert.throws(() => writeActive(root, { channel: "beta" }));
  assert.deepEqual(readdirSync(versions), ["active.json"]);
});

test("the Updates controller checks, downloads in the background, switches channels and restarts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-controller-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const releases = { stable: { commit: "aaaaaaaaaaaa", channel: "stable", version: "5.2.0", releasedAt: "2026-11-25T00:00:00Z", notes: "n", files: [] },
    beta: { commit: "bbbbbbbbbbbb", channel: "beta", version: "5.3.0-beta.1", releasedAt: "2026-11-26T00:00:00Z", notes: "b", files: [] } };
  const staged = [], phases = [];
  let restarts = 0;
  const controller = createUpdateController({
    packageRoot: root, root, env: { EDITH_NODE: process.execPath },
    restart: () => { restarts++; },
    onChange: (view) => phases.push(view.phase),
    check: async (_root, channel) => ({ latest: releases[channel], installed: currentRelease(root), available: true }),
    stage: async (manifest, { onProgress }) => {
      staged.push(manifest.commit);
      onProgress({ phase: "downloading", received: 1, total: 2 });
      const directory = versionPath(root, manifest.commit);
      mkdirSync(join(directory, "src"), { recursive: true });
      writeFileSync(join(directory, "src", "main.js"), "");
      writeFileSync(join(directory, "release.json"), JSON.stringify({ version: manifest.version, commit: manifest.commit, releasedAt: manifest.releasedAt }));
      writeFileSync(join(directory, ".complete"), "");
      return { directory };
    },
  });
  const settle = () => new Promise((done) => setTimeout(done, 30));
  assert.equal(controller.view().ready, null);
  assert.throws(() => controller.restart(), /No update is ready/);
  await controller.checkNow();
  await settle();
  const ready = controller.view();
  assert.equal(ready.ready.commit, "aaaaaaaaaaaa", "a newer release downloads by itself and is ready");
  // Since when it waits (the update line grows more insistent with it, #736).
  assert.ok(Math.abs(Date.parse(ready.ready.since) - Date.now()) < 60_000, ready.ready.since);
  const waiting = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  utimesSync(join(versionPath(root, ready.ready.commit), ".complete"), waiting, waiting);
  utimesSync(join(root, "versions", "active.json"), waiting, waiting);
  const since = controller.view().ready.since;
  assert.ok(Math.abs(Date.parse(since) - waiting.getTime()) < 1000);
  selectChannel(root, "stable"); // the scheduled updater found the same release
  assert.equal(controller.view().ready.since, since, "an up-to-date check keeps the reminder's age");
  assert.equal(ready.phase, "idle");
  assert.ok(phases.includes("downloading"));
  assert.equal(JSON.stringify(ready).includes("sha256"), false, "the view carries no transfer details");
  await controller.setChannel("beta");
  await settle();
  assert.equal(controller.view().ready.commit, "bbbbbbbbbbbb");
  assert.notEqual(controller.view().ready.since, since, "choosing a different release starts the reminder afresh");
  assert.equal(controller.view().channel, "beta");
  await controller.setChannel("stable");
  await settle();
  assert.equal(controller.view().ready.commit, "aaaaaaaaaaaa");
  assert.deepEqual(staged, ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "aaaaaaaaaaaa"]);
  assert.ok(existsSync(versionPath(root, "bbbbbbbbbbbb")), "beta stays on disk after switching back");
  controller.restart();
  assert.equal(restarts, 1);
  await assert.rejects(controller.setChannel("nightly"), /stable or beta/);

  // A git checkout neither checks on its own nor switches channels.
  const checkout = mkdtempSync(join(tmpdir(), "edith-update-checkout-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  installedCopy(checkout);
  rmSync(join(checkout, "release.json"));
  mkdirSync(join(checkout, ".git"));
  const dev = createUpdateController({ packageRoot: checkout, root: checkout, env: { EDITH_NODE: process.execPath }, firstCheckMs: 1, check: async () => { throw new Error("checked"); } });
  dev.start();
  await settle();
  assert.equal(dev.view().phase, "idle");
  assert.match(dev.view().blocker, /git checkout/);
  await assert.rejects(dev.setChannel("beta"), /git checkout/);
  dev.dispose();
});

// A controller whose check finds `latest` newer; stage and the rest come from `overrides`.
const noUpdateTask = {
  query: () => ({ exists: false, enabled: null, definition: null }),
  start: () => { throw new Error("the update task was not expected to start"); },
  status: () => null, inbox: () => null, putBlob: async () => { throw new Error("no inbox"); }, putEnvelope: () => { throw new Error("no inbox"); }, removeOwn: () => {},
};

function controllerFor(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "edith-update-controller-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const latest = { commit: "aaaaaaaaaaaa", channel: "stable", version: "5.2.0", releasedAt: "2026-11-25T00:00:00Z", notes: "n", files: [] };
  const staged = [];
  const controller = createUpdateController({ packageRoot: root, root, env: { EDITH_NODE: process.execPath },
    check: async () => ({ latest, installed: currentRelease(root), available: true }),
    stage: async (manifest, { signal }) => { staged.push({ commit: manifest.commit, signal }); throw new Error("the download was not expected to start"); },
    // No update task (src/update/system-task.js): a test never asks Windows for the real one.
    updateTask: noUpdateTask,
    ...overrides });
  return { root, latest, staged, controller, settle: () => new Promise((done) => setTimeout(done, 30)) };
}

test("an update that cannot take the staging lock says why instead of failing silently", async (t) => {
  const { root, staged, controller, settle } = controllerFor(t);
  // The install folder cannot hold versions/ (for example it is not writable).
  writeFileSync(join(root, "versions"), "not a folder");
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  await controller.checkNow();
  await settle();
  const view = controller.view();
  assert.equal(view.phase, "error");
  assert.match(view.error, /^The update could not be downloaded: .*versions/);
  assert.equal(view.progress, null);
  assert.deepEqual(staged, [], "nothing was downloaded");
  assert.deepEqual(rejections, []);
  controller.dispose();
});

test("an update check still running when the window closes starts no download", async (t) => {
  let answer;
  const phases = [];
  const { root, latest, staged, controller, settle } = controllerFor(t, { onChange: (view) => phases.push(view.phase),
    check: (folder) => new Promise((done) => { answer = () => done({ latest, installed: currentRelease(folder), available: true }); }) });
  const checking = controller.checkNow();
  controller.dispose();
  answer();
  await checking;
  await settle();
  assert.deepEqual(staged, [], "the closed window's check downloads nothing");
  assert.deepEqual(phases, ["checking"], "and reports nothing more");
  assert.equal(existsSync(join(root, "versions", ".staging.lock")), false);
  assert.equal(readActive(root).stable, null);
});

test("starting automatic update checks twice keeps one schedule and closing clears it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let checks = 0;
  const { controller } = controllerFor(t, { firstCheckMs: 10, intervalMs: 100, check: async () => {
    checks++;
    return { available: false, latest: null };
  } });
  controller.start();
  t.mock.timers.tick(5);
  controller.start();
  t.mock.timers.tick(5);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
  t.mock.timers.tick(5);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 1);
  t.mock.timers.tick(85);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks, 2);
  controller.dispose();
  t.mock.timers.tick(200);
  assert.equal(checks, 2);
});

test("closing during the update check aborts it and suppresses its late error", async t => {
  const pending = Promise.withResolvers();
  const phases = [];
  let signal;
  const { controller } = controllerFor(t, { onChange: view => phases.push(view.phase),
    check: (_root, _channel, options) => { signal = options.signal; return pending.promise; } });
  const checking = controller.checkNow();
  controller.dispose();
  pending.reject(new Error("the window closed"));
  await checking;
  assert.equal(signal?.aborted, true);
  assert.deepEqual(phases, ["checking"]);
});

test("a late stage completion after the window closes cannot switch releases or publish progress", async t => {
  const pending = Promise.withResolvers();
  const phases = [];
  let signal;
  const { root, controller } = controllerFor(t, { onChange: view => phases.push(view.phase),
    stage: (_manifest, options) => { signal = options.signal; return pending.promise; } });
  await controller.checkNow();
  assert.equal(phases.at(-1), "downloading");
  const beforeClose = [...phases];
  controller.dispose();
  assert.ok(signal.aborted);
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readActive(root).stable, null);
  await controller.setChannel("beta");
  assert.equal(readActive(root).channel, "stable");
  assert.deepEqual(phases, beforeClose);
  assert.equal(existsSync(join(root, "versions", ".staging.lock")), false);
});

test("a version bump alone does not count as changed dependencies", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = (version, dependency = "1.0.0") => JSON.stringify({ name: "EDITH", version, lockfileVersion: 3,
    packages: { "": { name: "EDITH", version }, "node_modules/x": { version: dependency } } });
  const write = (name, text) => { writeFileSync(join(root, name), text); return join(root, name); };
  assert.equal(lockFingerprint(write("a.json", lock("4.2.1"))), lockFingerprint(write("b.json", lock("4.3.0"))));
  assert.notEqual(lockFingerprint(write("c.json", lock("4.2.1"))), lockFingerprint(write("d.json", lock("4.2.1", "2.0.0"))));
  assert.equal(lockFingerprint(join(root, "missing.json")), null);
});


// #538: per-chunk progress is throttled and does not rebuild the whole view.
test("download progress reaches the window a few times a second, as the last view with new progress", async (t) => {
  let clock = 1_000;
  const views = [];
  let finish;
  const { controller, settle } = controllerFor(t, {
    now: () => clock, progressIntervalMs: 250,
    onChange: (view) => views.push(view),
    stage: (manifest, { onProgress }) => new Promise((resolve, reject) => {
      for (let received = 1; received <= 100; received++) onProgress({ phase: "downloading", received, total: 100 });
      finish = { resolve, reject, onProgress };
    }),
  });
  await controller.checkNow();
  await settle();
  const downloading = views.filter((view) => view.phase === "downloading");
  // The start of the download, then the first tick at once; the other 99 wait for the interval.
  assert.equal(downloading.length, 2, JSON.stringify(downloading.map((view) => view.progress)));
  assert.deepEqual(downloading[1].progress, { phase: "downloading", received: 1, total: 100 });
  assert.equal(downloading[1].channel, "stable", "a progress view still has every field the renderer reads");
  assert.equal(downloading[1].current.version, downloading[0].current.version);
  clock += 250;
  await new Promise((done) => setTimeout(done, 300));
  const latest = views.at(-1);
  assert.equal(views.filter((view) => view.phase === "downloading").length, 3);
  assert.deepEqual(latest.progress, { phase: "downloading", received: 100, total: 100 }, "the last tick is sent when its turn comes");
  // A new step is sent at once.
  finish.onProgress({ phase: "unpacking" });
  assert.deepEqual(views.at(-1).progress, { phase: "unpacking" });
  finish.onProgress({ phase: "downloading runtime", received: 5, total: 10 });
  assert.deepEqual(views.at(-1).progress, { phase: "downloading runtime", received: 5, total: 10 });
  const count = views.length;
  finish.onProgress({ phase: "downloading runtime", received: 6, total: 10 });
  finish.reject(new Error("stopped"));
  await settle();
  assert.equal(views.at(-1).phase, "error");
  assert.equal(views.length, count + 1, "a tick waiting for its turn is dropped when the step ends");
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(views.length, count + 1);
  controller.dispose();
});

// Installed under Program Files (or on the runtime there, for an update that
// brings a new one): nothing downloads by itself; "Install update" runs
// `src/main.js update` as an administrator.
test("an update that needs an administrator waits for Install update and runs update elevated", async (t) => {
  const elevations = [];
  let answer = { approved: true, exitCode: 0, output: "", errors: "" };
  const { root, latest, staged, controller, settle } = controllerFor(t, {
    platform: "win32", canChange: () => false, machineRuntime: "C:\\Program Files\\Wingman\\electron",
    env: { EDITH_NODE: "C:\\Program Files\\Wingman\\electron\\win32-x64-v1\\electron.exe", EDITH_UPDATE_URL: "https://example.test/content/" },
    elevate: async (options) => { elevations.push(options); return answer; } });
  await controller.checkNow();
  await settle();
  assert.equal(controller.view().needsAdmin, "install-folder");
  assert.deepEqual(staged, [], "nothing downloads by itself");
  assert.deepEqual(elevations, [], "and nothing asks for an administrator by itself");
  await controller.install();
  assert.equal(elevations.length, 1);
  assert.deepEqual(elevations[0].args, [join(root, "src", "main.js"), "update", "--channel", "stable", "--runtime-dir", "C:\\Program Files\\Wingman\\electron"]);
  // Under both names: the elevated launcher may start a release before 27.1.
  assert.deepEqual(elevations[0].env, { ELECTRON_RUN_AS_NODE: "1", WINGMAN_UPDATE_URL: "https://example.test/content/", EDITH_UPDATE_URL: "https://example.test/content/" });
  assert.equal(controller.view().phase, "idle");
  assert.equal(controller.view().available, false);
  assert.throws(() => controller.install(), /No update is waiting/);

  // Refused, or failed: said in a sentence.
  await controller.checkNow(); await settle();
  answer = { approved: false, exitCode: null, output: "", errors: "" };
  await controller.install();
  assert.match(controller.view().error, /No administrator approved it/);
  await controller.checkNow(); await settle();
  answer = { approved: true, exitCode: 1, output: "", errors: "Wingman: The release on the update server is not signed\n" };
  await controller.install();
  assert.equal(controller.view().error, "It did not install: The release on the update server is not signed");

  // Switching channel there is done as an administrator too.
  await controller.setChannel("beta");
  assert.deepEqual(elevations.at(-1).args.slice(1, 4), ["update", "--channel", "beta"]);
  assert.equal(readActive(root).channel, "stable", "active.json is left to the elevated update");
  controller.dispose();
  void latest;
});

// Only code in folders the user cannot change runs elevated: a runtime
// outside Program Files is refused, not run as an administrator.
test("Install update runs elevated only on the runtime under Program Files", async (t) => {
  const elevations = [];
  const { controller, settle } = controllerFor(t, { platform: "win32", canChange: () => false, machineRuntime: "C:\\Program Files\\Wingman\\electron",
    env: { EDITH_NODE: "C:\\Users\\me\\AppData\\Local\\edith-electron\\v1\\electron.exe" },
    elevate: async (options) => { elevations.push(options); return { approved: true, exitCode: 0 }; } });
  await controller.checkNow(); await settle();
  await controller.install();
  assert.deepEqual(elevations, []);
  assert.match(controller.view().error, /not under Program Files/);
  controller.dispose();
});

// The elevated update writes progress lines into its output folder
// (src/update/elevate.js, src/update/progress-lines.js); the view shows the
// step and percent while it runs (#728).
test("progress written to the elevated output folder reaches the view", async (t) => {
  let finish;
  const outputs = [];
  const { controller, settle } = controllerFor(t, {
    platform: "win32", canChange: () => false, machineRuntime: "C:\\Program Files\\Wingman\\electron", progressIntervalMs: 0,
    env: { EDITH_NODE: "C:\\Program Files\\Wingman\\electron\\win32-x64-v1\\electron.exe" },
    elevate: (options) => { outputs.push(options.onOutput); return new Promise((done) => { finish = done; }); } });
  const views = [];
  await controller.checkNow(); await settle();
  const installing = controller.install();
  await settle();
  assert.equal(controller.view().phase, "installing");
  assert.deepEqual(controller.view().progress, { phase: "installing" }, "no step until the update writes one");
  const onOutput = outputs[0];
  assert.equal(typeof onOutput, "function");
  onOutput("Progress: Downloading\n");
  views.push(controller.view().progress);
  onOutput("Progress: Downloading\nProgress 12%: Downloading\nProgress 40%: Desktop runtime\nProgress 4");
  await settle();
  views.push(controller.view().progress);
  onOutput("Updated Wingman 6.1.0 to 6.2.0  stable channel\n");
  views.push(controller.view().progress);
  assert.deepEqual(views, [{ phase: "installing", step: "Downloading", percent: null },
    { phase: "installing", step: "Desktop runtime", percent: 40 },
    { phase: "installing", step: "Desktop runtime", percent: 40 }], "a line still being written, or a line that is not progress, changes nothing");
  finish({ approved: true, exitCode: 0, output: "", errors: "" });
  await installing;
  assert.equal(controller.view().phase, "idle");
  assert.equal(controller.view().progress, null);
  controller.dispose();
});

// An administrator runs what the release server sends (its signatures are
// checked either way): a server set in EDITH_UPDATE_URL must be https://.
test("an http:// EDITH_UPDATE_URL is refused for the elevated update", async (t) => {
  const elevations = [];
  const { controller, settle } = controllerFor(t, { platform: "win32", canChange: () => false, machineRuntime: "C:\\Program Files\\Wingman\\electron",
    env: { EDITH_NODE: "C:\\Program Files\\Wingman\\electron\\win32-x64-v1\\electron.exe", EDITH_UPDATE_URL: "http://example.test/content/" },
    elevate: async (options) => { elevations.push(options); return { approved: true, exitCode: 0 }; } });
  await controller.checkNow(); await settle();
  await controller.install();
  assert.deepEqual(elevations, [], "nothing runs as an administrator");
  assert.equal(controller.view().phase, "error");
  assert.match(controller.view().error, /EDITH_UPDATE_URL is not an https:\/\/ address/);
  controller.dispose();
});

// The Wingman Update task (#729, #739) as the desktop drives it: a stand-in
// for Task Scheduler and the inbox. start() makes the next status reads say
// what runs(started) returns for each read.
function taskStandIn({ query = { exists: true, enabled: true }, runs = null, startError = null } = {}) {
  const calls = { start: 0, envelopes: [], blobs: [], removed: [] };
  let reads = [];
  const task = {
    query: () => query,
    start: () => {
      calls.start++;
      if (startError) return { started: false, error: startError };
      reads = (runs ?? (({ startedAt }) => [{ state: "running", startedAt, step: "Downloading the release", percent: 40 },
        { state: "done", result: "updated", startedAt, version: "5.2.0" }]))({ startedAt: new Date().toISOString(), attempt: calls.start });
      return { started: true, error: null };
    },
    status: () => (reads.length > 1 ? reads.shift() : reads[0] ?? null),
    inbox: () => "C:\\ProgramData\\Wingman\\inbox",
    putEnvelope: (inbox, channel, bytes) => { calls.envelopes.push({ inbox, channel, bytes: bytes.toString() }); return `envelope-${channel}-1.json`; },
    putBlob: async (inbox, file, options) => { calls.blobs.push({ inbox, file, baseUrl: options.baseUrl }); options.onProgress({ phase: "downloading", received: 1, total: 2 }); return `blob-${file.sha256}-1`; },
    removeOwn: (inbox, names = null) => calls.removed.push(names),
  };
  return { task, calls, set query(value) { query = value; } };
}

// Until a check and the task's run it starts have ended (timers are coarse on Windows).
async function taskSettled(controller) {
  await new Promise((done) => setTimeout(done, 30));
  for (let waited = 0; ["checking", "updating", "installing"].includes(controller.view().phase) && waited < 5000; waited += 10) {
    await new Promise((done) => setTimeout(done, 10));
  }
}

const ADMIN = { platform: "win32", canChange: () => false, machineRuntime: "C:\\Program Files\\Wingman\\electron",
  env: { EDITH_NODE: "C:\\Program Files\\Wingman\\electron\\win32-x64-v1\\electron.exe" } };
const FINGERPRINT = "f".repeat(64);
const withArchives = (latest) => ({ ...latest, source: { url: "https://github.com/x/source.zip", size: 10, sha256: "a".repeat(64) },
  modules: { fingerprint: FINGERPRINT, builds: { "win32-x64": { url: "https://github.com/x/deps.zip", size: 20, sha256: "b".repeat(64) } } } });

test("where the update task is on, a newer release goes into its inbox and the task installs it, with no administrator prompt", async (t) => {
  const elevations = [], views = [];
  const stand = taskStandIn();
  const { root, latest, staged, controller, settle } = controllerFor(t, { ...ADMIN, updateTask: stand.task, taskPollMs: 1, platformKey: "win32-x64",
    progressIntervalMs: 0, onChange: (view) => views.push(view),
    downloads: { download: async () => Buffer.from("signed envelope") },
    // The check reads the channel's release envelope through downloads.download.
    check: async (folder, channel, { download }) => {
      await download("https://agent.ascii.computer/releases/stable.json", {});
      return { latest: withArchives(latest), installed: currentRelease(folder), available: true };
    },
    elevate: async (options) => { elevations.push(options); return { approved: true, exitCode: 0 }; } });
  await controller.checkNow();
  await taskSettled(controller);
  assert.deepEqual([elevations, staged], [[], []], "no prompt, and nothing staged by this process");
  assert.equal(stand.calls.start, 1);
  assert.deepEqual(stand.calls.envelopes, [{ inbox: "C:\\ProgramData\\Wingman\\inbox", channel: "stable", bytes: "signed envelope" }]);
  assert.deepEqual(stand.calls.blobs.map((blob) => blob.file.url), ["https://github.com/x/source.zip", "https://github.com/x/deps.zip"]);
  assert.deepEqual(stand.calls.removed, [null, ["envelope-stable-1.json", `blob-${"a".repeat(64)}-1`, `blob-${"b".repeat(64)}-1`]],
    "its own earlier files first, then what it placed once the task has run");
  assert.ok(views.some((view) => view.phase === "updating" && view.progress?.phase === "downloading"), "the downloads into the inbox show");
  assert.ok(views.some((view) => view.phase === "updating" && view.progress?.step === "Downloading the release" && view.progress.percent === 40), "then the task's progress");
  const view = controller.view();
  assert.deepEqual([view.phase, view.available, view.needsAdmin, view.automatic, view.error], ["idle", false, null, "on", ""]);
  // What the install folder already has is not downloaded again.
  mkdirSync(join(root, "versions", "modules", FINGERPRINT), { recursive: true });
  writeFileSync(join(root, "versions", "modules", FINGERPRINT, ".complete"), "");
  stand.calls.blobs.length = 0;
  await controller.checkNow();
  await taskSettled(controller);
  assert.deepEqual(stand.calls.blobs.map((blob) => blob.file.url), ["https://github.com/x/source.zip"]);
  controller.dispose();
});

test("closing while filling the update inbox never starts the task and cleans up just this attempt's files", async t => {
  for (const lateSuccess of [false, true]) {
    const stand = taskStandIn();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const views = [];
    stand.task.putBlob = async (_inbox, file) => {
      if (file.url.endsWith("/source.zip")) return "source";
      started.resolve();
      return pending.promise;
    };
    const { controller, latest } = controllerFor(t, { ...ADMIN, updateTask: stand.task, platformKey: "win32-x64",
      onChange: view => views.push(view.phase),
      check: async () => ({ latest: withArchives(latest), available: true }) });
    await controller.checkNow();
    await started.promise;
    const beforeClose = [...views];
    controller.dispose();
    if (lateSuccess) pending.resolve("modules");
    else pending.reject(new Error("closed"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stand.calls.start, 0);
    assert.deepEqual(stand.calls.removed, [null, lateSuccess ? ["source", "modules"] : ["source"]]);
    assert.deepEqual(views, beforeClose);
  }
});

test("when Windows does not start the task, or its run fails, Install update is offered", async (t) => {
  const stand = taskStandIn({ startError: "ERROR: Access is denied." });
  const { controller, settle } = controllerFor(t, { ...ADMIN, updateTask: stand.task, taskPollMs: 1 });
  await controller.checkNow();
  await taskSettled(controller);
  let view = controller.view();
  assert.deepEqual([view.phase, view.available, view.needsAdmin], ["error", true, "install-folder"]);
  assert.equal(view.error, "Windows did not start the Wingman Update task: ERROR: Access is denied.");
  controller.dispose();

  const failing = taskStandIn({ runs: ({ startedAt }) => [{ state: "failed", startedAt, message: "The release is not signed" }] });
  const second = controllerFor(t, { ...ADMIN, updateTask: failing.task, taskPollMs: 1 });
  await second.controller.checkNow();
  await taskSettled(second.controller);
  view = second.controller.view();
  assert.deepEqual([view.phase, view.needsAdmin], ["error", "install-folder"]);
  assert.equal(view.error, "The Wingman Update task did not install it: The release is not signed");
  second.controller.dispose();
});

test("a run of the task already going is followed, then the task is started once more", async (t) => {
  const earlier = new Date(Date.now() - 60_000).toISOString();
  const stand = taskStandIn({ runs: ({ startedAt, attempt }) => (attempt === 1
    ? [{ state: "running", startedAt: earlier, step: "Unpacking" }, { state: "done", result: "up-to-date", startedAt: earlier, finishedAt: new Date().toISOString() }]
    : [{ state: "running", startedAt }, { state: "done", result: "updated", startedAt }]) });
  const { controller, settle } = controllerFor(t, { ...ADMIN, updateTask: stand.task, taskPollMs: 1 });
  await controller.checkNow();
  await taskSettled(controller);
  assert.equal(stand.calls.start, 2);
  assert.deepEqual([controller.view().phase, controller.view().available], ["idle", false]);
  controller.dispose();
});

test("until the task is on, Install update; Turn on automatic updates runs update-task on as an administrator, once", async (t) => {
  const elevations = [];
  let answer = { approved: false, exitCode: null };
  const stand = taskStandIn({ query: { exists: false } });
  const { root, controller, settle } = controllerFor(t, { ...ADMIN, updateTask: stand.task, taskPollMs: 1,
    elevate: async (options) => { elevations.push(options); return answer; } });
  await controller.checkNow();
  await taskSettled(controller);
  let view = controller.view();
  assert.deepEqual([view.needsAdmin, view.automatic, stand.calls.start], ["install-folder", "missing", 0]);
  await controller.turnOnAutomatic();
  assert.deepEqual(elevations[0].args, [join(root, "src", "main.js"), "update-task", "on", "--runtime-dir", "C:\\Program Files\\Wingman\\electron"]);
  assert.deepEqual(elevations[0].env, { ELECTRON_RUN_AS_NODE: "1" });
  assert.equal(controller.view().error, "No administrator approved it, so automatic updates are still off.");
  // Approved: on, and the release already found goes through the task at once.
  answer = { approved: true, exitCode: 0 };
  stand.query = { exists: true, enabled: true };
  await controller.turnOnAutomatic();
  await taskSettled(controller);
  view = controller.view();
  assert.deepEqual([view.automatic, view.phase, view.available, stand.calls.start], ["on", "idle", false, 1]);
  controller.dispose();

  // Turned off by an administrator: updates need one again, and nothing starts it.
  const off = taskStandIn({ query: { exists: true, enabled: false } });
  const second = controllerFor(t, { ...ADMIN, updateTask: off.task });
  await second.controller.checkNow();
  await taskSettled(second.controller);
  assert.deepEqual([second.controller.view().automatic, second.controller.view().needsAdmin, off.calls.start], ["off", "install-folder", 0]);
  second.controller.dispose();
  // Where Wingman updates itself there is nothing to turn on.
  const own = controllerFor(t, { updateTask: off.task });
  assert.equal(own.controller.view().automatic, null);
  await assert.rejects(own.controller.turnOnAutomatic(), /automatic updates are for a copy under Program Files/);
  own.controller.dispose();
});

test("a release the task staged on its own is offered within a minute", async (t) => {
  const views = [];
  const { root, controller } = controllerFor(t, { ...ADMIN, updateTask: taskStandIn().task, firstCheckMs: 60_000, readyPollMs: 5, onChange: (view) => views.push(view) });
  controller.start();
  const commit = "bbbbbbbbbbbb";
  mkdirSync(join(versionPath(root, commit), "src"), { recursive: true });
  writeFileSync(join(versionPath(root, commit), "src", "main.js"), "");
  writeFileSync(join(versionPath(root, commit), "release.json"), JSON.stringify({ version: "5.3.0", commit, releasedAt: "2026-12-12T00:00:00Z" }));
  writeFileSync(join(versionPath(root, commit), ".complete"), "{}");
  writeActive(root, { channel: "stable", stable: commit, beta: null });
  for (let waited = 0; !views.length && waited < 2000; waited += 10) await new Promise((done) => setTimeout(done, 10));
  assert.equal(views.at(-1)?.ready?.commit, commit);
  controller.dispose();
});

// What Wingman 6.4 does with active.json (src/update/versions.js at 6.4.0):
// it reads three fields and writes only those back.
const readActive64 = (root) => {
  let saved = null;
  try { saved = JSON.parse(readFileSync(join(root, "versions", "active.json"), "utf8")); } catch { /* none yet */ }
  const commit = (value) => (typeof value === "string" && /^[0-9a-f]{7,40}$/.test(value) ? value : null);
  return { channel: ["stable", "beta"].includes(saved?.channel) ? saved.channel : "stable", stable: commit(saved?.stable), beta: commit(saved?.beta) };
};
const writeActive64 = (root, active) => writeFileSync(join(root, "versions", "active.json"),
  `${JSON.stringify({ channel: active.channel, stable: active.stable, beta: active.beta }, null, 2)}\n`);

test("each channel remembers the release it ran before, which pruning keeps and 6.4 can read past", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-previous-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staged = (commit) => {
    mkdirSync(join(versionPath(root, commit), "src"), { recursive: true });
    writeFileSync(join(versionPath(root, commit), "src", "main.js"), "");
    writeFileSync(join(versionPath(root, commit), ".complete"), "");
  };
  const resultPath = join(root, "last.json");
  for (const commit of ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]) {
    staged(commit);
    activateVersion(root, "stable", { commit, channel: "stable", version: "1.0.0" }, { resultPath });
  }
  // After two updates, the second names the first as stable's previous release.
  assert.deepEqual(readActive(root), { channel: "stable", stable: "cccccccccccc", beta: null,
    previous: { stable: "bbbbbbbbbbbb", beta: "bbbbbbbbbbbb" } }, "beta follows stable, so it ran that release too");
  pruneVersions(root, { isAlive: () => false });
  assert.equal(existsSync(versionPath(root, "aaaaaaaaaaaa")), false, "the release before that is removed");
  assert.ok(existsSync(versionPath(root, "bbbbbbbbbbbb")), "the previous release stays on disk");

  // 6.4 reads the new format, and what it writes (without previous) reads here.
  assert.deepEqual(readActive64(root), { channel: "stable", stable: "cccccccccccc", beta: null });
  writeActive64(root, { ...readActive64(root), channel: "beta" });
  assert.deepEqual(readActive(root), { channel: "beta", stable: "cccccccccccc", beta: null, previous: { stable: null, beta: null } });
  // Fields a newer release added survive this release's writes.
  const path = join(root, "versions", "active.json");
  writeFileSync(path, JSON.stringify({ channel: "stable", stable: "cccccccccccc", beta: null, previous: { stable: "bbbbbbbbbbbb", beta: null }, later: { x: 1 } }));
  selectChannel(root, "beta");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved.later, { x: 1 });
  assert.deepEqual(saved.previous, { stable: "bbbbbbbbbbbb", beta: null });
  assert.equal(saved.channel, "beta");
  writeFileSync(path, "[1, 2]");
  assert.deepEqual(readActive(root), { channel: "stable", stable: null, beta: null, previous: { stable: null, beta: null } }, "a damaged file reads as none");
});

test("a manifest whose signature does not match is read once more before it is refused", async () => {
  const good = channelRelease({ "src/main.js": "// next" });
  const stale = channelRelease({ "src/main.js": "// before" });
  // Each read of the pair returns the next of `pairs`: [manifest, signature].
  const serving = (pairs) => {
    const reads = [];
    let index = -1;
    const download = async (url) => {
      // No format-3 envelope: the format-2 pair is read.
      if (url.includes("/releases/")) throw Object.assign(new Error(`${url} was not found.`), { notFound: true });
      reads.push(url.split("/").pop());
      if (!url.endsWith(".sig")) index++;
      const [bytes, signature] = pairs[Math.min(index, pairs.length - 1)];
      return url.endsWith(".sig") ? Buffer.from(signature) : bytes;
    };
    return { reads, download };
  };
  const options = { baseUrl: "https://updates.invalid/", publicKeys: [keys.publicKey], signatureRetryMs: 1 };
  // The new manifest is up, but its signature is still the old one's.
  const once = serving([[good.bytes, stale.signature], [good.bytes, good.signature]]);
  assert.equal((await channelManifest("stable", { ...options, download: once.download })).commit, "abcdef123456");
  assert.deepEqual(once.reads, ["stable.json", "stable.json.sig", "stable.json", "stable.json.sig"]);
  const twice = serving([[good.bytes, stale.signature]]);
  await assert.rejects(channelManifest("stable", { ...options, download: twice.download }),
    /^Error: The release on the update server is not signed by the Wingman release key, so it was not used\./);
  assert.equal(twice.reads.length, 4, "one retry, not a new retry budget");
  // A cancelled check does not wait for the retry.
  const stop = new AbortController();
  const waiting = channelManifest("stable", { ...options, signatureRetryMs: 60_000, signal: stop.signal, download: serving([[good.bytes, stale.signature]]).download });
  setTimeout(() => stop.abort(new Error("cancelled")), 10);
  await assert.rejects(waiting, /cancelled/);
});

// #733: the boot guard never rewrites active.json, so after a fallback the
// release that did not start is still the channel's release, and no updater
// (this one or 6.4's) stages it again; a newer release is.
test("a release the boot guard fell back from is not staged again until a newer one is published", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-fellback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const bad = channelRelease({ "src/main.js": "// 27.2" }, { commit: "bbbbbbbbbbbb", releasedAt: "2026-12-10T00:00:00Z" });
  const staged = versionPath(root, "bbbbbbbbbbbb");
  mkdirSync(join(staged, "src"), { recursive: true });
  writeFileSync(join(staged, "src", "main.js"), "// 27.2");
  writeFileSync(join(staged, "release.json"), JSON.stringify({ version: "5.2.0", commit: "bbbbbbbbbbbb", releasedAt: "2026-12-10T00:00:00Z" }));
  writeFileSync(join(staged, ".complete"), "");
  writeActive(root, { channel: "stable", stable: "bbbbbbbbbbbb", beta: null });
  const server = await releaseServer(t, published(bad));
  const options = { baseUrl: server.baseUrl, publicKeys: [keys.publicKey] };
  assert.equal((await checkChannel(root, "stable", options)).available, false, "the same release again is not an update");
  Object.assign(server.files, published(channelRelease({ "src/main.js": "// 27.3" }, { commit: "cccccccccccc", releasedAt: "2026-12-20T00:00:00Z" })));
  const newer = await checkChannel(root, "stable", options);
  assert.deepEqual([newer.available, newer.latest.commit], [true, "cccccccccccc"]);
});
