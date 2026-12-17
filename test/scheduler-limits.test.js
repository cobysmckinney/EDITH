// A scheduled run's time and its network:
// - its owner's timeout follows REQUEST_DEADLINE_MS, and a run that reaches
//   its limit stops itself first, saving its conversation and its record (#769);
// - a run that needs the model waits for the network after sleep, without
//   using its slot, and a silent provider shows on the live status line (#777).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-scheduler-limits-"));
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
const originalEnv = { ...process.env };
const originalCwd = process.cwd();
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const schedule = await import("../src/schedule.js");
const scheduler = await import("../src/scheduler.js");
const reachable = await import("../src/provider-reachable.js");
const { listSessions } = await import("../src/sessions.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");

after(() => {
  process.chdir(originalCwd);
  process.env = originalEnv;
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
});
beforeEach(() => { rmSync(CONFIG_DIR, { recursive: true, force: true }); mkdirSync(CONFIG_DIR, { recursive: true }); });

const MINUTE = 60_000;

// --- The run's time (#769) -----------------------------------------------------

test("the owner's timeout follows REQUEST_DEADLINE_MS: budget, grace and two minutes to report", () => {
  assert.equal(scheduler.scheduledRunTimeoutMs(), 37 * MINUTE, "default: 30 + 5 + 2");
  writeFileSync(CONFIG_PATH, `REQUEST_DEADLINE_MS=${2 * 60 * MINUTE}\n`);
  const twoHours = scheduler.scheduledRunTimeoutMs();
  assert.equal(twoHours, 127 * MINUTE);
  assert.ok(twoHours > 35 * MINUTE, "a two-hour budget is not killed at 35 minutes");
  // Never shorter than the 35 minutes every run had before: a health check has no request budget.
  assert.equal(scheduler.scheduledRunTimeoutMs({ requestDeadlineMs: MINUTE }), 35 * MINUTE);
  writeFileSync(CONFIG_PATH, "REQUEST_DEADLINE_MS=not-a-number\n");
  assert.equal(scheduler.scheduledRunTimeoutMs(), 37 * MINUTE, "an invalid value counts as the default");
});

test("a run that reaches its limit stops itself, saves its conversation and writes its record before the owner's kill", async () => {
  const job = schedule.addJob({ name: "Slow research", schedule: "every 6h", prompt: "Read everything." });
  let cancelled = null;
  let quitCalled = false;
  const notifications = [];
  const began = Date.now();
  const result = await scheduler.runJobHere(job.id, {
    // A step that ignores the cancel and never returns, and a quit that hangs too.
    createAgent: () => ({
      start: async () => {},
      submit: () => new Promise(() => {}),
      setApprovalMode: () => null,
      cancel: (_quit, source) => { cancelled = source; },
      quit: () => { quitCalled = true; return new Promise(() => {}); },
      sessionSnapshot: () => ({ messages: [{ role: "user", content: "Read everything." }, { role: "assistant", content: "Read 3 of 40 so far." }] }),
    }),
    notify: async (note) => { notifications.push(note); },
    // The owner kills at 60.3 s; the run stops itself 60 s before (RESULT_MARGIN_MS).
    limitMs: MINUTE + 300,
    stopWaitMs: 50,
  });
  assert.ok(Date.now() - began < 10_000, "it reported well before the owner's limit");
  assert.equal(cancelled, "the run's time limit");
  assert.equal(quitCalled, true);
  assert.equal(result.outcome, "Timed out");
  assert.ok(result.sessionId, "the conversation so far is saved");
  assert.ok(listSessions().some((entry) => entry.id === result.sessionId));
  const record = readFileSync(result.runRecord, "utf8");
  assert.match(record, /- Outcome: Timed out/);
  assert.match(record, /- Session: [a-zA-Z0-9-]+/);
  assert.match(record, /reached its time limit \(about 1 minutes, from REQUEST_DEADLINE_MS\) and was stopped/);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].message, /^Timed out/);
});

test("a run that finishes in time is not stopped", async () => {
  const job = schedule.addJob({ name: "Quick check", schedule: "every 6h", prompt: "Check." });
  let cancelled = false;
  const result = await scheduler.runJobHere(job.id, {
    createAgent: () => ({ start: async () => {}, submit: async () => {}, cancel: () => { cancelled = true; }, quit: async () => {}, setApprovalMode: () => null,
      sessionSnapshot: () => ({ messages: [{ role: "user", content: "Check." }] }) }),
    limitMs: MINUTE + 5_000,
  });
  assert.equal(cancelled, false);
  assert.equal(result.outcome, "Finished");
});

