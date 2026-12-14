// Installed 6.4 copies read the versions Wingman 27 stamps (#731, #826):
// their own code, kept in test/fixtures/wingman-6.4 (0a05503), parses a
// 27.1.0 manifest, takes it as an ordinary update, and reads what 27 writes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentRelease as currentRelease64, isNewer as isNewer64, parseChannelManifest as parseChannelManifest64 } from "./fixtures/wingman-6.4/release.js";
import { checkManifest as checkManifest64 } from "./fixtures/wingman-6.4/install.mjs";
import { compareVersions as compareVersions64, startupTour as startupTour64 } from "./fixtures/wingman-6.4/tour-steps.js";
import { acceptsSeenVersion as acceptsSeenVersion64, betaChoice as betaChoice64, betaOvertaken as betaOvertaken64 } from "./fixtures/wingman-6.4/choices.js";
import { stampVersion } from "../scripts/release-version.js";

// What the release server would publish for each kind of release.
const STAMPED = [
  stampVersion({ kind: "stable", packageVersion: "27.1.0-beta", liveStable: "6.4.0" }).version,
  stampVersion({ kind: "fix", packageVersion: "27.2.0-beta", liveStable: "27.1.0" }).version,
  stampVersion({ kind: "beta", packageVersion: "27.1.0-beta", liveStable: "6.4.0", liveBeta: "6.4.0", now: Date.parse("2026-12-15T20:00:00Z") }).version,
  stampVersion({ kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270415", now: Date.parse("2027-04-15T20:00:00Z") }).version,
  "28.1.0",
];

function manifest(channel, version, releasedAt = "2027-03-09T18:00:00Z") {
  return Buffer.from(JSON.stringify({
    format: 2, name: "EDITH", channel, version, commit: "abcdef123456", releasedAt, expires: "2027-09-05T18:00:00Z",
    notes: "- Calendar versions",
    files: [["src/main.js", "a".repeat(64), 10], ["src/update/install-release.js", "b".repeat(64), 10]],
    source: { file: `source/${"c".repeat(64)}.zip`, size: 100, sha256: "c".repeat(64) },
  }));
}

test("the versions 27 stamps are the ones the scheme describes", () => {
  assert.deepEqual(STAMPED, ["27.1.0", "27.1.1", "27.1.0-beta.20261215", "27.2.0-beta.20270415.2", "28.1.0"]);
});

test("6.4's updater and website installer accept every stamped manifest", () => {
  for (const version of STAMPED) {
    const channel = version.includes("-") ? "beta" : "stable";
    assert.equal(parseChannelManifest64(manifest(channel, version), channel).version, version, `updater: ${version}`);
    assert.equal(checkManifest64(manifest(channel, version), channel, Date.parse("2027-03-10T00:00:00Z")).version, version, `installer: ${version}`);
  }
  for (const twoParts of ["27.1", "27.2-beta.3"]) {
    assert.throws(() => parseChannelManifest64(manifest("stable", twoParts), "stable"), /invalid values/, `why the stored version keeps three parts: ${twoParts}`);
  }
});

test("6.4 takes 27.1.0 as an ordinary update, by commit and publish time", (t) => {
  const installed = { version: "6.4.0", commit: "ebf3893fa462", releasedAt: "2026-12-11T20:46:41Z" };
  const release = parseChannelManifest64(manifest("stable", "27.1.0"), "stable");
  assert.equal(isNewer64(release, installed), true);
  // 6.x writes the manifest's version into release.json and reads it back.
  const directory = mkdtempSync(join(tmpdir(), "wingman-64-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "6.4.0" }));
  writeFileSync(join(directory, "release.json"), JSON.stringify({ version: "27.1.0", commit: "abcdef123456", releasedAt: release.releasedAt, channel: "stable" }));
  assert.deepEqual(currentRelease64(directory), { version: "27.1.0", commit: "abcdef123456", releasedAt: release.releasedAt, checkout: false });
  assert.equal(isNewer64(release, currentRelease64(directory)), false, "and does not stage it again");
});

test("6.4 beta copies still choose by publish time, as #725 documents", () => {
  const stable = { version: "27.1.1", releasedAt: "2027-04-20T18:00:00Z" };
  const beta = { version: "27.2.0-beta.20270415", releasedAt: "2027-04-15T18:00:00Z" };
  assert.equal(betaChoice64(stable, beta), stable, "a 6.x beta copy follows a later stable fix until the next nightly");
  const nextNightly = { ...beta, version: "27.2.0-beta.20270421", releasedAt: "2027-04-21T07:00:00Z" };
  assert.equal(betaChoice64(stable, nextNightly), nextNightly, "and the next nightly brings it back");
  assert.equal(betaOvertaken64(beta, stable), true);
});

test("6.4 reads the tour state 27 writes without replaying the full tour", () => {
  for (const seen of [...STAMPED, "27.2.0-beta"]) assert.equal(acceptsSeenVersion64(seen), true, seen);
  // Rolled back to 6.4 after 27 marked its tour seen: no full tour, no news.
  assert.equal(startupTour64({ version: "6.4.0", seenVersion: "27.1.0-beta.20261215" }), null);
  assert.equal(startupTour64({ version: "6.4.0", seenVersion: "27.1.1" }), null);
  // 6.4's comparison puts 27 above 6, ignoring a beta suffix.
  assert.equal(compareVersions64("27.1.0-beta.20261215", "6.4.0"), 1);
  assert.equal(compareVersions64("27.1.0-beta.20261215", "27.1.0"), 0);
});
