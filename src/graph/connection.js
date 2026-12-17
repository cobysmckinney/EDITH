// The Microsoft 365 connection of this Wingman process: the sign-in session
// plus what surrounds it for every caller (the graph tools, Settings and the
// keep-alive): diagnostics, the one notification when a sign-in expires, and
// the periodic refresh.
//
// The refresh renews the access token every few hours while Wingman runs. That
// keeps the saved sign-in in use (an unused one lapses) and finds out early
// that Microsoft wants the user again, so they hear about it from a
// notification instead of from a bot that failed overnight. It cannot extend
// a sign-in an organization's policy has ended.
import { readSavedConfig } from "../config.js";
import { readSetting } from "../settings-registry.js";
import { recordDiagnostic } from "../diagnostics.js";
import { notifyExecute } from "../notify.js";
import { DEFAULT_CLOUD, cloudNamed } from "./clouds.js";
import { createTokenStore } from "./token-store.js";
import { createGraphSession } from "./session.js";
import { openInBrowser } from "./open-browser.js";

const REFRESH_INTERVAL_MS = 4 * 60 * 60_000;
// The first check waits until startup is out of the way.
const FIRST_REFRESH_DELAY_MS = 60_000;
const EXPIRED_NOTICE = "Your Microsoft 365 sign-in has expired. Open Wingman Settings, Accounts, to sign in again.";

// An optional setting: the environment first, then ~/.edith/config
// (src/settings-registry.js).
function setting(key) {
  let config = {};
  try { config = readSavedConfig(); } catch { /* the environment only */ }
  return readSetting(key, config) ?? undefined;
}

// The cloud a new sign-in starts with: GRAPH_CLOUD when it names one.
export function configuredCloud() {
  try { return cloudNamed(setting("GRAPH_CLOUD") ?? DEFAULT_CLOUD).name; } catch { return DEFAULT_CLOUD; }
}

function defaultSession() {
  return createGraphSession({
    store: createTokenStore(), openBrowser: openInBrowser, clientId: () => setting("GRAPH_CLIENT_ID"),
    defaults: () => ({ cloud: setting("GRAPH_CLOUD"), tenant: setting("GRAPH_TENANT") }),
  });
}

export function createGraphConnection({
  session = defaultSession(), notify = notifyExecute, intervalMs = REFRESH_INTERVAL_MS, firstDelayMs = FIRST_REFRESH_DELAY_MS, now = Date.now,
} = {}) {
  let expiryNotified = false;
  let lastCheck = null;   // { at, state, message } of the latest refresh
  let checking = null;
  let timers = null;

  function resetChecks() {
    checking = null;
    lastCheck = null;
    expiryNotified = false;
  }

  // One notification per expiry, whoever notices it first.
  function noteExpired() {
    if (expiryNotified) return;
    expiryNotified = true;
    Promise.resolve().then(() => notify({ title: "Wingman", message: EXPIRED_NOTICE })).catch(() => {});
  }

  // `source` says who asked: "tool" (a chat) or "settings".
  async function signIn(options = {}, source = "tool") {
    const method = options.method ?? "browser";
    try {
      const outcome = await session.signIn(options);
      resetChecks();
      recordDiagnostic("graph_auth", { action: "sign_in", kind: method, source, outcome: "ok" });
      return outcome;
    } catch (error) {
      if (!options.signal?.aborted) recordDiagnostic("graph_auth", { action: "sign_in", kind: method, source, outcome: "failed" });
      throw error;
    }
  }

  async function signOut(source = "tool") {
    const outcome = await session.signOut();
    resetChecks();
    recordDiagnostic("graph_auth", { action: "sign_out", source, outcome: outcome.signedOut ? "ok" : "none" });
    return outcome;
  }

  // Renews the sign-in now. Concurrent callers share one attempt.
  function refresh(source = "timer") {
    if (checking) return checking;
    const attempt = (async () => {
      const outcome = await session.refresh();
      // A sign-in or sign-out ended this check's relevance. Its caller
      // still gets the answer, but only the current check updates Settings.
      if (checking !== attempt) return outcome;
      lastCheck = { at: now(), state: outcome.state, message: outcome.message ?? "" };
      if (outcome.state === "expired") noteExpired();
      if (outcome.state === "ok") expiryNotified = false;
      // Nothing to say every few hours about a connection nobody set up.
      if (outcome.state !== "signed_out") recordDiagnostic("graph_auth", { action: "refresh", source, outcome: outcome.state });
      return outcome;
    })().finally(() => { if (checking === attempt) checking = null; });
    checking = attempt;
    return checking;
  }

  // Starts the periodic refresh; returns a function that stops it. The
  // timers never keep the process alive.
  function start() {
    if (timers) return stop;
    const run = () => { refresh().catch(() => {}); };
    timers = [setTimeout(run, firstDelayMs), setInterval(run, intervalMs)];
    for (const timer of timers) timer.unref?.();
    return stop;
  }

  function stop() {
    if (!timers) return;
    clearTimeout(timers[0]);
    clearInterval(timers[1]);
    timers = null;
  }

  return {
    session, signIn, signOut, refresh, noteExpired, start, stop,
    get lastCheck() { return lastCheck; },
    get refreshing() { return Boolean(checking); },
    get intervalMs() { return intervalMs; },
  };
}

let shared = null;

// The connection every part of this process uses.
export function sharedGraphConnection() {
  shared ??= createGraphConnection();
  return shared;
}
