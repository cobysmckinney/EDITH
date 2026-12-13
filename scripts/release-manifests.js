// Signed channel manifests after a release is published (#724, #725):
//
//   renew     re-sign the live manifest with a new expiry and nothing else
//             changed, so a channel never reaches the date every installed
//             copy refuses it (`wingman-release nightly` renews any channel
//             within RENEW_WITHIN_DAYS of it)
//   pause     re-sign the release before the newest one, keeping its own
//             releasedAt: nobody new takes the newest release, copies on it
//             stay, and new installs get the one before
//   rollback  re-sign the release before the newest one with releasedAt now:
//             every copy on the newest release, 6.x included, takes it as an
//             update (isNewer, src/update/release.js: another commit,
//             released later)
//
// Every manifest the release server signs, and every live one it reads, is
// kept in a history folder (WINGMAN_RELEASE_MANIFESTS, on the release server
// /var/lib/wingman-release/manifests/<channel>/). Pause and rollback re-sign
// from it, and only what the release key signed: each kept file is checked
// against its kept signature before it is used.
//
// Node.js built-ins and src/update only: the release server runs this
// without npm ci.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signRelease, verifyRelease } from "../src/update/signing.js";
import { parseChannelManifest, sameCommit } from "../src/update/release.js";
import { parseReleaseManifest } from "../src/update/release-envelope.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// A manifest older than this is refused by clients; publishing or renewing renews it.
export const MANIFEST_LIFETIME_MS = 180 * DAY_MS;
export const RENEW_WITHIN_DAYS = 45;
export const HISTORY_ACTIONS = Object.freeze(["publish", "live", "renew", "pause", "rollback"]);
const COMMIT = /^[0-9a-f]{7,40}$/;
const HISTORY_FILE = /^(\d{8}T\d{9}Z)-(publish|live|renew|pause|rollback)-([0-9a-f]{7,40})(?:-(\d+))?\.json$/;

// The bytes of a manifest as the release script has always written them.
export const manifestBytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
export const expiresFrom = (now) => new Date(now + MANIFEST_LIFETIME_MS).toISOString();
const day = (iso) => String(iso).slice(0, 10);

// { raw, manifest, bytes, signature }: raw is the JSON as signed (what is
// re-signed), manifest what clients read of it (parseChannelManifest).
// Throws unless a trusted key signed the bytes and clients would accept them.
export function openSigned(bytes, signature, channel, publicKeys) {
  if (!verifyRelease(bytes, signature, publicKeys)) throw new Error(`channels/${channel}.json is not signed by the release key.`);
  const manifest = parseChannelManifest(bytes, channel);
  return { raw: JSON.parse(bytes.toString("utf8")), manifest, bytes, signature: String(signature).trim() };
}

// The same for a format-3 manifest (the one inside a release envelope,
// src/update/release-envelope.js): its bytes are compact JSON as signed.
export function openRelease(bytes, signature, channel, publicKeys) {
  if (!verifyRelease(bytes, signature, publicKeys)) throw new Error(`releases/${channel}.json is not signed by the release key.`);
  const manifest = parseReleaseManifest(bytes, channel);
  return { raw: JSON.parse(bytes.toString("utf8")), manifest, bytes, signature: String(signature).trim() };
}

// Signs a format-3 manifest object and opens it again as a client would.
export function signReleaseManifest(value, channel, privateKey, publicKeys) {
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  const signature = signRelease(bytes, privateKey);
  if (!verifyRelease(bytes, signature, publicKeys)) throw new Error("The release key does not match the public key in src/update/release-key.js.");
  return openRelease(bytes, signature, channel, publicKeys);
}

// Signs a manifest and opens it again as a client would: a key the app does
// not trust, or a manifest clients would refuse, is never published.
export function signManifest(value, channel, privateKey, publicKeys) {
  const bytes = manifestBytes(value);
  const signature = signRelease(bytes, privateKey);
  if (!verifyRelease(bytes, signature, publicKeys)) throw new Error("The release key does not match the public key in src/update/release-key.js.");
  return openSigned(bytes, signature, channel, publicKeys);
}

// The channel's live manifest, opened, or null when it was never published.
// download(url, { maxBytes }) resolves to a Buffer (src/update/transport.js
// downloadBuffer) and rejects with error.notFound for a missing file.
export async function liveManifest(channel, { base, download, publicKeys }) {
  const url = `${base}channels/${channel}.json`;
  let bytes, signature;
  try {
    bytes = await download(url, { maxBytes: 4_000_000 });
    signature = await download(`${url}.sig`, { maxBytes: 512 });
  } catch (error) {
    if (error.notFound && !bytes) return null;
    throw new Error(`Could not read the live ${channel} manifest (${error.message}).`, { cause: error });
  }
  return openSigned(bytes, signature.toString("utf8"), channel, publicKeys);
}

