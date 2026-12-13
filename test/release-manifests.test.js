// Renewing, pausing and rolling back signed channel manifests (#724, #725),
// checked against the update client as installed copies run it: isNewer
// (src/update/release.js), latestForChannel, checkChannel, stageVersion and
// activateVersion (src/update/updater.js), unchanged since 6.4 but for
// stageVersion rewriting the release.json of a release it reuses (#925).
// Every key is generated here; every server is a local fixture.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, verifyRelease } from "../src/update/signing.js";
import { isNewer } from "../src/update/release.js";
import { activateVersion, checkChannel, latestForChannel, stageVersion } from "../src/update/updater.js";
import { readActive, versionPath } from "../src/update/versions.js";
import { downloadBuffer } from "../src/update/transport.js";
import {
  assertFilesPublished, betaRollbackConflict, channelReleases, chooseTarget, keepManifest, liveManifest, manifestBytes,
  readHistory, renewChannels, renewalDue, signManifest, withdrawRelease,
} from "../scripts/release-manifests.js";
import { checkRename, goLive } from "../scripts/release-upload.js";

const keys = generateReleaseKeyPair();
const trusted = [keys.publicKey];
const DAY = 24 * 60 * 60 * 1000;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sign = (channel, value) => signManifest(value, channel, keys.privateKey, trusted);

function temporaryFolder(t, prefix) {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return folder;
}

// A channel manifest as the release script writes it (format 2).
function release(channel, { commit, releasedAt, version = "6.4.0", expires = new Date(Date.parse(releasedAt) + 180 * DAY).toISOString() }) {
  const content = Buffer.from(`// ${commit}`);
  return { format: 2, name: "EDITH", channel, version, commit, releasedAt, expires, notes: `Release ${commit}`,
    files: [["src/main.js", sha(content), content.length]], modules: null };
}

// The release server's /content/: a map of path to Buffer, served over HTTP.
async function contentServer(t) {
  const files = {};
  const server = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/content/`;
  // What goLive leaves on the server: the pair, renamed into place.
  const put = (channel, signed) => {
    files[`channels/${channel}.json.sig`] = Buffer.from(`${signed.signature}\n`);
    files[`channels/${channel}.json`] = signed.bytes;
  };
  return { files, base, put, client: { baseUrl: base, publicKeys: trusted } };
}

// The release server: publishes, keeps every manifest, and runs the
// release script's renew, pause and rollback with this test's key.
function releaseServer(t, content) {
  const history = temporaryFolder(t, "wingman-release-manifests-");
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const keep = (channel, signed, action) => keepManifest(history, channel, signed, action, clock += 1000);
  const hooks = {
    live: (channel) => liveManifest(channel, { base: content.base, download: downloadBuffer, publicKeys: trusted }),
    history: (channel) => readHistory(history, channel, trusted),
    sign,
    publish: async (channel, signed) => content.put(channel, signed),
    keep,
    filesPublished: async () => {},
    log: () => {},
  };
  const publish = (channel, value) => {
    const signed = sign(channel, value);
    content.put(channel, signed);
    keep(channel, signed, "publish");
    return signed;
  };
  return { history, hooks, publish };
}

// An install folder whose versions/ holds complete releases; active.json
// names the ones each channel runs.
function installedCopy(t, releases, active) {
  const root = temporaryFolder(t, "wingman-release-copy-");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "6.0.0" }));
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "6.0.0", commit: "000000000000", releasedAt: "2025-01-01T00:00:00Z" }));
  writeFileSync(join(root, "src", "main.js"), "// install folder");
  mkdirSync(join(root, "versions"));
  for (const { commit, releasedAt, version } of releases) {
    const directory = versionPath(root, commit);
    mkdirSync(join(directory, "src"), { recursive: true });
    writeFileSync(join(directory, "src", "main.js"), `// ${commit}`);
    writeFileSync(join(directory, "release.json"), JSON.stringify({ version, commit, releasedAt, channel: "stable" }));
    writeFileSync(join(directory, ".complete"), "");
  }
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify(active));
  return root;
}

const releaseJson = (root, commit) => JSON.parse(readFileSync(join(versionPath(root, commit), "release.json"), "utf8"));

// What an installed copy's update check does: check, stage, activate.
async function update(root, channel, options) {
  const { latest, available } = await checkChannel(root, channel, options);
  if (!available) return { available, latest };
  const staged = await stageVersion(latest, { root, record: () => {} });
  activateVersion(root, channel, latest, { resultPath: join(root, "last-update.json") });
  return { available, latest, staged };
}

