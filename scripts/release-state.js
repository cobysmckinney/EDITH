// The release-state branch (docs/github-releases-plan.md, 2.3): a checkout of
// it holds what the website serves and what was signed before.
//
//   live/<channel>.release.json         the format-3 envelope /releases/<channel>.json
//                                       serves (copies from 27.1)
//   live/<channel>.json, .json.sig      the format-2 manifest /content/channels/
//                                       serves: the bridge for 6.4 and earlier
//   history/<channel>/                  every format-2 manifest kept
//   history/releases/<channel>/         every format-3 manifest kept (its bytes as
//                                       signed, and .sig)
//                                       (both: <time>-<action>-<commit>.json, keepManifest)
//   assets/<commit>.json                where a release's files are: { tag, files }
//                                       (its GitHub release assets) or { mirror }
//                                       (a format-2 tree, for releases from
//                                       before GitHub Releases)
//   bridge.json                         the bridge targets, and earlier targets
//                                       whose files /content/ keeps for a while
//
// Only the release workflows write it, and only what the release key
// signed: every file is opened as a copy would before it is used. The
// commands change the checkout; the workflow commits and pushes.
//
//   node scripts/release-state.js import --state <dir> [--from <format-2 tree>] [--history <kept manifests>]
//     seeds a new checkout from what the old host serves (read only):
//     live/<channel>.json(.sig), their history entries, assets/ naming the
//     host as mirror, and bridge.json. Envelopes are left out: they are only
//     published for releases that read them (27.1 and later).
//   node scripts/release-state.js publish --state <dir> --release <signed release folder>
//     makes a release the workflow published live: its envelope, history, assets.
//     /content/ is not changed (the bridge moves only with bridge-target).
//   node scripts/release-state.js renew --state <dir> [--channels stable,beta] [--within <days>]
//     re-signs the live manifests of both formats that expire soon
//   node scripts/release-state.js pause|rollback --state <dir> --channel <c> [--tree releases|content]
//        [--to <commit>] [--force]
//     the rules of scripts/release-manifests.js, on the envelopes (releases,
//     the default) or the bridge (content)
//   node scripts/release-state.js bridge-target --state <dir> --manifest <stable.json> --signature <stable.json.sig>
//        [--keep-days <days>]
//     makes a published stable release (its format-2 manifest, from the
//     release's assets) the one /content/ serves to 6.4 and earlier,
//     re-signed as released now; the previous target's files stay on
//     /content/ for --keep-days (default 30) as the rollback target.
//     The beta manifest there stays as it is (owner decision H) and is only
//     renewed.
// The key: EDITH_RELEASE_KEY_PEM, or the file EDITH_RELEASE_KEY
// (scripts/release-sign.js). Node.js built-ins and src/update only.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetReference, assetUrl, DEFAULT_CONTENT_URL, envelopeText, parseEnvelope, RELEASE_ASSET_URL } from "../src/update/release-envelope.js";
import { downloadBuffer } from "../src/update/transport.js";
import { CHANNELS } from "../src/update/versions.js";
import { keepManifest, openRelease, openSigned, readHistory, renewChannels, RENEW_WITHIN_DAYS, rolledBack, signManifest, signReleaseManifest,
  withdrawRelease } from "./release-manifests.js";
import { readReleaseKey } from "./release-sign.js";

export const TREES = Object.freeze(["releases", "content"]);
export const BRIDGE_KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMIT = /^[0-9a-f]{7,40}$/;

