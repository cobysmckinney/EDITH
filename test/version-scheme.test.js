// Calendar versions (#731): how they are read, shown and compared, and how
// a copy chooses between its channels' releases.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareReleaseVersions, displayVersion, isCalendarVersion, lineOrVersion, outranksAcrossChannels, parseVersion, preferredRelease, versionLine } from "../src/update/version-scheme.js";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { currentRelease } from "../src/update/release.js";
import { activateVersion, checkChannel, isUpdate, latestForChannel, selectChannel } from "../src/update/updater.js";
import { readActive, versionPath } from "../src/update/versions.js";
import { displayVersion as installerDisplay, latestRelease, preferredRelease as installerPreferred } from "../site/public/install.mjs";
import { TOUR_STEPS, newsSince, startupTour } from "../src/desktop/renderer/tour-steps.js";
import { releaseDetails, releaseName, updateStatus } from "../src/desktop/renderer/updates-view.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const at = (day) => `${day}T12:00:00Z`;

test("displayVersion shows every row of the scheme's table", () => {
  const rows = [
    ["27.1.0", {}, "27.1"],
    ["27.1.1", {}, "27.1.1"],
    ["27.1.2", {}, "27.1.2"],
    ["27.2.0-beta.20270415", {}, "27.2 beta (Apr 15)"],
    ["27.2.0-beta.20270415.2", {}, "27.2 beta (Apr 15)"],
    ["27.2.0-beta", { checkout: true, commit: "abc1234def56" }, "27.2 dev (abc1234)"],
    ["27.2.0-beta", { checkout: true }, "27.2 dev"],
    ["27.2.0-beta", {}, "27.2 beta"],
    ["27.4.0", {}, "27.4"],
    ["28.1.0", {}, "28.1"],
    ["6.5.0", {}, "6.5.0"],
    ["6.5.1", {}, "6.5.1"],
    ["6.4.0", { checkout: true, commit: "abc1234def56" }, "6.4.0"],
    ["5.3.0-beta.1", {}, "5.3.0-beta.1"],
  ];
  for (const [version, options, shown] of rows) assert.equal(displayVersion(version, options), shown, version);
  assert.equal(displayVersion("27.1"), "27.1", "what is not a version is shown as it is");
  assert.equal(displayVersion(undefined), "");
  assert.equal(displayVersion("27.2.0-beta.20270231"), "27.2.0-beta.20270231", "no 31 February: not a calendar beta");
});

test("parseVersion reads calendar versions and keeps everything else legacy", () => {
  assert.deepEqual(parseVersion("27.2.0-beta.20270415.2"),
    { major: 27, minor: 2, patch: 0, prerelease: "beta.20270415.2", year: 27, quarter: 2, fix: 0, beta: { date: "2027-04-15", build: 2 }, legacy: false });
  assert.deepEqual(parseVersion("27.1.3").beta, null);
  assert.deepEqual(parseVersion("27.2.0-beta").beta, { date: null, build: null });
  assert.equal(parseVersion("6.4.0").legacy, true);
  for (const legacy of ["6.4.0", "26.4.0", "27.5.0", "27.0.0", "27.1.0-rc.1", "27.1.0+build.1"]) assert.equal(isCalendarVersion(legacy), false, legacy);
  for (const bad of ["27.1", "27.2-beta.3", "v27.1.0", "027.1.0", "", null, 27.1]) assert.equal(parseVersion(bad), null, String(bad));
  assert.equal(versionLine("27.1.2"), "27.1");
  assert.equal(versionLine("27.2.0-beta.20270415"), "27.2");
  assert.equal(versionLine("6.4.0"), null);
});