const A = { commit: "aaaaaaaaaaaa", version: "6.3.0", releasedAt: "2026-10-01T00:00:00Z" };
const B = { commit: "bbbbbbbbbbbb", version: "6.4.0", releasedAt: "2026-11-01T00:00:00Z" };
const NOW = Date.parse("2026-12-01T00:00:00Z");

test("a renewed manifest differs from the live one only in its expiry, and no copy takes it as an update", async (t) => {
  const content = await contentServer(t);
  const server = releaseServer(t, content);
  const live = server.publish("stable", { ...release("stable", B), source: { file: `source/${"1".repeat(64)}.zip`, size: 10, sha256: "1".repeat(64) } });
  const now = Date.parse(B.expires ?? B.releasedAt) + 140 * DAY;
  const [channel] = await renewChannels(["stable"], { ...server.hooks, now });
  assert.equal(channel, "stable");
  const renewedBytes = content.files["channels/stable.json"];
  const before = JSON.parse(live.bytes), after = JSON.parse(renewedBytes);
  assert.notEqual(after.expires, before.expires);
  assert.equal(after.expires, new Date(now + 180 * DAY).toISOString());
  assert.deepEqual({ ...after, expires: before.expires }, before, "releasedAt, commit, version, notes, files and source are unchanged");
  assert.deepEqual(Object.keys(after), Object.keys(before), "in the same order");
  assert.ok(renewedBytes.equals(manifestBytes(after)));
  assert.ok(verifyRelease(renewedBytes, content.files["channels/stable.json.sig"].toString(), trusted));
  assert.equal(verifyRelease(renewedBytes, live.signature, trusted), false, "a new signature");

  // A copy on that release finds nothing newer.
  const root = installedCopy(t, [B], { channel: "stable", stable: B.commit, beta: null });
  const check = await checkChannel(root, "stable", { ...content.client, now });
  assert.equal(check.latest.expires, after.expires);
  assert.equal(check.available, false);
  assert.equal(isNewer(check.latest, check.installed), false);
});

test("the nightly renews a manifest 44 days from expiry and leaves one 46 days out alone", async () => {
  const now = NOW;
  const live = {
    stable: sign("stable", release("stable", { ...B, expires: new Date(now + 44 * DAY).toISOString() })),
    beta: sign("beta", release("beta", { ...B, expires: new Date(now + 46 * DAY).toISOString() })),
  };
  const published = [], kept = [], lines = [];
  const renewedChannels = await renewChannels(["stable", "beta"], {
    within: 45, now, live: async (channel) => live[channel], sign,
    publish: async (channel, signed) => published.push([channel, JSON.parse(signed.bytes).expires]),
    keep: (channel, signed, action) => kept.push([channel, action]), log: (line) => lines.push(line),
  });
  assert.deepEqual(renewedChannels, ["stable"]);
  assert.deepEqual(published, [["stable", new Date(now + 180 * DAY).toISOString()]]);
  assert.deepEqual(kept, [["stable", "live"], ["stable", "renew"], ["beta", "live"]]);
  assert.match(lines[0], /^stable: renewed 6\.4\.0 \(bbbbbbbbbbbb\), which expires \d{4}-\d\d-\d\d, in 44 days; it now expires /);
  assert.match(lines[1], /^beta: expires \d{4}-\d\d-\d\d, in 46 days; not renewed\.$/);
  assert.equal(renewalDue(live.stable.manifest, now, 45), true);
  assert.equal(renewalDue(live.beta.manifest, now, 45), false);
  // An expired manifest is renewed too, and a channel never published is skipped.
  const expired = sign("stable", release("stable", { ...B, expires: new Date(now - DAY).toISOString(), releasedAt: "2026-01-01T00:00:00Z" }));
  const log = [];
  assert.deepEqual(await renewChannels(["stable", "beta"], { within: 45, now, live: async (channel) => (channel === "stable" ? expired : null), sign,
    publish: async () => {}, keep: () => {}, log: (line) => log.push(line) }), ["stable"]);
  assert.match(log[0], /which expired on /);
  assert.equal(log[1], "beta: not published; nothing to renew.");
});

