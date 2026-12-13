// The version a release is published as (#732). The release scripts stamp
// it into the signed manifest; nobody types or commits a release version.
// package.json only names the coming line ("27.2.0-beta" on next), and the
// installed copy writes the manifest's version into its release.json
// (src/update/updater.js), 6.x copies included, so a promoted nightly needs
// no bump commit and its source archive keeps its bytes.
//
//   beta    <package version>.<YYYYMMDD>[.k]: 27.2.0-beta on 15 April 2027
//           gives 27.2.0-beta.20270415, a second build that day
//           27.2.0-beta.20270415.2 (the Pacific date, as nightly tags use)
//   stable  the line package.json names, as its first release: 27.1.0
//   fix     the live stable's line with the next fix: 27.1.0 gives 27.1.1;
//           while stable is still 6.x, 6.4.0 gives 6.4.1
//
// Before 27 (package.json "6.4.0", no "-beta") a beta or stable keeps
// package.json's version, as releases did before stamping.
//
// Guards, each of which names --override-version for a deliberate exception:
//   - a stable has no suffix and fits YY.Q.N (or the 6.x form while the live
//     stable is still 6.x);
//   - a stable's line is above the live stable's (a second release of one
//     line is a fix);
//   - every version is above its channel's live version (semver precedence);
//   - a beta is above the live stable (a next whose package.json was not
//     moved on to the following line after a stable is refused).
// There are no date gates: Wingman 27 ships as 27.1.0 when it is done
// (owner decision, #825), not on a quarterly train.
//
// scripts/release-ftp.js stamps each release it builds with this; a release
// workflow can call the command line directly:
//
//   node scripts/release-version.js stamp --channel stable|beta [--fix]
//        [--live-stable <v>] [--live-beta <v>] [--known <v>,<v>...]
//        [--package-version <v>] [--override-version <v> | --expect-version <v>]
//     prints the version, or why it is refused (exit code 1). --live-*: what
//     the channels serve now (leave one out when it serves nothing); --known:
//     other beta versions already published; --package-version defaults to
//     package.json's. --expect-version: refuse unless the stamp is <v> (a
//     tag names it; for stable, the line's release or the next fix; for
//     beta, the version the run was planned with).
//   node scripts/release-version.js title <version> <stable|beta> <YYYY-MM-DD> <commit>
//     the GitHub release's title
//   node scripts/release-version.js next-line <version>
//     what next's package.json moves to after <version> (27.1.0: 27.2.0-beta)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareReleaseVersions, displayVersion, parseVersion, versionLine } from "../src/update/version-scheme.js";

// What every installed copy accepts (src/update/release.js, unchanged).
const MANIFEST_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const STABLE_CALENDAR = /^\d{2}\.[1-4]\.\d+$/;
const STABLE_LEGACY = /^\d+\.\d+\.\d+$/;
export const KINDS = ["beta", "stable", "fix"];

const OVERRIDE_HINT = "Pass --override-version <version> to publish another version deliberately.";
const refuse = (message) => { throw Object.assign(new Error(`${message} ${OVERRIDE_HINT}`), { versionRefused: true }); };

// "20270415": the day in Pacific time, as nightly tags (nightly-YYYYMMDD) use.
export function pacificDay(now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  return `${parts.year}${parts.month}${parts.day}`;
}

// "27.2.0-beta" after a line's first release: what next's package.json names
// once 27.1.0 is out (27.4.0 gives 28.1.0-beta). null before 27.
export function followingLine(version) {
  const parsed = parseVersion(version);
  if (!parsed || parsed.legacy) return null;
  return parsed.quarter === 4 ? `${parsed.year + 1}.1.0-beta` : `${parsed.year}.${parsed.quarter + 1}.0-beta`;
}

// The nightly's version: base, or base.k for the k-th build of the day.
function betaStamp(packageVersion, day, known) {
  const base = `${packageVersion}.${day}`;
  const builds = known.map((version) => (version === base ? 1 : version?.startsWith(`${base}.`) ? Number(version.slice(base.length + 1)) : 0))
    .filter((build) => Number.isSafeInteger(build) && build > 0);
  const next = builds.length ? Math.max(...builds) + 1 : 1;
  return next === 1 ? base : `${base}.${next}`;
}

