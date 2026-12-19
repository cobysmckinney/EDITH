// The release-state branch (scripts/release-state.js) and the Pages site built
// from it (scripts/release-pages.js): docs/github-releases-plan.md 2.3, 3.3, 3.4.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { temporaryFolder, removeTree } from "./helpers/fixture-home.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { readEnvelope, RELEASE_ASSET_URL } from "../src/update/release-envelope.js";
import { parseChannelManifest } from "../src/update/release.js";
import { signManifest } from "../scripts/release-manifests.js";
import { signReleaseFolder } from "../scripts/release-sign.js";
import { sourceAssetName } from "../scripts/release-build.js";
import { zipFiles } from "../scripts/zip.js";
import { bridgeReleases, bridgeTarget, importState, publishState, readBridge, readLive, renewState, sourceUrl, withdrawState } from "../scripts/release-state.js";
import { assembleSite, cachedFile, pruneCache } from "../scripts/release-pages.js";
import { stateManifest } from "../scripts/release-build.js";

const keys = generateReleaseKeyPair();
const publicKeys = [keys.publicKey];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-12T12:00:00Z");
const OLD_HOST = "https://old.example/content/";
const quiet = () => {};

// A release's source archive and win32-x64 dependencies archive, and its
// format-2 manifest without dates.
function releaseFiles(commit, version, channel) {
  const files = [{ path: "src/main.js", content: Buffer.from(`// ${commit}\n`) }, { path: "package.json", content: Buffer.from(`{"v":"${version}"}\n`) }];
  const source = zipFiles(files);
  const modules = Buffer.from(`modules for ${commit}`);
  const modulesFile = `modules/${"f".repeat(64)}-win32-x64-${sha(modules).slice(0, 16)}.zip`;
  const manifest = {
    format: 2, name: "EDITH", channel, version, commit, notes: "- notes",
    files: files.map((file) => [file.path, sha(file.content), file.content.length]),
    source: { file: `source/${sha(source)}.zip`, size: source.length, sha256: sha(source) },
    modules: { fingerprint: "f".repeat(64), builds: { "win32-x64": { file: modulesFile, size: modules.length, sha256: sha(modules) } } },
  };
  return { manifest, source, modules };
}

const dated = (manifest, now) => ({ ...manifest, releasedAt: new Date(now).toISOString(), expires: new Date(now + 180 * DAY).toISOString() });

// What the old host serves: a 6.4.0-shaped stable and a beta, signed.
function oldHost({ signedAt = NOW - 10 * DAY } = {}) {
  const served = new Map();
  const releases = {};
  for (const [channel, commit, version] of [["stable", "ebf3893fa462", "6.4.0"], ["beta", "aaaaaaaaaaaa", "6.4.0"]]) {
    const release = releaseFiles(commit, version, channel);
    const signed = signManifest(dated(release.manifest, signedAt), channel, keys.privateKey, publicKeys);
    served.set(`${OLD_HOST}channels/${channel}.json`, signed.bytes);
    served.set(`${OLD_HOST}channels/${channel}.json.sig`, Buffer.from(`${signed.signature}\n`));
    served.set(`${OLD_HOST}${release.manifest.source.file}`, release.source);
    served.set(`${OLD_HOST}${release.manifest.modules.builds["win32-x64"].file}`, release.modules);
    releases[channel] = { ...release, signed };
  }
  const download = async (url) => {
    if (!served.has(url)) throw Object.assign(new Error(`${url} was not found`), { notFound: true });
    return served.get(url);
  };
  return { served, releases, download };
}

// A release signed as the workflow signs it, in its own folder, with its
// assets served by `files` (url -> bytes).
function workflowRelease(t, files, { channel = "stable", commit, version, tag, now = NOW }) {
  const release = temporaryFolder("orion-signed-", t);
  const built = releaseFiles(commit, version, channel);
  const sourceAsset = sourceAssetName(built.manifest.source.sha256);
  const modulesAsset = `deps-ffffffffffff-r3/modules-win32-x64-${built.manifest.modules.builds["win32-x64"].sha256.slice(0, 16)}.zip`;
  writeFileSync(join(release, sourceAsset), built.source);
  writeFileSync(join(release, "unsigned.json"), JSON.stringify({ tag, channel, previousCommit: null, manifest: built.manifest,
    assets: { [built.manifest.source.file]: sourceAsset, [built.manifest.modules.builds["win32-x64"].file]: modulesAsset } }));
  signReleaseFolder(release, keys.privateKey, { now, publicKeys });
  files.set(`${RELEASE_ASSET_URL}${tag}/${sourceAsset}`, built.source);
  files.set(`${RELEASE_ASSET_URL}${modulesAsset}`, built.modules);
  return { release, built };
}

