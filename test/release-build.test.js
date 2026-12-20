// The release workflow's build
// (docs/github-releases-plan.md 3.2 and 5.1): --stage/--seal
// (scripts/release-build.js), the manifests signed in their own job
// (scripts/release-sign.js), the candidate served from this computer in
// both layouts (scripts/release-candidate.js) and the GitHub release made
// with gh (scripts/release-github.js).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { temporaryFolder, removeTree } from "./helpers/fixture-home.js";
import { join } from "node:path";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { parseChannelManifest } from "../src/update/release.js";
import { DEFAULT_CONTENT_URL, DEFAULT_RELEASES_URL, readEnvelope, updateSources } from "../src/update/release-envelope.js";
import { channelManifest } from "../src/update/updater.js";
import { downloadBuffer } from "../src/update/transport.js";
import * as installer from "../site/public/install.mjs";
import { assertSigned, depsAssetName, depsTag, sealRelease, signingCatalog, sourceAssetName } from "../scripts/release-build.js";
import { checksums, datedManifest, readReleaseKey, signReleaseFolder, signUnsigned } from "../scripts/release-sign.js";
import { bridgeTest, candidateRoutes, checkActive, LIVE_BRIDGE_BASE, serveCandidate } from "../scripts/release-candidate.js";
import { compareAssets, discardRelease, draftRelease, plannedAssets, publishRelease, readChecksums, releaseBody } from "../scripts/release-github.js";

const keys = generateReleaseKeyPair();
const publicKeys = [keys.publicKey];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const FINGERPRINT = "f".repeat(64);
const COMMIT = "abcdef123456";
const quiet = () => {};

// A staged release (what --stage leaves) with one script to sign, a
// dependencies archive built here for win32-x64, and linux-x64 reused from a
// published deps release.
function stagedRelease(t, { channel = "beta", tag = "nightly-20261212" } = {}) {
  const out = temporaryFolder("orion-stage-", t);
  const files = { "install.ps1": "Write-Output 'hi'\n", "src/main.js": "console.log('main');\n", "src/update/release-envelope.js": "// reader\n", "package.json": "{}\n" };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(out, "tree", ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(out, "tree", ...path.split("/")), content);
  }
  const built = Buffer.from("PK\x03\x04 win32 modules");
  const builtSha = sha(built);
  const builtFile = `modules/${FINGERPRINT}-win32-x64-${builtSha.slice(0, 16)}.zip`;
  mkdirSync(join(out, "modules"));
  writeFileSync(join(out, ...builtFile.split("/")), built);
  const reusedSha = "c".repeat(64);
  const stage = {
    channel, version: "27.2.0-beta.20261212", commit: COMMIT, tag, previousCommit: "0123456789ab", notes: "- A change",
    paths: Object.keys(files), fingerprint: FINGERPRINT,
    builds: {
      "win32-x64": { file: builtFile, size: built.length, sha256: builtSha, asset: `${depsTag(FINGERPRINT)}/${depsAssetName("win32-x64", builtSha)}` },
      "linux-x64": { file: `modules/${FINGERPRINT}-linux-x64-${reusedSha.slice(0, 16)}.zip`, size: 42, sha256: reusedSha,
        asset: `${depsTag(FINGERPRINT)}/${depsAssetName("linux-x64", reusedSha)}` },
    },
    built: [builtFile],
  };
  writeFileSync(join(out, "stage.json"), JSON.stringify(stage));
  return { out, stage, files, built };
}

function signedRelease(t, options) {
  const staged = stagedRelease(t, options);
  const sealed = sealRelease({ out: staged.out, log: quiet });
  signReleaseFolder(join(staged.out, "release"), keys.privateKey, { now: Date.parse("2026-12-12T11:00:00Z"), publicKeys });
  return { ...staged, ...sealed, release: join(staged.out, "release"), deps: join(staged.out, "deps") };
}

test("the signing catalog lists the release's PowerShell scripts, relative to itself", () => {
  const catalog = signingCatalog(["install.ps1", "src/main.js", "scripts/Orion.psm1", "scripts/Orion.psd1", "site/public/install.sh"]);
  assert.deepEqual(catalog.trim().split("\n"), [join("tree", "install.ps1"), join("tree", "scripts", "Orion.psm1"), join("tree", "scripts", "Orion.psd1")]);
});