function stampBeta(packageVersion, { day, known }) {
  const parsed = parseVersion(packageVersion);
  if (parsed?.legacy && parsed.prerelease === null) return { version: packageVersion, legacy: true };
  if (!parsed || parsed.legacy || !parsed.beta || parsed.beta.date !== null) {
    throw new Error(`package.json names ${packageVersion}; a beta needs the coming line, such as 27.2.0-beta (YY.Q.0-beta).`);
  }
  return { version: betaStamp(packageVersion, day, known), legacy: false };
}

function stampStable(packageVersion) {
  const parsed = parseVersion(packageVersion);
  if (parsed?.legacy && parsed.prerelease === null) return { version: packageVersion, legacy: true };
  if (!parsed || parsed.legacy) throw new Error(`package.json names ${packageVersion}, which is no release line (such as 27.1.0-beta or 27.1.0).`);
  return { version: `${versionLine(packageVersion)}.0`, legacy: false };
}

function stampFix(liveStable) {
  const parsed = parseVersion(liveStable);
  if (!parsed || parsed.prerelease !== null) throw new Error(`A fix needs a live stable release to follow${liveStable ? `; stable serves ${liveStable}` : ""}.`);
  return parsed.legacy
    ? { version: `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`, legacy: true }
    : { version: `${versionLine(liveStable)}.${parsed.fix + 1}`, legacy: false };
}

const above = (version, live) => !live || compareReleaseVersions(version, live) > 0;

// Throws (with OVERRIDE_HINT) when version breaks a guard for its kind.
function checkGuards(kind, version, { legacy, liveStable, liveBeta }) {
  const live = kind === "beta" ? liveBeta : liveStable;
  if (kind !== "beta") {
    const liveIsCalendar = parseVersion(liveStable)?.legacy === false;
    if (legacy ? !STABLE_LEGACY.test(version) || liveIsCalendar : !STABLE_CALENDAR.test(version)) {
      refuse(`${version} is not a stable version: stable has no suffix and reads YY.Q.N (27.1.0), or the 6.x form until 27.1.0 is out.`);
    }
    if (kind === "stable" && !legacy && liveIsCalendar && compareReleaseVersions(`${versionLine(version)}.0`, `${versionLine(liveStable)}.0`) <= 0) {
      refuse(`Stable already serves ${liveStable}, so ${versionLine(version)} is out: a second release of a line is a fix (--fix), and a new line needs package.json on master to name it (such as ${followingLine(liveStable)}).`);
    }
  }
  if (!above(version, live)) refuse(`${version} is not above the live ${kind === "beta" ? "beta" : "stable"} release ${live}.`);
  if (kind === "beta" && !legacy && !above(version, liveStable)) {
    refuse(`${version} is not above the live stable release ${liveStable}: set next's package.json to the following line (${followingLine(liveStable) ?? "YY.Q.0-beta"}) first.`);
  }
}

