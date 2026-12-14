// Format 3 (src/update/release-envelope.js, docs/github-releases-plan.md 1.7):
// the signed envelope at releases/<channel>.json, files from GitHub Release
// assets under a fixed prefix, and the fall back to the format-2 tree
// (/content/) while releases move. The updater (src/update) and the
// website's installer (site/public/install.mjs) read the same way.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { parseChannelManifest } from "../src/update/release.js";
import { assetUrl, DEFAULT_CONTENT_URL, DEFAULT_RELEASES_URL, envelopeText, MAX_ENVELOPE_BYTES, parseEnvelope, parseReleaseManifest, readEnvelope,
  RELEASE_ASSET_URL, releaseManifest, signedEnvelope, updateSources } from "../src/update/release-envelope.js";
import { channelManifest, DEFAULT_UPDATE_URL, downloadRelease, latestForChannel, updateBaseUrl, writeReleaseStamp } from "../src/update/updater.js";
import { curlArgs } from "../src/update/curl.js";
import { downloadBuffer } from "../src/update/transport.js";
import { downloadModel, modelBaseUrls } from "../src/dictation/model.js";
import * as installer from "../site/public/install.mjs";
import { installerSources, releaseFiles } from "./installer-release.js";

const keys = generateReleaseKeyPair();
const publicKeys = [keys.publicKey];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const missing = (url) => Object.assign(new Error(`${url} was not found on the update server.`), { notFound: true });

// A manifest shaped like the live 6.4.0 stable one (format 2, relative
// paths, the win32-x64 dependencies archive, a field 27.1 does not know).
const SIX_FOUR = {
  format: 2, name: "EDITH", channel: "stable", version: "6.4.0", commit: "ebf3893fa462",
  releasedAt: "2026-12-11T12:46:41-08:00", expires: "2027-06-09T20:51:07.241Z", notes: "- Release 6.4.0",
  files: [[".gitattributes", "c29b36206215622c6ca08dca1a589811ae2a4aeaa0ccffa766335e7608fefed5", 1476],
    ["src/main.js", "0ba6b5e617d9a98d629e009a26eea2d213de3ab994ea6a1bde6a7426f1e92504", 5764]],
  source: { file: "source/9550d8a74ff9907739f47b201bbbbd41a47a3770a5f55ba05b613a1be98f0e1d.zip", size: 2539517,
    sha256: "9550d8a74ff9907739f47b201bbbbd41a47a3770a5f55ba05b613a1be98f0e1d" },
  modules: { fingerprint: "d8af2e228d12af528fb785cae9acec50418031d44efd298f23245647ce514e8c", builds: { "win32-x64": {
    file: "modules/d8af2e228d12af528fb785cae9acec50418031d44efd298f23245647ce514e8c-win32-x64-29d1f36bbe446b05.zip", size: 255159700,
    sha256: "29d1f36bbe446b05fcf83e954f26a117420116dc4e8ac0c611ca7286bf3e11b0" } } },
};
const DEPS_ASSET = "deps-d8af2e228d12/modules-win32-x64-29d1f36bbe446b05.zip";
const SOURCE_ASSET = "source-9550d8a74ff9907739f47b201bbbbd41a47a3770a5f55ba05b613a1be98f0e1d.zip";
const assets = (overrides = {}) => ({ tag: "v27.1.0", files: { [SIX_FOUR.source.file]: SOURCE_ASSET,
  [SIX_FOUR.modules.builds["win32-x64"].file]: DEPS_ASSET, ...overrides } });
const formatThree = (overrides = {}) => ({ ...SIX_FOUR, format: 3, version: "27.1.0", assets: assets(), ...overrides });
const bytesOf = (value) => Buffer.from(JSON.stringify(value));