test("--seal writes the source asset, the new dependencies archive and the unsigned manifest with its assets", (t) => {
  const { out, stage } = stagedRelease(t);
  const sealed = sealRelease({ out, log: quiet });
  assert.equal(readFileSync(join(out, "release", sourceAssetName(sealed.source.sha256))).length, sealed.source.size);
  assert.deepEqual(readFileSync(join(out, "deps", depsAssetName("win32-x64", stage.builds["win32-x64"].sha256))), readFileSync(join(out, ...stage.built[0].split("/"))));
  const written = JSON.parse(readFileSync(join(out, "release", "unsigned.json"), "utf8"));
  assert.deepEqual(written, JSON.parse(JSON.stringify(sealed.unsigned)));
  assert.equal(written.tag, "nightly-20261212");
  assert.equal(written.depsTag, `deps-${"f".repeat(12)}-r4`);
  assert.equal(written.manifest.releasedAt, undefined, "dates are set when it is signed");
  assert.deepEqual(written.manifest.files.map(([path]) => path), stage.paths);
  assert.deepEqual(written.assets, {
    [sealed.source.file]: sourceAssetName(sealed.source.sha256),
    [stage.builds["win32-x64"].file]: stage.builds["win32-x64"].asset,
    [stage.builds["linux-x64"].file]: stage.builds["linux-x64"].asset,
  });
  assert.equal(written.manifest.modules.builds["win32-x64"].asset, undefined, "the manifest keeps format 2's fields only");
  // deps/ is always there, so the workflow artifact of release/ and deps/ keeps both folders.
  removeTree(join(out, "modules"));
  const reused = JSON.parse(readFileSync(join(out, "stage.json"), "utf8"));
  writeFileSync(join(out, "stage.json"), JSON.stringify({ ...reused, built: [] }));
  assert.equal(sealRelease({ out, log: quiet }).unsigned.depsTag, undefined);
  assert.ok(existsSync(join(out, "deps", "README.txt")));
});

test("--seal refuses a tree that cannot read the format-3 release it would become", (t) => {
  const { out, stage } = stagedRelease(t);
  writeFileSync(join(out, "stage.json"), JSON.stringify({ ...stage, paths: stage.paths.filter((path) => path !== "src/update/release-envelope.js") }));
  assert.throws(() => sealRelease({ out, log: quiet }), /has no src\/update\/release-envelope\.js/);
});

test("--seal preserves the bundled reader's Node floor and refuses changed application bytes", (t) => {
  const { out, stage } = stagedRelease(t);
  const path = "src/orion.js", code = "export const modules = {};\n";
  stage.paths = stage.paths.filter((file) => file !== "src/update/release-envelope.js").concat(path);
  stage.minimumNode = 22;
  stage.applicationDigest = sha(code);
  writeFileSync(join(out, "tree", path), code);
  writeFileSync(join(out, "stage.json"), JSON.stringify(stage));
  const { unsigned } = sealRelease({ out, log: quiet });
  assert.equal(unsigned.manifest.minimumNode, stage.minimumNode);
  assert.deepEqual(unsigned.manifest.files.find(([name]) => name === path), [path, stage.applicationDigest, Buffer.byteLength(code)]);
  writeFileSync(join(out, "tree", path), "changed");
  assert.throws(() => sealRelease({ out, log: quiet }), /staged application bundle changed/);
});

test("--seal --sign refuses a script without a valid signature, naming it", (t) => {
  const { out } = stagedRelease(t);
  assert.throws(() => sealRelease({ out, mode: "required", verify: () => false, log: quiet }), /1 PowerShell script is not validly signed: .*install\.ps1/);
  const checked = [];
  sealRelease({ out, mode: "required", verify: (path) => { checked.push(path); return true; }, log: quiet });
  assert.deepEqual(checked, [join(out, "tree", "install.ps1")], "only the scripts are checked");
  assert.throws(() => assertSigned(["a.ps1", "b.ps1"], () => false), /2 PowerShell scripts are not validly signed: a\.ps1, b\.ps1/);
});

