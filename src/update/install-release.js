// The installer's work after its bootstrap. site/public/install.mjs (the
// file the one-line installers download) checks the channel manifest's
// Ed25519 signature and the release's source archive against its SHA-256,
// unpacks that archive and runs this file from it, so a release is installed
// and updated by its own updater code (updater.js, versions.js), the same as
// Settings, Updates in the desktop app. There is no second copy to drift.
//
// The bootstrap is deployed by hand and may be older or newer than the
// release it runs: installRelease's options and result are a contract
// (INSTALLER_CONTRACT). Add to them; never change what one means.
//
// Imports Node.js built-ins and Wingman's own files only: the release has no
// node_modules yet when this runs (test/installer-update.test.js checks).
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { join, resolve } from "node:path";
import { currentRelease } from "./release.js";
import { activateVersion, addModules, channelRoot, isUpdate, latestForChannel, lockFingerprint, pruneVersions, selectChannel, stageVersion,
  writeReleaseFiles, writeReleaseStamp, installModules } from "./updater.js";
import { lockStaging, readActive, writeActive, CHANNELS } from "./versions.js";
import { downloadBuffer, retrieve } from "./transport.js";
import { curlDownload, curlDownloadBuffer, findCurl } from "./curl.js";
import { renameWithRetry } from "../store-file.js";
import { childEnv } from "../env-names.js";
import { launcherNodeVersion, releaseNodeHold } from "../node-floor.js";

export const INSTALLER_CONTRACT = 1;

const megabytes = (bytes) => (bytes / 1_000_000).toFixed(1);
const quiet = Object.freeze({ start() {}, update() {}, done() {}, fail() {}, note() {}, stop() {} });

// fetch first, then curl when fetch fails for any reason but a missing file
// (some proxies, TLS setups and web filters only let curl through). curl
// continues a large download where a dropped connection stopped it.
// cached: url -> bytes the bootstrap already downloaded and checked.
export function installerDownloads({ cached = new Map(), curl = findCurl(), fetchImpl } = {}) {
  const transport = fetchImpl ? { fetchImpl } : {};
  const fallback = async (error, viaCurl) => {
    if (error.notFound || !curl) throw error;
    try { return await viaCurl(); }
    catch (curlError) { throw curlError.notFound ? curlError : error; }
  };
  return {
    download: async (url, options = {}) => {
      if (cached.has(url)) return cached.get(url);
      try { return await downloadBuffer(url, { ...options, ...transport }); }
      catch (error) { return fallback(error, () => curlDownloadBuffer(url, { ...options, curl })); }
    },
    downloadFile: async (url, path, { maxBytes, signal, onProgress = () => {} } = {}) => {
      try {
        const output = openSync(path, "w", 0o600);
        let received = 0;
        try {
          await retrieve(url, (chunk) => {
            for (let offset = 0; offset < chunk.length;) offset += writeSync(output, chunk, offset);
            received += chunk.length;
            onProgress({ received });
          }, { maxBytes, signal, ...transport });
        } finally { closeSync(output); }
      } catch (error) {
        if (signal?.aborted) throw error;
        // curlDownload starts the file again, then resumes on its own.
        return fallback(error, () => curlDownload(url, path, { maxBytes, signal, onProgress, curl }));
      }
    },
  };
}

// The running step of an install from the updater's progress reports:
// { phase, received, total }.
function progressReporter(report) {
  const labels = {
    "downloading": ["Downloading", "the release"], "unpacking": ["Unpacking", "checking every file"],
    "downloading dependencies": ["Dependencies", "downloading"], "unpacking dependencies": ["Dependencies", "unpacking"],
    "installing dependencies": ["Dependencies", "installing with npm ci (this can take a few minutes)"],
    "downloading runtime": ["Desktop runtime", "downloading"],
  };
  let phase = null;
  return (progress) => {
    const [label, detail] = labels[progress.phase] ?? ["Working", progress.phase ?? ""];
    if (progress.phase !== phase) { phase = progress.phase; report.start(label, detail); }
    if (progress.total) report.update(`${megabytes(progress.received ?? 0)} of ${megabytes(progress.total)} MB`, (progress.received ?? 0) / progress.total);
  };
}