test("compareReleaseVersions follows semver precedence", () => {
  const above = [
    ["27.2.0-beta.20270415", "27.1.1"],
    ["27.2.0", "27.2.0-beta.20270415.2"],
    ["27.1.0", "27.1.0-beta.20270308"],
    ["27.2.0-beta.20270415.2", "27.2.0-beta.20270415"],
    ["27.2.0-beta.20270416", "27.2.0-beta.20270415.9"],
    ["27.2.0-beta.20270415", "27.2.0-beta"],
    ["28.1.0", "27.4.3"],
    ["27.1.0", "6.4.0"],
    ["6.10.0", "6.9.2"],
  ];
  for (const [high, low] of above) {
    assert.equal(compareReleaseVersions(high, low), 1, `${high} > ${low}`);
    assert.equal(compareReleaseVersions(low, high), -1, `${low} < ${high}`);
  }
  assert.equal(compareReleaseVersions("27.1.0", "27.1.0+anything"), 0, "build metadata does not count");
  assert.equal(compareReleaseVersions("27.1", "27.1.0"), 0, "an invalid version leaves the choice to the tie-break");
});

test("between channels the higher calendar version wins; otherwise, and on ties, the later published", () => {
  const stableFix = { channel: "stable", version: "27.1.1", releasedAt: at("2027-04-20") };
  const nightly = { channel: "beta", version: "27.2.0-beta.20270415", releasedAt: at("2027-04-15") };
  assert.equal(preferredRelease(stableFix, nightly), nightly, "a stable fix published after a nightly does not pull beta copies back");
  const train = { channel: "stable", version: "27.2.0", releasedAt: at("2027-06-08") };
  const lastBeta = { channel: "beta", version: "27.2.0-beta.20270607.2", releasedAt: at("2027-06-09") };
  assert.equal(preferredRelease(train, lastBeta), train, "the line's release beats its betas, even published before the last of them");
  const candidate = { channel: "beta", version: "27.1.0-beta.20270308", releasedAt: at("2027-03-08") };
  assert.equal(preferredRelease({ channel: "stable", version: "27.1.0", releasedAt: at("2027-03-01") }, candidate).version, "27.1.0");
  // Before 27, or with one side from before 27: publish time, as 6.x decides.
  const legacyStable = { channel: "stable", version: "6.4.1", releasedAt: at("2026-12-20") };
  const legacyNightly = { channel: "beta", version: "6.4.0", releasedAt: at("2026-12-21") };
  assert.equal(preferredRelease(legacyStable, legacyNightly), legacyNightly, "a 6.x nightly after a 6.4.1 fix still wins by time");
  assert.equal(preferredRelease({ ...legacyNightly, releasedAt: at("2026-12-19") }, legacyStable), legacyStable);
  const firstNightly = { channel: "beta", version: "27.1.0-beta.20261215", releasedAt: at("2026-12-15") };
  assert.equal(preferredRelease(legacyStable, firstNightly), legacyStable, "6.4.1 published later than a 27.1 nightly: time decides");
  // Equal versions: the later published, stable on an exact tie.
  const same = { channel: "beta", version: "27.1.0", releasedAt: at("2027-03-10") };
  assert.equal(preferredRelease({ channel: "stable", version: "27.1.0", releasedAt: at("2027-03-09") }, same), same);
  const tie = { channel: "stable", version: "27.1.0", releasedAt: at("2027-03-10") };
  assert.equal(preferredRelease(tie, same), tie);
  assert.equal(preferredRelease(null, same), same);
  assert.equal(preferredRelease(tie, null), tie);
});

