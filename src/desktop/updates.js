// The Settings "Updates" section in the main process. Checks the release
// server shortly after start and every few hours, downloads and stages a
// newer release in the background (src/update/updater.js) and makes it the
// channel's release, so the next launch runs it. "Restart to update" starts
// it now; chats still working finish in the background first.
import { join, resolve } from "node:path";
import { PACKAGE_ROOT } from "../constants.js";
import { currentRelease } from "../update/release.js";
import { activateVersion, checkChannel, installBlocker, lastUpdateResult, pruneVersions, selectChannel, stageVersion, updateBaseUrl } from "../update/updater.js";
import { activeVersionRoot, CHANNELS, installRoot, lockStaging, readActive, releaseCommitOf } from "../update/versions.js";
import { recordDiagnostic } from "../diagnostics.js";
import { downloadBuffer, retrieve } from "../update/transport.js";
import { curlDownload, curlDownloadBuffer, findCurl } from "../update/curl.js";

export const FIRST_CHECK_MS = 20_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const BUSY = new Set(["checking", "downloading"]);
// Download progress reaches the window at most this often.
export const PROGRESS_INTERVAL_MS = 250;

// How updates are downloaded. On Windows: curl.exe from System32 (Windows'
// own TLS and certificate store). Otherwise, or without curl.exe: fetch with
// `transport` options (the desktop passes Electron's net.fetch).
export function updateDownloads({ platform = process.platform, curl = platform === "win32" ? findCurl({ platform }) : null, transport = {} } = {}) {
  if (curl) {
    return { via: "curl", download: (url, options) => curlDownloadBuffer(url, { ...options, curl }),
      downloadFile: (url, path, options) => curlDownload(url, path, { ...options, curl }) };
  }
  return { via: "fetch", download: (url, options) => downloadBuffer(url, { ...options, ...transport }),
    retrieve: (url, onChunk, options) => retrieve(url, onChunk, { ...options, ...transport }) };
}

const runtimeManifest = (directory) => join(directory, "src", "desktop", "electron-runtime.json");

