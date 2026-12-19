// The Settings "Updates" section in the main process. Checks the release
// server shortly after start and every few hours, downloads and stages a
// newer release in the background (src/update/updater.js) and makes it the
// channel's release, so the next launch runs it. "Restart to update" starts
// it now; chats still working finish in the background first.
//
// Where only administrators can change the install folder (Wingman is
// installed under Program Files), the Wingman Update task installs updates
// (src/update/system-task.js): this process downloads the release's files
// into the update inbox, each checked against the signed manifest
// (src/update/update-inbox.js), starts the task, and shows the progress it
// writes, then the restart. The task checks everything again itself. Until
// an administrator turns the task on ("Turn on automatic updates", once),
// or when it cannot start, Settings offers "Install update", which runs
// that folder's `src/main.js update` on the runtime under Program Files as
// an administrator (src/update/elevate.js, src/update/update-cli.js), and
// Windows asks first; its progress lines come back while it runs
// (src/update/progress-lines.js). Only code in folders the user cannot change
// ever runs elevated, and only from an https:// release server: a copy in the
// user's own folder updates as before.
//
// When this release runs because the active one did not start (the boot
// guard, src/update/boot-guard.js), the view says so (fallback), once as a
// notice, and "Try again" (retryRelease) starts the active release again.
// Restarting into that release is not offered as an update meanwhile.
import { existsSync, statSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { PACKAGE_ROOT } from "../constants.js";
import { currentRelease } from "../update/release.js";
import { activateVersion, checkChannel, installBlocker, lastUpdateResult, pruneVersions, selectChannel, stageVersion, updateBaseUrl } from "../update/updater.js";
import { activePath, activeVersionRoot, CHANNELS, COMPLETE_MARKER, installRoot, isCompleteVersion, lockStaging, readActive, releaseCommitOf, validCommit, versionPath, versionsDir } from "../update/versions.js";
import { queryUpdateTask, readTaskStatus, startUpdateTask } from "../update/system-task.js";
import { envelopeChannel, inboxForDesktop, putInboxBlob, putInboxEnvelope, removeOwnInboxFiles } from "../update/update-inbox.js";
import { clearFallback, fallbackInEffect, markFallbackNoticed } from "../update/boot-guard.js";
import { recordDiagnostic } from "../diagnostics.js";
import { downloadBuffer, retrieve } from "../update/transport.js";
import { curlDownload, curlDownloadBuffer, findCurl } from "../update/curl.js";
import { lastLine, runElevated } from "../update/elevate.js";
import { detectionUpdateLines } from "../update/detection.js";
import { latestProgress } from "../update/progress-lines.js";
import { canChangeFolder } from "../update/uninstall.js";
import { isElectronExecutable } from "../launcher-executable.js";
import { childEnv, envSource, readEnv } from "../env-names.js";
import { launcherNodeVersion, nextNodeNotice } from "../node-floor.js";

const FIRST_CHECK_MS = 20_000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const BUSY = new Set(["checking", "downloading", "installing", "updating"]);
// Download progress reaches the window at most this often.
export const PROGRESS_INTERVAL_MS = 250;
// The update task: how often its status file is read while it runs, how
// long Windows has to start it, and the most a run is followed (its own
// limit is two hours). A run that says it started more than TASK_CLOCK_MS
// before it was asked for is an earlier one.
const TASK_POLL_MS = 2_000;
const TASK_START_MS = 2 * 60 * 1000;
const TASK_LIMIT_MS = 130 * 60 * 1000;
const TASK_CLOCK_MS = 5_000;
// How often the window looks for a release the task staged on its own.
const READY_POLL_MS = 60_000;

// The update task and its inbox as the desktop uses them (tests replace them).
function machineUpdateTask(root, env, platform) {
  return {
    query: () => queryUpdateTask({ env, platform }),
    start: () => startUpdateTask({ env, platform }),
    status: () => readTaskStatus(root),
    inbox: () => inboxForDesktop(),
    putBlob: putInboxBlob,
    putEnvelope: putInboxEnvelope,
    removeOwn: removeOwnInboxFiles,
  };
}

const pause = (ms, signal) => new Promise((done, fail) => {
  if (signal?.aborted) { fail(signal.reason); return; }
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); done(); }, ms);
  const stop = () => { clearTimeout(timer); fail(signal.reason); };
  signal?.addEventListener("abort", stop, { once: true });
});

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

