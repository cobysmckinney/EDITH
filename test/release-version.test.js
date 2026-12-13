// The release scripts stamp every version and refuse one that does not fit
// the scheme (#732; scripts/release-version.js, used by scripts/release-build.js
// and callable from a release workflow).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { followingLine, main, pacificDay, releaseTitle, stampVersion } from "../scripts/release-version.js";
import { releaseVersion } from "../scripts/release-build.js";

// Noon Pacific on a day (20:00 UTC in winter, 19:00 in summer: both the same day).
const noon = (day) => Date.parse(`${day}T20:00:00Z`);
const stamp = (options) => stampVersion(options).version;

test("a nightly is package.json's line with the Pacific date, and a second build that day is numbered", () => {
  assert.equal(stamp({ kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270414", now: noon("2027-04-15") }),
    "27.2.0-beta.20270415");
  assert.equal(stamp({ kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270415", now: noon("2027-04-15") }),
    "27.2.0-beta.20270415.2");
  assert.equal(stamp({ kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270415.2",
    known: ["27.2.0-beta.20270415"], now: noon("2027-04-15") }), "27.2.0-beta.20270415.3");
  // A rollback left an earlier build live; the kept manifests still count.
  assert.equal(stamp({ kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270415",
    known: ["27.2.0-beta.20270415.2"], now: noon("2027-04-15") }), "27.2.0-beta.20270415.3");
  assert.equal(pacificDay(Date.parse("2027-04-16T06:59:00Z")), "20270415", "late evening in California is still that day");
  assert.equal(pacificDay(Date.parse("2027-04-16T07:01:00Z")), "20270416");
  assert.equal(pacificDay(Date.parse("2027-01-01T07:59:00Z")), "20261231", "and in winter (UTC-8)");
});

test("a stable is its line's first release; a fix is the live stable's next", () => {
  assert.equal(stamp({ kind: "stable", packageVersion: "27.1.0-beta", liveStable: "6.4.0" }), "27.1.0", "27 ships as 27.1.0");
  assert.equal(stamp({ kind: "stable", packageVersion: "27.1.0", liveStable: "6.4.0" }), "27.1.0", "also when package.json names the release itself");
  assert.equal(stamp({ kind: "fix", packageVersion: "27.2.0-beta", liveStable: "27.1.0" }), "27.1.1");
  assert.equal(stamp({ kind: "fix", packageVersion: "27.2.0-beta", liveStable: "27.1.1", now: noon("2027-05-04") }), "27.1.2",
    "a fix published in the following quarter keeps its line");
  assert.equal(stamp({ kind: "fix", packageVersion: "6.4.0", liveStable: "6.4.0" }), "6.4.1", "while stable is still 6.x");
  assert.equal(stamp({ kind: "stable", packageVersion: "6.4.1", liveStable: "6.4.0" }), "6.4.1", "before 27 a stable keeps package.json's version");
  assert.equal(stamp({ kind: "beta", packageVersion: "6.4.0", liveStable: "6.4.0", liveBeta: "6.4.0" }), "6.4.0",
    "and so does a beta, as before stamping");
});

test("the year boundary: 27.4.0, then next at 28.1.0-beta, then 28.1.0", () => {
  assert.equal(stamp({ kind: "stable", packageVersion: "27.4.0-beta", liveStable: "27.3.2" }), "27.4.0");
  assert.equal(followingLine("27.4.0"), "28.1.0-beta");
  assert.equal(followingLine("27.1.0"), "27.2.0-beta");
  assert.equal(followingLine("6.4.0"), null);
  assert.equal(stamp({ kind: "beta", packageVersion: "28.1.0-beta", liveStable: "27.4.0", liveBeta: "27.4.0-beta.20271213", now: noon("2027-12-20") }),
    "28.1.0-beta.20271220");
  assert.equal(stamp({ kind: "stable", packageVersion: "28.1.0-beta", liveStable: "27.4.0" }), "28.1.0");
  assert.equal(stamp({ kind: "fix", packageVersion: "28.2.0-beta", liveStable: "28.1.0" }), "28.1.1");
});

test("each guard refuses, naming --override-version", () => {
  const refused = (options, why) => assert.throws(() => stampVersion(options), (error) => why.test(error.message) && /--override-version <version>/.test(error.message));
  // A second release of a line must be a fix.
  refused({ kind: "stable", packageVersion: "27.1.0-beta", liveStable: "27.1.0" }, /a second release of a line is a fix/);
  refused({ kind: "stable", packageVersion: "27.1.0-beta", liveStable: "27.2.0" }, /27\.1 is out/);
  // Every version above its channel's live version.
  refused({ kind: "stable", packageVersion: "6.4.0", liveStable: "6.4.0" }, /not above the live stable release 6\.4\.0/);
  refused({ kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270416", now: noon("2027-04-15") },
    /not above the live beta release/);
  // A beta above the live stable: next's package.json was not moved on.
  refused({ kind: "beta", packageVersion: "27.1.0-beta", liveStable: "27.1.0", liveBeta: "27.1.0-beta.20270308", now: noon("2027-03-10") },
    /set next's package.json to the following line \(27\.2\.0-beta\)/);
  // A stable has no suffix and fits YY.Q.N, or the 6.x form until 27.1.0 is out.
  refused({ kind: "stable", packageVersion: "6.5.0", liveStable: "27.1.0" }, /not a stable version/);
  assert.throws(() => stampVersion({ kind: "fix", packageVersion: "x", liveStable: "27.1.0-beta.20270308" }), /A fix needs a live stable/);
  assert.throws(() => stampVersion({ kind: "fix", packageVersion: "x", liveStable: null }), /A fix needs a live stable/);
  // Not a version the scheme can stamp at all.
  assert.throws(() => stampVersion({ kind: "beta", packageVersion: "27.1.0", liveStable: "6.4.0" }), /needs the coming line/);
  assert.throws(() => stampVersion({ kind: "stable", packageVersion: "6.5.0-rc.1", liveStable: "6.4.0" }), /no release line/);
  assert.throws(() => stampVersion({ kind: "nightly", packageVersion: "27.1.0-beta" }), /Unknown release kind/);
});

test("--override-version publishes exactly that version, if installed copies accept it", () => {
  assert.deepEqual(stampVersion({ kind: "stable", packageVersion: "27.1.0-beta", liveStable: "27.1.0", override: "27.1.5" }),
    { version: "27.1.5", legacy: false, override: true });
  assert.equal(stamp({ kind: "beta", packageVersion: "27.1.0-beta", liveStable: "27.1.0", override: "27.1.1-beta.20270310" }), "27.1.1-beta.20270310");
  for (const bad of ["27.1", "27.2-beta.3", "v27.1.0", "27.1.0 "]) {
    assert.throws(() => stampVersion({ kind: "stable", packageVersion: "27.1.0-beta", override: bad }), /not a version installed copies accept/, bad);
  }
});

test("--expect-version (a tag) must be what the stamp gives, as a line's release or a fix", () => {
  assert.equal(stamp({ kind: "stable", packageVersion: "27.2.0-beta", liveStable: "27.1.0", expect: "27.2.0" }), "27.2.0");
  assert.equal(stamp({ kind: "stable", packageVersion: "27.2.0-beta", liveStable: "27.1.0", expect: "27.1.1" }), "27.1.1");
  assert.throws(() => stampVersion({ kind: "stable", packageVersion: "27.2.0-beta", liveStable: "27.1.0", expect: "27.1.2" }),
    /The tag names 27\.1\.2, but stable would be 27\.2\.0 or 27\.1\.1/);
});

// #926: release.yml plans the version, tag and title, then stamps after the tests.
test("--expect-version holds a beta to the planned day, so a run over midnight is refused rather than mislabelled", () => {
  const planned = { kind: "beta", packageVersion: "27.2.0-beta", liveStable: "27.1.0", liveBeta: "27.2.0-beta.20270414", expect: "27.2.0-beta.20270415" };
  assert.equal(stamp({ ...planned, now: Date.parse("2027-04-16T06:55:00Z") }), "27.2.0-beta.20270415", "still the planned day in California");
  assert.throws(() => stampVersion({ ...planned, now: Date.parse("2027-04-16T07:05:00Z") }),
    /27\.2\.0-beta\.20270415 was planned, but the beta would now be 27\.2\.0-beta\.20270416/);
  // Another beta published in between would give this one the next number.
  assert.throws(() => stampVersion({ ...planned, known: ["27.2.0-beta.20270415"], now: noon("2027-04-15") }), /would now be 27\.2\.0-beta\.20270415\.2/);
  assert.equal(stamp({ kind: "beta", packageVersion: "6.4.0", liveStable: "6.4.0", expect: "6.4.0" }), "6.4.0", "before 27");
  assert.throws(() => main(["stamp", "--channel", "beta", "--package-version", "27.2.0-beta", "--expect-version", "27.2.0-beta.20270415"],
    { now: noon("2027-04-16") }), /was planned/);
});

test("release-build stamps from package.json and the live manifests, and --fix is stable only", () => {
  const previous = { stable: { version: "27.1.0" }, beta: { version: "27.2.0-beta.20270414" } };
  const context = { packageVersion: "27.2.0-beta", known: [], now: noon("2027-04-15") };
  assert.equal(releaseVersion("beta", previous, {}, context).version, "27.2.0-beta.20270415");
  assert.equal(releaseVersion("stable", previous, { fix: true }, context).version, "27.1.1");
  assert.equal(releaseVersion("stable", previous, {}, context).version, "27.2.0");
  assert.equal(releaseVersion("stable", { stable: null, beta: null }, {}, { ...context, packageVersion: "27.1.0-beta" }).version, "27.1.0",
    "the first release ever");
  assert.throws(() => releaseVersion("beta", previous, { fix: true }, context), /--fix publishes to stable only/);
});

test("GitHub release titles read as people see the version", () => {
  assert.equal(releaseTitle("27.1.0", "stable", { date: "2027-03-09", commit: "abc1234def56" }), "Wingman 27.1");
  assert.equal(releaseTitle("27.1.1", "stable", { date: "2027-04-02", commit: "abc1234def56" }), "Wingman 27.1.1");
  assert.equal(releaseTitle("27.2.0-beta.20270415.2", "beta", { date: "2027-04-14", commit: "abc1234def56" }), "Wingman 27.2 beta 2027-04-15 (abc1234)");
  assert.equal(releaseTitle("6.4.0", "beta", { date: "2026-12-11", commit: "abc1234def56" }), "Wingman 6.4.0 nightly 2026-12-11 (abc1234)", "as before 27");
  assert.equal(releaseTitle("6.4.1", "stable", { date: "2026-12-20", commit: "abc1234def56" }), "Wingman 6.4.1");
});

test("the command line prints the stamp, or why it is refused, for a workflow to use", () => {
  const now = noon("2027-04-15");
  assert.equal(main(["stamp", "--channel", "beta", "--package-version", "27.2.0-beta", "--live-stable", "27.1.0", "--live-beta", "27.2.0-beta.20270415",
    "--known", "27.2.0-beta.20270415.2,27.2.0-beta.20270414"], { now }), "27.2.0-beta.20270415.3");
  assert.equal(main(["stamp", "--channel", "stable", "--fix", "--live-stable", "27.1.1"], { now }), "27.1.2");
  assert.equal(main(["stamp", "--channel", "stable", "--package-version", "27.1.0-beta", "--live-stable", "6.4.0", "--expect-version", "27.1.0"], { now }), "27.1.0");
  assert.equal(main(["stamp", "--channel", "stable", "--package-version", "27.1.0-beta", "--live-stable", "27.1.0", "--override-version", "27.1.9"], { now }), "27.1.9");
  assert.equal(main(["stamp", "--channel", "stable", "--package-version", "27.1.0-beta"], { now }), "27.1.0", "nothing published yet");
  assert.throws(() => main(["stamp", "--channel", "beta", "--fix", "--package-version", "27.2.0-beta"], { now }), /--fix publishes to stable only/);
  assert.throws(() => main(["stamp", "--channel", "nightly"], { now }), /stable or beta/);
  assert.throws(() => main(["stamp", "--channel", "stable", "--override-version", "27.1.9", "--expect-version", "27.1.9"], { now }), /not both/);
  for (const bad of [["stamp", "--live"], ["stamp", "--channel"], ["stamp", "--channel", "beta", "--channel", "stable"], ["bump"]]) {
    assert.throws(() => main(bad, { now }), /^Error: Usage/, bad.join(" "));
  }
  assert.equal(main(["next-line", "27.4.0"]), "28.1.0-beta");
  assert.equal(main(["title", "27.1.0", "stable", "2027-03-09", "abc1234def"]), "Wingman 27.1");
  // As a process: the version alone on stdout; a refusal on stderr, exit code 1.
  const script = fileURLToPath(new URL("../scripts/release-version.js", import.meta.url));
  const ok = spawnSync(process.execPath, [script, "stamp", "--channel", "stable", "--fix", "--live-stable", "27.1.0"], { encoding: "utf8" });
  assert.deepEqual([ok.status, ok.stdout, ok.stderr], [0, "27.1.1\n", ""]);
  const refused = spawnSync(process.execPath, [script, "stamp", "--channel", "stable", "--package-version", "27.1.0-beta", "--live-stable", "27.1.0"], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /a second release of a line is a fix .*--override-version/);
});

test("the version goes into the manifest only: no release step edits package.json or commits", () => {
  for (const file of ["../scripts/release-version.js", "../scripts/release-build.js"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    // (release-build.js writes a copy into a scratch folder to build dependencies.)
    assert.equal(/writeFileSync\((?!join\(work, )[^)]*package/.test(source), false, `${file} writes the checkout's package.json`);
    assert.equal(/npm version|"commit",|"push"/.test(source), false, `${file} bumps or commits`);
  }
  const build = readFileSync(new URL("../scripts/release-build.js", import.meta.url), "utf8");
  assert.equal((build.match(/versioned\.version/g) ?? []).length, 3, "the stamped version is logged and put in the release stamp, nothing else");
  assert.match(build, /const stamp = \{ \.\.\.releaseStamp\(\), version: versioned\.version \};/);
  // Besides the manifest, it only names the stable's release notes file (scripts/release-notes.js), which is read.
  const notesUses = ['stableNotes(stamp.version, git, MAX_NOTES_CHARS)', 'releaseNotes(channel, stamp.version, previous[channel]?.commit)'];
  for (const use of notesUses) assert.ok(build.includes(use), use);
  const withoutNotes = notesUses.reduce((text, use) => text.replaceAll(use, ''), build);
  assert.equal((withoutNotes.match(/stamp\.version/g) ?? []).length, 1, "and the release stamp's version goes only into the manifest");
  assert.equal(build.includes("sourceArchive(files, "), false, "the source archive does not depend on the version");
  for (const name of ["release.yml", "release-manage.yml"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    assert.equal(/require\('\.\/package\.json'\)\.version/.test(workflow), false, `${name} reads the stamped version, not package.json's`);
  }
});