// { version, legacy, override } for a release of kind ("beta", "stable" or
// "fix"). liveStable, liveBeta: the versions the channels serve now (or
// null); known: every beta version published or kept, to number a second
// build of a day. override: publish exactly that version, unchecked but for
// the form every installed copy accepts. expect: the version a tag names
// (the Publish workflow), or the release workflow planned; for stable, the
// train or the fix that gives it.
export function stampVersion({ kind, packageVersion, liveStable = null, liveBeta = null, known = [], now = Date.now(), override = null, expect = null }) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown release kind ${kind}: beta, stable or fix.`);
  if (override !== null) {
    if (!MANIFEST_VERSION.test(override) || !parseVersion(override)) throw new Error(`--override-version ${override} is not a version installed copies accept (such as 27.1.0).`);
    return { version: override, legacy: parseVersion(override).legacy, override: true };
  }
  if (expect !== null && kind !== "beta") {
    const candidates = ["stable", "fix"].map((candidate) => { try { return stampVersion({ kind: candidate, packageVersion, liveStable, liveBeta, known, now }); } catch { return null; } });
    const match = candidates.find((candidate) => candidate?.version === expect);
    if (!match) refuse(`The tag names ${expect}, but stable would be ${candidates.filter(Boolean).map((candidate) => candidate.version).join(" or ") || "refused"}.`);
    return match;
  }
  const stamp = kind === "beta" ? stampBeta(packageVersion, { day: pacificDay(now), known: [liveBeta, ...known] })
    : kind === "stable" ? stampStable(packageVersion) : stampFix(liveStable);
  if (!(stamp.legacy && kind === "beta")) checkGuards(kind, stamp.version, { legacy: stamp.legacy, liveStable, liveBeta });
  // A nightly planned before midnight must not be stamped with the next day
  // after its tests: its tag and title already name the planned version.
  if (expect !== null && stamp.version !== expect) {
    refuse(`${expect} was planned, but the beta would now be ${stamp.version} (the Pacific date changed, or another beta was published). Run the release again.`);
  }
  return { ...stamp, override: false };
}

// stampVersion for a release to channel ("stable" or "beta"): fix makes a
// stable a fix.
export function stampForChannel(channel, { fix = false, ...options } = {}) {
  if (!["stable", "beta"].includes(channel)) throw new Error("The channel is stable or beta.");
  if (fix && channel !== "stable") throw new Error("--fix publishes to stable only.");
  return stampVersion({ kind: channel === "beta" ? "beta" : fix ? "fix" : "stable", ...options });
}

// The GitHub release's title: "Wingman 27.1", "Wingman 27.1.1",
// "Wingman 27.2 beta 2027-04-15 (abc1234)"; before 27 as it was:
// "Wingman 6.4.0", "Wingman 6.4.0 nightly 2026-12-11 (abc1234)".
export function releaseTitle(version, channel, { date, commit }) {
  const parsed = parseVersion(version);
  const short = String(commit ?? "").slice(0, 7);
  if (channel === "stable") return `Wingman ${displayVersion(version)}`;
  if (parsed && !parsed.legacy && parsed.beta) return `Wingman ${versionLine(version)} beta ${parsed.beta.date ?? date} (${short})`;
  return `Wingman ${version} nightly ${date} (${short})`;
}

const USAGE = "Usage: release-version.js stamp --channel stable|beta [--fix] [--live-stable <v>] [--live-beta <v>] [--known <v>,...] " +
  "[--package-version <v>] [--override-version <v> | --expect-version <v>] | title <version> <stable|beta> <YYYY-MM-DD> <commit> | next-line <version>";
const VALUE_OPTIONS = ["--channel", "--live-stable", "--live-beta", "--known", "--package-version", "--override-version", "--expect-version"];

// { channel, fix, liveStable, ... } from stamp's arguments.
function stampOptions(args) {
  const values = {};
  let fix = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--fix") { fix = true; continue; }
    if (!VALUE_OPTIONS.includes(args[index]) || index + 1 >= args.length || args[index] in values) throw new Error(USAGE);
    values[args[index]] = args[++index];
  }
  if (values["--override-version"] !== undefined && values["--expect-version"] !== undefined) throw new Error("Pass --override-version or --expect-version, not both.");
  const packageVersion = values["--package-version"] ?? JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  return { channel: values["--channel"] ?? "", fix, packageVersion, liveStable: values["--live-stable"] || null, liveBeta: values["--live-beta"] || null,
    known: values["--known"] ? values["--known"].split(",").filter(Boolean) : [], override: values["--override-version"] ?? null, expect: values["--expect-version"] ?? null };
}

export function main(argv, { now = Date.now() } = {}) {
  const [command, ...rest] = argv;
  if (command === "stamp") {
    const { channel, ...options } = stampOptions(rest);
    return stampForChannel(channel, { ...options, now }).version;
  }
  if (command === "title" && rest.length === 4) return releaseTitle(rest[0], rest[1], { date: rest[2], commit: rest[3] });
  if (command === "next-line" && rest.length === 1) return followingLine(rest[0]) ?? "";
  throw new Error(USAGE);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(main(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
