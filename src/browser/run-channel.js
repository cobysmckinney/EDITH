// Wingman's browser for scheduled and bot runs. A run is a process of its own
// (`node src/main.js run-job <id>`, src/scheduler.js); the browser lives in
// the desktop app (src/desktop/browser-view.js). When the desktop app started
// the run, the run's browser tool reaches that browser over the IPC channel
// the two processes already share, and nothing else:
//
// - The channel is the run's inherited IPC pipe: created connected when the
//   process starts, with no name to connect to and nothing listening, so no
//   other process can join it. The desktop serves only the runs it started.
// - The desktop decides who is asking: each run's tabs are owned by the run
//   id the desktop gave it, never by anything in a message. A run sees and
//   acts only on tabs it opened, and they close when its process ends.
// - Every call is validated before it is sent and again before the browser
//   sees it (src/browser/operations.js). Calls arrive after the run's own
//   approval policy allowed them; the desktop treats them as unattended.
// - A run started by the terminal or the scheduler daemon has no desktop to
//   ask: its browser tool says so with not_executed.
//
// Only operations, their checked arguments and their results cross the
// channel: never cookies or site data. Diagnostics name operations only.
import { readEnv } from "../env-names.js";
import { randomUUID } from "node:crypto";
import { validateBrowserCall } from "./operations.js";
import { isRecord } from "../is-record.js";
import { recordDiagnostic } from "../diagnostics.js";
import { notExecuted, outcomeUnknown } from "../tool-results.js";

// Set by the desktop app on the runs it serves (spawnJobProcess strips it
// from every other run's environment), as EDITH_BROWSER_CHANNEL too: the run
// may be another release (src/env-names.js). The message types below stay as
// they are for the same reason.
export const BROWSER_CHANNEL_ENV = "WINGMAN_BROWSER_CHANNEL";
const CALL = "edith-browser-call";
const CANCEL = "edith-browser-cancel";
const RESULT = "edith-browser-result";
// Calls one run may have waiting at once.
export const MAX_PENDING_CALLS = 4;
// The longest a run waits for the desktop's answer. The browser's own limits
// are shorter (a page load, wait_for's 15 seconds); past this the desktop is
// taken to be stuck.
export const CALL_LIMIT_MS = 3 * 60 * 1000;

export const NO_DESKTOP = "Wingman's browser is in the desktop app, and this run was not started by it (the desktop app was not running " +
  "when the run began). Nothing was done. Report that this step needs the desktop app open, or use web_fetch for public pages.";
const DESKTOP_GONE = "The desktop app closed while this run was using its browser";

const validId = (id) => Number.isSafeInteger(id) && id > 0;

// --- The run's side ---------------------------------------------------------

// The browser host of a run (setBrowserHost, src/browser/host.js). channel:
// the run's process (send, on/off "message" and "disconnect", connected).
export function createRunBrowserHost({ channel = process, env = process.env, limitMs = CALL_LIMIT_MS } = {}) {
  const offered = readEnv(env, "BROWSER_CHANNEL") === "1";
  const pending = new Map();
  let nextId = 1;

  // The call's entry, no longer waiting; nothing listens once none waits.
  function take(id) {
    const entry = pending.get(id);
    if (!entry) return null;
    pending.delete(id);
    entry.finish();
    if (!pending.size) { channel.off("message", onMessage); channel.off("disconnect", onDisconnect); }
    return entry;
  }
  function settle(id, value) { take(id)?.resolve(value); }
  function onMessage(message) {
    if (!isRecord(message) || message.type !== RESULT || !validId(message.id) || !isRecord(message.result)) return;
    settle(message.id, message.result);
  }
  // Whether a call that was sent ran is not known once the desktop is gone.
  function onDisconnect() {
    for (const id of [...pending.keys()]) settle(id, outcomeUnknown(`${DESKTOP_GONE}; whether this operation ran is unknown. Check before repeating it.`));
  }

  function run(operation, args, { signal } = {}) {
    if (!offered || !channel.connected) return Promise.resolve(notExecuted(NO_DESKTOP));
    let call;
    try { call = validateBrowserCall({ ...args, operation }); }
    catch (error) { return Promise.resolve(notExecuted(error.message)); }
    if (pending.size >= MAX_PENDING_CALLS) return Promise.resolve(notExecuted("Too many browser operations at once; wait for one to finish."));
    signal?.throwIfAborted();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(id, outcomeUnknown("The desktop app did not answer in time; whether this operation ran is unknown. Check before repeating it.")), limitMs);
      timer.unref?.();
      const onAbort = () => {
        if (!take(id)) return;
        try { if (channel.connected) channel.send({ type: CANCEL, id }); } catch { /* the desktop is gone */ }
        reject(signal.reason);
      };
      const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      if (!pending.size) { channel.on("message", onMessage); channel.on("disconnect", onDisconnect); }
      pending.set(id, { resolve, finish });
      signal?.addEventListener("abort", onAbort, { once: true });
      try { channel.send({ type: CALL, id, operation: call.operation, args: call.args }); }
      catch { settle(id, notExecuted(`${DESKTOP_GONE}. Nothing was done.`)); }
    });
  }

  return { run };
}