test("inside a channel only publish time counts, so a rollback and a pause still work", () => {
  const installed = { channel: "stable", version: "27.1.1", commit: "bbbbbbbbbbbb", releasedAt: at("2027-04-20") };
  const rolledBack = { channel: "stable", version: "27.1.0", commit: "aaaaaaaaaaaa", releasedAt: at("2027-04-21") };
  assert.equal(isUpdate(rolledBack, installed), true, "a rolled-back stable (27.1.0 published after 27.1.1) is still taken");
  const paused = { ...rolledBack, releasedAt: at("2027-03-09") };
  assert.equal(isUpdate(paused, installed), false, "a pause leaves copies on the newest release alone");
  assert.equal(isUpdate(paused, { ...installed, version: "27.0.9", commit: "cccccccccccc", releasedAt: at("2027-03-01") }), true, "an older copy takes the paused-to release");
  // Across channels a higher calendar version is taken even when published earlier.
  const nightly = { channel: "beta", version: "27.2.0-beta.20270415", commit: "dddddddddddd", releasedAt: at("2027-04-15") };
  assert.equal(isUpdate(nightly, installed), true, "a beta copy that ran a stable fix goes back to beta's higher version");
  assert.equal(outranksAcrossChannels(nightly, { ...installed, channel: null }), false, "a copy whose release.json names no channel goes by time");
  assert.equal(isUpdate({ ...nightly, commit: installed.commit }, installed), false, "never the same commit");
  assert.equal(isUpdate({ ...nightly, version: "6.4.0" }, installed), false, "versions from before 27 never outrank");
});

// Signed manifests for latestForChannel, served from memory.
const keys = generateReleaseKeyPair();
function served(manifests) {
  const files = {};
  for (const [channel, fields] of Object.entries(manifests)) {
    const bytes = Buffer.from(JSON.stringify({ format: 2, name: "EDITH", channel, expires: "2099-01-01T00:00:00Z",
      files: [["src/main.js", "a".repeat(64), 1]], ...fields }));
    files[`channels/${channel}.json`] = bytes;
    files[`channels/${channel}.json.sig`] = Buffer.from(signRelease(bytes, keys.privateKey));
  }
  return {
    baseUrl: "https://updates.invalid/", publicKeys: [keys.publicKey], signatureRetryMs: 1,
    download: async (url) => {
      const bytes = files[url.replace("https://updates.invalid/", "")];
      if (!bytes) throw Object.assign(new Error("not found"), { notFound: true });
      return bytes;
    },
  };
}

test("a beta copy runs the higher of beta's and stable's calendar versions; a stable copy runs stable's", async () => {
  const options = served({
    stable: { version: "27.1.1", commit: "bbbbbbbbbbbb", releasedAt: at("2027-04-20") },
    beta: { version: "27.2.0-beta.20270415", commit: "dddddddddddd", releasedAt: at("2027-04-15") },
  });
  assert.equal((await latestForChannel("beta", options)).version, "27.2.0-beta.20270415");
  assert.equal((await latestForChannel("stable", options)).version, "27.1.1");
  const legacy = served({
    stable: { version: "6.4.1", commit: "bbbbbbbbbbbb", releasedAt: at("2026-12-20") },
    beta: { version: "6.4.0", commit: "dddddddddddd", releasedAt: at("2026-12-19") },
  });
  assert.equal((await latestForChannel("beta", legacy)).version, "6.4.1", "before 27, the later published, as before");
});

test("the website installer's copy chooses and shows versions as the app does", async () => {
  const versions = ["27.1.0", "27.1.1", "27.1.2", "27.2.0-beta.20270415", "27.2.0-beta.20270415.2", "27.2.0-beta.20270416", "27.2.0-beta",
    "27.2.0", "27.4.0", "28.1.0-beta.20280101", "28.1.0", "6.4.0", "6.4.1", "6.5.0-beta.1", "27.2.0-beta.20270231", "27.5.0", "27.1.0-rc.1"];
  for (const version of versions) assert.equal(installerDisplay(version), displayVersion(version), version);
  const days = [at("2027-01-01"), at("2027-02-01")];
  for (const stable of versions) {
    for (const beta of versions) {
      for (const [stableDay, betaDay] of [days, [...days].reverse(), [days[0], days[0]]]) {
        const s = { version: stable, releasedAt: stableDay }, b = { version: beta, releasedAt: betaDay };
        assert.equal(installerPreferred(s, b), preferredRelease(s, b), `${stable}@${stableDay} vs ${beta}@${betaDay}`);
      }
    }
  }
  const fetchImpl = async (url) => {
    const options = served({
      stable: { version: "27.1.1", commit: "bbbbbbbbbbbb", releasedAt: at("2027-04-20") },
      beta: { version: "27.2.0-beta.20270415", commit: "dddddddddddd", releasedAt: at("2027-04-15") },
    });
    const bytes = await options.download(url.replace("https://installer.invalid/", "https://updates.invalid/")).catch(() => null);
    return bytes ? new Response(bytes) : new Response("", { status: 404 });
  };
  const chosen = await latestRelease("https://installer.invalid/", "beta", { publicKeys: [keys.publicKey], fetchImpl, signatureRetryMs: 1 });
  assert.equal(chosen.version, "27.2.0-beta.20270415");
});

