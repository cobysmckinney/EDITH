// Updates that need a newer Node.js wait (#833): each release names the
// oldest Node.js it starts on in its signed manifest, and a copy that starts
// on an older one does not stage it, and says why. macOS and Linux on a
// Node.js the next release will not start on see one notice. Every server
// and key here is local.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MINIMUM_NODE_MAJOR, NEXT_MINIMUM_NODE_MAJOR, launcherNodeVersion, nextNodeNotice, nodeMajor, releaseNodeHold } from "../src/node-floor.js";
import { checkedManifest, currentRelease } from "../src/update/release.js";
import { parseChannelManifest as parseChannelManifest64 } from "./fixtures/wingman-6.4/release.js";
import { checkChannel } from "../src/update/updater.js";
import { installRelease } from "../src/update/install-release.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { signManifest } from "../scripts/release-manifests.js";
import { releaseNodeFloor, unsignedRelease } from "../scripts/release-build.js";
import { createUpdateController } from "../src/desktop/updates.js";
import { desktopEnvironment } from "../src/desktop/launch.js";
import { updateStatus } from "../src/desktop/renderer/updates-view.js";
import { versionPath } from "../src/update/versions.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const keys = generateReleaseKeyPair();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const DAY = 24 * 60 * 60 * 1000;

function temporaryFolder(t, prefix) {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return folder;
}

// A format-2 channel manifest as the release build writes it.
function manifest(fields = {}) {
  const content = Buffer.from("// release");
  const releasedAt = "2027-04-01T00:00:00.000Z";
  return { format: 2, name: "EDITH", channel: "stable", version: "27.2.0", commit: "bbbbbbbbbbbb", releasedAt,
    expires: new Date(Date.parse(releasedAt) + 180 * DAY).toISOString(), notes: "Next release", files: [["src/main.js", sha(content), content.length]], modules: null, ...fields };
}

test("the floor and the notice: Node.js 22 starts 27.1, and macOS and Linux below 24 hear about the next release", () => {
  assert.equal(MINIMUM_NODE_MAJOR, 22, "27.1 still starts on Node.js 22; the release after it raises the floor");
  assert.equal(NEXT_MINIMUM_NODE_MAJOR, 24);
  assert.deepEqual(["24.1.0", "v22.13.0", "22", "", undefined, "x"].map(nodeMajor), [24, 22, null, null, null, null]);
  const notice = "The next Wingman release needs Node.js 24. Install it from nodejs.org.";
  for (const platform of ["linux", "darwin"]) {
    assert.equal(nextNodeNotice("22.13.0", { platform }), notice, platform);
    assert.equal(nextNodeNotice("23.11.1", { platform }), notice, platform);
    assert.equal(nextNodeNotice("24.0.0", { platform }), null, platform);
    assert.equal(nextNodeNotice(null, { platform }), null, "not known: nothing said");
  }
  assert.equal(nextNodeNotice("22.13.0", { platform: "win32" }), null, "Windows runs on the desktop runtime's Node.js");
});

test("the Node.js that starts Wingman: the launcher's, never the desktop runtime's", () => {
  const plain = { versions: { node: "22.14.0" } }, electron = { versions: { node: "24.21.0", electron: "44.4.5" } };
  assert.equal(launcherNodeVersion({ platform: "linux", env: {}, proc: plain }), "22.14.0");
  assert.equal(launcherNodeVersion({ platform: "linux", env: { WINGMAN_LAUNCHER_NODE_VERSION: "22.13.0" }, proc: electron }), "22.13.0");
  assert.equal(launcherNodeVersion({ platform: "darwin", env: {}, proc: electron }), null, "Electron's own Node.js is not the launcher's");
  assert.equal(launcherNodeVersion({ platform: "linux", env: { WINGMAN_LAUNCHER_NODE_VERSION: "junk" }, proc: electron }), null);
  assert.equal(launcherNodeVersion({ platform: "win32", env: { WINGMAN_LAUNCHER_NODE_VERSION: "22.13.0" }, proc: plain }), null, "Windows: the release brings its runtime");
  // The desktop is given the launcher's version on macOS and Linux only.
  const linux = desktopEnvironment("/opt/electron", { env: { EDITH_LAUNCHER_NODE_VERSION: "1.0.0" }, platform: "linux", execPath: "/usr/bin/node", nodeVersion: "22.13.0" });
  assert.equal(linux.WINGMAN_LAUNCHER_NODE_VERSION, "22.13.0");
  assert.equal(linux.EDITH_LAUNCHER_NODE_VERSION, undefined);
  const windows = desktopEnvironment("C:\\electron.exe", { env: { WINGMAN_LAUNCHER_NODE_VERSION: "22.13.0" }, platform: "win32", execPath: "node.exe", nodeVersion: "24.21.0" });
  assert.equal(windows.WINGMAN_LAUNCHER_NODE_VERSION, undefined);
});

