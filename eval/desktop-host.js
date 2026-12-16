// The desktop side of an eval run that needs Wingman's own browser (a task
// with needs: "desktop"). eval/run.js starts the approved desktop runtime
// (eval/lib/desktop.js) with this file as its main process, in the run's
// fixture environment. It keeps a browser as the desktop app does
// (src/desktop/browser-view.js: hidden, its profile in the fixture's data
// folder), starts the run's worker (eval/worker.js) as the desktop starts a
// scheduled run's process (the same runtime as Node, with the browser
// channel of src/browser/run-channel.js), serves that worker's browser calls,
// and passes the harness's messages (the job, stop) to the worker and its
// result back. Nothing here shows a window.
import { app } from "electron";
import { fork } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isInside } from "./lib/paths.js";
import { hardenRendererProcesses } from "../src/desktop/page-hardening.js";
import { createBrowserManager } from "../src/desktop/browser-view.js";
import { BROWSER_PROFILE_DIR } from "../src/constants.js";
import { serveRunBrowser } from "../src/browser/run-channel.js";
import { readEnv } from "../src/env-names.js";

const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));
const root = readEnv(process.env, "EVAL_ROOT");

function startRun() {
  const browser = createBrowserManager({ profilePath: BROWSER_PROFILE_DIR });
  const host = { run: browser.run, describe: browser.describe, endRun: browser.endRun };
  // The worker is a Node child, like a scheduled run. It needs both the
  // feature at module load and the channel to this browser at dispatch.
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", WINGMAN_SCHEDULED_CHILD: "1", WINGMAN_BROWSER_CHANNEL: "1" };
  const child = fork(WORKER, [], { cwd: process.cwd(), env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  serveRunBrowser(child, { browser: () => host, runId: "eval" });
  let reported = Promise.resolve();
  process.on("message", (message) => { try { child.send(message); } catch { /* the worker is gone */ } });
  child.on("message", (message) => {
    if (message?.type !== "result" && message?.type !== "error") return;
    reported = new Promise((resolve) => process.send(message, () => resolve()));
  });
  child.on("exit", async (code) => {
    await reported;
    try { browser.dispose(); } catch { /* closing anyway */ }
    app.exit(code ?? 1);
  });
  process.once("disconnect", () => { child.kill(); app.exit(1); });
}

if (!root || !isInside(root, process.cwd()) || !isInside(root, BROWSER_PROFILE_DIR)) {
  console.error("eval/desktop-host.js starts only from eval/run.js, with its home and workspace in a run's fixture.");
  app.exit(2);
} else {
  // Electron's own folders go in the fixture too, never the user's profile.
  app.setPath("userData", join(root, "electron"));
  app.setPath("downloads", join(root, "downloads"));
  hardenRendererProcesses(app);
  // The browser's hidden holder window closing does not end the run.
  app.on("window-all-closed", () => {});
  app.whenReady().then(startRun);
}