// deps: restart() (starts the active release and closes this one),
// onChange(view) (after each state change), packageRoot (the running copy),
// root (its install folder), env, downloads, check, stage,
// prepareRuntime(manifestPath, options), pruneRuntimes(manifestPaths),
// firstCheckMs, intervalMs, progressIntervalMs, now.
export function createUpdateController({ restart = () => {}, onChange = () => {}, packageRoot = PACKAGE_ROOT, root = installRoot(packageRoot),
  env = process.env, downloads = updateDownloads(), check = checkChannel, stage = stageVersion, prepareRuntime = null, pruneRuntimes = () => {},
  firstCheckMs = FIRST_CHECK_MS, intervalMs = CHECK_INTERVAL_MS, progressIntervalMs = PROGRESS_INTERVAL_MS, now = Date.now } = {}) {
  const current = currentRelease(packageRoot);
  const blocker = installBlocker(currentRelease(root), env);
  let state = { phase: "idle", latest: null, available: false, progress: null, error: "", checkedAt: null };
  let controller = null, timers = [], disposed = false;
  // The last view sent, and the progress waiting for its turn.
  let sent = null, progressSentAt = 0, progressTimer = null;
  const publish = (next) => { sent = next; onChange(next); };
  const cancelPendingProgress = () => { clearTimeout(progressTimer); progressTimer = null; };
  const set = (changes) => { cancelPendingProgress(); state = { ...state, ...changes }; publish(view()); };

  // A progress tick (per network chunk, or every half second per file) sends
  // the last view with the new progress, at most every progressIntervalMs;
  // only a new step (unpacking, the runtime, ...) reads the files view() reads.
  function setProgress(progress) {
    const newStep = progress?.phase !== state.progress?.phase;
    state = { ...state, progress };
    if (newStep || !sent) { progressSentAt = now(); set({}); return; }
    if (progressTimer) return;
    const flush = () => { progressTimer = null; progressSentAt = now(); publish({ ...sent, progress: state.progress }); };
    const wait = progressSentAt + progressIntervalMs - now();
    if (wait <= 0) flush();
    else { progressTimer = setTimeout(flush, wait); progressTimer.unref?.(); }
  }

  // Ready: the launcher would now start a different release than this one.
  function readyRelease() {
    if (blocker) return null;
    const directory = activeVersionRoot(root);
    return directory === resolve(packageRoot) ? null : currentRelease(directory);
  }

  function view() {
    const { latest } = state;
    const ready = readyRelease();
    return {
      phase: state.phase, available: state.available, blocker, progress: state.progress, error: state.error, checkedAt: state.checkedAt,
      channel: readActive(root).channel, channels: CHANNELS,
      current: { version: current.version, commit: current.commit, releasedAt: current.releasedAt, checkout: current.checkout },
      latest: latest && { version: latest.version, commit: latest.commit, releasedAt: latest.releasedAt, channel: latest.channel, notes: latest.notes ?? "" },
      ready: ready && { version: ready.version, commit: ready.commit, releasedAt: ready.releasedAt },
      server: updateBaseUrl(env), last: lastUpdateResult(),
    };
  }

  // Keeps the channels' releases, the one running here, and the runtimes they need.
  function prune() {
    const running = releaseCommitOf(packageRoot);
    const remaining = pruneVersions(root, { keep: running ? [running] : [] });
    try { pruneRuntimes([...remaining, root, packageRoot].map(runtimeManifest)); } catch { /* next time */ }
  }

  // The staging lock, or null while another process stages. Why it cannot be
  // taken (an install folder this user cannot write to, for example) is said
  // in a sentence for Settings.
  function takeStagingLock() {
    try { return lockStaging(root); }
    catch (error) { throw new Error(`The update could not be downloaded: ${error.message}`, { cause: error }); }
  }

  async function download(latest, channel) {
    if (disposed) return;
    const started = Date.now();
    let release = null;
    try {
      release = takeStagingLock();
      if (!release) { set({ phase: "idle", progress: null }); return; }
      controller = new AbortController();
      set({ phase: "downloading", error: "", progress: { phase: "downloading", received: 0, total: 0 } });
      await stage(latest, { root, trees: [packageRoot], baseUrl: updateBaseUrl(env), env, signal: controller.signal,
        retrieve: downloads.retrieve, downloadFile: downloads.downloadFile ?? null, prepareRuntime,
        onProgress: (progress) => { if (!disposed) setProgress(progress); } });
      // Kept on disk either way; only the channel still chosen is switched.
      if (readActive(root).channel === channel) activateVersion(root, channel, latest);
      prune();
      recordDiagnostic("update_install", { ok: true, duration_ms: Date.now() - started, mode: channel });
      set({ phase: "idle", available: false, progress: null });
    } catch (error) {
      recordDiagnostic("update_install", { ok: false, duration_ms: Date.now() - started, mode: channel, error });
      if (!disposed) set({ phase: "error", error: error.message, progress: null });
    } finally {
      controller = null;
      release?.();
    }
  }

  // Checks the chosen channel and, when it has a newer release, stages it in
  // the background. Returns the view at once; the renderer follows progress.
  async function checkNow() {
    if (BUSY.has(state.phase) || disposed) return view();
    const channel = readActive(root).channel;
    set({ phase: "checking", error: "", progress: null });
    try {
      const result = await check(root, channel, { baseUrl: updateBaseUrl(env), download: downloads.download });
      // The window closed during the check: dispose() had no download to
      // stop yet, so none may start now. A new window checks for itself.
      if (disposed) return view();
      set({ phase: "idle", latest: result.latest, available: result.available, checkedAt: new Date().toISOString() });
      recordDiagnostic("update_check", { ok: true, mode: channel });
      // Not awaited: the download shows its progress and its failures in the
      // view. The catch is for a failure while showing them.
      if (result.available && !blocker) download(result.latest, channel).catch((error) => recordDiagnostic("update_install", { ok: false, mode: channel, error }));
    } catch (error) {
      set({ phase: "error", error: error.message });
      recordDiagnostic("update_check", { ok: false, mode: channel, error });
    }
    return view();
  }

  // Stable or beta. A channel whose release is already on disk is ready at
  // once (switching back to stable downloads nothing); otherwise it is checked.
  async function setChannel(channel) {
    if (!CHANNELS.includes(channel)) throw new Error("Choose stable or beta.");
    if (blocker) throw new Error(blocker);
    if (BUSY.has(state.phase)) throw new Error("Wait for the current update check or download to finish.");
    selectChannel(root, channel);
    set({ latest: null, available: false, error: "" });
    return checkNow();
  }

  function restartNow() {
    if (!readyRelease()) throw new Error("No update is ready to start.");
    recordDiagnostic("update_restart", {});
    restart();
    return view();
  }

  function start() {
    if (blocker || disposed) return;
    const tick = () => { checkNow().catch(() => {}); };
    const first = setTimeout(tick, firstCheckMs);
    const every = setInterval(tick, intervalMs);
    first.unref?.(); every.unref?.();
    timers = [first, every];
  }

  // Stops checking and any download (the window closed; chats may still
  // finish in the background, and a new window takes over updates).
  function dispose() {
    disposed = true;
    cancelPendingProgress();
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    controller?.abort(new DOMException("Wingman closed.", "AbortError"));
  }

  return { view, checkNow, setChannel, restart: restartNow, start, dispose };
}
