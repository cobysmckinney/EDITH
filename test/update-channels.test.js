// What the updater accepts from the release server, and which release each
// channel runs. Every server here is a local fixture; nothing contacts the
// live release server.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { activateVersion, checkChannel, pruneVersions, selectChannel } from "../src/update/updater.js";
import { activeVersionRoot, readActive, versionPath } from "../src/update/versions.js";

const keys = generateReleaseKeyPair();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signed = (bytes) => ({ bytes, signature: Buffer.from(signRelease(bytes, keys.privateKey)) });

// An installed copy (the install folder) of the release `commit`.
function installedCopy(t, { commit = "0123456789ab", releasedAt = "2026-11-01T00:00:00Z" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "edith-update-channels-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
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

// A signed latest.json (format 1): the whole release as one zip, no expiry.
function legacyFiles({ commit, releasedAt, version = "5.0.5" }) {
  const zip = Buffer.from("zip bytes");
  const manifest = { format: 1, name: "EDITH", version, commit, releasedAt, file: `EDITH-${version}-${commit}.zip`, size: zip.length, sha256: sha(zip) };
  const { bytes, signature } = signed(Buffer.from(JSON.stringify(manifest)));
  return { "latest.json": bytes, "latest.json.sig": signature };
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

test("a server that hides the channel manifests cannot keep a copy on an old latest.json", async (t) => {
  const root = installedCopy(t);
  // What an attacker who controls the server (or the network, over http or
  // ftp) can still serve: an old release's signed latest.json, which never
  // expires, while answering "not found" for the channel manifests.
  const frozen = await releaseServer(t, legacyFiles({ commit: "0ldc0ffee123", releasedAt: "2026-11-10T00:00:00Z" }));
  await assert.rejects(checkChannel(root, "stable", { ...frozen.options, now: NOW }), /No Wingman release has been published/);
  await assert.rejects(checkChannel(root, "beta", { ...frozen.options, now: NOW }), /No Wingman release has been published/);
  assert.equal(frozen.requests.some((path) => path.startsWith("latest.json")), false, "latest.json is never asked for");

  // Beside a channel manifest it is ignored as well.
  const both = await releaseServer(t, { ...channelFiles("stable", { commit: "abcdef123456", releasedAt: "2026-11-25T00:00:00Z" }),
    ...legacyFiles({ commit: "0ldc0ffee123", releasedAt: "2026-11-10T00:00:00Z" }) });
  const check = await checkChannel(root, "stable", { ...both.options, now: NOW });
  assert.equal(check.latest.commit, "abcdef123456");
  assert.equal(check.latest.format, 2);
  assert.equal(both.requests.some((path) => path.startsWith("latest.json")), false);
});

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
  await assert.rejects(latest({ ...stable, ...forged }), /not signed by the Wingman release key/);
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
  assert.deepEqual(readActive(root), { channel: "beta", stable: "cccccccccccc", beta: null });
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
  assert.deepEqual(readActive(root), { channel: "beta", stable: "eeeeeeeeeeee", beta: "eeeeeeeeeeee" });

  // Without both release dates nothing is dropped.
  mkdirSync(join(versionPath(root, "ffffffffffff"), "src"), { recursive: true });
  writeFileSync(join(versionPath(root, "ffffffffffff"), "src", "main.js"), "");
  writeFileSync(join(versionPath(root, "ffffffffffff"), ".complete"), "");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: "eeeeeeeeeeee", beta: "ffffffffffff" }));
  selectChannel(root, "beta");
  assert.equal(readActive(root).beta, "ffffffffffff");
});
