// What the updater accepts from the release server, and which release each
// channel runs. Every server here is a local fixture; nothing contacts the
// live release server.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { currentRelease } from "../src/update/release.js";
import { activateVersion, checkChannel, pruneVersions, selectChannel, stageVersion } from "../src/update/updater.js";
import { activeVersionRoot, readActive, versionPath } from "../src/update/versions.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const keys = generateReleaseKeyPair();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signed = (bytes) => ({ bytes, signature: Buffer.from(signRelease(bytes, keys.privateKey)) });

// An installed copy (the install folder) of the release `commit`.
function installedCopy(t, { commit = "0123456789ab", releasedAt = "2026-11-01T00:00:00Z" } = {}) {
  const root = temporaryFolder("orion-update-channels-", t);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "5.0.0" }));
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "5.0.0", commit, releasedAt }));
  writeFileSync(join(root, "src", "main.js"), "// installed");
  return root;
}

// A signed channel manifest (format 2), as { "channels/<channel>.json": ..., ".sig": ... }.
function channelFiles(channel, { commit, releasedAt, expires = "2027-05-01T00:00:00Z", version = "5.2.0" }) {
  const content = Buffer.from(`// ${commit}`);
  const manifest = { format: 2, name: "EDITH", channel, version, commit, releasedAt, expires, notes: "",
    files: [["src/main.js", sha(content), content.length]], modules: null };
  const { bytes, signature } = signed(Buffer.from(JSON.stringify(manifest)));
  return { [`channels/${channel}.json`]: bytes, [`channels/${channel}.json.sig`]: signature };
}

// Serves files { "relative/path": Buffer } and records what was asked for.
async function releaseServer(t, files) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    requests.push(path);
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { options: { baseUrl: `http://127.0.0.1:${server.address().port}/content/`, publicKeys: [keys.publicKey] }, requests, files };
}

const NOW = Date.parse("2026-11-26T00:00:00Z");

test("on beta, an expired manifest of one channel leaves the other channel's release", async (t) => {
  const root = installedCopy(t);
  const expired = "2026-11-01T00:00:00Z";
  const stable = channelFiles("stable", { commit: "abcdef123456", releasedAt: "2026-11-25T00:00:00Z" });
  const oldBeta = channelFiles("beta", { commit: "beefbeef1234", releasedAt: "2026-05-01T00:00:00Z", expires: expired });
  const latest = async (files, channel = "beta") => (await checkChannel(root, channel, { ...(await releaseServer(t, files)).options, now: NOW })).latest;

  // Nothing went to beta for 180 days while stable kept shipping.
  assert.equal((await latest({ ...stable, ...oldBeta })).commit, "abcdef123456", "beta users still receive the stable release");
  assert.equal((await latest({ ...stable, ...oldBeta }, "stable")).commit, "abcdef123456");

  // The other way round: only betas were published for 180 days.
  const oldStable = channelFiles("stable", { commit: "abcdef123456", releasedAt: "2026-05-01T00:00:00Z", expires: expired });
  const beta = channelFiles("beta", { commit: "beefbeef1234", releasedAt: "2026-11-25T00:00:00Z" });
  assert.equal((await latest({ ...oldStable, ...beta })).commit, "beefbeef1234");
  await assert.rejects(latest({ ...oldStable, ...beta }, "stable"), /stable release information .* expired on 2026-11-01/, "stable users have no other channel");
  assert.equal((await latest(beta)).commit, "beefbeef1234", "a server with only betas serves beta users");

  // An expired manifest is never the answer, whatever else the server has.
  await assert.rejects(latest({ ...oldStable, ...oldBeta }), /beta release information .* expired on 2026-11-01/);
  await assert.rejects(latest(oldBeta), /beta release information .* expired/);
  await assert.rejects(latest(oldStable), /stable release information .* expired/);
  // An expired beta dated after stable does not win over the stable release.
  const expiredNewerBeta = channelFiles("beta", { commit: "beefbeef1234", releasedAt: "2026-11-25T12:00:00Z", expires: "2026-11-25T18:00:00Z" });
  assert.equal((await latest({ ...stable, ...expiredNewerBeta })).commit, "abcdef123456");
  // Only expiry and absence are tolerated: a manifest that is not signed by
  // the release key still stops the check.
  const forged = { ...beta, "channels/beta.json.sig": stable["channels/stable.json.sig"] };
  await assert.rejects(latest({ ...stable, ...forged }), /not signed by the Orion release key/);
});