test("both manifests are signed at once, open as copies open them, and carry the same dates", (t) => {
  const { release, stage } = signedRelease(t);
  const now = Date.parse("2026-12-12T11:00:00Z");
  const formatTwo = parseChannelManifest(readFileSync(join(release, "beta.json")), "beta");
  assert.equal(formatTwo.releasedAt, new Date(now).toISOString());
  assert.equal(formatTwo.version, stage.version);
  const envelope = readEnvelope(readFileSync(join(release, "beta.release.json")), "beta", { publicKeys });
  assert.equal(envelope.releasedAt, formatTwo.releasedAt);
  assert.equal(envelope.expires, formatTwo.expires);
  assert.equal(envelope.assets.tag, "nightly-20261212");
  assert.match(envelope.source.url, /^https:\/\/github\.com\/cobysmckinney\/orion\/releases\/download\/nightly-20261212\/source-[0-9a-f]{64}\.zip$/);
  assert.match(envelope.modules.builds["win32-x64"].url, /\/releases\/download\/deps-ffffffffffff-r4\/modules-win32-x64-[0-9a-f]{16}\.zip$/);
  const sums = readChecksums(readFileSync(join(release, "SHA256SUMS"), "utf8"));
  assert.deepEqual(Object.keys(sums), ["beta.json", "beta.json.sig", "beta.release.json", sourceAssetName(envelope.source.sha256)]);
  assert.equal(checksums(release), readFileSync(join(release, "SHA256SUMS"), "utf8"));
  // The order of format 2's keys is the one releases have always had.
  assert.deepEqual(Object.keys(datedManifest({ format: 2, name: "EDITH", channel: "beta", version: "1", commit: "a", notes: "", files: [], source: {}, modules: {} }, now)),
    ["format", "name", "channel", "version", "commit", "releasedAt", "expires", "notes", "files", "source", "modules"]);
});

test("a key the app does not trust signs nothing, and the key comes from the environment once", (t) => {
  const { out } = stagedRelease(t);
  const { unsigned } = sealRelease({ out, log: quiet });
  const other = generateReleaseKeyPair();
  assert.throws(() => signUnsigned(unsigned, other.privateKey, { publicKeys }), /does not match the public key/);
  const env = { EDITH_RELEASE_KEY_PEM: keys.privateKey };
  assert.equal(readReleaseKey(env), keys.privateKey);
  assert.equal(env.EDITH_RELEASE_KEY_PEM, undefined, "removed once read");
  assert.throws(() => readReleaseKey({ EDITH_RELEASE_KEY: join(out, "missing.pem") }), /No release key/);
});

test("the candidate is served in both layouts: copies from 27.1 and 6.4 read it, and a reused archive redirects to GitHub", async (t) => {
  const { release, deps, unsigned } = signedRelease(t);
  const routes = candidateRoutes(release, deps);
  const linux = unsigned.manifest.modules.builds["linux-x64"];
  assert.deepEqual(routes.get(`/${linux.file}`), { redirect: `https://github.com/cobysmckinney/orion/releases/download/${unsigned.assets[linux.file]}` });
  const { base, server } = await serveCandidate(routes);
  t.after(() => server.close());
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  // The updater (27.x): the envelope, then the files under releases/download/.
  const manifest = await channelManifest("beta", { baseUrl: base, publicKeys, download: downloadBuffer });
  assert.equal(manifest.commit, COMMIT);
  assert.equal(manifest.source.url, `${base}releases/download/nightly-20261212/${sourceAssetName(manifest.source.sha256)}`);
  const source = await downloadBuffer(manifest.source.url, { maxBytes: 10_000_000 });
  assert.equal(sha(source), manifest.source.sha256);
  // The website's installer reads the same.
  assert.equal((await installer.latestRelease(base, "beta", { publicKeys })).commit, COMMIT);
  // Copies up to 6.4: the format-2 manifest and files at their format-2 paths.
  const formatTwo = await downloadBuffer(`${base}channels/beta.json`, { maxBytes: 4_000_000 });
  assert.deepEqual(formatTwo, readFileSync(join(release, "beta.json")));
  assert.equal(sha(await downloadBuffer(`${base}${manifest.source.file}`, { maxBytes: 10_000_000 })), manifest.source.sha256);
  const redirect = await fetch(`${base}${linux.file}`, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  for (const missing of ["channels/stable.json", "releases/stable.json", "release/beta.json", "unsigned.json", "releases/download/x/unsigned.json"]) {
    assert.equal((await fetch(`${base}${missing}`)).status, 404, missing);
  }
});

test("check-active reads the channel's commit from versions/active.json", (t) => {
  const folder = temporaryFolder("orion-active-", t);
  mkdirSync(join(folder, "versions"));
  writeFileSync(join(folder, "versions", "active.json"), JSON.stringify({ channel: "beta", stable: "111111111111", beta: COMMIT }));
  assert.equal(checkActive(folder, "beta", `${COMMIT}7890abcdef1234567890abcdef12`), COMMIT);
  assert.throws(() => checkActive(folder, "stable", COMMIT), /names 111111111111 for stable, not abcdef123456/);
  assert.throws(() => checkActive(join(folder, "missing"), "beta", COMMIT), /no readable versions\/active\.json/);
});

// A fake gh over releases held in memory.
function fakeGitHub(releases = new Map()) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === "api") return [...releases.values()].map((release) => JSON.stringify(release)).join("\n");
    const [, command, tag] = args;
    if (command === "create") releases.set(tag, { id: releases.size + 1, tag, draft: args.includes("--draft"), prerelease: args.includes("--prerelease"), assets: [] });
    if (command === "upload") {
      const release = releases.get(tag);
      for (const path of args.slice(3).filter((arg) => !arg.startsWith("--") && arg !== "cobysmckinney/orion")) {
        const bytes = readFileSync(path);
        const name = path.split(/[\\/]/).at(-1);
        release.assets = release.assets.filter((asset) => asset.name !== name).concat({ name, size: bytes.length, digest: `sha256:${sha(bytes)}` });
      }
    }
    if (command === "edit") releases.get(tag).draft = !args.includes("--draft=false");
    if (command === "delete") releases.delete(tag);
    return "";
  };
  return { gh, calls, releases };
}