// --- The desktop's side -----------------------------------------------------

// Serves one run's browser calls. child: the run's process (ChildProcess).
// browser(): the desktop's browser host now (src/browser/host.js), or null
// while there is none:
// { run(operation, args, { signal, run, unattended }), endRun(runId) }.
// runId: the owner of the run's tabs. Returns a function that stops serving.
export function serveRunBrowser(child, { browser, runId, computer = null }) {
  const calls = new Map();
  let ended = false;

  const reply = (id, result) => {
    try { if (!ended && child.connected) child.send({ type: RESULT, id, result }); } catch { /* the run is gone */ }
  };
  const refuse = (kind) => recordDiagnostic("browser_run_call_refused", { kind });

  async function onCall(message) {
    const { id, operation, args } = message;
    if (calls.has(id)) { refuse("duplicate"); return; }
    if (calls.size >= MAX_PENDING_CALLS) { reply(id, notExecuted("Too many browser operations at once; wait for one to finish.")); return; }
    let call;
    try {
      if (!isRecord(args) || Array.isArray(args)) throw new Error("Browser arguments must be a JSON object.");
      call = validateBrowserCall({ ...args, operation });
    } catch (error) { refuse("invalid"); reply(id, notExecuted(error.message)); return; }
    const controller = new AbortController();
    calls.set(id, controller);
    let result;
    try { result = await browser().run(call.operation, call.args, { signal: controller.signal, run: runId, unattended: true, ...(computer ? { computer } : {}) }); }
    catch (error) { result = controller.signal.aborted ? null : { error: error.message }; }
    finally { calls.delete(id); }
    if (result) reply(id, result);
  }

  function onMessage(message) {
    if (!isRecord(message) || !validId(message.id)) return;
    if (message.type === CANCEL) { calls.get(message.id)?.abort(); return; }
    if (message.type !== CALL) return;
    if (!browser()) { reply(message.id, notExecuted("Wingman's browser is closed. Nothing was done.")); return; }
    onCall(message).catch(() => reply(message.id, { error: "The browser could not run this operation." }));
  }

  // The run ended (finished, timed out or was stopped): what it still waits
  // for is cancelled and the tabs it opened close.
  function end() {
    if (ended) return;
    ended = true;
    child.off?.("message", onMessage);
    for (const controller of calls.values()) controller.abort();
    calls.clear();
    try { browser()?.endRun(runId); } catch { /* the browser closed first */ }
  }

  child.on("message", onMessage);
  child.once("exit", end);
  return end;
}

// The scheduler's serve option (spawnJobProcess) for the desktop app: each
// run gets an owner id of its own for the tabs it opens.
export function browserRunServer(browser, computer = null) {
  return (child) => serveRunBrowser(child, { browser, computer, runId: `run-${randomUUID()}` });
}
