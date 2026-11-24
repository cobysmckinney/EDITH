import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordDiagnostic } from "./diagnostics.js";
import { installCrashReporting, reportIncident } from "./incidents.js";

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    throw new Error("EDITH requires Node.js 22 or newer.");
  }

  // Loaded here so `npm start desktop` does not pull in the readline UI.
  const [{ createReplUI }, { createAgent }] = await Promise.all([
    import("./repl.js"),
    import("./agent.js"),
  ]);
  installCrashReporting();
  const ui = createReplUI();
  const agent = createAgent(ui);
  const { startScheduler } = await import("./scheduler.js");
  const scheduler = startScheduler({ onEvent: ({ type, job, result }) => ui.activity(type === "started"
    ? `Scheduled task started: ${job.name}` : `Scheduled task ${job.name}: ${result.outcome}${result.sessionId ? ` (session ${result.sessionId})` : ""}`) });
  const terminate = () => agent.quit();
  process.once("SIGTERM", terminate);
  process.once("SIGHUP", terminate);
  try {
    await agent.start();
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
    await agent.quit();
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGHUP", terminate);
    process.stdin.pause();
  }
}

export function start() {
  return main().catch((err) => {
    recordDiagnostic("startup_failure", { error: err });
    reportIncident("startup_failure", { error: err, phase: "terminal" });
    console.error(`EDITH: ${err.message}`);
    process.exitCode = 1;
  });
}

// Headless scheduler: runs scheduled tasks until stopped (for a login item,
// systemd user service or Task Scheduler entry).
async function runSchedulerDaemon() {
  installCrashReporting();
  const { startScheduler, schedulerStatus } = await import("./scheduler.js");
  const log = (text) => console.log(`${new Date().toISOString()}  ${text}`);
  const scheduler = startScheduler({ keepAlive: true, onEvent: ({ type, job, result }) =>
    log(type === "started" ? `started ${job.id} ${job.name}` : `finished ${job.id} ${job.name}: ${result.outcome}${result.runRecord ? ` (${result.runRecord})` : ""}`) });
  await scheduler.tick();
  const status = schedulerStatus();
  log(status.self ? "EDITH scheduler running. Ctrl+C stops it." : status.blocked
    ? "EDITH scheduler stopped: stale lock retained. Inspect interrupted jobs and stop any orphaned children before manually clearing ~/.edith/scheduler.lock; do not replay uncertain effects."
    : `Another EDITH process (pid ${status.pid}) runs scheduled tasks; stale owner locks are not automatically reclaimed.`);
  const stop = () => { scheduler.stop(); process.exit(0); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "scheduler") {
    runSchedulerDaemon().catch((error) => { console.error(`EDITH scheduler: ${error.message}`); process.exitCode = 1; });
  } else if (process.argv[2] === "run-job") {
    installCrashReporting();
    import("./scheduler.js").then(({ runJobCli }) => runJobCli(process.argv[3])).then((result) => {
      process.exitCode = result.outcome === "Finished" ? 0 : 1;
    }).catch((error) => {
      reportIncident("scheduled_job_crashed", { error, phase: "run-job" });
      console.error(`EDITH job: ${error.message}`);
      process.exitCode = 1;
    });
  } else if (process.argv[2] === "desktop") {
    import("./desktop/launch.js").then(({ launchDesktop }) => launchDesktop()).catch(error => {
      console.error(`EDITH: ${error.message}`);
      process.exitCode = 1;
    });
  } else start();
}