// HEAD answers from the files a test serves.
const headFrom = (files) => async (url) => {
  const bytes = files.get(url);
  return { ok: Boolean(bytes), status: bytes ? 200 : 404, headers: new Headers(bytes ? { "content-length": String(bytes.length) } : {}) };
};

async function importedState(t, host = oldHost()) {
  const state = join(temporaryFolder("orion-state-", t), "state");
  await importState(state, { from: OLD_HOST, download: host.download, publicKeys, now: NOW, log: quiet });
  assert.match(readFileSync(join(state, ".gitattributes"), "utf8"), /^\* -text$/m, "the seeded branch keeps its signed files byte for byte on Windows checkouts");
  return state;
}

test("import seeds release-state from what the old host serves, read only", async (t) => {
  const host = oldHost();
  const asked = [];
  const state = join(temporaryFolder("orion-state-", t), "state");
  await importState(state, { from: OLD_HOST, download: async (url, options) => { asked.push(url); return host.download(url, options); }, publicKeys, now: NOW, log: quiet });
  assert.deepEqual(asked, ["stable", "beta"].flatMap((channel) => [`${OLD_HOST}channels/${channel}.json`, `${OLD_HOST}channels/${channel}.json.sig`]));
  for (const channel of ["stable", "beta"]) {
    assert.deepEqual(readFileSync(join(state, "live", `${channel}.json`)), host.served.get(`${OLD_HOST}channels/${channel}.json`), "byte for byte");
    assert.equal(existsSync(join(state, "live", `${channel}.release.json`)), false, "no envelope for a release without the format-3 reader");
    assert.equal(readdirSync(join(state, "history", channel)).filter((name) => name.endsWith(".json")).length, 1);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(state, "assets", "ebf3893fa462.json"), "utf8")), { mirror: OLD_HOST });
  assert.deepEqual(readBridge(state).targets.stable, { commit: "ebf3893fa462", version: "6.4.0", releasedAt: host.releases.stable.signed.raw.releasedAt });
  assert.equal(stateManifest(state, "stable", { publicKeys }).version, "6.4.0", "the release workflow reads it");
  await assert.rejects(importState(state, { from: OLD_HOST, download: host.download, publicKeys, log: quiet }), /already has live/);
  const tampered = new Map(host.served);
  tampered.set(`${OLD_HOST}channels/stable.json`, Buffer.from(String(host.served.get(`${OLD_HOST}channels/stable.json`)).replace("6.4.0", "6.4.9")));
  await assert.rejects(importState(join(state, "..", "other"), { from: OLD_HOST, download: async (url) => tampered.get(url), publicKeys, log: quiet }), /not signed by the release key/);
});

test("publish makes the envelope live and records its assets; /content/ stays as it is", async (t) => {
  const state = await importedState(t);
  const files = new Map();
  const before = readFileSync(join(state, "live", "stable.json"));
  const { release, built } = workflowRelease(t, files, { commit: "bbbbbbbbbbbb", version: "27.1.0", tag: "v27.1.0" });
  publishState(state, release, { publicKeys, now: NOW, log: quiet });
  assert.deepEqual(readFileSync(join(state, "live", "stable.release.json")), readFileSync(join(release, "stable.release.json")));
  assert.equal(readEnvelope(readFileSync(join(state, "live", "stable.release.json")), "stable", { publicKeys }).version, "27.1.0");
  assert.deepEqual(readFileSync(join(state, "live", "stable.json")), before, "the bridge moves only with bridge-target");
  assert.equal(stateManifest(state, "stable", { publicKeys }).version, "27.1.0", "the envelope is what the workflow plans from");
  assert.deepEqual(JSON.parse(readFileSync(join(state, "assets", "bbbbbbbbbbbb.json"), "utf8")).tag, "v27.1.0");
  assert.equal(sourceUrl(state, "bbbbbbbbbbbb", built.manifest.source.file), `${RELEASE_ASSET_URL}v27.1.0/${sourceAssetName(built.manifest.source.sha256)}`);
  assert.equal(sourceUrl(state, "ebf3893fa462", "source/x.zip"), `${OLD_HOST}source/x.zip`);
  assert.throws(() => sourceUrl(state, "cccccccccccc", "source/x.zip"), /does not say where/);
  assert.equal(readdirSync(join(state, "history", "releases", "stable")).filter((name) => name.endsWith(".json")).length, 1);
});