test("a 6.4-shaped format-2 manifest still parses, in the updater and in the installer, and keeps no address of its own", () => {
  const withExtras = { ...SIX_FOUR, signedScripts: ["scripts/install-edith.ps1"],
    source: { ...SIX_FOUR.source, url: "https://evil.example/source.zip" },
    modules: { ...SIX_FOUR.modules, builds: { "win32-x64": { ...SIX_FOUR.modules.builds["win32-x64"], url: "https://evil.example/m.zip" } } } };
  const parsed = parseChannelManifest(bytesOf(withExtras), "stable");
  assert.equal(parsed.format, 2);
  assert.equal(parsed.version, "6.4.0");
  assert.deepEqual(parsed.source, SIX_FOUR.source, "an address in a format-2 manifest is never kept");
  assert.deepEqual(parsed.modules, SIX_FOUR.modules);
  const checked = installer.checkManifest(bytesOf(withExtras), "stable", Date.parse("2027-01-01"));
  assert.deepEqual(checked.source, SIX_FOUR.source);
  // Neither reader takes a format-2 manifest for format 3, or the other way round.
  assert.throws(() => parseReleaseManifest(bytesOf(SIX_FOUR), "stable"), /invalid values/);
  assert.throws(() => parseChannelManifest(bytesOf(formatThree()), "stable"), /invalid values/);
  assert.throws(() => installer.checkManifest(bytesOf(formatThree()), "stable", Date.parse("2027-01-01")), /invalid values/);
});

