// The modes behind src/main.js (the launcher): the terminal interface, the
// scheduler daemon, one scheduled job, the desktop app, and the commands for
// troubleshooting (check, debug, --version, --help; src/cli-usage.js).
import { recordDiagnostic } from "./diagnostics.js";
import { installCrashReporting, reportIncident } from "./incidents.js";
import { trustSystemCertificates } from "./system-ca.js";
import { isSuccess } from "./outcomes.js";
import { asNodeEnvironment, insideElectronMain } from "./launcher-executable.js";
import { releaseTerminalInput, terminalInput } from "./console-input.js";
import { MINIMUM_NODE_MAJOR, nextNodeNotice, nodeMajor } from "./node-floor.js";

// Company root certificates from the Windows store, for HTTPS on work networks.
trustSystemCertificates();

// How long the terminal waits for a clean shutdown (runtimes) before
// exiting anyway, so a stuck backend cannot hang the terminal.
const QUIT_DEADLINE_MS = 5_000;

// Resolves true when quit finished in time, false when the deadline passed.
// A quit failure still rejects, so it is reported like before.
async function quitWithinDeadline(agent, deadlineMs = QUIT_DEADLINE_MS) {
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), deadlineMs); });
  try {
    return await Promise.race([agent.quit().then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  // Raised to 24 in the release after 27.1, which 27.1 holds on Node.js 22 (#833).
  if (nodeMajor(process.versions.node) < MINIMUM_NODE_MAJOR) {
    throw new Error(`Wingman requires Node.js ${MINIMUM_NODE_MAJOR} or newer.`);
  }

  // Loaded here so `npm start desktop` does not pull in a terminal UI. A
  // person at a terminal gets the Ink interface; piped input, dumb terminals
  // and WINGMAN_CLASSIC_CLI=1 keep the readline REPL.
  const [tui, { createAgent }] = await Promise.all([
    import("./tui/index.js"),
    import("./agent.js"),
  ]);
  installCrashReporting();
  // The console's input where Node's stdin is not a TTY (Windows: the desktop runtime run as Node).
  const stdin = terminalInput();
  const ui = tui.tuiSupported({ stdin }) ? tui.createTuiUI({ stdin }) : (await import("./repl.js")).createReplUI({ stdin });
  const agent = createAgent(ui);
  const [{ startScheduler, sendRunNotification }, { providerReachable }] = await Promise.all([import("./scheduler.js"), import("./provider-reachable.js")]);
  const scheduler = startScheduler({ notify: sendRunNotification, role: "terminal", networkReady: providerReachable, onEvent: ({ type, job, result }) => ui.activity(type === "started"
    ? `Scheduled task started: ${job.name}` : `Scheduled task ${job.name}: ${result.outcome}${result.sessionId ? ` (session ${result.sessionId})` : ""}`) });
  // Periodic work of features, such as keeping the Microsoft 365 sign-in fresh.
  const stopBackground = (await import("./features/index.js")).startFeatureBackground();
  // A signal handler has no caller to hand a failure to, so it is reported here.
  const terminate = () => agent.quit().catch((error) => {
    recordDiagnostic("shutdown_failure", { error });
    console.error(`Wingman: ${error.message}`);
    process.exitCode = 1;
  });
  process.once("SIGTERM", terminate);
  process.once("SIGHUP", terminate);
  try {
    await agent.start();
    // macOS and Linux on a Node.js the next release will not start on.
    const nodeNotice = nextNodeNotice(process.versions.node);
    if (nodeNotice) await ui.notice("Node.js", nodeNotice);
    while (!ui.closed || ui.pendingInput() > 0) {
      let line;
      try {
        line = await ui.readLine();
      } catch {
        break;
      }
      if (line === null) {
        // Ctrl+C on an empty prompt quits when idle; the agent's cancel
        // handler already ran via the SIGINT listener.
        if (!agent.busy) break;
        continue;
      }
      if (!line.trim()) continue;
      await agent.submit(line);
    }
  } finally {
    scheduler.stop();
    stopBackground();
    const clean = await quitWithinDeadline(agent);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGHUP", terminate);
    releaseTerminalInput(stdin);
    if (!clean) {
      console.error(`Wingman: shutdown did not finish within ${QUIT_DEADLINE_MS / 1000}s; exiting.`);
      process.exit(process.exitCode ?? 0);
    }
  }
}

export function start() {
  return main().catch((err) => {
    recordDiagnostic("startup_failure", { error: err });
    reportIncident("startup_failure", { error: err, phase: "terminal" });
    console.error(`Wingman: ${err.message}`);
    process.exitCode = 1;
  });
}

// Stalls and process health of the long-running modes (src/watchdog.js).
async function startProcessWatchdog(phase) {
  const [{ startWatchdog }, { livePowerShellHosts }] = await Promise.all([import("./watchdog.js"), import("./ps-session.js")]);
  startWatchdog({ phase, facts: () => ({ shell_hosts: livePowerShellHosts() }) });
}

// How often a background scheduler started by "Run when Wingman is closed"
// checks that the switch is still on.
const SIGN_IN_CHECK_MS = 30_000;

// --detach: starts the scheduler as a hidden process of its own (the sign-in
// entry on Windows uses it, so no console window stays open), and starts it
// again when it fails or is killed (superviseDaemon, src/scheduler-daemon.js).
// This process is itself hidden: the sign-in entry and the desktop start it
// so. The same launcher is run each time, so the active release is the one
// started, an updated one after an update.
async function detachScheduler(options) {
  const [{ spawn }, { homedir }, daemon] = await Promise.all([import("node:child_process"), import("node:os"), import("./scheduler-daemon.js")]);
  installCrashReporting();
  const signIn = options.includes("--sign-in");
  const startChild = () => spawn(process.execPath, [process.argv[1], "scheduler", ...(signIn ? ["--sign-in"] : [])],
    { detached: true, stdio: "ignore", windowsHide: true, cwd: homedir(), env: asNodeEnvironment(process.execPath) });
  // Not when the switch was turned off, or when another one took the place.
  const restartWanted = () => (!signIn || daemon.backgroundWanted()) && !daemon.runningDaemon();
  await daemon.superviseDaemon({ startChild, restartWanted });
}

// Headless scheduler: runs scheduled tasks until stopped. Started by the
// desktop's "Run when Wingman is closed" switch (with --sign-in), or by hand
// (npm start scheduler, a systemd user service). options: argv after the mode.
async function runSchedulerDaemon(options = []) {
  const { machinePolicy, SCHEDULE_BLOCKED } = await import("./machine-policy.js");
  if (machinePolicy().disableScheduledRuns) { console.log(SCHEDULE_BLOCKED); return; }
  if (options.includes("--detach")) return detachScheduler(options);
  installCrashReporting();
  const log = (text) => console.log(`${new Date().toISOString()}  ${text}`);
  const signIn = options.includes("--sign-in");
  const daemon = await import("./scheduler-daemon.js");
  // An error nothing caught is recorded; the scheduler keeps running.
  daemon.keepDaemonRunning({ log });
  // The switch was turned off since this entry was written: nothing to run.
  if (signIn && !daemon.backgroundWanted()) { log("Run when Wingman is closed is off; exiting."); return; }
  // The claim is kept fresh from here on, so other processes see this one running.
  const releaseDaemon = await daemon.holdDaemon();
  if (!releaseDaemon) {
    log(`Another Wingman background scheduler (pid ${daemon.runningDaemon()?.pid}) is already running; exiting.`);
    return;
  }
  await startProcessWatchdog("scheduler");
  const [{ startScheduler, schedulerStatus, sendRunNotification }, { providerReachable }] = await Promise.all([import("./scheduler.js"), import("./provider-reachable.js")]);
  const scheduler = startScheduler({ keepAlive: true, notify: sendRunNotification, role: "background", networkReady: providerReachable, onEvent: ({ type, job, result }) =>
    log(type === "started" ? `started ${job.id} ${job.name}` : `finished ${job.id} ${job.name}: ${result.outcome}${result.runRecord ? ` (${result.runRecord})` : ""}`) });
  await scheduler.tick();
  const status = schedulerStatus();
  log(status.self ? "Wingman scheduler running. Ctrl+C stops it." : status.blocked
    ? `Wingman scheduler blocked: ${status.reason} Keeps checking; Ctrl+C stops it.`
    : `Another Wingman process (pid ${status.pid}) runs scheduled tasks; this daemon takes over if that process exits.`);
  const stopBackground = (await import("./features/index.js")).startFeatureBackground();
  const stop = () => { scheduler.stop(); stopBackground(); releaseDaemon(); process.exit(0); };
  // Turned off from Settings: stop between runs, never in the middle of one.
  if (signIn) {
    setInterval(() => {
      if (!daemon.backgroundWanted() && !scheduler.running) { log("Run when Wingman is closed was turned off; exiting."); stop(); }
    }, SIGN_IN_CHECK_MS);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

function failed(error) {
  console.error(`Wingman: ${error.message}`);
  process.exitCode = 1;
}

function runJob(argv) {
  installCrashReporting();
  startProcessWatchdog("run-job").catch((error) => recordDiagnostic("watchdog_start_failed", { phase: "run-job", error }));
  return import("./scheduler.js").then(({ runJobCli }) => runJobCli(argv[3])).then((result) => {
    // Finished or Verified: the run went as planned.
    process.exitCode = isSuccess(result.outcome) ? 0 : 1;
  }).catch((error) => {
    reportIncident("scheduled_job_crashed", { error, phase: "run-job" });
    console.error(`Wingman job: ${error.message}`);
    process.exitCode = 1;
  }).finally(() => {
    // The result is already reported; a leftover handle must not hold the
    // job open until the owner's timeout. Unref'd: a clean exit is not delayed.
    setTimeout(() => process.exit(), 10_000).unref();
  });
}

const printHelp = () => import("./cli-usage.js").then(({ USAGE }) => console.log(USAGE)).catch(failed);
const printVersion = () => import("./cli-usage.js").then(({ versionText }) => console.log(versionText())).catch(failed);

// A mode whose modules are loaded first. A module that cannot load rejects
// here, outside the mode's own error handling, so the boot guard
// (src/update/boot-guard.js, through src/main.js) can start the release
// before this one; without one, the launcher reports it. The mode's own
// imports of those modules are then answered from the module cache.
const loading = (specifiers, mode) => (argv) => Promise.all(specifiers.map((specifier) => import(specifier))).then(() => mode(argv));
const TERMINAL_MODULES = ["./tui/index.js", "./agent.js", "./repl.js", "./scheduler.js", "./features/index.js"];

// What each first argument starts. They run in whichever release the
// launcher (src/main.js) started, so in an updated install `check`, `debug`
// and `--version` speak for the active release, not the install folder's copy.
const MODES = {
  // node src/main.js scheduler [--detach] [--sign-in]
  scheduler: (argv) => loading(argv.includes("--detach") ? [] : ["./scheduler-daemon.js", "./scheduler.js", "./features/index.js"],
    () => runSchedulerDaemon(argv.slice(3)).catch((error) => { console.error(`Wingman scheduler: ${error.message}`); process.exitCode = 1; }))(argv),
  "run-job": loading(["./scheduler.js"], runJob),
  desktop: loading(["./desktop/launch.js"], () => import("./desktop/launch.js").then(({ launchDesktop }) => launchDesktop()).catch(failed)),
  // node src/main.js check [--runtime-dir <folder>] [--every-percent]
  check: loading(["./desktop/launch.js"], (argv) => import("./desktop/launch.js").then(({ runRuntimeCheck }) => runRuntimeCheck(argv.slice(3))).catch(failed)),
  // node src/main.js debug [--list|--latest|--read [file]|--run|--print]
  debug: loading(["./debug.js"], (argv) => import("./debug.js").then(({ runDebugCli, reportDebugFailure }) => runDebugCli(argv.slice(3)).catch(reportDebugFailure)).catch(failed)),
  // node src/main.js export <folder> [--with-keys] / import <folder> [--replace]
  export: loading(["./data-transfer.js"], (argv) => import("./data-transfer.js").then(({ runTransferCli }) => runTransferCli("export", argv.slice(3))).catch(failed)),
  import: loading(["./data-transfer.js"], (argv) => import("./data-transfer.js").then(({ runTransferCli }) => runTransferCli("import", argv.slice(3))).catch(failed)),
  // node src/main.js data-folder [--revert|--move]: where the data folder is;
  // move it back to its old name, or forward again (src/data-folder-cli.js)
  "data-folder": loading(["./data-folder-cli.js"], (argv) => import("./data-folder-cli.js").then(({ runDataFolderCli }) => runDataFolderCli(argv.slice(3))).catch(failed)),
  // node src/main.js uninstall [--data] [--yes] (installed copies only)
  uninstall: loading(["./update/uninstall.js"], (argv) => import("./update/uninstall.js").then(({ runUninstallCli }) => runUninstallCli(argv.slice(3))).catch(failed)),
  // node src/main.js update [--channel stable|beta] [--runtime-dir <folder>] [--keep <commit>]
  // (installed copies; the desktop runs it as an administrator under Program Files)
  update: loading(["./update/update-cli.js"], (argv) => import("./update/update-cli.js").then(({ runUpdateCli }) => runUpdateCli(argv.slice(3))).catch(failed)),
  // node src/main.js update-task on --runtime-dir <folder> | off | status
  // (Windows, a copy under Program Files; on and off as an administrator)
  "update-task": loading(["./update/update-cli.js"], (argv) => import("./update/update-cli.js").then(({ runUpdateTaskCli }) => runUpdateTaskCli(argv.slice(3))).catch(failed)),
  version: printVersion, "--version": printVersion, "-v": printVersion,
  help: printHelp, "--help": printHelp, "-h": printHelp,
};

// A first argument that names no mode: a typo must not open the terminal
// interface (and, on a computer not set up yet, its setup questions).
function unknownMode(mode) {
  return import("./cli-usage.js").then(({ USAGE }) => {
    console.error(`Wingman: unknown mode "${String(mode).replace(/[^\x20-\x7e]/g, "?").slice(0, 60)}".\n\n${USAGE}`);
    process.exitCode = 2;
  }).catch(failed);
}

// The mode named by argv[2] (process.argv of src/main.js, the launcher).
// No argument opens the terminal interface. Started as Electron rather than
// Node (the Windows shortcuts, src/desktop/electron-launcher.js), the mode
// runs from Electron's main process. hooks: from the boot guard
// (src/update/boot-guard.js); onStartFailure(error) for a desktop that fails
// to start in Electron's main process.
export function runCli(argv = process.argv, hooks = {}) {
  if (insideElectronMain()) {
    return import("./desktop/electron-launcher.js").then(({ runInElectronMain }) => runInElectronMain(argv, { onStartFailure: hooks.onStartFailure ?? null }));
  }
  // Read once, when the desktop runtime started as Node. Programs Wingman
  // starts must not inherit it: another Electron app (an editor, a chat app)
  // would start as Node too. Code that starts Wingman again as Node sets it
  // itself (src/launcher-executable.js).
  delete process.env.ELECTRON_RUN_AS_NODE;
  const mode = argv[2];
  if (mode === undefined) return loading(TERMINAL_MODULES, start)(argv);
  return Object.hasOwn(MODES, mode) ? MODES[mode](argv) : unknownMode(mode);
}