test("a timed-out run's note names the time the run was given", async () => {
  const job = schedule.addJob({ name: "Long bot run", schedule: "every 6h", prompt: "Work." });
  schedule.updateJobs((jobs) => jobs.map((entry) => ({ ...entry, next_run_at: new Date(Date.now() - MINUTE).toISOString() })));
  const notifications = [];
  const loop = scheduler.startScheduler({ intervalMs: MINUTE, notify: async (note) => { notifications.push(note); },
    runJob: async () => ({ outcome: "Timed out", error: "Job process exited with code null.", timeoutMs: 127 * MINUTE }) });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].message, /stopped this run after 127 minutes/);
  assert.equal(schedule.findJob(job.id).last_status, "Timed out");
});

// --- Waiting for the network (#777) ---------------------------------------------

function dueJob(name = "Morning inbox") {
  const job = schedule.addJob({ name, schedule: "every 1h", prompt: "Summarize the inbox." });
  const slot = new Date(Date.now() - 5 * MINUTE).toISOString();
  schedule.updateJobs((jobs) => jobs.map((entry) => (entry.id === job.id ? { ...entry, next_run_at: slot } : entry)));
  return schedule.findJob(job.id);
}

// A scheduler on a fake clock and network; its ticks are run by hand.
function fakeScheduler({ online, networkWaitMs } = {}) {
  const clock = { now: Date.now() };
  const network = { online: online ?? false, checks: 0 };
  const runs = [];
  const loop = scheduler.startScheduler({
    intervalMs: 30_000, now: () => clock.now, ...(networkWaitMs ? { networkWaitMs } : {}),
    networkReady: async () => { network.checks++; return network.online; },
    runJob: async (job) => { runs.push(job.id); return { outcome: "Finished", sessionId: null }; },
  });
  const tick = async (advanceMs = 30_000) => { clock.now += advanceMs; await loop.tick(); };
  // Ticks every 30 s for ms, as the scheduler's timer does while awake.
  const advance = async (ms) => { for (let elapsed = 0; elapsed < ms; elapsed += 30_000) await tick(); };
  return { clock, network, runs, loop, tick, advance };
}

test("a run due while offline waits, keeps its slot, and starts once when the network returns", async () => {
  const job = dueJob();
  const { network, runs, loop, tick } = fakeScheduler();
  try {
    await tick(0);
    await tick();
    assert.deepEqual(runs, [], "nothing runs while the provider cannot be reached");
    const waiting = schedule.findJob(job.id);
    assert.equal(waiting.next_run_at, job.next_run_at, "the slot is not used");
    assert.equal(waiting.last_status ?? null, null);
    network.online = true;
    await tick();
    assert.deepEqual(runs, [job.id], "it runs as soon as the network is back");
    assert.notEqual(schedule.findJob(job.id).next_run_at, job.next_run_at, "the slot is used now");
    await tick();
    // The computer sleeps and wakes again: the slot it already ran is not run again.
    loop.resumed();
    await tick(3 * 3_600_000);
    await tick();
    assert.deepEqual(runs, [job.id], "it ran once");
  } finally { loop.stop(); }
  const recorded = diagnosticEvents().filter((entry) => entry.job === job.id).map((entry) => entry.event);
  assert.ok(recorded.includes("scheduled_job_waiting_for_network"));
  assert.ok(recorded.includes("scheduled_job_network_back"));
});

test("stopping during a provider check leaves the due run for the next scheduler", async () => {
  for (const online of [true, false]) {
    const job = dueJob();
    const checking = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const runs = [];
    const loop = scheduler.startScheduler({
      networkReady() { checking.resolve(); return answer.promise; },
      runJob: async (entry) => { runs.push(entry.id); return { outcome: "Finished" }; },
    });
    const tick = loop.tick();
    await checking.promise;
    assert.equal(loop.running, true);
    assert.equal(loop.runInFlight, false, "a provider check alone does not delay an update restart");
    loop.stop({ endRun: true });
    answer.resolve(online);
    await tick;
    assert.equal(await loop.idle(), true);
    assert.deepEqual(runs, []);
    assert.deepEqual(schedule.findJob(job.id), job);
    schedule.removeJob(job.id);
  }
});

test("the network is checked once per round of due runs, not once per run", async () => {
  dueJob("First"); dueJob("Second"); dueJob("Third");
  const { network, runs, loop, tick } = fakeScheduler();
  try {
    await tick(0);
    assert.equal(network.checks, 1);
    network.online = true;
    await tick();
    assert.equal(runs.length, 3);
    // Checked again after each run, since a run can take a long time.
    assert.equal(network.checks, 1 + 3);
  } finally { loop.stop(); }
});

