// What the updater accepts from the release server, and which release each
// channel runs. Every server here is a local fixture; nothing contacts the
// live release server.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { checkChannel } from "../src/update/updater.js";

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
  await assert.rejects(checkChannel(root, "stable", { ...frozen.options, now: NOW }), /No EDITH release has been published/);
  await assert.rejects(checkChannel(root, "beta", { ...frozen.options, now: NOW }), /No EDITH release has been published/);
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
  await assert.rejects(latest({ ...stable, ...forged }), /not signed by the EDITH release key/);
});