test("draft uploads every asset and the new dependencies archive to drafts, checked by size and SHA-256", (t) => {
  const { release, deps } = signedRelease(t);
  const github = fakeGitHub();
  const body = join(release, "..", "body.md");
  writeFileSync(body, "- A change\n");
  const target = "a".repeat(40);
  assert.deepEqual(draftRelease({ release, deps, target, title: "Orion 27.2 beta", bodyFile: body, gh: github.gh, log: quiet }),
    { tag: "nightly-20261212", depsTag: "deps-ffffffffffff-r4" });
  const nightly = github.releases.get("nightly-20261212");
  assert.equal(nightly.draft, true);
  assert.equal(nightly.prerelease, true);
  assert.deepEqual(nightly.assets.map((asset) => asset.name).sort(), [...Object.keys(readChecksums(readFileSync(join(release, "SHA256SUMS"), "utf8"))), "SHA256SUMS"].sort());
  assert.deepEqual(github.releases.get("deps-ffffffffffff-r4").assets.map((asset) => asset.name), [depsAssetName("win32-x64", plannedAssets(release, deps).unsigned.manifest.modules.builds["win32-x64"].sha256)]);
  const create = github.calls.find((args) => args[1] === "create" && args[2] === "nightly-20261212");
  assert.deepEqual(create.slice(create.indexOf("--target"), create.indexOf("--target") + 2), ["--target", target]);
  assert.ok(create.includes("--notes-file"));
  assert.throws(() => draftRelease({ release, deps, target: "main", title: "x", bodyFile: body, gh: github.gh, log: quiet }), /--target must be the full commit/);
  // A published release never changes; a published deps release holding the same file is reused.
  github.releases.get("nightly-20261212").draft = false;
  assert.throws(() => draftRelease({ release, deps, target, title: "x", bodyFile: body, gh: github.gh, log: quiet }), /nightly-20261212 is already published/);
});