test("pause on the envelopes goes back to the release before the newest, its files checked first", async (t) => {
  const state = await importedState(t);
  const files = new Map();
  const first = workflowRelease(t, files, { channel: "beta", commit: "111111111111", version: "27.1.0-beta.20261210", tag: "nightly-20261210", now: NOW - 2 * DAY });
  const second = workflowRelease(t, files, { channel: "beta", commit: "222222222222", version: "27.1.0-beta.20261211", tag: "nightly-20261211", now: NOW - DAY });
  publishState(state, first.release, { publicKeys, now: NOW - 2 * DAY, log: quiet });
  publishState(state, second.release, { publicKeys, now: NOW - DAY, log: quiet });
  await assert.rejects(withdrawState(state, "pause", "beta", { privateKey: keys.privateKey, publicKeys, head: headFrom(new Map()), now: NOW, log: quiet }),
    /is not published whole .*Nothing was changed/);
  await withdrawState(state, "pause", "beta", { privateKey: keys.privateKey, publicKeys, head: headFrom(files), now: NOW, log: quiet });
  const live = readLive(state, "beta", "releases", { publicKeys });
  assert.equal(live.raw.commit, "111111111111");
  assert.equal(live.raw.releasedAt, new Date(NOW - 2 * DAY).toISOString(), "a pause keeps the release's own date");
  assert.equal(live.raw.assets.tag, "nightly-20261210");
  assert.equal(readLive(state, "beta", "content", { publicKeys }).raw.commit, "aaaaaaaaaaaa", "the bridge's beta stays frozen (decision H)");
});

test("renew re-signs every live manifest of both formats that expires soon, and nothing else", async (t) => {
  const host = oldHost({ signedAt: NOW - 170 * DAY });
  const state = await importedState(t, host);
  const files = new Map();
  const { release } = workflowRelease(t, files, { commit: "bbbbbbbbbbbb", version: "27.1.0", tag: "v27.1.0", now: NOW - DAY });
  publishState(state, release, { publicKeys, now: NOW - DAY, log: quiet });
  const renewed = await renewState(state, ["stable", "beta"], { within: 45, privateKey: keys.privateKey, publicKeys, now: NOW, log: quiet });
  assert.deepEqual(renewed, ["content/stable", "content/beta"], "the new release has 179 days left");
  const stable = readLive(state, "stable", "content", { publicKeys });
  assert.equal(stable.raw.releasedAt, host.releases.stable.signed.raw.releasedAt, "a renewal keeps the release date");
  assert.equal(Date.parse(stable.raw.expires), NOW + 180 * DAY);
  assert.equal(readBridge(state).targets.stable.commit, "ebf3893fa462");
});

test("bridge-target moves /content/ to a published stable, released now, and keeps the old target's files a while", async (t) => {
  const state = await importedState(t);
  const files = new Map();
  const { release } = workflowRelease(t, files, { commit: "bbbbbbbbbbbb", version: "27.1.0", tag: "v27.1.0", now: NOW - DAY });
  const bytes = readFileSync(join(release, "stable.json")), signature = readFileSync(join(release, "stable.json.sig"), "utf8");
  const options = { privateKey: keys.privateKey, publicKeys, head: headFrom(files), now: NOW, log: quiet };
  await assert.rejects(bridgeTarget(state, bytes, signature, options), /not published through the release workflow/);
  publishState(state, release, { publicKeys, now: NOW - DAY, log: quiet });
  await bridgeTarget(state, bytes, signature, options);
  const live = readLive(state, "stable", "content", { publicKeys });
  assert.equal(live.raw.commit, "bbbbbbbbbbbb");
  assert.equal(live.raw.releasedAt, new Date(NOW).toISOString(), "newer than the old target to every copy on it");
  assert.equal(parseChannelManifest(live.bytes, "stable").format, 2);
  const bridge = readBridge(state);
  assert.deepEqual(bridge.targets.stable.commit, "bbbbbbbbbbbb");
  assert.deepEqual(bridge.keep.map((entry) => [entry.commit, entry.until]), [["ebf3893fa462", new Date(NOW + 30 * DAY).toISOString()]]);
  assert.deepEqual(bridgeReleases(state, { publicKeys, now: NOW }).map(({ raw }) => raw.commit), ["bbbbbbbbbbbb", "aaaaaaaaaaaa", "ebf3893fa462"]);
  assert.deepEqual(bridgeReleases(state, { publicKeys, now: NOW + 31 * DAY }).map(({ raw }) => raw.commit), ["bbbbbbbbbbbb", "aaaaaaaaaaaa"], "after 30 days its files leave");
  await assert.rejects(bridgeTarget(state, bytes, signature, options), /already serves bbbbbbbbbbbb/);
});

test("Pages keeps unrelated files and cleans up interrupted downloads", async t => {
  const cache = temporaryFolder("orion-pages-cache-", t);
  const kept = sha("needed"), stale = sha("old");
  writeFileSync(join(cache, kept), "needed");
  writeFileSync(join(cache, stale), "old");
  writeFileSync(join(cache, "notes.txt"), "keep");
  mkdirSync(join(cache, "other"));
  pruneCache(cache, new Set([kept]));
  assert.ok(!existsSync(join(cache, stale)));
  const download = async (_url, path) => { writeFileSync(path, "partial"); throw new Error("interrupted"); };
  await assert.rejects(cachedFile({ url: "fixture", sha256: stale, size: 9 }, cache, { download }), /interrupted/);
  assert.deepEqual(readdirSync(cache).sort(), [kept, "notes.txt", "other"].sort());
  const link = join(cache, "shared");
  const outside = temporaryFolder("orion-other-cache-", t);
  writeFileSync(join(outside, stale), "old");
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  pruneCache(link, new Set());
  await assert.rejects(cachedFile({ url: "fixture", sha256: stale, size: 3 }, link, { download }), /link or junction/);
  assert.equal(readFileSync(join(outside, stale), "utf8"), "old");
});