function stageFixture(root, commit, stamp) {
  const directory = versionPath(root, commit);
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, "src", "main.js"), "");
  writeFileSync(join(directory, "release.json"), JSON.stringify({ commit, ...stamp }));
  writeFileSync(join(directory, ".complete"), "");
}

test("a beta copy on a withdrawn stable release receives the rollback, then resumes beta", async (t) => {
  const root = temporaryFolder("orion-version-rollback-", t);
  const resultPath = join(root, "last.json");
  const withdrawn = { channel: "stable", version: "27.2.0", commit: "aaaaaaaaaaaa", releasedAt: at("2027-04-18") };
  const stable = { channel: "stable", version: "27.1.1", commit: "bbbbbbbbbbbb", releasedAt: at("2027-04-20") };
  const beta = { channel: "beta", version: "27.2.0-beta.20270415", commit: "dddddddddddd", releasedAt: at("2027-04-15") };
  const options = served({ stable, beta });
  for (const stamp of [withdrawn, stable, beta]) stageFixture(root, stamp.commit, stamp);
  selectChannel(root, "beta");
  activateVersion(root, "beta", withdrawn, { resultPath });
  const sameBuild = served({ stable, beta: { ...beta, commit: withdrawn.commit } });
  const unchanged = await checkChannel(root, "beta", sameBuild);
  assert.equal(unchanged.available, false, "the live beta still offers this commit, so avoid two restarts back to it");
  assert.equal((await checkChannel(root, "stable", sameBuild)).available, true, "stable still takes its rollback");
  const rollback = await checkChannel(root, "beta", options);
  assert.equal(rollback.available, true);
  assert.equal(rollback.latest.commit, stable.commit);
  activateVersion(root, "beta", rollback.latest, { resultPath });
  const next = await checkChannel(root, "beta", options);
  assert.equal(next.available, true);
  assert.equal(next.latest.commit, beta.commit);
  activateVersion(root, "beta", next.latest, { resultPath });
  assert.equal((await checkChannel(root, "beta", options)).available, false);
  assert.equal(readActive(root).beta, beta.commit);
  assert.equal(readActive(root).stable, stable.commit);

  // The user can also have switched back to stable before the rollback.
  activateVersion(root, "beta", withdrawn, { resultPath });
  selectChannel(root, "stable");
  activateVersion(root, "stable", stable, { resultPath });
  assert.equal(readActive(root).beta, null, "a mirrored stable pointer must follow the rollback");
  assert.equal(readActive(root).previous.beta, withdrawn.commit);
});

test("a beta release that stable outranks stops being beta's; one that outranks stable stays", (t) => {
  const root = temporaryFolder("orion-version-overtaken-", t);
  const staged = (commit, stamp) => stageFixture(root, commit, stamp);
  const resultPath = join(root, "last.json");
  staged("aaaaaaaaaaaa", { version: "27.2.0-beta.20270415", releasedAt: at("2027-04-15"), channel: "beta" });
  staged("bbbbbbbbbbbb", { version: "27.1.1", releasedAt: at("2027-04-20"), channel: "stable" });
  selectChannel(root, "beta");
  activateVersion(root, "beta", { commit: "aaaaaaaaaaaa", channel: "beta", version: "27.2.0-beta.20270415" }, { resultPath });
  activateVersion(root, "stable", { commit: "bbbbbbbbbbbb", channel: "stable", version: "27.1.1" }, { resultPath });
  assert.equal(readActive(root).beta, "aaaaaaaaaaaa", "a later 27.1.1 does not overtake the 27.2 nightly");
  assert.equal(currentRelease(versionPath(root, "bbbbbbbbbbbb")).channel, "stable", "release.json says which channel a release came from");
  staged("cccccccccccc", { version: "27.2.0", releasedAt: at("2027-04-14"), channel: "stable" });
  activateVersion(root, "stable", { commit: "cccccccccccc", channel: "stable", version: "27.2.0" }, { resultPath });
  assert.equal(readActive(root).beta, null, "27.2.0 outranks its nightlies, so beta runs stable's");
});