test("a release that names a newer floor is held, with the reason; one that names none is not", () => {
  const next = { version: "27.2.0", minimumNode: 24 };
  assert.match(releaseNodeHold(next, "22.13.0"), /^Wingman 27\.2 needs Node\.js 24 or newer, and Wingman runs on Node\.js 22\.13\.0 here, so the update waits\. Install the LTS release from https:\/\/nodejs\.org/);
  assert.match(releaseNodeHold(next, "22.13.0", { installing: true }), /so it was not installed\. .*run the installer again\./);
  assert.equal(releaseNodeHold(next, "24.0.0"), null);
  assert.equal(releaseNodeHold(next, "25.1.0"), null);
  assert.equal(releaseNodeHold(next, null), null, "a Node.js that is not known holds nothing");
  assert.equal(releaseNodeHold({ version: "27.1.0", minimumNode: 22 }, "22.13.0"), null);
  assert.equal(releaseNodeHold({ version: "27.1.0" }, "20.0.0"), null, "releases before the field start on Node.js 22");
});

test("the signed manifest's minimumNode is read by 27.1 and ignored by 6.4, so 6.4 still updates (#826)", () => {
  assert.equal(checkedManifest(manifest({ minimumNode: 24 }), "stable", 2).minimumNode, 24);
  assert.equal(checkedManifest(manifest(), "stable", 2).minimumNode, null);
  for (const bad of ["24", 0, 1.5, -1, 1000, null]) {
    assert.throws(() => checkedManifest(manifest({ minimumNode: bad }), "stable", 2), /missing fields or has invalid values/, String(bad));
  }
  // Wingman 6.4's parser takes a manifest that names a floor like any other.
  const old = parseChannelManifest64(Buffer.from(JSON.stringify(manifest({ version: "27.1.0", minimumNode: 22 }))), "stable");
  assert.equal(old.version, "27.1.0");
  assert.equal(old.commit, "bbbbbbbbbbbb");
});

test("the release build writes the floor this tree starts on into the manifest", () => {
  const floorFile = { path: "src/node-floor.js", content: readFileSync(join(ROOT, "src", "node-floor.js")) };
  assert.equal(releaseNodeFloor([floorFile]), MINIMUM_NODE_MAJOR);
  assert.equal(releaseNodeFloor([]), null, "a tree from before the field");
  assert.throws(() => releaseNodeFloor([{ path: "src/node-floor.js", content: Buffer.from("export const MINIMUM_NODE_MAJOR = NODE_24;\n") }]), /does not say MINIMUM_NODE_MAJOR/);
  const stage = { channel: "beta", version: "27.1.5", commit: "c".repeat(12), notes: "n", tag: "v27.1.5", previousCommit: null, fingerprint: "f".repeat(64), builds: {} };
  const source = { file: `source/${"d".repeat(64)}.zip`, size: 10, sha256: "d".repeat(64) };
  const files = [floorFile, { path: "src/main.js", content: Buffer.from("// main") }];
  const { manifest: written } = unsignedRelease(stage, files, source);
  assert.equal(written.minimumNode, MINIMUM_NODE_MAJOR);
  const parsed = checkedManifest({ ...written, releasedAt: "2027-01-01T00:00:00Z", expires: "2027-07-01T00:00:00Z" }, "beta", 2);
  assert.equal(parsed.minimumNode, MINIMUM_NODE_MAJOR, "what the build writes, the updater reads");
});