test("a format-3 envelope parses, and its files come from release assets under the fixed prefix", () => {
  const manifest = releaseManifest({ ...SIX_FOUR, version: "27.1.0" }, assets());
  assert.equal(manifest.format, 3);
  const envelope = signedEnvelope(manifest, keys.privateKey, { publicKeys });
  assert.deepEqual(Object.keys(JSON.parse(envelope)), ["format", "manifest", "signature"]);
  const release = readEnvelope(Buffer.from(envelope), "stable", { publicKeys });
  assert.equal(release.format, 3);
  assert.equal(release.version, "27.1.0");
  assert.equal(release.source.url, `https://github.com/cobysmckinney/EDITH/releases/download/v27.1.0/${SOURCE_ASSET}`);
  assert.equal(release.modules.builds["win32-x64"].url, `https://github.com/cobysmckinney/EDITH/releases/download/${DEPS_ASSET}`,
    "an asset in another release of the repository");
  assert.equal(release.source.sha256, SIX_FOUR.source.sha256);
  // The installer reads the same envelope to the same address.
  const { manifest: inner } = parseEnvelope(Buffer.from(envelope));
  assert.equal(installer.checkManifest(inner, "stable", Date.parse("2027-01-01"), { format: 3 }).source.url, release.source.url);
  // Refused: a bad signature, the wrong channel, an envelope of another format, one too large.
  const forged = JSON.parse(envelope);
  forged.manifest = forged.manifest.replace("27.1.0", "27.9.0");
  assert.throws(() => readEnvelope(Buffer.from(JSON.stringify(forged)), "stable", { publicKeys }), (error) => error.unsigned === true);
  assert.throws(() => readEnvelope(Buffer.from(envelope), "beta", { publicKeys }), /invalid values/);
  assert.throws(() => parseEnvelope(Buffer.from(JSON.stringify({ ...JSON.parse(envelope), format: 2 }))), /not valid/);
  assert.throws(() => parseEnvelope(Buffer.alloc(MAX_ENVELOPE_BYTES + 1, 32)), /not valid/);
  // A format-3 release is always one archive: no source, no release.
  const { source: _, ...noSource } = SIX_FOUR;
  assert.throws(() => releaseManifest(noSource, assets()), /invalid values/);
  // Every archive the manifest lists needs its asset.
  assert.throws(() => releaseManifest(SIX_FOUR, { tag: "v27.1.0", files: { [SIX_FOUR.source.file]: SOURCE_ASSET } }), /outside Wingman's releases/);
});

test("a manifest that names another host, or anything but a tag and an asset, is refused by both readers", () => {
  const names = ["https://evil.example/x.zip", "//evil.example/x.zip", "../x.zip", "v27.1.0/../x.zip", "a/b/c.zip", "x.zip?y=1", "x.zip#y",
    "%2e%2e/x.zip", "@evil.example", ".hidden", "", "x zip", "évil.zip"];
  for (const value of names) {
    const manifest = bytesOf(formatThree({ assets: assets({ [SIX_FOUR.source.file]: value }) }));
    assert.throws(() => parseReleaseManifest(manifest, "stable"), /outside Wingman's releases/, value);
    assert.throws(() => installer.checkManifest(manifest, "stable", Date.parse("2027-01-01"), { format: 3 }), /outside Wingman's releases/, value);
  }
  for (const tag of ["../evil", "evil.example/x", "", "a?b", 7]) {
    const manifest = bytesOf(formatThree({ assets: { ...assets(), tag } }));
    assert.throws(() => parseReleaseManifest(manifest, "stable"), /invalid values|outside/, String(tag));
    assert.throws(() => installer.checkManifest(manifest, "stable", Date.parse("2027-01-01"), { format: 3 }), /outside/, String(tag));
  }
  // A url field is never followed: the address comes from the prefix alone.
  const ignored = parseReleaseManifest(bytesOf(formatThree({ source: { ...SIX_FOUR.source, url: "https://evil.example/s.zip" } })), "stable");
  assert.equal(new URL(ignored.source.url).host, "github.com");
  for (const url of [ignored.source.url, ignored.modules.builds["win32-x64"].url]) assert.ok(url.startsWith(RELEASE_ASSET_URL), url);
  assert.throws(() => assetUrl("v1", "a/b"), /outside/);
});

test("the updater and the installer agree on where releases are read", () => {
  assert.equal(installer.DEFAULT_BASE, DEFAULT_CONTENT_URL);
  assert.equal(DEFAULT_UPDATE_URL, DEFAULT_CONTENT_URL);
  assert.equal(installer.DEFAULT_RELEASES, DEFAULT_RELEASES_URL);
  assert.equal(installer.RELEASE_ASSET_URL, RELEASE_ASSET_URL);
  for (const base of [DEFAULT_CONTENT_URL, "https://agent.ascii.computer/content", "http://127.0.0.1:8080/content/", "https://mirror.example/wingman"]) {
    assert.deepEqual(installer.updateSources(base), updateSources(base), base);
  }
  assert.deepEqual(updateSources(updateBaseUrl({})), { releases: "https://agent.ascii.computer/releases/",
    assets: "https://github.com/cobysmckinney/EDITH/releases/download/", content: "https://agent.ascii.computer/content/" });
  // WINGMAN_UPDATE_URL moves every address.
  assert.deepEqual(updateSources(updateBaseUrl({ WINGMAN_UPDATE_URL: "http://127.0.0.1:9/c" })), { releases: "http://127.0.0.1:9/c/releases/",
    assets: "http://127.0.0.1:9/c/releases/download/", content: "http://127.0.0.1:9/c/" });
});

// What a fake server holds: { url: bytes }; every request is recorded.
function fakeDownloads(served) {
  const reads = [];
  const download = async (url) => {
    reads.push(url);
    if (!served[url]) throw missing(url);
    return served[url];
  };
  return { reads, download };
}

function signedPair(manifest, channel = "stable") {
  const bytes = bytesOf(manifest);
  return { [`${DEFAULT_CONTENT_URL}channels/${channel}.json`]: bytes,
    [`${DEFAULT_CONTENT_URL}channels/${channel}.json.sig`]: Buffer.from(signRelease(bytes, keys.privateKey)) };
}
const envelopeAt = (manifest, channel = "stable") => ({ [`${DEFAULT_RELEASES_URL}${channel}.json`]: Buffer.from(signedEnvelope(manifest, keys.privateKey)) });

test("the envelope is read first; the format-2 manifest only when there is no envelope", async () => {
  const now = Date.parse("2027-01-01");
  const options = { publicKeys, now, signatureRetryMs: 1 };
  // Before anything publishes format 3: the envelope is missing, the format-2 pair is read.
  const before = fakeDownloads(signedPair(SIX_FOUR));
  assert.equal((await channelManifest("stable", { ...options, download: before.download })).version, "6.4.0");
  assert.deepEqual(before.reads, [`${DEFAULT_RELEASES_URL}stable.json`, `${DEFAULT_CONTENT_URL}channels/stable.json`, `${DEFAULT_CONTENT_URL}channels/stable.json.sig`]);
  // Once it is published: the envelope alone.
  const after = fakeDownloads({ ...signedPair(SIX_FOUR), ...envelopeAt(formatThree()) });
  const release = await channelManifest("stable", { ...options, download: after.download });
  assert.equal(release.version, "27.1.0");
  assert.deepEqual(after.reads, [`${DEFAULT_RELEASES_URL}stable.json`]);
  // Neither: not published.
  assert.equal(await channelManifest("stable", { ...options, download: fakeDownloads({}).download }), null);
  // An envelope that is there but bad never falls back to the older tree.
  const unsigned = { [`${DEFAULT_RELEASES_URL}stable.json`]: Buffer.from(envelopeText(JSON.stringify(formatThree()), signRelease(Buffer.from("x"), keys.privateKey))) };
  const tampered = fakeDownloads({ ...signedPair(SIX_FOUR), ...unsigned });
  await assert.rejects(channelManifest("stable", { ...options, download: tampered.download }), /not signed by the Wingman release key/);
  assert.deepEqual(tampered.reads, [`${DEFAULT_RELEASES_URL}stable.json`]);
  const broken = fakeDownloads({ ...signedPair(SIX_FOUR), [`${DEFAULT_RELEASES_URL}stable.json`]: Buffer.from("<html>") });
  await assert.rejects(channelManifest("stable", { ...options, download: broken.download }), /not valid/);
  // An expired envelope is refused like an expired format-2 manifest.
  const expired = fakeDownloads(envelopeAt(formatThree({ expires: "2026-12-31T00:00:00Z" })));
  await assert.rejects(channelManifest("stable", { ...options, download: expired.download }), (error) => error.expired === true);
  // Beta falls back channel by channel: stable from its envelope, beta from /content/.
  const beta = { ...SIX_FOUR, channel: "beta", commit: "aaaaaaaaaaaa", releasedAt: "2026-12-01T00:00:00Z" };
  const mixed = fakeDownloads({ ...envelopeAt(formatThree()), ...signedPair(beta, "beta") });
  assert.equal((await latestForChannel("beta", { ...options, download: mixed.download })).version, "27.1.0");
  assert.deepEqual(mixed.reads, [`${DEFAULT_RELEASES_URL}stable.json`, `${DEFAULT_RELEASES_URL}beta.json`,
    `${DEFAULT_CONTENT_URL}channels/beta.json`, `${DEFAULT_CONTENT_URL}channels/beta.json.sig`]);
});

test("the installer reads in the same order, and caches the envelope for the release's own installer", async () => {
  const served = (files) => {
    const reads = [];
    const fetchImpl = async (url) => {
      reads.push(url);
      return files[url] ? new Response(files[url]) : new Response("missing", { status: 404 });
    };
    return { reads, options: { fetchImpl, curl: () => null, publicKeys, now: () => Date.parse("2027-01-01"), signatureRetryMs: 1 } };
  };
  const before = served(signedPair(SIX_FOUR));
  assert.equal((await installer.latestRelease(DEFAULT_CONTENT_URL, "stable", before.options)).version, "6.4.0");
  assert.deepEqual(before.reads, [`${DEFAULT_RELEASES_URL}stable.json`, `${DEFAULT_CONTENT_URL}channels/stable.json`, `${DEFAULT_CONTENT_URL}channels/stable.json.sig`]);
  const after = served({ ...signedPair(SIX_FOUR), ...envelopeAt(formatThree()) });
  const cached = new Map();
  const release = await installer.latestRelease(DEFAULT_CONTENT_URL, "stable", after.options, cached);
  assert.equal(release.source.url, `${RELEASE_ASSET_URL}v27.1.0/${SOURCE_ASSET}`);
  assert.deepEqual(after.reads, [`${DEFAULT_RELEASES_URL}stable.json`]);
  assert.deepEqual([...cached.keys()], [`${DEFAULT_RELEASES_URL}stable.json`], "the release's installer reads it from the cache, at the same address");
  const forged = served({ [`${DEFAULT_RELEASES_URL}stable.json`]: Buffer.from(envelopeText(JSON.stringify(formatThree()), signRelease(Buffer.from("x"), keys.privateKey))),
    ...signedPair(SIX_FOUR) });
  await assert.rejects(installer.latestRelease(DEFAULT_CONTENT_URL, "stable", forged.options), /not signed by the Wingman release key/);
  assert.equal(forged.reads.length, 1, "no fall back past a bad envelope");
});

// --- Over HTTP: both layouts on one server, as a mirror serves them ---------

// Serves { "path under /content/": bytes }. redirects: { path: absolute url }.
async function server(t, files, { redirects = {} } = {}) {
  const requests = [];
  const listener = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    requests.push({ path, headers: request.headers });
    if (redirects[path]) { response.writeHead(302, { location: redirects[path] }); return response.end(); }
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  return { base: `http://127.0.0.1:${listener.address().port}/content/`, requests };
}

const FILES = { "src/main.js": "// Wingman", "package.json": "{\"name\":\"Wingman\",\"type\":\"module\"}", "docs/a.txt": "a", ...installerSources() };

// A release published both ways: the format-2 tree and, under releases/, a
// format-3 envelope whose source archive is a release asset.
function publishedBothWays({ channel = "stable", tag = "v27.1.0", commit = "abcdef1234567", archived } = {}) {
  const tree = releaseFiles(FILES, { keys, channel, version: "27.1.0", commit, archived });
  const manifest = JSON.parse(tree[`channels/${channel}.json`]);
  const asset = `source-${manifest.source.sha256}.zip`;
  const envelope = signedEnvelope(releaseManifest(manifest, { tag, files: { [manifest.source.file]: asset } }), keys.privateKey);
  return { tree, manifest, assetPath: `releases/download/${tag}/${asset}`, envelope: { [`releases/${channel}.json`]: Buffer.from(envelope) } };
}

function folder(t) {
  const directory = mkdtempSync(join(tmpdir(), "wingman-envelope-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return directory;
}
const quiet = { report: installer.silentReporter, publicKeys, platformKey: "test-none", install: async (directory) => mkdirSync(join(directory, "node_modules")) };

test("the installer installs a format-3 release from its asset, and its own installer follows the same envelope", async (t) => {
  const release = publishedBothWays();
  const zip = release.tree[release.manifest.source.file];
  // The format-2 tree holds only its manifests: the archive is the asset's.
  const site = await server(t, { ...release.envelope, [release.assetPath]: zip });
  const target = join(folder(t), "Wingman");
  const result = await installer.install({ directory: target, base: site.base, ...quiet });
  assert.equal(result.status, "installed");
  assert.equal(result.version, "27.1.0");
  for (const [path, content] of Object.entries(FILES)) assert.equal(readFileSync(join(target, ...path.split("/")), "utf8"), content, path);
  assert.deepEqual(site.requests.map((request) => request.path), ["releases/stable.json", release.assetPath],
    "one envelope (the release's installer reads it from the cache) and one archive");
  // #826: what an install writes keeps 6.4's shape.
  assert.deepEqual(JSON.parse(readFileSync(join(target, "release.json"), "utf8")),
    { version: "27.1.0", commit: "abcdef1234567", releasedAt: "2026-11-20T10:00:00.000Z", channel: "stable" });
});

test("a tampered archive is refused from either host, and nothing is installed", async (t) => {
  const release = publishedBothWays();
  const zip = release.tree[release.manifest.source.file];
  const bad = Buffer.from(zip);
  bad[bad.length - 30] ^= 0xff;
  // From a release asset (format 3).
  const fromAsset = await server(t, { ...release.envelope, [release.assetPath]: bad });
  const parent = folder(t);
  await assert.rejects(installer.install({ directory: join(parent, "Wingman"), base: fromAsset.base, ...quiet }), /did not match its signed checksum/);
  // From the format-2 tree.
  const fromTree = await server(t, { ...release.tree, [release.manifest.source.file]: bad });
  await assert.rejects(installer.install({ directory: join(parent, "Wingman"), base: fromTree.base, ...quiet }), /did not match its signed checksum/);
  assert.deepEqual(readdirSync(parent), []);

  // The updater refuses it the same way from either address.
  const parsedThree = readEnvelope(release.envelope["releases/stable.json"], "stable", { publicKeys, assetBase: updateSources(fromAsset.base).assets });
  const parsedTwo = parseChannelManifest(release.tree["channels/stable.json"], "stable");
  for (const [source, base] of [[parsedThree.source, fromAsset.base], [parsedTwo.source, fromTree.base]]) {
    const path = join(parent, "source.zip");
    await assert.rejects(downloadRelease(source, path, { baseUrl: base }), /did not match its signed checksum/);
    assert.equal(existsSync(path) || existsSync(`${path}.part`), false);
  }
  assert.ok(parsedThree.source.url.startsWith(updateSources(fromAsset.base).assets));
});

test("downloads follow a redirect to another host, as release assets do, and send no credentials", async (t) => {
  const payload = Buffer.from("release asset bytes");
  // The asset host (release-assets.githubusercontent.com in real life) on its own port.
  const assetHost = await server(t, { "asset.bin": payload });
  const front = await server(t, {}, { redirects: { "releases/download/v1/asset.bin": `${assetHost.base}asset.bin` } });
  const url = `${front.base}releases/download/v1/asset.bin`;
  assert.deepEqual(await downloadBuffer(url), payload);
  for (const request of [...front.requests, ...assetHost.requests]) {
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
  }
  // The installer's fetch, too.
  assert.deepEqual(await installer.download(url, 1000, { curl: () => null }), payload);
  // curl (Windows, and the installer's fallback) follows redirects, HTTPS
  // only from HTTPS, and never sends credentials to the next host.
  const args = curlArgs("https://github.com/x/y/releases/download/t/a.zip", "out", { platform: "win32" });
  assert.ok(args.includes("--location"));
  assert.equal(args[args.indexOf("--proto-redir") + 1], "=https");
  const installerText = readFileSync(new URL("../site/public/install.mjs", import.meta.url), "utf8");
  for (const text of [args.join(" "), installerText]) {
    assert.doesNotMatch(text, /--location-trusted|--user\b|--netrc|Authorization:/);
  }
  assert.match(installerText, /"--location", "--max-redirs", "5"/);
});

test("the dictation model comes from its release, and from the release tree only where the release does not have it", async (t) => {
  const contents = { "encoder.onnx": Buffer.from("encoder"), "decoder.onnx": Buffer.from("decoder"), "joiner.onnx": Buffer.from("joiner"), "tokens.txt": Buffer.from("tokens") };
  const manifest = { id: "test-model", name: "Test", license: "test", roles: { encoder: "encoder.onnx", decoder: "decoder.onnx", joiner: "joiner.onnx", tokens: "tokens.txt" },
    files: Object.entries(contents).map(([file, bytes]) => ({ file, size: bytes.length, sha256: sha(bytes) })) };
  assert.deepEqual(modelBaseUrls(manifest, {}), [`${RELEASE_ASSET_URL}model-test-model/`, `${DEFAULT_CONTENT_URL}models/test-model/`]);
  assert.deepEqual(modelBaseUrls({ ...manifest, id: "parakeet-unified-en-0.6b-int8" }, {})[0],
    "https://github.com/cobysmckinney/EDITH/releases/download/model-parakeet-unified-en-0.6b-int8/", "the release-assets workflow's tag");
  const fetching = (served) => {
    const reads = [];
    const retrieve = async (url, onChunk) => {
      reads.push(url);
      if (!served[url]) throw missing(url);
      onChunk(served[url]);
      return served[url].length;
    };
    return { reads, downloads: { retrieve } };
  };
  const [release, tree] = modelBaseUrls(manifest, {});
  const at = (base) => Object.fromEntries(Object.entries(contents).map(([file, bytes]) => [`${base}${file}`, bytes]));
  // From the release.
  const fromRelease = fetching({ ...at(release), ...at(tree) });
  await downloadModel(manifest, { directory: join(folder(t), "m"), downloads: fromRelease.downloads });
  assert.ok(fromRelease.reads.every((url) => url.startsWith(release)));
  // No release yet: one "not found", then the release tree for every file.
  const fallback = fetching(at(tree));
  await downloadModel(manifest, { directory: join(folder(t), "m"), downloads: fallback.downloads });
  assert.deepEqual(fallback.reads, [`${release}encoder.onnx`, ...Object.keys(contents).map((file) => `${tree}${file}`)]);
  // A tampered file from the release is refused, not fetched again elsewhere.
  const tampered = fetching({ ...at(release), [`${release}joiner.onnx`]: Buffer.from("joinex"), ...at(tree) });
  await assert.rejects(downloadModel(manifest, { directory: join(folder(t), "m"), downloads: tampered.downloads }), /joiner\.onnx did not match/);
  assert.equal(tampered.reads.filter((url) => url.startsWith(tree)).length, 0);
});

test("a format-3 release's stamp keeps the shape 6.4 reads", (t) => {
  const directory = folder(t);
  writeReleaseStamp(directory, readEnvelope(Buffer.from(signedEnvelope(formatThree(), keys.privateKey)), "stable", { publicKeys }));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(directory, "release.json"), "utf8"))), ["version", "commit", "releasedAt", "channel"]);
});