// Since when a staged release waits for a restart (ISO), or null: the later
// of its completion (its marker) and the channel's last switch to a release
// (active.json), so a release kept on disk and chosen again starts afresh.
// The update line grows more insistent with it (#736).
function stagedAt(directory, root) {
  const times = [join(directory, COMPLETE_MARKER), activePath(root)].map((path) => {
    try { return statSync(path).mtimeMs; } catch { return 0; }
  });
  const latest = Math.max(...times);
  return latest > 0 ? new Date(latest).toISOString() : null;
}

const runtimeManifest = (directory) => join(directory, "src", "desktop", "electron-runtime.json");

// Whether a Windows path is inside folder, ignoring case as Windows does.
function inside(path, folder) {
  if (!path || !folder) return false;
  const a = win32.resolve(path).toLowerCase(), b = win32.resolve(folder).toLowerCase();
  return a.startsWith(b.endsWith(win32.sep) ? b : b + win32.sep);
}

// deps: restart() (starts the active release and closes this one),
// onChange(view) (after each state change), packageRoot (the running copy),
// root (its install folder), env, downloads, check, stage,
// prepareRuntime(manifestPath, options), pruneRuntimes(manifestPaths),
// firstCheckMs, intervalMs, progressIntervalMs, now; on Windows also
// machineRuntime (the runtime folder under Program Files), platform,
// canChange(folder) and elevate(options) (src/update/elevate.js runElevated),
// updateTask (machineUpdateTask), taskPollMs, taskStartMs, taskLimitMs,
// readyPollMs, platformKey; bootRecords: the boot guard's data folder (tests).
export function createUpdateController({ restart = () => {}, onChange = () => {}, packageRoot = PACKAGE_ROOT, root = installRoot(packageRoot),
  env = process.env, downloads = updateDownloads(), check = checkChannel, stage = stageVersion, prepareRuntime = null, pruneRuntimes = () => {},
  firstCheckMs = FIRST_CHECK_MS, intervalMs = CHECK_INTERVAL_MS, progressIntervalMs = PROGRESS_INTERVAL_MS, now = Date.now,
  machineRuntime = null, platform = process.platform, canChange = canChangeFolder, elevate = runElevated, bootRecords,
  updateTask = machineUpdateTask(root, env, platform), taskPollMs = TASK_POLL_MS, taskStartMs = TASK_START_MS, taskLimitMs = TASK_LIMIT_MS,
  readyPollMs = READY_POLL_MS, platformKey = `${process.platform}-${process.arch}` } = {}) {
  const current = currentRelease(packageRoot);
  const blocker = installBlocker(currentRelease(root), env);
  const records = bootRecords ? { dataDir: bootRecords } : {};
  // The notice shows in this window only: the decision records it as shown.
  const fallbackAtStart = fallbackInEffect(packageRoot, records);
  let fallbackNotice = Boolean(fallbackAtStart && !fallbackAtStart.noticeShown);
  if (fallbackNotice) markFallbackNoticed(records);
  // The Node.js that starts Wingman (macOS and Linux): a release that needs a
  // newer one waits (held), and one notice says what the next release needs.
  const nodeVersion = launcherNodeVersion({ platform, env });
  const nodeNotice = nextNodeNotice(nodeVersion, { platform });
  // automatic: the update task, where installing needs an administrator:
  // "on", "off" (an administrator turned it off), "missing", else null.
  let state = { phase: "idle", latest: null, available: false, held: null, needsAdmin: null, automatic: null, progress: null, error: "", checkedAt: null };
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

  // Why installing needs an administrator, or null: "install-folder" when
  // only administrators can change the install folder. Windows only.
  function adminNeeded() {
    return platform === "win32" && !canChange(root) ? "install-folder" : null;
  }

  // The update task's state (state.automatic), where installing needs an
  // administrator; null elsewhere.
  function automaticState() {
    if (!adminNeeded()) return null;
    try {
      const task = updateTask.query();
      return !task.exists ? "missing" : task.enabled === false ? "off" : "on";
    } catch { return "missing"; }
  }

  // The release server an elevated update may be given: WINGMAN_UPDATE_URL
  // (or EDITH_UPDATE_URL) only when it is https://, since an administrator
  // runs what comes from it (signatures are checked either way). Passed on
  // under both names, for a release that reads only the old one (#826).
  // {} for the default server.
  function elevatedUpdateUrl() {
    const url = readEnv(env, "UPDATE_URL")?.trim();
    if (!url) return {};
    let protocol = "";
    try { protocol = new URL(url).protocol; } catch { /* refused below */ }
    if (protocol !== "https:") {
      throw new Error(`${envSource(env, "UPDATE_URL")} is not an https:// address, so an update that runs as an administrator does not use it. ` +
        "Remove it, or set an https:// address, and try again.");
    }
    return childEnv("UPDATE_URL", url);
  }

  // Why this release runs in place of the active one, or null.
  const fallback = () => fallbackInEffect(packageRoot, records);

  // Ready: the launcher would now start a different release than this one,
  // other than the one that did not start.
  function readyRelease() {
    if (blocker) return null;
    const directory = activeVersionRoot(root);
    if (directory === resolve(packageRoot) || fallback()) return null;
    return { ...currentRelease(directory), since: stagedAt(directory, root) };
  }

  function view() {
    const { latest } = state;
    const ready = readyRelease();
    return {
      phase: state.phase, available: state.available, needsAdmin: state.available ? state.needsAdmin : null, automatic: state.automatic,
      blocker, progress: state.progress, error: state.error, checkedAt: state.checkedAt,
      held: state.held, nodeNotice,
      channel: readActive(root).channel, channels: CHANNELS,
      current: { version: current.version, commit: current.commit, releasedAt: current.releasedAt, checkout: current.checkout, channel: current.channel ?? null },
      latest: latest && { version: latest.version, commit: latest.commit, releasedAt: latest.releasedAt, channel: latest.channel, notes: latest.notes ?? "" },
      ready: ready && { version: ready.version, commit: ready.commit, releasedAt: ready.releasedAt, since: ready.since },
      fallback: fallbackView(),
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
      if (disposed) return;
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

  // The files of latest the update task would download, when it has no
  // release of that commit yet: the source archive and this platform's
  // dependencies archive (unless the install has those dependencies).
  // Releases listed file by file are left to the task.
  function inboxFiles(latest) {
    const commit = validCommit(latest?.commit);
    if (!commit || isCompleteVersion(versionPath(root, commit))) return [];
    const files = latest.source ? [latest.source] : [];
    const fingerprint = latest.modules?.fingerprint;
    const build = latest.modules?.builds?.[platformKey];
    if (build && !(typeof fingerprint === "string" && existsSync(join(versionsDir(root), "modules", fingerprint, COMPLETE_MARKER)))) files.push(build);
    return files;
  }

  // Leaves in the inbox what the task needs for latest: the release
  // envelopes the check read, and its files, each checked against the signed
  // manifest. Record each file as we go so cancellation can clean up even
  // a partial transfer. The task downloads any missing files itself.
  async function fillInbox(inbox, latest, envelopes, signal, placed) {
    try { updateTask.removeOwn(inbox); } catch { /* the task clears it */ }
    for (const [channel, bytes] of envelopes) {
      try { placed.push(updateTask.putEnvelope(inbox, channel, bytes)); } catch { /* the task reads the server */ }
    }
    for (const file of inboxFiles(latest)) {
      signal.throwIfAborted();
      try {
        placed.push(await updateTask.putBlob(inbox, file, { baseUrl: updateBaseUrl(env), retrieve: downloads.retrieve, downloadFile: downloads.downloadFile ?? null, signal,
          onProgress: (progress) => { if (!disposed) setProgress(progress); } }));
      } catch (error) {
        if (signal.aborted) throw error;
        recordDiagnostic("update_inbox", { ok: false, error });
      }
    }
  }

  // Starts the task and follows its status file until the run it started
  // ends. Returns that run's status. A run already going ignores the start
  // (one at a time): it is followed, then the task is started once more.
  async function followTask(signal) {
    const begun = now();
    let requestedAt = now(), restarted = false, sawEarlier = false;
    const start = () => {
      const started = updateTask.start();
      if (!started.started) throw Object.assign(new Error(`Windows did not start the Wingman Update task: ${started.error}`), { notStarted: true });
    };
    start();
    for (;;) {
      await pause(taskPollMs, signal);
      signal.throwIfAborted();
      if (now() - begun > taskLimitMs) throw new Error("The Wingman Update task did not finish in time.");
      const status = updateTask.status();
      const startedAt = Date.parse(status?.startedAt ?? "");
      const ours = Number.isFinite(startedAt) && startedAt >= requestedAt - TASK_CLOCK_MS;
      if (ours && status.state !== "running") return status;
      if (status?.state === "running" && (ours || now() - startedAt < taskLimitMs)) {
        sawEarlier ||= !ours;
        if (status.step && !disposed) setProgress({ phase: "updating", step: status.step, percent: status.percent });
        continue;
      }
      // An earlier run that ended after the start was asked for ignored it.
      const endedSince = Date.parse(status?.finishedAt ?? "") >= requestedAt - TASK_CLOCK_MS;
      if ((sawEarlier || endedSince) && !restarted) {
        restarted = true;
        requestedAt = now();
        start();
        continue;
      }
      if (now() - requestedAt > taskStartMs) throw Object.assign(new Error("The Wingman Update task did not start."), { notStarted: true });
    }
  }

  // Where the update task is on: fills the inbox, starts the task (no
  // administrator prompt) and shows its progress, then its result. When
  // Windows does not start it, "Install update" is offered instead.
  async function updateThroughTask(latest, channel, envelopes = new Map()) {
    if (disposed) return;
    const started = Date.now();
    controller = new AbortController();
    const { signal } = controller;
    const placed = [];
    let inbox = null, taskRunning = false;
    set({ phase: "updating", error: "", progress: { phase: "downloading", received: 0, total: 0 } });
    try {
      inbox = updateTask.inbox();
      if (inbox) await fillInbox(inbox, latest, envelopes, signal, placed);
      signal.throwIfAborted();
      setProgress({ phase: "updating", step: null, percent: null });
      signal.throwIfAborted();
      taskRunning = true;
      const status = await followTask(signal);
      taskRunning = false;
      if (status.state === "failed") throw new Error(`The Wingman Update task did not install it: ${status.message || "it stopped"}`);
      recordDiagnostic("update_install", { ok: true, duration_ms: Date.now() - started, mode: channel, source: "task" });
      if (!disposed) set({ phase: "idle", available: false, needsAdmin: null, progress: null });
    } catch (error) {
      recordDiagnostic("update_install", { ok: false, duration_ms: Date.now() - started, mode: channel, source: "task", error });
      if (!disposed) set({ phase: "error", error: error.message, progress: null, needsAdmin: adminNeeded(), ...(error.notStarted ? { automatic: automaticState() } : {}) });
    } finally {
      controller = null;
      // Once the task has run, what this user placed is of no more use. A
      // run still going when the window closed may yet read it: it clears
      // the inbox after a successful update itself.
      if (inbox && placed.length && !(taskRunning && disposed)) { try { updateTask.removeOwn(inbox, placed); } catch { /* the task clears it */ } }
    }
  }

  // Checks the chosen channel and, when it has a newer release, stages it in
  // the background. Returns the view at once; the renderer follows progress.
  async function checkNow() {
    if (BUSY.has(state.phase) || disposed) return view();
    const channel = readActive(root).channel;
    const checking = new AbortController();
    controller = checking;
    set({ phase: "checking", error: "", progress: null });
    try {
      // The release envelopes the check reads (and verifies), for the inbox.
      const envelopes = new Map();
      const keepEnvelopes = async (url, options) => {
        const bytes = await downloads.download(url, options);
        const named = envelopeChannel(url);
        if (named && bytes instanceof Uint8Array) envelopes.set(named, bytes);
        return bytes;
      };
      const result = await check(root, channel, { baseUrl: updateBaseUrl(env), download: keepEnvelopes, nodeVersion, signal: checking.signal });
      // A new window checks for itself, even if the old check resolved.
      if (disposed) return view();
      const automatic = automaticState();
      const needsAdmin = result.available ? adminNeeded() : null;
      const viaTask = Boolean(needsAdmin && automatic === "on");
      set({ phase: "idle", latest: result.latest, available: result.available, held: result.held ?? null, needsAdmin: viaTask ? null : needsAdmin, automatic, checkedAt: new Date().toISOString() });
      recordDiagnostic("update_check", { ok: true, mode: channel });
      // Not awaited: the download shows its progress and its failures in the
      // view. The catch is for a failure while showing them. One that needs
      // an administrator goes to the update task, or waits for "Install update".
      const failed = (error) => recordDiagnostic("update_install", { ok: false, mode: channel, error });
      if (result.available && !blocker && viaTask) updateThroughTask(result.latest, channel, envelopes).catch(failed);
      else if (result.available && !blocker && !needsAdmin) download(result.latest, channel).catch(failed);
    } catch (error) {
      if (disposed) return view();
      set({ phase: "error", error: error.message });
      recordDiagnostic("update_check", { ok: false, mode: channel, error });
    } finally {
      // A download started above now owns its own controller.
      if (controller === checking) controller = null;
    }
    return view();
  }

  // The install folder's `src/main.js update` as an administrator, on the
  // runtime under Program Files: Windows asks, then the newest release of
  // the channel is installed as Settings would, its runtime under Program
  // Files too. Keeps the release this process runs. Both the program and
  // the script are in folders only administrators can change.
  async function installAsAdministrator(channel = readActive(root).channel) {
    if (blocker) throw new Error(blocker);
    if (BUSY.has(state.phase) || disposed) return view();
    const started = Date.now();
    set({ phase: "installing", error: "", progress: { phase: "installing" } });
    try {
      const program = readEnv(env, "NODE");
      if (!inside(program, machineRuntime)) {
        throw new Error("Wingman's desktop runtime is not under Program Files, so the update cannot run as an administrator. Run the install command again to update.");
      }
      const running = releaseCommitOf(packageRoot);
      const updateUrl = elevatedUpdateUrl();
      // The running step and its percentage, as the update writes them.
      const onOutput = (text) => {
        const step = latestProgress(text);
        if (step && !disposed) setProgress({ phase: "installing", step: step.step, percent: step.percent });
      };
      const result = await elevate({ program, env: { ...(isElectronExecutable(program) ? { ELECTRON_RUN_AS_NODE: "1" } : {}), ...updateUrl },
        args: [join(root, "src", "main.js"), "update", "--channel", channel, ...(running ? ["--keep", running] : []), "--runtime-dir", machineRuntime], onOutput,
        // For deployment tools: the version this copy now runs (#737).
        after: detectionUpdateLines(root) });
      if (!result.approved) throw new Error("No administrator approved it, so nothing was installed.");
      if (result.exitCode !== 0 && result.exitCode !== 3) {
        const said = lastLine(result.errors, result.output);
        throw new Error(said ? `It did not install: ${said}` : `It did not install (exit code ${result.exitCode ?? "unknown"}).`);
      }
      recordDiagnostic("update_install", { ok: true, duration_ms: Date.now() - started, mode: channel });
      // The approved update turns the update task on too (src/update/update-cli.js).
      if (!disposed) set({ phase: "idle", available: false, needsAdmin: null, progress: null, automatic: automaticState() });
    } catch (error) {
      recordDiagnostic("update_install", { ok: false, duration_ms: Date.now() - started, mode: channel, error });
      if (!disposed) set({ phase: "error", error: error.message, progress: null });
    }
    return view();
  }

  // "Install update": only for a release that needs an administrator.
  function install() {
    if (!state.available || !state.needsAdmin) throw new Error("No update is waiting to be installed.");
    return installAsAdministrator();
  }

  // "Turn on automatic updates": the install folder's `src/main.js
  // update-task on` as an administrator, on the runtime under Program Files
  // (Windows asks once). From then on the update task installs updates with
  // no prompt; a release already waiting is installed through it at once.
  async function turnOnAutomatic() {
    if (blocker) throw new Error(blocker);
    if (!adminNeeded()) throw new Error("Wingman updates itself here; automatic updates are for a copy under Program Files.");
    if (BUSY.has(state.phase) || disposed) return view();
    const started = Date.now();
    set({ phase: "installing", error: "", progress: { phase: "turning-on" } });
    let on = false;
    try {
      const program = readEnv(env, "NODE");
      if (!inside(program, machineRuntime)) {
        throw new Error("Wingman's desktop runtime is not under Program Files, so automatic updates cannot be turned on. Run the install command again.");
      }
      const result = await elevate({ program, env: isElectronExecutable(program) ? { ELECTRON_RUN_AS_NODE: "1" } : {},
        args: [join(root, "src", "main.js"), "update-task", "on", "--runtime-dir", machineRuntime] });
      if (!result.approved) throw new Error("No administrator approved it, so automatic updates are still off.");
      if (result.exitCode !== 0) {
        const said = lastLine(result.errors, result.output);
        throw new Error(said ? `Automatic updates were not turned on: ${said}` : `Automatic updates were not turned on (exit code ${result.exitCode ?? "unknown"}).`);
      }
      on = true;
      recordDiagnostic("update_task_on", { ok: true, duration_ms: Date.now() - started });
      if (!disposed) set({ phase: "idle", progress: null, automatic: automaticState() });
    } catch (error) {
      recordDiagnostic("update_task_on", { ok: false, duration_ms: Date.now() - started, error });
      if (!disposed) set({ phase: "error", error: error.message, progress: null });
    }
    // The release this window found waits for no one now.
    if (on && !disposed && state.available && state.latest && state.automatic === "on") {
      set({ needsAdmin: null });
      updateThroughTask(state.latest, readActive(root).channel).catch((error) => recordDiagnostic("update_install", { ok: false, source: "task", error }));
    }
    return view();
  }

  // A release the task staged on its own (daily, or at sign-in) is offered
  // to restart into without waiting for the next check.
  let readySeen = null;
  function noticeReady() {
    if (disposed || BUSY.has(state.phase)) return;
    const commit = readyRelease()?.commit ?? null;
    if (commit !== readySeen) { readySeen = commit; set({}); }
  }

  // Stable or beta. A channel whose release is already on disk is ready at
  // once (switching back to stable downloads nothing); otherwise it is checked.
  // Where only administrators can change the install folder, the channel is
  // switched (and its release installed) as one.
  async function setChannel(channel) {
    if (!CHANNELS.includes(channel)) throw new Error("Choose stable or beta.");
    if (disposed) return view();
    if (blocker) throw new Error(blocker);
    if (BUSY.has(state.phase)) throw new Error("Wait for the current update check or download to finish.");
    if (platform === "win32" && !canChange(root)) {
      set({ latest: null, available: false, held: null, needsAdmin: null, error: "" });
      return installAsAdministrator(channel);
    }
    selectChannel(root, channel);
    set({ latest: null, available: false, held: null, error: "" });
    return checkNow();
  }

  function fallbackView() {
    const decision = fallback();
    return decision && { from: { version: decision.from.version, commit: decision.from.commit }, notice: fallbackNotice };
  }

  // "Try again": forgets that the active release did not start and starts it.
  function retryRelease() {
    if (!fallback()) throw new Error("No release is waiting to be tried again.");
    clearFallback(records);
    fallbackNotice = false;
    recordDiagnostic("update_retry", {});
    restart();
    return view();
  }

  // The notice was closed: Settings, Updates still offers "Try again".
  function dismissFallbackNotice() {
    fallbackNotice = false;
    set({});
    return view();
  }

  function restartNow() {
    if (!readyRelease()) throw new Error("No update is ready to start.");
    recordDiagnostic("update_restart", {});
    restart();
    return view();
  }

  function start() {
    if (blocker || disposed || timers.length) return;
    const tick = () => { checkNow().catch(() => {}); };
    const first = setTimeout(tick, firstCheckMs);
    const every = setInterval(tick, intervalMs);
    first.unref?.(); every.unref?.();
    timers = [first, every];
    if (adminNeeded()) {
      readySeen = readyRelease()?.commit ?? null;
      const ready = setInterval(() => { try { noticeReady(); } catch { /* next time */ } }, readyPollMs);
      ready.unref?.();
      timers.push(ready);
    }
  }

  // Stops checking and any download (the window closed; chats may still
  // finish in the background, and a new window takes over updates).
  function dispose() {
    disposed = true;
    cancelPendingProgress();
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    controller?.abort(new DOMException("Wingman closed.", "AbortError"));
  }

  return { view, checkNow, setChannel, install, turnOnAutomatic, restart: restartNow, retryRelease, dismissFallbackNotice, start, dispose };
}