test("a dry run's drafts are deleted, a published release is not; publish makes the deps release public first", (t) => {
  const { release, deps } = signedRelease(t);
  const body = join(release, "..", "body.md");
  writeFileSync(body, "notes\n");
  const github = fakeGitHub();
  draftRelease({ release, deps, target: "b".repeat(40), title: "t", bodyFile: body, gh: github.gh, log: quiet });
  github.releases.get("deps-ffffffffffff-r4").draft = false;
  discardRelease({ release, gh: github.gh, log: quiet });
  assert.deepEqual([...github.releases.keys()], ["deps-ffffffffffff-r4"], "the draft went; the published deps release stayed");
  assert.equal(github.calls.filter((args) => args[1] === "delete").every((args) => !args.includes("--cleanup-tag")), true, "a tag is never deleted");

  const again = fakeGitHub();
  draftRelease({ release, deps, target: "b".repeat(40), title: "t", bodyFile: body, gh: again.gh, log: quiet });
  publishRelease({ release, gh: again.gh, log: quiet });
  const edits = again.calls.filter((args) => args[1] === "edit").map((args) => args[2]);
  assert.deepEqual(edits, ["deps-ffffffffffff-r4", "nightly-20261212"]);
  assert.ok(again.calls.find((args) => args[1] === "edit" && args[2] === "nightly-20261212").includes("--latest=false"), "a beta is never Latest");
  // A re-run after a later step failed finds it published with these assets: done, nothing edited (#987).
  const edited = again.calls.length;
  const said = [];
  publishRelease({ release, gh: again.gh, log: (line) => said.push(line) });
  assert.deepEqual(said, ["nightly-20261212 is already published and holds this release's assets."]);
  assert.equal(again.calls.slice(edited).some((args) => args[0] !== "api"), false, "nothing is changed");
  // Published, but not as this release: refused.
  const nightly = again.releases.get("nightly-20261212");
  const [first, ...rest] = nightly.assets;
  nightly.assets = [{ ...first, digest: `sha256:${"0".repeat(64)}` }, ...rest];
  assert.throws(() => publishRelease({ release, gh: again.gh, log: quiet }), /already published, and not as this release: .* has digest sha256:0+/);
  nightly.assets = [first, ...rest];
  nightly.prerelease = false;
  assert.throws(() => publishRelease({ release, gh: again.gh, log: quiet }), /not as this release: it is not a pre-release/);
  again.releases.delete("nightly-20261212");
  assert.throws(() => publishRelease({ release, gh: again.gh, log: quiet }), /nightly-20261212 is not a draft release\./);
});

test("a stable published by an earlier attempt is left as it is, so the re-run records it", (t) => {
  const { release, deps } = signedRelease(t, { channel: "stable", tag: "v27.2.0" });
  const body = join(release, "..", "body.md");
  writeFileSync(body, "notes\n");
  const github = fakeGitHub();
  draftRelease({ release, deps, target: "b".repeat(40), title: "t", bodyFile: body, gh: github.gh, log: quiet });
  publishRelease({ release, gh: github.gh, log: quiet });
  assert.ok(github.calls.find((args) => args[1] === "edit" && args[2] === "v27.2.0").includes("--latest"));
  assert.equal(github.releases.get("v27.2.0").draft, false);
  const before = github.calls.length;
  publishRelease({ release, gh: github.gh, log: quiet });
  assert.equal(github.calls.slice(before).filter((args) => args[1] === "edit").length, 0);
  github.releases.get("v27.2.0").assets.pop();
  assert.throws(() => publishRelease({ release, gh: github.gh, log: quiet }), /v27\.2\.0 is already published, and not as this release: .* is missing/);
});

test("assets on GitHub are compared by size and digest", () => {
  const planned = [{ tag: "v1", name: "a.zip", size: 3, sha256: "a".repeat(64) }];
  assert.deepEqual(compareAssets(planned, { assets: [{ name: "a.zip", size: 3, digest: `sha256:${"a".repeat(64)}` }] }), []);
  assert.match(compareAssets(planned, { assets: [] })[0], /missing/);
  assert.match(compareAssets(planned, { assets: [{ name: "a.zip", size: 4, digest: null }] })[0], /4 bytes, not 3/);
  assert.match(compareAssets(planned, { assets: [{ name: "a.zip", size: 3, digest: `sha256:${"b".repeat(64)}` }] })[0], /digest/);
  assert.throws(() => readChecksums("abc  a.zip\n"), /SHA256SUMS/);
});

test("the release body comes from release-notes.js when there is one, else from the commits", () => {
  assert.equal(releaseBody({ channel: "beta", version: "1", notesBody: () => "## Notes\n" }), "## Notes\n");
  const asked = [];
  const body = releaseBody({ channel: "beta", version: "1", since: null, notesBody: () => null, git: (...args) => { asked.push(args); return "First\nSecond"; } });
  assert.equal(body, "- First\n- Second\n");
  assert.deepEqual(asked, [["log", "--no-merges", "--format=%s", "-1", "HEAD"]]);
});

