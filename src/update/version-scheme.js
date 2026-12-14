// Wingman's release versions: how they are read, shown and compared (#731).
//
// From 27.1 a version names a year and a quarter: "Wingman 27.1" is the
// release line of the first quarter of 2027. What is stored (package.json,
// the signed manifest, release.json, tags) always has three parts and is
// valid semver, because every installed 6.x copy, the website installer and
// the tour store reject anything else (src/update/release.js,
// site/public/install.mjs, src/desktop/tour.js keep those patterns):
//
//   stored                     shown
//   27.1.0                     27.1                  a line's first release
//   27.1.2                     27.1.2                its second fix
//   27.2.0-beta.20270415       27.2 beta (Apr 15)    a nightly toward 27.2
//   27.2.0-beta.20270415.2     27.2 beta (Apr 15)    a second build that day
//   27.2.0-beta                27.2 dev (abc1234)    a git checkout of next
//   6.4.0                      6.4.0                 releases before 27 (legacy)
//
// The release scripts stamp the version (scripts/release-version.js); nobody
// types or commits a release version. Ordering inside a channel is by the
// manifest's publish time (releasedAt), never by version, so a rolled-back
// release still reaches its channel; between channels a newer copy prefers
// the higher version (compareReleaseVersions), with releasedAt breaking ties.
//
// No imports: the renderer, the launcher, the installer and the release
// scripts all use this file.

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const BETA = /^beta(?:\.(\d{8})(?:\.([1-9]\d*))?)?$/;
// The first calendar year; any lower major is a release from before (6.4.0).
export const FIRST_CALENDAR_YEAR = 27;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "20270415" as "2027-04-15", or null when it is not a real date.
function betaDate(digits) {
  const [year, month, day] = [digits.slice(0, 4), digits.slice(4, 6), digits.slice(6, 8)].map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

// The parts of a calendar pre-release: { date, build } for a nightly, both
// null for a checkout's "-beta"; undefined when it is no calendar beta.
function parseBeta(prerelease) {
  const match = BETA.exec(prerelease);
  if (!match) return undefined;
  if (!match[1]) return { date: null, build: null };
  const date = betaDate(match[1]);
  return date ? { date, build: match[2] ? Number(match[2]) : 1 } : undefined;
}

// { major, minor, patch, prerelease, year, quarter, fix, beta, legacy } for a
// semver version, or null. A calendar version (major 27 or later, minor 1 to
// 4, no pre-release or a calendar beta, no build metadata) has year (two digits), quarter, fix
// and beta ({ date: "2027-04-15", build: 1 }, or null for a release); every
// other valid version is legacy, with those fields null.
export function parseVersion(version) {
  const match = typeof version === "string" ? SEMVER.exec(version) : null;
  if (!match) return null;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4] ?? null;
  const base = { major, minor, patch, prerelease };
  const beta = prerelease === null ? null : parseBeta(prerelease);
  const calendar = major >= FIRST_CALENDAR_YEAR && major <= 99 && minor >= 1 && minor <= 4 && beta !== undefined && match[5] === undefined;
  if (!calendar) return { ...base, year: null, quarter: null, fix: null, beta: null, legacy: true };
  return { ...base, year: major, quarter: minor, fix: patch, beta, legacy: false };
}

export function isCalendarVersion(version) {
  const parsed = parseVersion(version);
  return Boolean(parsed) && !parsed.legacy;
}

// "27.1" for a calendar version, else null: the release line it belongs to.
export function versionLine(version) {
  const parsed = parseVersion(version);
  return parsed && !parsed.legacy ? `${parsed.year}.${parsed.quarter}` : null;
}

// What a once-per-release notice (the splash intro) keys on: the line
// ("27.2") for a calendar version, so a nightly or a fix does not count as
// a new release; the whole version before 27.
export function lineOrVersion(version) {
  return versionLine(version) ?? version;
}

// The version as people read it (without "Wingman"). commit and checkout
// come from currentRelease: a checkout's "-beta" shows its commit.
export function displayVersion(version, { commit = null, checkout = false } = {}) {
  const parsed = parseVersion(version);
  if (!parsed) return typeof version === "string" ? version : "";
  if (parsed.legacy) return version;
  const line = `${parsed.year}.${parsed.quarter}`;
  if (parsed.beta) {
    if (parsed.beta.date) {
      const [, month, day] = parsed.beta.date.split("-").map(Number);
      return `${line} beta (${MONTHS[month - 1]} ${day})`;
    }
    const short = typeof commit === "string" && /^[0-9a-f]{7,40}$/.test(commit) ? ` (${commit.slice(0, 7)})` : "";
    return checkout ? `${line} dev${short}` : `${line} beta`;
  }
  return parsed.fix === 0 ? line : `${line}.${parsed.fix}`;
}

// Semver precedence of two pre-release identifier lists.
function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const left = a.split("."), right = b.split(".");
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    if (left[index] === undefined) return -1;
    if (right[index] === undefined) return 1;
    const x = left[index], y = right[index];
    const xNumber = /^\d+$/.test(x), yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) {
      const difference = Number(x) - Number(y);
      if (difference) return Math.sign(difference);
    } else if (xNumber !== yNumber) {
      return xNumber ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

// -1, 0 or 1 by semver precedence (build metadata ignored); 0 when either
// is not a valid version, so the caller's tie-break (releasedAt) decides.
// 27.2.0-beta.20270415 > 27.1.1; 27.2.0 > 27.2.0-beta.20270415.2;
// 27.1.0 > 27.1.0-beta.20270308; 27.1.0 > 6.4.0.
export function compareReleaseVersions(a, b) {
  const left = parseVersion(a), right = parseVersion(b);
  if (!left || !right) return 0;
  for (const part of ["major", "minor", "patch"]) {
    if (left[part] !== right[part]) return left[part] < right[part] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

const publishedAt = (release) => Date.parse(release?.releasedAt ?? "") || 0;

// Which of two releases of different channels ({ version, releasedAt }, or
// null) a copy that follows both runs. When both have calendar versions the
// higher version wins, so a stable fix published after a nightly does not
// pull beta copies back to stable; otherwise, or for equal versions, the
// later published one, as 6.x copies choose. Inside one channel only the
// publish time counts (isNewer, src/update/release.js).
export function preferredRelease(a, b) {
  if (!a || !b) return a ?? b ?? null;
  if (isCalendarVersion(a.version) && isCalendarVersion(b.version)) {
    const byVersion = compareReleaseVersions(a.version, b.version);
    if (byVersion) return byVersion > 0 ? a : b;
  }
  return publishedAt(b) > publishedAt(a) ? b : a;
}

// Whether a copy running `installed` should move to `latest` because the
// other channel's release outranks it: both calendar versions, different
// channels, and latest's version higher. Publish time is checked apart.
export function outranksAcrossChannels(latest, installed) {
  return Boolean(latest?.channel && installed?.channel) && latest.channel !== installed.channel &&
    isCalendarVersion(latest.version) && isCalendarVersion(installed.version) &&
    compareReleaseVersions(latest.version, installed.version) > 0;
}
