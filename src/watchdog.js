// The watchdog of a long-running Wingman process: the desktop, the
// scheduler daemon and a scheduled run. Everything there runs on one
// thread, so a block (a synchronous call, a huge parse) freezes it all.
//
// - A timer that runs late by STALL_MS or more is a stall: `main_stall`
//   records how long it lasted, the processor time used meanwhile and the
//   name of the newest tool in flight (names and numbers only, never a tool's
//   arguments). A stall of STALL_INCIDENT_MS or more also saves a debug pack.
// - Every HEALTH_EVERY_MS `process_health` records memory, event-loop delay
//   and load, the stalls since the last record, and the caller's own numbers
//   (open chats, PowerShell hosts, the desktop's process totals).
//
// These measurements decide whether the agent needs a process of its own
// (#782). Timers are unref'd: the watchdog never keeps a process running.
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { recordDiagnostic } from "./diagnostics.js";
import { reportIncident } from "./incidents.js";
import { noteStall, setWatched, toolsInFlight } from "./watchdog-state.js";

export const STALL_MS = 1_000;
export const STALL_INCIDENT_MS = 5_000;
export const HEALTH_EVERY_MS = 10 * 60_000;
const TICK_MS = 250;
// A stall is judged a moment after it ends, so that the desktop hears of a
// suspend first: a computer waking up makes every timer late.
const SETTLE_MS = 3_000;
// Where nothing says whether the computer slept: a gap this long in which
// the process used almost no processor time is taken for sleep, not a stall.
const SLEEP_GAP_MS = 120_000;
const SLEEP_CPU_SHARE = 0.05;

let running = null;

const cpuMsSince = (previous) => {
  const used = process.cpuUsage(previous);
  return Math.round((used.user + used.system) / 1000);
};

// Only finite numbers of the caller's facts are kept (the diagnostics keep
// only known fields of those).
function numbersOnly(facts) {
  if (!facts || typeof facts !== "object") return {};
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => Number.isFinite(value)).map(([key, value]) => [key, Math.round(value)]));
}

// phase    desktop, scheduler or run-job (as a debug pack names it)
// facts()  the caller's numbers for process_health; may return a promise
// slept(fromMs, toMs)  true when the computer slept between those times
// One watchdog per process: a second start returns the running one.
export function startWatchdog({ phase, facts = () => ({}), slept = () => false,
  tickMs = TICK_MS, settleMs = SETTLE_MS, healthEveryMs = HEALTH_EVERY_MS } = {}) {
  if (running) return running;
  setWatched(true);
  let stallsSinceHealth = 0;
  let last = performance.now();
  let lastCpu = process.cpuUsage();

  function judge({ durationMs, cpuMs, endedAt, tool, count }) {
    if (durationMs >= SLEEP_GAP_MS && cpuMs < durationMs * SLEEP_CPU_SHARE) return;
    try { if (slept(endedAt - durationMs - tickMs, Date.now())) return; } catch { /* judged as a stall */ }
    noteStall(durationMs, endedAt);
    stallsSinceHealth++;
    recordDiagnostic("main_stall", { phase, duration_ms: durationMs, cpu_ms: cpuMs, tool: tool ?? undefined, in_flight: count });
    if (durationMs >= STALL_INCIDENT_MS) reportIncident("main_stall", { phase });
  }

  const ticker = setInterval(() => {
    const now = performance.now();
    const late = Math.round(now - last - tickMs);
    const cpuMs = cpuMsSince(lastCpu);
    last = now;
    lastCpu = process.cpuUsage();
    if (late < STALL_MS) return;
    // What ran during the stall is read now; whether it was one is judged later.
    const stall = { durationMs: late, cpuMs, endedAt: Date.now(), ...toolsInFlight() };
    if (settleMs <= 0) judge(stall);
    else setTimeout(() => judge(stall), settleMs).unref();
  }, tickMs);
  ticker.unref();

  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let utilization = performance.eventLoopUtilization();

  async function recordHealth() {
    const memory = process.memoryUsage();
    const loop = { delay_p99_ms: Math.round(delay.percentile(99) / 1e6), delay_max_ms: Math.round(delay.max / 1e6) };
    delay.reset();
    const busy = performance.eventLoopUtilization(utilization);
    utilization = performance.eventLoopUtilization();
    const stalls = stallsSinceHealth;
    stallsSinceHealth = 0;
    let extra = {};
    try { extra = numbersOnly(await facts()); } catch { /* the process's own numbers still count */ }
    return recordDiagnostic("process_health", { ...extra, phase, rss_mb: Math.round(memory.rss / 1e6),
      heap_used_mb: Math.round(memory.heapUsed / 1e6), ...loop, loop_busy_percent: Math.round(busy.utilization * 100), stalls });
  }
  const health = setInterval(() => { recordHealth().catch(() => {}); }, healthEveryMs);
  health.unref();

  running = {
    recordHealth,
    stop() {
      clearInterval(ticker);
      clearInterval(health);
      delay.disable();
      setWatched(false);
      running = null;
    },
  };
  return running;
}