const MODULES_SAID = { prebuilt: (key) => `prebuilt for ${key}`, npm: () => "installed with npm ci", shared: () => "unchanged",
  install_folder: () => "unchanged", none: () => "none listed" };

function reportStaged(report, manifest, modules, platformKey) {
  report.done(`${manifest.files.length} files, ${megabytes(manifest.size)} MB`, "every file matches its signed SHA-256");
  if (modules) report.done("Dependencies", MODULES_SAID[modules]?.(platformKey) ?? modules);
}

// The first of the release's files that folder does not hold, or null.
function missingReleaseFile(folder, manifest) {
  return manifest.files.find((file) => !existsSync(join(folder, ...file.path.split("/"))))?.path ?? null;
}

// A new copy at target: the release's files, its node_modules (not shared:
// the install folder's own), release.json and versions/active.json, put in
// place in one step. Nothing is left behind when anything fails.
async function installNew(target, channel, common) {
  const { report, platformKey } = common;
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} already exists and is not a Wingman install. Choose another folder.`);
  const latest = await latestForChannel(channel, common);
  const held = releaseNodeHold(latest, common.nodeVersion, { installing: true });
  if (held) throw new Error(held);
  const staging = `${target}.partial-${process.pid}`;
  removeTreeSync(staging, { maxRetries: 5, retryDelay: 200 });
  mkdirSync(staging, { recursive: true });
  try {
    await writeReleaseFiles(latest, staging, common);
    const fingerprint = lockFingerprint(join(staging, "package-lock.json"));
    const modules = fingerprint ? await addModules(latest, fingerprint, staging, common) : "none";
    // Adding the dependencies must not have cost the release a file (#630).
    const missing = missingReleaseFile(staging, latest);
    if (missing) throw new Error(`The release lost ${missing} while its dependencies were added, so nothing was installed. Try again.`);
    reportStaged(report, latest, modules, platformKey);
    writeReleaseStamp(staging, latest);
    // The updater and the launcher follow the chosen channel.
    writeActive(staging, { channel, stable: null, beta: null });
    if (existsSync(target)) removeTreeSync(target);
    // Windows can briefly refuse to rename a folder it is still scanning.
    renameWithRetry(staging, target);
    return { status: "installed", directory: target, version: latest.version, commit: latest.commit, dependencies: modules };
  } catch (error) {
    removeTreeSync(staging, { maxRetries: 5, retryDelay: 200 });
    throw error;
  }
}

// The installed copy at root brought up to date, as Settings, Updates does
// it: the newer release staged beside it in versions/<commit> (never over
// files a running Wingman may use), made the channel's release, and
// releases nothing uses removed. channel: the one asked for, which the copy
// then follows; null keeps its own.
async function updateInstalled(root, channel, common) {
  const { report, platformKey, prepareRuntime, pruneRuntimes, keep = [] } = common;
  const unlock = lockStaging(root);
  if (!unlock) throw new Error("Wingman is downloading an update into this folder right now. Run this again when it has finished.");
  try {
    const before = readActive(root);
    const followed = channel ?? before.channel;
    const latest = await latestForChannel(followed, common);
    const current = currentRelease(channelRoot(root, followed));
    if (!isUpdate(latest, current)) {
      selectChannel(root, followed);
      return { status: "up-to-date", directory: root, channel: followed, version: current.version ?? latest.version, commit: current.commit };
    }
    // Nothing is downloaded for a release this Node.js could not start (#833).
    const held = releaseNodeHold(latest, common.nodeVersion);
    if (held) throw new Error(held);
    const staged = await stageVersion(latest, { ...common, root, trees: [root], record: () => {}, prepareRuntime });
    if (!staged.reused) reportStaged(report, latest, staged.modules, platformKey);
    selectChannel(root, followed);
    activateVersion(root, followed, latest, common.resultPath ? { resultPath: common.resultPath } : {});
    // A managed update can run while no user is signed in. If the outgoing
    // release never started, its predecessor may be the only working copy.
    // Keep it through this update without reading any user's boot records.
    const reserve = common.retainRollback && before.previous[followed];
    const remaining = pruneVersions(root, { keep: reserve ? [...keep, reserve] : keep });
    try { pruneRuntimes?.([...remaining, root].map((directory) => join(directory, "src", "desktop", "electron-runtime.json"))); } catch { /* next time */ }
    return { status: "updated", directory: root, channel: followed, version: latest.version, commit: latest.commit, from: current.version ?? null,
      dependencies: staged.reused ? "on disk" : staged.modules };
  } finally { unlock(); }
}

// The desktop runtime a staged release names, prepared as the desktop
// app's updater does (Windows x64; nothing elsewhere): in this user's own
// folder, or in runtimeDirectory (the one under Program Files).
async function desktopRuntime(runtimeDirectory = null) {
  const { prepareElectronRuntime, pruneElectronRuntimes } = await import("../desktop/launch.js");
  if (!runtimeDirectory) return { prepareRuntime: prepareElectronRuntime, pruneRuntimes: pruneElectronRuntimes };
  return { prepareRuntime: (manifestPath, options) => prepareElectronRuntime(manifestPath, { ...options, cacheDirectory: runtimeDirectory }),
    pruneRuntimes: (manifestPaths) => pruneElectronRuntimes(manifestPaths, { cacheDirectory: runtimeDirectory }) };
}

// Installs the newest release of the channel into directory, or brings the
// installed copy there up to date. Called by site/public/install.mjs.
// options (INSTALLER_CONTRACT 1):
//   directory    the install folder (absolute); installed: whether it holds a copy
//   channel      "stable" | "beta" | null (an installed copy keeps its own)
//   base         the release server (ends with /)
//   publicKeys   the release keys the bootstrap checked the manifest with
//   cached       Map url -> bytes the bootstrap downloaded (manifests, signatures)
//   sourceArchive  path of the source archive the bootstrap checked (not removed)
//   report       { start, update, done, fail, note, stop }
//   node         the Node.js that runs npm ci (default: this one)
//   runtimeDirectory  where a new desktop runtime goes (default: this user's own folder)
//   keep         commits of releases to keep although no channel names them
//   retainRollback  keep the outgoing channel's predecessor for one more update
// Tests also pass nodeVersion (the Node.js Wingman would start on), platformKey, install (npm ci), downloads, prepareRuntime,
// pruneRuntimes, resultPath and now.
// Returns { status: "installed" | "updated" | "up-to-date", directory,
// channel?, version, commit, from?, dependencies? }.
export async function installRelease({ directory, installed, channel = null, base, publicKeys, cached, sourceArchive = null, report = quiet,
  node = process.execPath, platformKey = `${process.platform}-${process.arch}`, install = installModules, downloads = installerDownloads({ cached }),
  prepareRuntime, pruneRuntimes, resultPath, now, runtimeDirectory = null, keep = [], retainRollback = false, nodeVersion = launcherNodeVersion() } = {}) {
  if (channel !== null && !CHANNELS.includes(channel)) throw new Error("--channel must be stable or beta.");
  const target = resolve(directory);
  const runtime = installed && prepareRuntime === undefined ? await desktopRuntime(runtimeDirectory) : { prepareRuntime, pruneRuntimes };
  const common = { baseUrl: base, publicKeys, download: downloads.download, downloadFile: downloads.downloadFile, retrieve: downloads.retrieve,
    sourceArchive, report, platformKey, install, node, env: { ...process.env, ...childEnv("NODE", node) }, onProgress: progressReporter(report),
    prepareRuntime: runtime.prepareRuntime ?? null, pruneRuntimes: runtime.pruneRuntimes ?? null, resultPath, keep, retainRollback, nodeVersion, ...(now ? { now: now() } : {}) };
  try {
    return installed ? await updateInstalled(target, channel, common) : await installNew(target, channel ?? "stable", common);
  } finally { report.stop(); }
}