test("kept manifests are read in order, once each, and only when the release key signed them", (t) => {
  const history = temporaryFolder(t, "wingman-release-history-");
  const first = sign("stable", release("stable", A)), second = sign("stable", release("stable", B));
  const at = Date.parse("2026-12-01T00:00:00Z");
  const path = keepManifest(history, "stable", first, "publish", at);
  assert.match(path, /20261201T000000000Z-publish-aaaaaaaaaaaa\.json$/);
  assert.equal(keepManifest(history, "stable", first, "live", at + 5), null, "the same bytes are kept once");
  keepManifest(history, "stable", second, "publish", at);
  assert.deepEqual(readHistory(history, "stable", trusted).map((entry) => [entry.action, entry.raw.commit]), [["publish", "aaaaaaaaaaaa"], ["publish", "bbbbbbbbbbbb"]]);
  assert.deepEqual(readdirSync(join(history, "stable")).sort(), [
    "20261201T000000000Z-publish-aaaaaaaaaaaa.json", "20261201T000000000Z-publish-aaaaaaaaaaaa.json.sig",
    "20261201T000000000Z-publish-bbbbbbbbbbbb.json", "20261201T000000000Z-publish-bbbbbbbbbbbb.json.sig"]);
  assert.deepEqual(readHistory(history, "beta", trusted), []);
  // A kept file someone changed is never signed again.
  writeFileSync(path, manifestBytes({ ...first.raw, notes: "changed" }));
  assert.throws(() => readHistory(history, "stable", trusted), /cannot be used: channels\/stable\.json is not signed by the release key/);
  assert.throws(() => readHistory(history, "stable", [generateReleaseKeyPair().publicKey]), /not signed by the release key/);
});

test("pause and rollback go back one release, skip a withdrawn one, and need --force for more", () => {
  const entry = (action, commit) => ({ action, raw: { commit } });
  const releases = (...entries) => channelReleases(entries);
  const target = (list, options = {}) => chooseTarget(list, { channel: "stable", ...options }).release.commit;
  const history = releases(entry("publish", "aaaaaaa"), entry("renew", "aaaaaaa"), entry("live", "bbbbbbb"), entry("renew", "bbbbbbb"), entry("publish", "ccccccc"));
  assert.deepEqual(history.map((item) => item.commit), ["aaaaaaa", "bbbbbbb", "ccccccc"], "renewals belong to their release");
  assert.equal(target(history), "bbbbbbb");
  assert.equal(chooseTarget(history, { channel: "stable" }).steps, 1);
  assert.throws(() => target(history, { to: "aaaaaaa" }), /aaaaaaa is 2 releases before the newest stable release \(ccccccc\)[^\n]*--force/);
  assert.equal(target(history, { to: "aaaaaaa", force: true }), "aaaaaaa");
  assert.throws(() => target(history, { to: "ccccccc" }), /is the newest stable release/);
  assert.throws(() => target(history, { to: "ddddddd" }), /No kept stable manifest names ddddddd/);
  assert.throws(() => target(history, { to: "abc; rm" }), /is not a commit/);
  assert.throws(() => target(releases(entry("publish", "aaaaaaa"))), /No earlier stable release is kept/);
  assert.throws(() => target([]), /No stable manifests are kept yet/);
  // Paused, then escalated to a rollback: the same release, still one step.
  const paused = releases(entry("publish", "aaaaaaa"), entry("publish", "bbbbbbb"), entry("pause", "aaaaaaa"));
  assert.deepEqual(paused.map((item) => [item.commit, item.withdrawn]), [["aaaaaaa", false], ["bbbbbbb", true]]);
  assert.equal(target(paused), "aaaaaaa");
  // A fix after a paused release: the paused one is skipped, and the one
  // before it is two releases back.
  const fixed = releases(entry("publish", "aaaaaaa"), entry("publish", "bbbbbbb"), entry("pause", "aaaaaaa"), entry("publish", "ccccccc"));
  assert.throws(() => target(fixed), /aaaaaaa is 2 releases before the newest stable release \(ccccccc\)/);
  assert.equal(target(fixed, { force: true }), "aaaaaaa");
  assert.throws(() => target(fixed, { to: "bbbbbbb" }), /bbbbbbb was itself paused or rolled back/);
});