test("Pause scheduling during a network check or an earlier run keeps the remaining slots", async () => {
  const first = dueJob("First");
  const second = dueJob("Second");
  let pauseOnCheck = true;
  const runs = [];
  const pause = () => writeFileSync(CONFIG_PATH, "SCHEDULER_ENABLED=0\n");
  const resume = () => writeFileSync(CONFIG_PATH, "SCHEDULER_ENABLED=1\n");
  const loop = scheduler.startScheduler({
    networkReady: async () => { if (pauseOnCheck) pause(); return true; },
    runJob: async (entry) => { runs.push(entry.id); pause(); return { outcome: "Finished" }; },
  });
  try {
    await loop.tick();
    assert.deepEqual(runs, []);
    assert.deepEqual(schedule.readJobs(), [first, second]);
    resume();
    pauseOnCheck = false;
    await loop.tick();
    assert.deepEqual(runs, [first.id]);
    assert.deepEqual(schedule.findJob(second.id), second);
    resume();
    await loop.tick();
    assert.deepEqual(runs, [first.id, second.id]);
  } finally { loop.stop(); }
});

test("a job edited during the network check runs and reports under its new name", async () => {
  const job = dueJob();
  const seen = [];
  const loop = scheduler.startScheduler({
    networkReady: async () => { schedule.updateJob(job.id, { name: "Updated", prompt: "New instructions." }); return true; },
    runJob: async (entry) => { seen.push(entry.prompt); return { outcome: "Crashed" }; },
    onEvent: (event) => seen.push(event.job.name),
    notify: async (notice) => seen.push(notice.title),
  });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(seen, ["Updated", "New instructions.", "Wingman · Updated", "Updated"]);
});

test("a run waits for the network at most its limit of waking time, then runs and reports itself", async () => {
  const job = dueJob();
  const { runs, loop, tick } = fakeScheduler({ networkWaitMs: 15 * MINUTE });
  try {
    await tick(0);
    for (let elapsed = 0; elapsed < 14 * MINUTE; elapsed += 30_000) await tick();
    assert.deepEqual(runs, []);
    await tick(MINUTE);
    assert.deepEqual(runs, [job.id], "after the wait it runs anyway, offline");
  } finally { loop.stop(); }
  assert.ok(diagnosticEvents().some((entry) => entry.job === job.id && entry.event === "scheduled_job_network_wait_ended"));
});

test("time asleep does not use up the wait: it counts from the wake", async () => {
  const job = dueJob();
  const { runs, loop, tick, advance } = fakeScheduler({ networkWaitMs: 15 * MINUTE });
  try {
    await tick(0);
    await advance(5 * MINUTE);
    // Asleep for 8 hours between two ticks (no powerMonitor in this process).
    await tick(8 * 3_600_000);
    await advance(14 * MINUTE);
    assert.deepEqual(runs, [], "still waiting for the network 14 minutes after the wake");
    // The desktop's powerMonitor resume does the same.
    loop.resumed();
    await advance(14 * MINUTE);
    assert.deepEqual(runs, []);
    await advance(2 * MINUTE);
    assert.deepEqual(runs, [job.id], "it runs, offline, once its wait is used up");
  } finally { loop.stop(); }
});