test("the bridge test installs a bridge target with its own installer, then updates it with its own code to the candidate", (t) => {
  const folder = temporaryFolder("orion-bridge-", t);
  const state = join(folder, "state");
  mkdirSync(state);
  writeFileSync(join(state, "bridge.json"), JSON.stringify({ targets: { stable: { commit: "ebf3893fa462" }, beta: { commit: "b96b4cdf92a0" } }, keep: [] }));
  const calls = [];
  const copy = join(folder, "work", "copy");
  const run = (command, args, options) => {
    calls.push([command, args, options.env?.EDITH_UPDATE_URL ?? null]);
    if (command === "git") return { status: 0, stdout: "// 6.4's install.mjs" };
    if (args[1] === "--dir") {
      mkdirSync(join(copy, "versions"), { recursive: true });
      writeFileSync(join(copy, "release.json"), JSON.stringify({ version: "6.4.0", commit: "ebf3893fa462" }));
      return { status: 0 };
    }
    writeFileSync(join(copy, "versions", "active.json"), JSON.stringify({ channel: "beta", beta: COMMIT }));
    return { status: 0 };
  };
  const base = "http://127.0.0.1:5000/";
  assert.equal(bridgeTest({ state, channel: "beta", base, commit: COMMIT, work: join(folder, "work"), run, log: quiet }), COMMIT);
  assert.deepEqual(calls[0], ["git", ["show", "b96b4cdf92a0:site/public/install.mjs"], null], "the beta target's own installer");
  assert.deepEqual(calls[1][1].slice(1), ["--dir", copy, "--channel", "beta", "--base", LIVE_BRIDGE_BASE], "from the live /content/ tree");
  assert.deepEqual([calls[2][1].slice(1), calls[2][2]], [["update", "--channel", "beta"], base], "its own update, pointed at the candidate");
  assert.equal(readFileSync(join(folder, "work", "bridge-install.mjs"), "utf8"), "// 6.4's install.mjs");
  const stale = (command, args, options) => (command === "git" || args[1] === "--dir" ? run(command, args, options) : { status: 0 });
  rmSync(join(copy, "versions", "active.json"));
  assert.throws(() => bridgeTest({ state, channel: "stable", base, commit: COMMIT, work: join(folder, "work"), run: stale, log: quiet }), /no readable versions\/active\.json/);
  // The default address by name is still read as format 2 only; a mirror is passed as given.
  for (const [bridgeBase, expected] of [[DEFAULT_CONTENT_URL, LIVE_BRIDGE_BASE], ["http://127.0.0.1:9/content/", "http://127.0.0.1:9/content/"]]) {
    calls.length = 0;
    bridgeTest({ state, channel: "beta", base, commit: COMMIT, work: join(folder, "work"), bridgeBase, run, log: quiet });
    assert.equal(calls[1][1].at(-1), expected);
  }
});

// #926: once /content/'s bridge target is 27.1 or later, its installer reads
// format 3 at the default address, where the next release is.
test("the bridge's address reaches /content/'s format-2 manifests, never the website's format-3 releases", async (t) => {
  assert.equal(new URL(LIVE_BRIDGE_BASE).href, DEFAULT_CONTENT_URL, "the same server and folder");
  for (const sources of [updateSources(LIVE_BRIDGE_BASE), installer.updateSources(LIVE_BRIDGE_BASE)]) {
    assert.equal(new URL(sources.releases).href, `${DEFAULT_CONTENT_URL}releases/`);
  }
  const { release } = signedRelease(t, { channel: "stable", tag: "v27.2.0" });
  const served = new Map(["stable.json", "stable.json.sig"].map((name) => [`${DEFAULT_CONTENT_URL}channels/${name}`, readFileSync(join(release, name))]));
  const read = [];
  const fetchImpl = async (url) => {
    const address = new URL(url).href; // what the server is asked for
    read.push(address);
    return served.has(address) ? new Response(served.get(address)) : new Response("missing", { status: 404 });
  };
  const found = await installer.latestRelease(LIVE_BRIDGE_BASE, "stable", { publicKeys, fetchImpl, curl: () => null, now: () => Date.parse("2026-12-13") });
  assert.equal(found.commit, COMMIT);
  assert.deepEqual(read.filter((address) => address.startsWith(DEFAULT_RELEASES_URL)), [], "no format-3 release is read");
});