// Whole days until the manifest expires (negative once it has).
export const daysLeft = (manifest, now) => Math.floor((Date.parse(manifest.expires) - now) / DAY_MS);

export function renewalDue(manifest, now, withinDays = RENEW_WITHIN_DAYS) {
  return Date.parse(manifest.expires) - now < withinDays * DAY_MS;
}

// The same manifest with a new expiry: its releasedAt, commit, version and
// files are unchanged, so no installed copy sees it as an update.
export const renewed = (raw, now) => ({ ...raw, expires: expiresFrom(now) });

// The release re-signed as released now: copies on a later release take it.
export const rolledBack = (raw, now) => ({ ...raw, releasedAt: new Date(now).toISOString(), expires: expiresFrom(now) });

function historyEntries(folder) {
  let names = [];
  try { names = readdirSync(folder); } catch { return []; }
  return names.map((file) => {
    const match = HISTORY_FILE.exec(file);
    return match && existsSync(join(folder, `${file}.sig`)) ? { file, at: match[1], action: match[2], count: Number(match[4] ?? 1) } : null;
  }).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at) || a.count - b.count);
}

// Keeps a signed manifest: <directory>/<channel>/<time>-<action>-<commit>.json
// and its .sig. Returns the path, or null when those bytes are kept already.
export function keepManifest(directory, channel, signed, action, now = Date.now()) {
  if (!HISTORY_ACTIONS.includes(action)) throw new Error(`Unknown history action ${action}.`);
  const folder = join(directory, channel);
  mkdirSync(folder, { recursive: true });
  for (const entry of historyEntries(folder)) {
    if (readFileSync(join(folder, entry.file)).equals(signed.bytes)) return null;
  }
  const stem = `${new Date(now).toISOString().replace(/[-:.]/g, "")}-${action}-${signed.raw.commit}`;
  let name = `${stem}.json`;
  for (let count = 2; existsSync(join(folder, name)); count += 1) name = `${stem}-${count}.json`;
  writeFileSync(join(folder, `${name}.sig`), `${signed.signature}\n`);
  writeFileSync(join(folder, name), signed.bytes);
  return join(folder, name);
}

// The kept manifests of a channel, oldest first, each { action, file, ...opened }.
// One that the release key did not sign stops the read. open: openSigned
// (format 2) or openRelease (format 3).
export function readHistory(directory, channel, publicKeys, { open = openSigned } = {}) {
  const folder = join(directory, channel);
  return historyEntries(folder).map((entry) => {
    const bytes = readFileSync(join(folder, entry.file));
    const signature = readFileSync(join(folder, `${entry.file}.sig`), "utf8");
    try { return { action: entry.action, file: entry.file, ...open(bytes, signature, channel, publicKeys) }; }
    catch (error) { throw new Error(`The kept manifest ${join(folder, entry.file)} cannot be used: ${error.message}`); }
  });
}

// The releases a channel has had, oldest first: [{ commit, entry, withdrawn }].
// A release is a published (or first seen live) manifest of another commit
// than the release before it; entry is its first manifest, with its own
// releasedAt. Renewals belong to the release they renew. A pause or rollback
// withdraws the newest release at that time.
export function channelReleases(history) {
  const releases = [];
  for (const entry of history) {
    if (entry.action === "publish" || entry.action === "live") {
      if (!releases.length || !sameCommit(releases.at(-1).commit, entry.raw.commit)) releases.push({ commit: entry.raw.commit, entry, withdrawn: false });
    } else if ((entry.action === "pause" || entry.action === "rollback") && releases.length) {
      releases.at(-1).withdrawn = true;
    }
  }
  return releases;
}

// The release a pause or rollback goes back to: the one named (to: a commit),
// else the newest release before the newest one that was not withdrawn.
// Going back more than one release from the newest needs force: copies may
// have run every release in between, and a release is only sure to read
// what the release after it wrote.
export function chooseTarget(releases, { channel, to = null, force = false }) {
  if (!releases.length) throw new Error(`No ${channel} manifests are kept yet, so there is nothing to go back to.`);
  const newest = releases.length - 1;
  let index;
  if (to) {
    if (!COMMIT.test(to)) throw new Error(`${to} is not a commit.`);
    index = releases.findLastIndex((release) => sameCommit(release.commit, to));
    if (index < 0) throw new Error(`No kept ${channel} manifest names ${to}.`);
    if (index === newest) throw new Error(`${to} is the newest ${channel} release: there is nothing after it to take back.`);
  } else {
    index = releases.findLastIndex((release, position) => position < newest && !release.withdrawn);
    if (index < 0) throw new Error(`No earlier ${channel} release is kept, so there is nothing to go back to.`);
  }
  const release = releases[index];
  const steps = newest - index;
  if (release.withdrawn && !force) throw new Error(`${release.commit} was itself paused or rolled back. Pass --force to go back to it anyway.`);
  if (steps > 1 && !force) {
    throw new Error(`${release.commit} is ${steps} releases before the newest ${channel} release (${releases[newest].commit}). ` +
      "Copies may have run every release in between, and a release is only sure to read what the one after it wrote. Pass --force to go back that far.");
  }
  return { release, steps, newest: releases[newest] };
}

