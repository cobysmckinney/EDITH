// Decides what a Publish run (.github/workflows/publish.yml) does, from what
// the update server already serves rather than from git tags alone: stable
// releases have been published by hand with --sign (6.0.0 to 6.1.1, no
// tags), and a run that rebuilt one of them on the runner would replace its
// signed scripts with unsigned ones (#540).
//
//   schedule / workflow_dispatch: a nightly of `next`, unless either channel
//     already serves that commit, or the live stable release is not older
//     than it (beta copies would run stable, not this).
//   push of v<version>: stable; push of nightly-*: beta. When that channel
//     already serves the commit (a release published by hand, then tagged),
//     the run only records the GitHub release.
//
// It also warns when a channel's signed manifest is close to expiring: after
// that, every copy on the channel fails its update check (#546).
//
// Usage (in Actions): node scripts/release-plan.js
//   env EVENT, REF_NAME, SHA, CONTENT_URL; writes GITHUB_OUTPUT when set.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CHANNELS = ["stable", "beta"];
export const EXPIRY_WARNING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// The channel a tag releases to: v<version> is stable, nightly-* is beta.
// Anything else (vendored-v*, the vendored bundle's tag) is not a release.
export function tagChannel(tag) {
  if (/^v\d/.test(tag)) return "stable";
  if (tag.startsWith("nightly-")) return "beta";
  throw new Error(`${tag} is not a release tag (v<version> or nightly-*).`);
}

// Why this commit would reach nobody as a beta, or null. Beta copies run
// whichever of beta and stable was released later (the commit's date;
// latestForChannel in src/update/updater.js): when the live stable release is
// another commit and not older, they run stable, and so would the install
// check after the upload. commitDate: the commit's committer date (ISO).
export function overtakenByStable({ commit, commitDate, manifests }) {
  const stable = manifests.stable;
  if (!stable?.commit || stable.commit.slice(0, 12) === commit.slice(0, 12)) return null;
  if (!(Date.parse(stable.releasedAt) >= Date.parse(commitDate))) return null;
  return `${commit.slice(0, 12)} is from ${commitDate}, not later than the live stable release (${stable.releasedAt}): beta copies already run stable, so it would reach nobody as a beta`;
}

// manifests: { stable, beta }, each the parsed channel manifest or null.
// commit: the run's commit, full or short. today: YYYYMMDD in Pacific time.
// tagTaken(tag): whether a git tag of that name exists. commitDate: see
// overtakenByStable (without it that check is skipped).
export function planRelease({ event, refName = "", commit, commitDate, manifests, today, tagTaken = () => false }) {
  const short = commit.slice(0, 12);
  const servedBy = CHANNELS.filter(channel => manifests[channel]?.commit?.slice(0, 12) === short);
  const overtaken = overtakenByStable({ commit, commitDate, manifests });
  if (event === "push") {
    const channel = tagChannel(refName);
    const publish = !servedBy.includes(channel);
    // Stops the run: nothing is published, and nothing recorded as if it were.
    if (publish && channel === "beta" && overtaken) throw new Error(`${refName}: ${overtaken}. Publish a newer commit.`);
    return { tag: refName, channel, publish, reason: publish ? `Publishing ${refName} (${short}) to ${channel}.` : `${channel} already serves ${short}: recording ${refName} only.` };
  }
  if (servedBy.length) return { tag: "", channel: "beta", publish: false, reason: `next (${short}) is already released on ${servedBy.join(" and ")}.` };
  if (overtaken) return { tag: "", channel: "beta", publish: false, reason: `Nothing to publish: next ${overtaken}.` };
  let tag = `nightly-${today}`;
  if (tagTaken(tag)) tag = `${tag}-${commit.slice(0, 7)}`;
  return { tag, channel: "beta", publish: true, reason: `Cutting ${tag} from next (${short}).` };
}

// One line per channel whose manifest expires within EXPIRY_WARNING_DAYS.
export function expiryWarnings(manifests, now = Date.now()) {
  const warnings = [];
  for (const channel of CHANNELS) {
    const expires = Date.parse(manifests[channel]?.expires ?? "");
    if (!Number.isFinite(expires)) continue;
    const days = Math.floor((expires - now) / DAY_MS);
    if (days < EXPIRY_WARNING_DAYS) {
      warnings.push(days < 0
        ? `channels/${channel}.json expired on ${new Date(expires).toISOString().slice(0, 10)}: every ${channel} copy fails its update check. Publish a ${channel} release.`
        : `channels/${channel}.json expires in ${days} days (${new Date(expires).toISOString().slice(0, 10)}): publish a ${channel} release before then.`);
    }
  }
  return warnings;
}

// The channel's manifest, or null when it has never been published. Any
// other failure stops the run: an unreachable server is not "never released".
export async function fetchManifest(contentUrl, channel, fetchImpl = fetch) {
  const url = new URL(`channels/${channel}.json`, contentUrl);
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response.json();
}

function pacificDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = type => parts.find(entry => entry.type === type).value;
  return `${part("year")}${part("month")}${part("day")}`;
}

async function main() {
  const { EVENT, REF_NAME = "", SHA, CONTENT_URL, GITHUB_OUTPUT } = process.env;
  if (!EVENT || !SHA || !CONTENT_URL) throw new Error("Set EVENT, SHA and CONTENT_URL.");
  const manifests = Object.fromEntries(await Promise.all(CHANNELS.map(async channel => [channel, await fetchManifest(CONTENT_URL, channel)])));
  for (const warning of expiryWarnings(manifests)) console.log(`::warning::${warning}`);
  const { execFileSync } = await import("node:child_process");
  const tagTaken = tag => { try { execFileSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { stdio: "ignore" }); return true; } catch { return false; } };
  const commitDate = execFileSync("git", ["log", "-1", "--format=%cI", SHA], { encoding: "utf8" }).trim();
  const plan = planRelease({ event: EVENT, refName: REF_NAME, commit: SHA, commitDate, manifests, today: pacificDate(), tagTaken });
  console.log(plan.reason);
  const lines = [`tag=${plan.tag}`, `sha=${SHA}`, `channel=${plan.channel}`, `publish=${plan.publish}`];
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, lines.join("\n") + "\n");
  else console.log(lines.join("\n"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(error => { console.error(`::error::${error.message}`); process.exit(1); });
}