test("a scheduler without a network check never waits", async () => {
  const job = dueJob();
  const runs = [];
  const loop = scheduler.startScheduler({ intervalMs: 30_000, runJob: async (entry) => { runs.push(entry.id); return { outcome: "Finished", sessionId: null }; } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(runs, [job.id]);
});

test("Run now does not wait for the network: the user is watching, so it starts at once and fails on its own", async () => {
  const job = schedule.addJob({ name: "Check now", schedule: "every 6h", prompt: "Look." });
  const queued = schedule.queueJobRun(job.id);
  assert.ok(schedule.isRunNow(queued));
  const { network, runs, loop, tick } = fakeScheduler();
  try {
    await tick(0);
    assert.deepEqual(runs, [job.id], "it ran while the provider could not be reached");
    assert.equal(network.checks, 0, "the network was not even checked");
  } finally { loop.stop(); }
  const after = schedule.findJob(job.id);
  assert.equal(after.run_now_at, undefined, "the mark ends with the run");
  assert.equal(schedule.isRunNow(after), false, "the next scheduled slot waits as usual");
});

test("a scheduled run that waits says so on the Bots and Schedule pages until it starts, and Run now ends the wait", async () => {
  const { botStatus } = await import("../src/desktop/renderer/bots-view.js");
  const { NETWORK_WAIT_LABEL } = await import("../src/desktop/renderer/schedule-view.js");
  const job = dueJob();
  const { network, runs, loop, tick } = fakeScheduler();
  try {
    await tick(0);
    const waiting = schedule.findJob(job.id);
    assert.equal(schedule.isWaitingForNetwork(waiting), true);
    assert.equal(waiting.next_run_at, job.next_run_at, "the slot is still unused");
    assert.match(schedule.describeJob(waiting), /next: waiting for the network/);
    assert.equal(botStatus({ enabled: true, waitingForNetwork: true, lastStatus: "Finished" }).label, NETWORK_WAIT_LABEL);
    assert.equal(NETWORK_WAIT_LABEL, "Waiting for the network");
    // A mark left for another slot (rescheduled, or kept by an earlier release) means nothing.
    assert.equal(schedule.isWaitingForNetwork({ ...waiting, next_run_at: new Date(Date.now() + MINUTE).toISOString() }), false);

    // The user presses Run now while it waits: it runs at once, still offline.
    schedule.queueJobRun(job.id);
    await tick();
    assert.deepEqual(runs, [job.id]);
    assert.equal(network.checks, 1, "only the waiting slot was checked");
  } finally { loop.stop(); }
  const ran = schedule.findJob(job.id);
  assert.equal(schedule.isWaitingForNetwork(ran), false);
  assert.equal(ran.waiting_for_network, undefined, "the mark ends with the run");
});

test("a check that fails counts as reachable, so the run reports its own error", async () => {
  const job = dueJob();
  const runs = [];
  const loop = scheduler.startScheduler({ intervalMs: 30_000, networkReady: async () => { throw new Error("check broke"); },
    runJob: async (entry) => { runs.push(entry.id); return { outcome: "Finished", sessionId: null }; } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(runs, [job.id]);
});

test("the provider address: the configured endpoint, its proxy, and nothing for a local or unconfigured one", () => {
  const address = (env, saved = {}) => reachable.providerAddress({ env, saved });
  assert.deepEqual(address({ API_URL: "https://models.example.com/v1" }), { host: "models.example.com", port: 443 });
  assert.deepEqual(address({}, { API_URL: "http://gateway.example.net:8080/api" }), { host: "gateway.example.net", port: 8080 });
  assert.equal(address({ API_URL: "http://localhost:11434/v1" }), null, "a model server on this computer needs no network");
  assert.equal(address({ API_URL: "http://127.0.0.1:1234/v1" }), null);
  assert.equal(address({ API_URL: "http://[::1]:1234/v1" }), null);
  assert.equal(address({}), null, "not set up yet: the run says so itself");
  assert.equal(address({ MODEL_RUNTIME: "claude", API_URL: "https://models.example.com/v1" }), null, "a command-line runtime is not checked");
  assert.deepEqual(address({ API_URL: "https://models.example.com/v1", HTTPS_PROXY: "http://proxy.example.org:3128" }), { host: "models.example.com", port: 443 },
    "a proxy Node.js does not use is not checked");
  assert.deepEqual(address({ API_URL: "https://models.example.com/v1", NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://proxy.example.org:3128" }),
    { host: "proxy.example.org", port: 3128 });
});

test("the check opens a TCP connection and sends nothing", async () => {
  let received = 0;
  const server = createServer((socket) => { socket.on("data", (data) => { received += data.length; }); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    assert.equal(await reachable.canConnect({ host: "127.0.0.1", port }), true);
    assert.equal(await reachable.providerReachable({ address: { host: "127.0.0.1", port } }), true);
  } finally { await new Promise((resolve) => server.close(resolve)); }
  assert.equal(await reachable.canConnect({ host: "127.0.0.1", port }, { timeoutMs: 2_000 }), false, "nothing listens there now");
  assert.equal(received, 0);
  assert.equal(await reachable.providerReachable({ address: { host: "no-such-host.invalid", port: 443 } }), false);
});

// --- A silent provider on the live status line (#777) -----------------------------

test("a provider that sends nothing shows on the chat's status line, which goes back once it answers", async () => {
  const states = [];
  const activity = [];
  const ui = createHeadlessUI({ onActivity: (text, level) => activity.push([text, level]) });
  ui.setState = (state) => { states.push(state); };
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async (_messages, _onText, _signal, options) => {
      options.onSilence({ provider: "Fixture gateway", seconds: 30 });
      options.onSilence({ provider: "Fixture gateway", seconds: 60 });
      options.onSilence(null);
      return finishReply({ role: "assistant", content: "Here it is." }, "stop");
    } });
  await agent.start();
  await agent.submit("Hello");
  await agent.quit();
  const from = states.indexOf("No response from Fixture gateway for 30 s");
  assert.ok(from >= 0, `status line: ${states.join(" | ")}`);
  assert.deepEqual(states.slice(from, from + 3), ["No response from Fixture gateway for 30 s", "No response from Fixture gateway for 60 s", "Waiting for response"]);
  assert.deepEqual(activity.filter(([text]) => text.startsWith("No response")), [["No response from Fixture gateway for 30 s", "warning"]], "logged once");
});