// The release server's channels/<channel>.json and .sig, served locally.
async function serveManifest(t, value) {
  const signed = signManifest(value, value.channel, keys.privateKey, [keys.publicKey]);
  const files = { [`channels/${value.channel}.json`]: signed.bytes, [`channels/${value.channel}.json.sig`]: Buffer.from(`${signed.signature}\n`) };
  const asked = [];
  const server = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    asked.push(path);
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/content/`, asked };
}

// An installed copy running 27.1.0 on the stable channel.
function installedCopy(t) {
  const root = temporaryFolder(t, "wingman-node-floor-");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "versions"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "27.1.0" }));
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "27.1.0", commit: "aaaaaaaaaaaa", releasedAt: "2027-01-01T00:00:00Z", channel: "stable" }));
  writeFileSync(join(root, "src", "main.js"), "// install folder");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: null, beta: null }));
  return root;
}

test("a copy on Node.js 22 finds the next release but does not stage it, and says why", async (t) => {
  const root = installedCopy(t);
  const server = await serveManifest(t, manifest({ minimumNode: 24 }));
  const options = { baseUrl: server.base, publicKeys: [keys.publicKey] };
  const held = await checkChannel(root, "stable", { ...options, nodeVersion: "22.13.0" });
  assert.equal(held.available, false);
  assert.match(held.held, /Wingman 27\.2 needs Node\.js 24/);
  assert.equal(held.latest.commit, "bbbbbbbbbbbb");
  const ok = await checkChannel(root, "stable", { ...options, nodeVersion: "24.1.0" });
  assert.deepEqual([ok.available, ok.held], [true, null]);
  const windows = await checkChannel(root, "stable", { ...options, nodeVersion: null });
  assert.deepEqual([windows.available, windows.held], [true, null], "no Node.js to compare (Windows): nothing is held");

  // The installer and `src/main.js update`: refused before anything is downloaded.
  const before = server.asked.length;
  await assert.rejects(installRelease({ directory: root, installed: true, channel: "stable", base: server.base, publicKeys: [keys.publicKey],
    prepareRuntime: null, pruneRuntimes: null, nodeVersion: "22.13.0" }), /Wingman 27\.2 needs Node\.js 24 or newer[\s\S]*the update waits/);
  assert.ok(server.asked.slice(before).every((path) => path.startsWith("channels/") || path.startsWith("releases/")), server.asked.slice(before).join(", "));
  assert.equal(existsSync(versionPath(root, "bbbbbbbbbbbb")), false, "nothing was staged");
  const fresh = join(temporaryFolder(t, "wingman-node-floor-new-"), "wingman");
  await assert.rejects(installRelease({ directory: fresh, installed: false, channel: "stable", base: server.base, publicKeys: [keys.publicKey], nodeVersion: "22.13.0" }),
    /it was not installed/);
  assert.equal(existsSync(fresh), false);
});

test("Settings, Updates shows the held release and why, downloads nothing, and carries the notice on macOS and Linux", async (t) => {
  const root = installedCopy(t);
  const latest = { ...manifest({ minimumNode: 24 }), channel: "stable" };
  const asked = [], staged = [];
  const controller = (platform, env) => createUpdateController({ packageRoot: root, root, platform, env: { EDITH_NODE: "/usr/bin/node", ...env },
    check: async (_root, _channel, options) => {
      asked.push(options.nodeVersion);
      const held = releaseNodeHold(latest, options.nodeVersion);
      return { latest, installed: currentRelease(root), available: !held, held };
    },
    stage: async () => { staged.push(true); throw new Error("not expected"); } });
  const linux = controller("linux", { WINGMAN_LAUNCHER_NODE_VERSION: "22.13.0" });
  t.after(() => linux.dispose());
  const view = await linux.checkNow();
  await new Promise((done) => setTimeout(done, 30));
  assert.deepEqual(asked, ["22.13.0"], "the launcher's Node.js is the one compared");
  assert.deepEqual(staged, [], "nothing was downloaded");
  assert.equal(view.available, false);
  assert.match(view.held, /needs Node\.js 24/);
  assert.equal(view.nodeNotice, "The next Wingman release needs Node.js 24. Install it from nodejs.org.");
  const status = updateStatus(view);
  assert.deepEqual([status.state, status.title], ["held", "Wingman 27.2 is available"]);
  assert.equal(status.detail, view.held);
  assert.equal(status.notes.text, "Next release", "its notes show, as for any release on its way");
  // Up to date: the notice follows the status line.
  const current = updateStatus({ ...view, held: null, latest: { ...latest, version: "27.1.0" } });
  assert.equal(current.state, "current");
  assert.match(current.detail, /newest stable release\. The next Wingman release needs Node\.js 24\. Install it from nodejs\.org\.$/);
  // Windows never holds and never shows the notice.
  const windows = controller("win32", { WINGMAN_LAUNCHER_NODE_VERSION: "22.13.0" });
  t.after(() => windows.dispose());
  assert.equal(windows.view().nodeNotice, null);
  assert.doesNotMatch(updateStatus(windows.view()).detail, /Node\.js/);
});