test("the Pages site serves the envelopes, the bridge and every bridge release's files, each checked", async (t) => {
  const host = oldHost();
  const state = await importedState(t, host);
  const files = new Map(host.served);
  const { release } = workflowRelease(t, files, { commit: "bbbbbbbbbbbb", version: "27.1.0", tag: "v27.1.0", now: NOW - DAY });
  publishState(state, release, { publicKeys, now: NOW - DAY, log: quiet });
  await bridgeTarget(state, readFileSync(join(release, "stable.json")), readFileSync(join(release, "stable.json.sig"), "utf8"),
    { privateKey: keys.privateKey, publicKeys, head: headFrom(files), now: NOW, log: quiet });
  const runtimeBytes = Buffer.from("signed electron");
  const runtime = { url: "https://github.com/cobysmckinney/orion/releases/download/runtime-x/electron.zip", size: runtimeBytes.length, sha256: sha(runtimeBytes), archive: "electron.zip" };
  files.set(runtime.url, runtimeBytes);
  const fetched = [];
  const download = async (url, path, size) => {
    fetched.push(url);
    const bytes = files.get(url);
    if (!bytes) throw new Error(`${url} answered HTTP 404.`);
    writeFileSync(path, bytes.subarray(0, size));
    return sha(bytes);
  };
  const folder = temporaryFolder("orion-pages-", t);
  const site = join(folder, "site");
  mkdirSync(site);
  writeFileSync(join(site, "index.html"), "<!doctype html>");
  const out = join(folder, "_site"), cache = join(folder, "cache");
  const built = await assembleSite({ state, site, out, cache, runtime, publicKeys, download, now: NOW, log: quiet });
  assert.deepEqual(built.releases.map((entry) => entry.commit), ["bbbbbbbbbbbb", "aaaaaaaaaaaa", "ebf3893fa462"]);
  assert.equal(readFileSync(join(out, "index.html"), "utf8"), "<!doctype html>");
  assert.deepEqual(readFileSync(join(out, "releases", "stable.json")), readFileSync(join(state, "live", "stable.release.json")));
  assert.equal(existsSync(join(out, "releases", "beta.json")), false);
  for (const channel of ["stable", "beta"]) {
    assert.deepEqual(readFileSync(join(out, "content", "channels", `${channel}.json`)), readFileSync(join(state, "live", `${channel}.json`)));
    assert.deepEqual(readFileSync(join(out, "content", "channels", `${channel}.json.sig`)), readFileSync(join(state, "live", `${channel}.json.sig`)));
  }
  for (const { raw } of bridgeReleases(state, { publicKeys, now: NOW })) {
    assert.equal(sha(readFileSync(join(out, "content", ...raw.source.file.split("/")))), raw.source.sha256);
    const build = raw.modules.builds["win32-x64"];
    assert.equal(sha(readFileSync(join(out, "content", ...build.file.split("/")))), build.sha256);
    for (const [, hash] of raw.files) assert.equal(sha(readFileSync(join(out, "content", "objects", hash))), hash);
  }
  assert.deepEqual(readFileSync(join(out, "content", "electron", `signed-${runtime.sha256.slice(0, 12)}`, "electron.zip")), runtimeBytes);
  assert.ok(fetched.some((url) => url.startsWith(OLD_HOST)) && fetched.some((url) => url.startsWith(RELEASE_ASSET_URL)), "6.4.0 from its mirror, 27.1.0 from its release");
  // A second build downloads nothing: the cache is keyed by SHA-256.
  fetched.length = 0;
  await assembleSite({ state, site, out, cache, runtime, publicKeys, download, now: NOW, log: quiet });
  assert.deepEqual(fetched, []);
  // Too big for Pages, or a file that is not what its manifest signed: nothing is deployed.
  await assert.rejects(assembleSite({ state, site, out, cache, runtime, publicKeys, download, now: NOW, log: quiet, maxBytes: 1000 }), /over the 0 MB limit/);
  removeTree(cache);
  files.set(runtime.url, Buffer.from("tampered elect"));
  await assert.rejects(assembleSite({ state, site, out, cache, runtime, publicKeys, download, now: NOW, log: quiet }), /does not match its signed size and SHA-256/);
});
