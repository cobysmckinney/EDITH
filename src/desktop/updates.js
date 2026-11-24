// The Settings "Updates" section in the main process: checks the release
// server, stages a newer release, then quits so scripts/apply-update.js can
// install it and start EDITH again. The renderer polls view() for progress.
import { PACKAGE_ROOT } from "../constants.js";
import { currentRelease } from "../update/release.js";
import { checkForUpdate, installBlocker, lastUpdateResult, launchApply, stageRelease, updateBaseUrl } from "../update/updater.js";
import { recordDiagnostic } from "../diagnostics.js";
import { downloadBuffer, retrieve } from "../update/transport.js";
import { curlDownload, curlDownloadBuffer, findCurl } from "../update/curl.js";

const BUSY = new Set(["checking", "installing", "restarting"]);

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

// deps: { quit(), assertIdle(), check, stage, apply, root, env, downloads }
export function createUpdateController({ quit, assertIdle = () => {}, check = checkForUpdate, stage = stageRelease, apply = launchApply,
  root = PACKAGE_ROOT, env = process.env, downloads = updateDownloads() } = {}) {
  const current = currentRelease(root);
  let state = { phase: "idle", latest: null, available: false, blocker: installBlocker(current, env), progress: null, error: "" };
  const set = (changes) => { state = { ...state, ...changes }; };

  function view() {
    const { latest } = state;
    return {
      phase: state.phase, available: state.available, blocker: state.blocker, progress: state.progress, error: state.error,
      current: { version: current.version, commit: current.commit, releasedAt: current.releasedAt, checkout: current.checkout },
      latest: latest && { version: latest.version, commit: latest.commit, releasedAt: latest.releasedAt, size: latest.size, notes: latest.notes ?? "" },
      server: updateBaseUrl(env), last: lastUpdateResult(),
    };
  }

  async function checkNow() {
    if (BUSY.has(state.phase)) return view();
    set({ phase: "checking", error: "", progress: null });
    try {
      const result = await check({ root, env, download: downloads.download });
      set({ phase: "idle", latest: result.latest, available: result.available, blocker: result.blocker });
    } catch (error) {
      set({ phase: "error", error: error.message });
    }
    recordDiagnostic("update_check", { ok: state.phase !== "error" });
    return view();
  }

  async function install() {
    if (BUSY.has(state.phase)) throw new Error("An update is already in progress.");
    if (!state.latest || !state.available) throw new Error("Check for updates first.");
    if (state.blocker) throw new Error(state.blocker);
    assertIdle();
    set({ phase: "installing", error: "", progress: { phase: "downloading", received: 0, total: state.latest.size } });
    try {
      const staged = await stage(state.latest, { root, env, retrieve: downloads.retrieve, downloadFile: downloads.downloadFile,
        onProgress: (progress) => set({ progress }) });
      assertIdle();
      apply({ ...staged, current, latest: state.latest }, { root, env });
      set({ phase: "restarting", progress: { phase: "restarting" } });
      recordDiagnostic("update_install", { ok: true });
      setTimeout(quit, 300);
    } catch (error) {
      set({ phase: "error", error: error.message, progress: null });
      recordDiagnostic("update_install", { ok: false });
    }
    return view();
  }

  return { view, checkNow, install };
}