// A complete release on disk under versions/<commit>.
function stagedRelease(root, { commit, version, releasedAt }) {
  const directory = versionPath(root, commit);
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "src", "main.js"), "");
  writeFileSync(join(directory, "release.json"), JSON.stringify({ version, commit, releasedAt }));
  writeFileSync(join(directory, ".complete"), "");
  return { commit, version, releasedAt };
}

test("choosing beta never starts a beta release that stable has overtaken", (t) => {
  const root = installedCopy(t, { releasedAt: "2026-01-01T00:00:00Z" });
  const resultPath = join(root, "last-update.json");
  const activate = (channel, release, from) => activateVersion(root, channel, { ...release, channel: from ?? channel }, { resultPath });
  const started = () => activeVersionRoot(root);

  // On beta in March, then back to stable, which received two releases.
  const oldBeta = stagedRelease(root, { commit: "aaaaaaaaaaaa", version: "5.0.0", releasedAt: "2026-03-01T00:00:00Z" });
  selectChannel(root, "beta");
  activate("beta", oldBeta);
  assert.equal(started(), versionPath(root, "aaaaaaaaaaaa"));
  selectChannel(root, "stable");
  assert.equal(started(), root, "stable has no release of its own yet: the install folder's copy");
  activate("stable", stagedRelease(root, { commit: "bbbbbbbbbbbb", version: "5.1.0", releasedAt: "2026-06-01T00:00:00Z" }));
  assert.equal(readActive(root).beta, null, "the beta release stable overtook is no longer beta's");
  activate("stable", stagedRelease(root, { commit: "cccccccccccc", version: "5.2.2", releasedAt: "2026-10-01T00:00:00Z" }));
  pruneVersions(root, { isAlive: () => false });
  assert.equal(existsSync(versionPath(root, "aaaaaaaaaaaa")), false, "and it is removed with the other unused releases");

  // Back to beta in November: the release in use stays until a check finds a newer one.
  selectChannel(root, "beta");
  assert.equal(started(), versionPath(root, "cccccccccccc"));

  // An install that got into that state before this fix is repaired when beta is chosen.
  stagedRelease(root, { commit: "aaaaaaaaaaaa", version: "5.0.0", releasedAt: "2026-03-01T00:00:00Z" });
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: "cccccccccccc", beta: "aaaaaaaaaaaa" }));
  selectChannel(root, "beta");
  assert.deepEqual(readActive(root), { channel: "beta", stable: "cccccccccccc", beta: null, previous: { stable: null, beta: null } });
  assert.equal(started(), versionPath(root, "cccccccccccc"));

  // A beta newer than stable is kept through channel switches and older stable releases.
  const newBeta = stagedRelease(root, { commit: "dddddddddddd", version: "5.3.0-beta.1", releasedAt: "2026-11-20T00:00:00Z" });
  activate("beta", newBeta);
  selectChannel(root, "stable");
  assert.equal(started(), versionPath(root, "cccccccccccc"));
  selectChannel(root, "beta");
  assert.equal(started(), versionPath(root, "dddddddddddd"), "switching back needs no download");
  // A stable release that beta users receive becomes both channels' release.
  const promoted = stagedRelease(root, { commit: "eeeeeeeeeeee", version: "5.3.0", releasedAt: "2026-11-25T00:00:00Z" });
  activate("beta", promoted, "stable");
  assert.deepEqual(readActive(root), { channel: "beta", stable: "eeeeeeeeeeee", beta: "eeeeeeeeeeee",
    previous: { stable: "cccccccccccc", beta: "dddddddddddd" } }, "each channel remembers the release it ran before");

  // Without both release dates nothing is dropped.
  mkdirSync(join(versionPath(root, "ffffffffffff"), "src"), { recursive: true });
  writeFileSync(join(versionPath(root, "ffffffffffff"), "src", "main.js"), "");
  writeFileSync(join(versionPath(root, "ffffffffffff"), ".complete"), "");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: "eeeeeeeeeeee", beta: "ffffffffffff" }));
  selectChannel(root, "beta");
  assert.equal(readActive(root).beta, "ffffffffffff");
});