const readOptional = (path) => { try { return readFileSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
const writeJson = (path, value) => { mkdirSync(resolve(path, ".."), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

export const livePath = (state, channel, tree) => join(state, "live", tree === "releases" ? `${channel}.release.json` : `${channel}.json`);
export const historyPath = (state, tree) => (tree === "releases" ? join(state, "history", "releases") : join(state, "history"));
export const assetsPath = (state, commit) => {
  if (!COMMIT.test(commit)) throw new Error(`${commit} is not a commit.`);
  return join(state, "assets", `${commit}.json`);
};

// The live manifest of one tree, opened, or null.
export function readLive(state, channel, tree, { publicKeys } = {}) {
  if (tree === "releases") {
    const bytes = readOptional(livePath(state, channel, tree));
    if (!bytes) return null;
    const { manifest, signature } = parseEnvelope(bytes);
    return openRelease(manifest, signature, channel, publicKeys);
  }
  const bytes = readOptional(livePath(state, channel, tree));
  if (!bytes) return null;
  const signature = readOptional(`${livePath(state, channel, tree)}.sig`);
  if (!signature) throw new Error(`live/${channel}.json has no signature.`);
  return openSigned(bytes, signature.toString("utf8"), channel, publicKeys);
}

export function writeLive(state, channel, tree, signed) {
  const path = livePath(state, channel, tree);
  mkdirSync(join(state, "live"), { recursive: true });
  if (tree === "releases") { writeFileSync(path, envelopeText(signed.bytes.toString("utf8"), signed.signature)); return; }
  writeFileSync(`${path}.sig`, `${signed.signature}\n`);
  writeFileSync(path, signed.bytes);
}

export function readAssets(state, commit) {
  const bytes = readOptional(assetsPath(state, commit));
  return bytes ? JSON.parse(bytes.toString("utf8")) : null;
}

// The address of a format-2 path in a release's assets ({ tag, files }),
// or null.
export function assetAddress(assets, path, assetBase = RELEASE_ASSET_URL) {
  const reference = assets?.files && Object.hasOwn(assets.files, path) ? assetReference(assets.files[path], assets.tag) : null;
  return reference ? assetUrl(reference.tag, reference.name, assetBase) : null;
}

// The address of a format-2 path of the release `commit`, from
// assets/<commit>.json. Throws when the state does not say.
export function sourceUrl(state, commit, path, { assetBase = RELEASE_ASSET_URL } = {}) {
  const assets = readAssets(state, commit);
  const address = assetAddress(assets, path, assetBase);
  if (address) return address;
  if (assets?.files && Object.hasOwn(assets.files, path)) {
    throw new Error(`assets/${commit}.json names ${path} outside Wingman's releases.`);
  }
  if (typeof assets?.mirror === "string" && /^https:\/\/[^/]+\/(.+\/)?$/.test(assets.mirror)) return `${assets.mirror}${path}`;
  throw new Error(`The release state does not say where ${path} of ${commit} is (assets/${commit}.json).`);
}

// The files a release needs on a server: its source archive and dependency archives.
export const releaseArchives = (raw) => [raw.source, ...Object.values(raw.modules?.builds ?? {})].filter(Boolean);

const headRequest = (url) => fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(30_000) });

// Throws unless every archive of the release is where the state says, whole.
export async function assertSourcesPublished(state, raw, { head = headRequest, assetBase } = {}) {
  for (const file of releaseArchives(raw)) {
    // A format-3 manifest names its own assets; a format-2 one is looked up.
    const url = raw.assets ? assetAddress(raw.assets, file.file, assetBase) : sourceUrl(state, raw.commit, file.file, { assetBase });
    if (!url) throw new Error(`The release manifest of ${raw.commit} names no asset for ${file.file}. Nothing was changed.`);
    let response;
    try { response = await head(url); }
    catch (error) { throw new Error(`Could not check that ${url} is published (${error.message}). Nothing was changed.`, { cause: error }); }
    const length = response.headers.get("content-length");
    if (!response.ok || length === null || Number(length) !== file.size) {
      throw new Error(`${url} is not published whole (HTTP ${response.status}, ${length ?? "no"} bytes, expected ${file.size}). Nothing was changed.`);
    }
  }
}

// The hooks of scripts/release-manifests.js for one tree of the state.
export function stateHooks(state, tree, { privateKey, publicKeys, head, assetBase, log = console.log } = {}) {
  if (!TREES.includes(tree)) throw new Error("--tree is releases or content.");
  const open = tree === "releases" ? openRelease : openSigned;
  return {
    live: (channel) => readLive(state, channel, tree, { publicKeys }),
    history: (channel) => readHistory(historyPath(state, tree), channel, publicKeys, { open }),
    sign: (channel, value) => (tree === "releases" ? signReleaseManifest : signManifest)(value, channel, privateKey, publicKeys),
    publish: async (channel, signed) => { writeLive(state, channel, tree, signed); },
    keep: (channel, signed, action) => { keepManifest(historyPath(state, tree), channel, signed, action); },
    filesPublished: (raw) => assertSourcesPublished(state, raw, { head, assetBase }),
    log,
  };
}

// --- bridge.json -------------------------------------------------------------

export function readBridge(state) {
  const bytes = readOptional(join(state, "bridge.json"));
  return bytes ? JSON.parse(bytes.toString("utf8")) : { targets: {}, keep: [] };
}

const describe = (raw) => ({ commit: raw.commit, version: raw.version, releasedAt: raw.releasedAt });

// bridge.json for the live format-2 manifests, keeping `keep` entries
// that have not run out.
export function writeBridge(state, { keep = readBridge(state).keep, now = Date.now(), publicKeys } = {}) {
  const targets = {};
  for (const channel of CHANNELS) {
    const live = readLive(state, channel, "content", { publicKeys });
    if (live) targets[channel] = describe(live.raw);
  }
  const bridge = {
    about: "What /content/ serves to copies up to 6.4 (scripts/release-state.js). keep: earlier targets whose files stay until `until`.",
    targets, keep: keep.filter((entry) => Date.parse(entry.until) > now),
  };
  writeJson(join(state, "bridge.json"), bridge);
  return bridge;
}

// The format-2 releases whose files /content/ must hold: the live ones and
// the kept earlier targets, each { channel, raw } (raw as signed).
export function bridgeReleases(state, { now = Date.now(), publicKeys } = {}) {
  const releases = [];
  for (const channel of CHANNELS) {
    const live = readLive(state, channel, "content", { publicKeys });
    if (live) releases.push({ channel, raw: live.raw });
  }
  for (const entry of readBridge(state).keep) {
    if (!(Date.parse(entry.until) > now) || releases.some((release) => release.raw.commit === entry.commit)) continue;
    const kept = readHistory(historyPath(state, "content"), entry.channel, publicKeys).filter((item) => item.raw.commit === entry.commit).at(-1);
    if (!kept) throw new Error(`bridge.json keeps ${entry.commit}, but history/${entry.channel}/ has no manifest of it.`);
    releases.push({ channel: entry.channel, raw: kept.raw });
  }
  return releases;
}

// --- Commands ----------------------------------------------------------------

// The branch holds signed files. Git on Windows runners converts line endings
// on checkout by default, which breaks every signature: every file is kept
// byte for byte.
export const STATE_GITATTRIBUTES = "# Signed files: checked out byte for byte on every platform (Windows runners\n# convert line endings by default, which breaks the signatures).\n* -text\n";

// Seeds a checkout from a format-2 tree (read only). download(url, { maxBytes })
// as src/update/transport.js downloadBuffer. history: a folder of kept
// manifests (the old release server's, imported once at the cut-over).
export async function importState(state, { from = DEFAULT_CONTENT_URL, history = null, download = downloadBuffer, publicKeys, now = Date.now(), log = console.log } = {}) {
  if (existsSync(join(state, "live"))) throw new Error(`${state} already has live/: import seeds a new release state only.`);
  const base = from.endsWith("/") ? from : `${from}/`;
  if (!/^https:\/\//.test(base)) throw new Error("--from must be an https:// address.");
  if (history) {
    for (const channel of CHANNELS) {
      const entries = readHistory(history, channel, publicKeys);
      mkdirSync(join(state, "history", channel), { recursive: true });
      for (const entry of entries) {
        copyFileSync(join(history, channel, entry.file), join(state, "history", channel, entry.file));
        copyFileSync(join(history, channel, `${entry.file}.sig`), join(state, "history", channel, `${entry.file}.sig`));
      }
      log(`${channel}: imported ${entries.length} kept manifests.`);
    }
  }
  for (const channel of CHANNELS) {
    let bytes;
    try { bytes = await download(`${base}channels/${channel}.json`, { maxBytes: 4_000_000 }); }
    catch (error) { if (error.notFound) { log(`${channel}: not published at ${base}.`); continue; } throw error; }
    const signature = (await download(`${base}channels/${channel}.json.sig`, { maxBytes: 512 })).toString("utf8");
    const opened = openSigned(bytes, signature, channel, publicKeys);
    writeLive(state, channel, "content", opened);
    keepManifest(historyPath(state, "content"), channel, opened, "live", now);
    writeJson(assetsPath(state, opened.raw.commit), { mirror: base });
    log(`${channel}: ${opened.raw.version} (${opened.raw.commit}), released ${opened.raw.releasedAt}, expires ${opened.raw.expires}.`);
  }
  writeBridge(state, { keep: [], now, publicKeys });
  writeFileSync(join(state, ".gitattributes"), STATE_GITATTRIBUTES);
}

// Makes a published release live in the state: its envelope, its manifests
// kept, and where its files are. release: the signed release folder
// (scripts/release-sign.js).
export function publishState(state, release, { publicKeys, now = Date.now(), log = console.log } = {}) {
  const unsigned = JSON.parse(readFileSync(join(release, "unsigned.json"), "utf8"));
  const { channel } = unsigned;
  const { manifest, signature } = parseEnvelope(readFileSync(join(release, `${channel}.release.json`)));
  const next = openRelease(manifest, signature, channel, publicKeys);
  const outgoing = readLive(state, channel, "releases", { publicKeys });
  if (outgoing) keepManifest(historyPath(state, "releases"), channel, outgoing, "live", now);
  writeLive(state, channel, "releases", next);
  keepManifest(historyPath(state, "releases"), channel, next, "publish", now);
  writeJson(assetsPath(state, next.raw.commit), next.raw.assets);
  log(`${channel}: releases/${channel}.json now names ${next.raw.version} (${next.raw.commit}). /content/ is unchanged.`);
  return next;
}

// Renews both trees' live manifests that expire within `within` days.
export async function renewState(state, channels, { within = RENEW_WITHIN_DAYS, ...options } = {}) {
  const renewed = [];
  for (const tree of TREES) {
    const done = await renewChannels(channels, { within, now: options.now ?? Date.now(), ...stateHooks(state, tree, options) });
    renewed.push(...done.map((channel) => `${tree}/${channel}`));
  }
  if (renewed.some((name) => name.startsWith("content/"))) writeBridge(state, { publicKeys: options.publicKeys });
  return renewed;
}

export async function withdrawState(state, action, channel, { tree = "releases", to = null, force = false, ...options } = {}) {
  const signed = await withdrawRelease(action, channel, { to, force, now: options.now ?? Date.now(), ...stateHooks(state, tree, options) });
  if (tree === "content") writeBridge(state, { publicKeys: options.publicKeys });
  return signed;
}

// Makes the stable release whose format-2 manifest is given the bridge
// target. The release must have been published through the workflow
// (assets/<commit>.json names its assets).
export async function bridgeTarget(state, bytes, signature, { keepDays = BRIDGE_KEEP_DAYS, now = Date.now(), ...options } = {}) {
  const hooks = stateHooks(state, "content", options);
  const target = openSigned(bytes, signature, "stable", options.publicKeys);
  if (!readAssets(state, target.raw.commit)?.files) throw new Error(`${target.raw.commit} was not published through the release workflow (no assets/${target.raw.commit}.json).`);
  const current = hooks.live("stable");
  if (current && current.raw.commit === target.raw.commit) throw new Error(`/content/ already serves ${target.raw.commit}.`);
  await hooks.filesPublished(target.raw);
  if (current) hooks.keep("stable", current, "live");
  // Released now: every copy on the current target takes it (isNewer).
  const next = hooks.sign("stable", rolledBack(target.raw, now));
  await hooks.publish("stable", next);
  hooks.keep("stable", next, "publish");
  const keep = readBridge(state).keep;
  if (current) keep.push({ channel: "stable", ...describe(current.raw), until: new Date(now + keepDays * DAY_MS).toISOString() });
  writeBridge(state, { keep, now, publicKeys: options.publicKeys });
  (options.log ?? console.log)(`/content/ stable now serves ${next.raw.version} (${next.raw.commit}), released ${next.raw.releasedAt}.` +
    (current ? ` ${current.raw.version} (${current.raw.commit}) stays on /content/ for ${keepDays} days.` : ""));
  return next;
}

// --- Command line ------------------------------------------------------------

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}

function channelsArg(value) {
  const channels = [...new Set(String(value ?? "stable,beta").split(",").map((item) => item.trim()).filter(Boolean))];
  if (!channels.length || channels.some((channel) => !CHANNELS.includes(channel))) throw new Error("Name the channels: stable, beta or stable,beta.");
  return channels;
}

const USAGE = "Usage: node scripts/release-state.js import|publish|renew|pause|rollback|bridge-target --state <dir> ... (see the comment at its top)";

export async function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  const [command] = argv;
  const state = argument(argv, "--state");
  if (!state) throw new Error(USAGE);
  const days = (name, fallback) => {
    const value = argument(argv, name);
    if (value === null) return fallback;
    if (!/^\d{1,3}$/.test(value)) throw new Error(`${name} takes a number of days.`);
    return Number(value);
  };
  if (command === "import") return importState(state, { from: argument(argv, "--from") ?? DEFAULT_CONTENT_URL, history: argument(argv, "--history") });
  if (command === "publish") {
    const release = argument(argv, "--release");
    if (!release) throw new Error("publish needs --release <signed release folder>.");
    return publishState(state, release);
  }
  const privateKey = readReleaseKey(env);
  if (command === "renew") return renewState(state, channelsArg(argument(argv, "--channels")), { within: days("--within", RENEW_WITHIN_DAYS), privateKey });
  if (command === "pause" || command === "rollback") {
    const channel = argument(argv, "--channel");
    if (!CHANNELS.includes(channel)) throw new Error(`${command} needs --channel stable or beta.`);
    const to = argument(argv, "--to") || null;
    return withdrawState(state, command, channel, { tree: argument(argv, "--tree") ?? "releases", to, force: argv.includes("--force"), privateKey });
  }
  if (command === "bridge-target") {
    const manifest = argument(argv, "--manifest"), signature = argument(argv, "--signature");
    if (!manifest || !signature) throw new Error("bridge-target needs --manifest <stable.json> and --signature <stable.json.sig>.");
    return bridgeTarget(state, readFileSync(manifest), readFileSync(signature, "utf8"), { keepDays: days("--keep-days", BRIDGE_KEEP_DAYS), privateKey });
  }
  throw new Error(USAGE);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`release-state: ${error.message}`); process.exitCode = 1; });
}