// Why a beta rollback to target would not work, or null. Beta copies run the
// later released of beta and stable (latestForChannel and withoutOvertakenBeta,
// src/update/updater.js). When the live stable release is not older than the
// target's own release, a copy that still has the target on disk and runs a
// release from before #925 keeps that copy's older release.json (its
// stageVersion reuses a complete folder as it is), drops it for stable, and
// finds the rollback newer again at every check.
export function betaRollbackConflict(target, stable) {
  if (!stable || sameCommit(stable.commit, target.commit)) return null;
  if (!(Date.parse(stable.releasedAt) >= Date.parse(target.releasedAt))) return null;
  return `Beta copies ran stable ${stable.version} (${stable.commit}, released ${stable.releasedAt}) after ${target.version} (${target.commit}, released ${target.releasedAt}). ` +
    `Rolling beta back to ${target.commit} would make copies that still have it on disk switch to it and back to stable at every check. ` +
    `Pause beta instead, or publish stable's commit to beta (wingman-release beta ${stable.commit}).`;
}

const headRequest = (url) => fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(30_000) });

// Throws unless the release's source archive and dependency archives are on
// the server whole (the release tree is never pruned, but a pause or rollback
// must not point copies at files that are gone).
export async function assertFilesPublished(raw, { base, head = headRequest }) {
  const files = [raw.source, ...Object.values(raw.modules?.builds ?? {})].filter(Boolean);
  for (const file of files) {
    let response;
    try { response = await head(`${base}${file.file}`); }
    catch (error) { throw new Error(`Could not check that ${file.file} is on the server (${error.message}). Nothing was changed.`, { cause: error }); }
    const length = response.headers.get("content-length");
    if (!response.ok || length === null || Number(length) !== file.size) {
      throw new Error(`${file.file} is not on the server whole (HTTP ${response.status}, ${length ?? "no"} bytes, expected ${file.size}). Nothing was changed.`);
    }
  }
}

// Renews each channel whose manifest expires within `within` days (every one
// when within is null). Hooks: live(channel) -> opened manifest or null;
// sign(channel, value) -> opened signed manifest; publish(channel, signed)
// makes it live; keep(channel, signed, action) records it. Returns the
// channels renewed.
export async function renewChannels(channels, { within = null, now = Date.now(), live, sign, publish, keep, log = console.log }) {
  const done = [];
  for (const channel of channels) {
    const current = await live(channel);
    if (!current) { log(`${channel}: not published; nothing to renew.`); continue; }
    keep(channel, current, "live");
    const left = daysLeft(current.manifest, now);
    const until = left < 0 ? `expired on ${day(current.manifest.expires)}` : `expires ${day(current.manifest.expires)}, in ${left} days`;
    if (within !== null && !renewalDue(current.manifest, now, within)) { log(`${channel}: ${until}; not renewed.`); continue; }
    const next = sign(channel, renewed(current.raw, now));
    await publish(channel, next);
    keep(channel, next, "renew");
    log(`${channel}: renewed ${current.manifest.version} (${current.manifest.commit}), which ${until}; it now expires ${day(next.manifest.expires)}.`);
    done.push(channel);
  }
  return done;
}

// Pauses or rolls back a channel (action "pause" or "rollback"). Hooks as
// renewChannels, plus history(channel) -> readHistory and
// filesPublished(raw). Returns the signed manifest now live.
export async function withdrawRelease(action, channel, { to = null, force = false, now = Date.now(), live, history, sign, publish, keep, filesPublished, log = console.log }) {
  if (action !== "pause" && action !== "rollback") throw new Error(`Unknown action ${action}.`);
  const current = await live(channel);
  if (!current) throw new Error(`${channel} has no published release.`);
  keep(channel, current, "live");
  const { release, newest } = chooseTarget(channelReleases(history(channel)), { channel, to, force });
  const target = release.entry.raw;
  if (action === "rollback" && channel === "beta") {
    const stable = await live("stable");
    if (stable) keep("stable", stable, "live");
    const conflict = betaRollbackConflict(target, stable?.manifest ?? null);
    if (conflict) throw new Error(conflict);
  }
  await filesPublished(target);
  const next = sign(channel, action === "pause" ? renewed(target, now) : rolledBack(target, now));
  await publish(channel, next);
  keep(channel, next, action);
  log(action === "pause"
    ? `${channel}: paused ${newest.commit}. It now serves ${target.version} (${target.commit}) as released ${target.releasedAt}: copies on ${newest.commit} stay on it, and new installs get ${target.commit}.`
    : `${channel}: rolled back from ${newest.commit} to ${target.version} (${target.commit}), released now: copies on later releases take it at their next check.`);
  return next;
}