test("a rollback moves every copy on the bad release back, and a copy with it on disk does not stage it again", async (t) => {
  const content = await contentServer(t);
  const server = releaseServer(t, content);
  server.publish("stable", release("stable", A));
  server.publish("stable", release("stable", B));
  const options = { ...content.client, now: NOW };
  // A copy that moved from A to B and still has A on disk, and one that never had A.
  const withA = installedCopy(t, [A, B], { channel: "stable", stable: B.commit, beta: null });
  const onB = installedCopy(t, [B], { channel: "stable", stable: B.commit, beta: null });
  assert.equal((await checkChannel(withA, "stable", options)).available, false);

  const rolledBack = await withdrawRelease("rollback", "stable", { ...server.hooks, now: NOW });
  assert.equal(rolledBack.raw.releasedAt, new Date(NOW).toISOString());
  assert.deepEqual({ ...rolledBack.raw, releasedAt: A.releasedAt, expires: release("stable", A).expires }, release("stable", A), "only releasedAt and expires change");

  const moved = await update(withA, "stable", options);
  assert.equal(moved.available, true);
  assert.equal(moved.latest.commit, A.commit);
  assert.deepEqual(moved.staged, { directory: versionPath(withA, A.commit), reused: true }, "the release on disk is used as it is");
  assert.equal(releaseJson(withA, A.commit).releasedAt, rolledBack.raw.releasedAt, "its release.json takes the rollback's releasedAt (#925)");
  assert.equal(readActive(withA).stable, A.commit);
  // The commit matches, so the next check finds nothing: no loop.
  const again = await checkChannel(withA, "stable", options);
  assert.equal(again.installed.releasedAt, rolledBack.raw.releasedAt);
  assert.equal(again.available, false);

  const fresh = await checkChannel(onB, "stable", options);
  assert.deepEqual([fresh.available, fresh.latest.commit], [true, A.commit], "a copy without A downloads it");

  // A further rollback goes nowhere new without naming a release.
  await withdrawRelease("rollback", "stable", { ...server.hooks, now: NOW + DAY });
  assert.equal(JSON.parse(content.files["channels/stable.json"]).commit, A.commit);
  assert.equal((await checkChannel(withA, "stable", { ...content.client, now: NOW + DAY })).available, false);
});

test("a pause leaves copies on the bad release alone and gives new installs the release before it", async (t) => {
  const content = await contentServer(t);
  const server = releaseServer(t, content);
  server.publish("stable", release("stable", A));
  server.publish("stable", release("stable", B));
  const paused = await withdrawRelease("pause", "stable", { ...server.hooks, now: NOW });
  assert.equal(paused.raw.releasedAt, A.releasedAt, "its own releasedAt");
  assert.equal(paused.raw.expires, new Date(NOW + 180 * DAY).toISOString(), "a fresh expiry");

  const options = { ...content.client, now: NOW };
  const onB = installedCopy(t, [A, B], { channel: "stable", stable: B.commit, beta: null });
  assert.equal((await update(onB, "stable", options)).available, false);
  assert.equal(readActive(onB).stable, B.commit, "copies on the paused release stay on it");
  assert.equal((await latestForChannel("stable", options)).commit, A.commit, "a new install gets the release before");
  const older = installedCopy(t, [], { channel: "stable", stable: null, beta: null });
  assert.equal((await checkChannel(older, "stable", options)).latest.commit, A.commit);

  // Escalated: the rollback moves the copies on B too.
  await withdrawRelease("rollback", "stable", { ...server.hooks, now: NOW + 1000 });
  assert.equal((await update(onB, "stable", { ...options, now: NOW + 2000 })).latest.commit, A.commit);
  assert.equal(readActive(onB).stable, A.commit);
});