test("an unchanged selection leaves an older activation file alone and keeps newer fallback fields", (t) => {
  const root = installedCopy(t);
  const path = join(root, "versions", "active.json");
  mkdirSync(join(root, "versions"));
  const older = JSON.stringify({ channel: "stable", stable: "aaaaaaaaaaaa", beta: null });
  writeFileSync(path, older);
  selectChannel(root, "stable");
  assert.equal(readFileSync(path, "utf8"), older, "an old file without previous keeps its restart reminder");
  const previous = { beta: null, stable: "bbbbbbbbbbbb", later: "cccccccccccc" };
  const newer = JSON.stringify({ ...JSON.parse(older), previous });
  writeFileSync(path, newer);
  selectChannel(root, "stable");
  assert.equal(readFileSync(path, "utf8"), newer);
  selectChannel(root, "beta");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).previous, previous);
  assert.deepEqual(readActive(root).previous, { stable: previous.stable, beta: null });
});

test("activation retries a briefly busy selection file and cleans up a permanent failure", (t) => {
  const root = installedCopy(t);
  const next = stagedRelease(root, { commit: "aaaaaaaaaaaa", version: "5.1.0", releasedAt: "2026-11-20T00:00:00Z" });
  selectChannel(root, "stable");
  const original = fs.renameSync;
  let failures = ["EPERM", "EBUSY"];
  const rename = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === join(root, "versions", "active.json") && failures.length) {
      throw Object.assign(new Error("rename refused"), { code: failures.shift() });
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    activateVersion(root, "stable", { ...next, channel: "stable" }, { resultPath: join(root, "last-update.json") });
    assert.equal(readActive(root).stable, next.commit);
    assert.deepEqual(failures, []);
    failures = ["ENOSPC"];
    assert.throws(() => selectChannel(root, "beta"), { code: "ENOSPC" });
    assert.equal(readActive(root).channel, "stable");
    assert.deepEqual(readdirSync(join(root, "versions")).filter(name => name.endsWith(".tmp")), []);
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
});

// A stable release is a tested beta commit with a stable version (#925). A
// copy that still has that commit on disk from beta reuses the folder, and
// its release.json then says what the stable release is.
test("a beta release promoted to stable and reused from disk says it is the stable release, and overtakes the older beta", async (t) => {
  const root = installedCopy(t, { releasedAt: "2026-01-01T00:00:00Z" });
  const resultPath = join(root, "last-update.json");
  const A = "aaaaaaa11111", B = "bbbbbbb22222";
  // On beta: A, then B; A stays on disk as beta's release before B.
  const betaA = { ...stagedRelease(root, { commit: A, version: "27.1.0-beta.20270308", releasedAt: "2027-03-08T03:00:00Z" }), channel: "beta" };
  writeFileSync(join(versionPath(root, A), "release.json"), JSON.stringify(betaA));
  selectChannel(root, "beta");
  activateVersion(root, "beta", betaA, { resultPath });
  activateVersion(root, "beta", { ...stagedRelease(root, { commit: B, version: "27.1.0-beta.20270309", releasedAt: "2027-03-09T03:00:00Z" }), channel: "beta" }, { resultPath });
  assert.equal(readActive(root).previous.beta, A);
  // A is promoted: stable 27.1.0, published later than B.
  const promoted = channelFiles("stable", { commit: A, version: "27.1.0", releasedAt: "2027-03-12T10:00:00Z" });
  const { latest } = await checkChannel(root, "stable", { ...(await releaseServer(t, promoted)).options, now: Date.parse("2027-03-12T12:00:00Z") });
  const staged = await stageVersion(latest, { root, record: () => {} });
  assert.deepEqual(staged, { directory: versionPath(root, A), reused: true });
  assert.deepEqual(currentRelease(versionPath(root, A)), { version: "27.1.0", commit: A, releasedAt: "2027-03-12T10:00:00Z", checkout: false, channel: "stable" });
  selectChannel(root, "stable");
  activateVersion(root, "stable", latest, { resultPath });
  assert.deepEqual([readActive(root).stable, readActive(root).beta], [A, null], "27.1.0 overtook beta B: beta runs stable's release");
  // Nothing written when release.json already says it.
  const stamp = join(versionPath(root, A), "release.json");
  const written = statSync(stamp).mtimeMs;
  await stageVersion(latest, { root, record: () => {} });
  assert.equal(statSync(stamp).mtimeMs, written);
  assert.deepEqual(readdirSync(versionPath(root, A)).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left");
});
