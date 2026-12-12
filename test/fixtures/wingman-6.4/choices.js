// Wingman 6.4.0 (0a05503): how an installed copy chooses a release and reads
// the tour's seen version. The bodies are copied unchanged; only what they
// read from disk is passed in. See README.md.

// src/update/updater.js:227
const releasedAt = (manifest) => Date.parse(manifest?.releasedAt ?? "") || 0;

// src/update/updater.js:236, the end of latestForChannel("beta").
export function betaChoice(stable, beta) {
  return beta && releasedAt(beta) > releasedAt(stable) ? beta : stable;
}

// src/update/updater.js:525-531, withoutOvertakenBeta: beta stops running
// its own release when stable's is newer. betaRelease and stableRelease are
// what currentRelease read from each folder's release.json.
export function betaOvertaken(betaRelease, stableRelease) {
  const betaTime = releasedAt(betaRelease);
  const stableTime = releasedAt(stableRelease);
  return Boolean(betaTime && stableTime > betaTime);
}

// src/desktop/tour.js:7-14, readSeenVersion: the seen version it keeps.
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
export function acceptsSeenVersion(seen) {
  return typeof seen === "string" && VERSION.test(seen);
}