test("beta copies follow a stable rollback without looping, and a beta rollback that would loop is refused", async (t) => {
  const content = await contentServer(t);
  const server = releaseServer(t, content);
  const nightly = { commit: "cccccccccccc", version: "6.5.0-beta", releasedAt: "2026-11-15T00:00:00Z" };
  server.publish("stable", release("stable", A));
  server.publish("stable", release("stable", B));
  server.publish("beta", release("beta", nightly));
  const options = { ...content.client, now: NOW };

  // A beta copy on the nightly, with stable's A still on disk.
  const beta = installedCopy(t, [A, B, nightly], { channel: "beta", stable: B.commit, beta: nightly.commit });
  assert.equal((await checkChannel(beta, "beta", options)).available, false);
  await withdrawRelease("rollback", "stable", { ...server.hooks, now: NOW });
  const moved = await update(beta, "beta", options);
  assert.deepEqual([moved.available, moved.latest.commit, moved.staged.reused], [true, A.commit, true], "the rollback is later than the nightly");
  // previous (#727) names the releases each channel ran before: B and the nightly.
  assert.deepEqual(readActive(beta), { channel: "beta", stable: A.commit, beta: A.commit, previous: { stable: B.commit, beta: nightly.commit } },
    "withoutOvertakenBeta keeps both on A");
  assert.equal((await checkChannel(beta, "beta", options)).available, false, "and the next check finds nothing");
  // The next nightly moves beta on again.
  server.publish("beta", release("beta", { commit: "dddddddddddd", version: "6.5.0-beta", releasedAt: new Date(NOW + DAY).toISOString() }));
  assert.equal((await checkChannel(beta, "beta", { ...options, now: NOW + DAY })).latest.commit, "dddddddddddd");

  // Beta: A, then stable S, then the bad nightly. Copies with A on disk that
  // run a release from before #925 would take a beta rollback to A, drop it
  // for the later stable S, and find the rollback newer again at every check.
  const loopContent = await contentServer(t);
  const loopServer = releaseServer(t, loopContent);
  const oldBeta = { commit: "eeeeeeeeeeee", version: "6.4.0-beta", releasedAt: "2026-10-01T00:00:00Z" };
  const stable = { commit: "ffffffffffff", version: "6.4.0", releasedAt: "2026-10-15T00:00:00Z" };
  const badBeta = { commit: "999999999999", version: "6.5.0-beta", releasedAt: "2026-11-01T00:00:00Z" };
  loopServer.publish("beta", release("beta", oldBeta));
  loopServer.publish("stable", release("stable", stable));
  const badSigned = loopServer.publish("beta", release("beta", badBeta));
  await assert.rejects(withdrawRelease("rollback", "beta", { ...loopServer.hooks, now: NOW }),
    /Beta copies ran stable 6\.4\.0 \(ffffffffffff[^\n]*Pause beta instead, or publish stable's commit to beta \(wingman-release beta ffffffffffff\)/);
  assert.equal(JSON.parse(loopContent.files["channels/beta.json"]).commit, badBeta.commit, "nothing changed");
  // What the refusal prevents for those copies: activated with the
  // release.json oldBeta kept from when it was installed, the rollback is
  // dropped for stable (and found newer again at every check).
  const copy = installedCopy(t, [oldBeta, stable, badBeta], { channel: "beta", stable: stable.commit, beta: badBeta.commit });
  const rollback = { ...release("beta", oldBeta), releasedAt: new Date(NOW).toISOString() };
  loopContent.put("beta", sign("beta", rollback));
  const activeFile = join(copy, "versions", "active.json");
  const activeBefore = readFileSync(activeFile);
  activateVersion(copy, "beta", rollback, { resultPath: join(copy, "last-update.json") });
  assert.equal(readActive(copy).beta, null, "withoutOvertakenBeta drops it for stable");
  writeFileSync(activeFile, activeBefore);
  // This release rewrites the release.json of a release it reuses (#925): no loop.
  const result = await update(copy, "beta", { ...loopContent.client, now: NOW });
  assert.deepEqual([result.available, result.staged.reused], [true, true]);
  assert.equal(releaseJson(copy, oldBeta.commit).releasedAt, rollback.releasedAt);
  assert.equal(readActive(copy).beta, oldBeta.commit, "the rollback stays beta's");
  assert.equal((await checkChannel(copy, "beta", { ...loopContent.client, now: NOW })).available, false, "and the next check finds nothing");
  assert.equal(betaRollbackConflict(oldBeta, { ...stable, releasedAt: "2026-09-01T00:00:00Z" }), null, "a stable older than the target is no conflict");
  assert.equal(betaRollbackConflict(oldBeta, null), null);
  // A pause has no such problem: copies on the bad nightly stay, new installs get stable.
  loopContent.put("beta", badSigned);
  await withdrawRelease("pause", "beta", { ...loopServer.hooks, now: NOW });
  assert.equal((await latestForChannel("beta", { ...loopContent.client, now: NOW })).commit, stable.commit);
});

test("a pause or rollback stops before anything changes when the release's files are gone", async () => {
  const raw = { source: { file: `source/${"2".repeat(64)}.zip`, size: 5 }, modules: { builds: { "win32-x64": { file: "modules/x.zip", size: 7 } } } };
  const answers = { [`https://example.test/content/source/${"2".repeat(64)}.zip`]: [200, "5"], "https://example.test/content/modules/x.zip": [404, null] };
  const head = async (url) => ({ ok: answers[url][0] === 200, status: answers[url][0], headers: new Headers(answers[url][1] ? { "content-length": answers[url][1] } : {}) });
  await assert.rejects(assertFilesPublished(raw, { base: "https://example.test/content/", head }), /modules\/x\.zip is not on the server whole \(HTTP 404/);
  answers["https://example.test/content/modules/x.zip"] = [200, "7"];
  await assertFilesPublished(raw, { base: "https://example.test/content/", head });
});

// Reads curl's arguments as the FTP commands it sends: STOR of the file,
// then the commands quoted to run after it.
function fakeCurl(failures = {}) {
  const log = [];
  let calls = 0;
  const run = (command, args, options) => {
    assert.equal(command, "curl");
    assert.match(options.input, /^user = "/, "the account comes on stdin");
    calls += 1;
    const url = new URL(args.at(-1));
    const after = args.flatMap((arg, index) => (args[index - 1] === "-Q" ? [arg] : []));
    assert.ok(after.every((quoted) => quoted.startsWith("-")), "every command runs after the transfer");
    if (failures[calls]) { log.push(`STOR ${url.pathname} failed`); return { status: 18, stderr: "curl: (18) 426 Failure writing network stream" }; }
    log.push(`STOR ${url.pathname}`, ...after.map((quoted) => `  ${quoted.slice(1)}`));
    return { status: 0, stderr: "" };
  };
  return { run, log };
}

test("a manifest goes live by renaming: both files under temporary names first, the .json renamed last", () => {
  const curl = fakeCurl();
  goLive("ftp://example.test:2121/content/", "stable", { json: "out/stable.json", sig: "out/stable.json.sig" }, 'user = "u:p"\n', { run: curl.run, suffix: "part-1", log: () => {} });
  assert.deepEqual(curl.log, [
    "STOR /content/channels/stable.json.sig.part-1",
    "STOR /content/channels/stable.json.part-1",
    "  RNFR stable.json.sig.part-1",
    "  RNTO stable.json.sig",
    "  RNFR stable.json.part-1",
    "  RNTO stable.json",
  ]);

  // A failed transfer sends both again: a retry never depends on what the failed attempt left.
  const flaky = fakeCurl({ 2: true });
  goLive("ftp://example.test:2121/content", "beta", { json: "b.json", sig: "b.json.sig" }, 'user = "u:p"\n', { run: flaky.run, suffix: "part-2", log: () => {} });
  assert.deepEqual(flaky.log, [
    "STOR /content/channels/beta.json.sig.part-2",
    "STOR /content/channels/beta.json.part-2 failed",
    "STOR /content/channels/beta.json.sig.part-2",
    "STOR /content/channels/beta.json.part-2",
    "  RNFR beta.json.sig.part-2", "  RNTO beta.json.sig", "  RNFR beta.json.part-2", "  RNTO beta.json",
  ]);
  const down = fakeCurl({ 1: true, 3: true, 5: true });
  assert.throws(() => goLive("ftp://example.test/content/", "beta", { json: "b", sig: "s" }, 'user = "u:p"\n', { run: down.run, suffix: "x", log: () => {} }),
    /channels\/beta\.json did not go live: curl: \(18\)/);
  assert.equal(down.log.some((line) => line.includes("RNTO")), false, "nothing renamed");
});

test("wingman-release check tries a rename over an existing file, then removes it", () => {
  const curl = fakeCurl();
  const lines = [];
  checkRename("ftp://example.test/content/", "probe", 'user = "u:p"\n', { run: curl.run, suffix: "part-3", log: (line) => lines.push(line) });
  assert.deepEqual(curl.log, [
    "STOR /content/channels/.wingman-release-check.part-3-1", "  RNFR .wingman-release-check.part-3-1", "  RNTO .wingman-release-check",
    "STOR /content/channels/.wingman-release-check.part-3-2", "  RNFR .wingman-release-check.part-3-2", "  RNTO .wingman-release-check", "  DELE .wingman-release-check",
  ]);
  assert.match(lines.at(-1), /atomically/);
  const refused = (command, args) => (args.some((arg) => arg.startsWith("-RNTO")) ? { status: 21, stderr: "curl: (21) QUOT command failed with 553" } : { status: 0 });
  assert.throws(() => checkRename("ftp://example.test/content/", "probe", "", { run: refused, log: () => {} }), /could not rename a file in channels\/ \(curl: \(21\)/);
});