test("package.json's version and every tour step fit the scheme", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(version, /^(?:\d{2}\.[1-4]\.\d+(?:-beta(?:\.\d+)*)?|[1-6]\.\d+\.\d+)$/, "YY.Q.N(-beta), or the 6.x form until 27.1");
  for (const step of TOUR_STEPS) assert.match(step.since, /^\d+\.\d+\.\d+$/, `tour step ${step.id}: since has three parts`);
});

test("the tour and the splash treat a line's nightlies, release and fixes as one", () => {
  const steps = [{ id: "a", since: "27.1.0", title: "A" }, { id: "b", since: "27.2.0", title: "B" }];
  assert.deepEqual(newsSince("6.4.0", "27.1.0-beta.20261215", steps).map((step) => step.id), ["a"], "a nightly toward 27.1 shows 27.1's news");
  assert.deepEqual(newsSince("27.1.0-beta.20261215", "27.1.2", steps), [], "seen on beta: the release and its fixes add nothing");
  assert.match(startupTour({ version: "27.1.0", seenVersion: "6.4.0" }).steps[0].title, /^What's new in Orion 27\.1$/);
  assert.equal(startupTour({ version: "27.1.2", seenVersion: "6.4.0" }).steps[0].title, "What's new in Orion 27.1", "a fix still names its line");
  // The splash intro (Splash.jsx) keys on lineOrVersion.
  assert.equal(lineOrVersion("27.2.0-beta.20270415"), "27.2");
  assert.equal(lineOrVersion("27.2.0-beta.20270416.2"), "27.2", "the intro plays once per line, not per nightly");
  assert.equal(lineOrVersion("27.2.1"), "27.2");
  assert.equal(lineOrVersion("6.4.0"), "6.4.0", "before 27, per version as before");
  assert.equal(lineOrVersion(undefined), undefined);
  const splash = readFileSync(new URL("../src/desktop/renderer/Splash.jsx", import.meta.url), "utf8");
  assert.equal((splash.match(/lineOrVersion\(version\)/g) ?? []).length, 2, "the splash reads and records the intro by line");
});

test("Settings, Updates names releases as people read them, with everything on the details line", () => {
  assert.equal(releaseName({ version: "27.1.0" }), "Orion 27.1");
  assert.equal(releaseName({ version: "27.2.0-beta", checkout: true, commit: "abc1234def56" }), "Orion 27.2 dev (abc1234)");
  assert.equal(releaseDetails({ version: "27.1.2", channel: "stable", commit: "ebf3893fa4621234" }), "27.1.2 · stable · ebf3893fa462");
  assert.equal(releaseDetails({ version: "27.1.2", commit: "ebf3893fa462" }, "beta"), "27.1.2 · beta · ebf3893fa462", "the followed channel when release.json does not say");
  const view = { phase: "idle", current: { version: "27.1.0", commit: "aaaaaaaaaaaa" }, ready: { version: "27.2.0-beta.20270415", commit: "bbbbbbbbbbbb" },
    latest: { version: "27.2.0-beta.20270415", commit: "bbbbbbbbbbbb", notes: "- Faster" } };
  const status = updateStatus(view);
  assert.equal(status.title, "Orion 27.2 beta (Apr 15) is ready");
  assert.equal(status.notes.version, "27.2 beta (Apr 15)");
});
