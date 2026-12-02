import { rmSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateComputerOperation, computerOperationEffect, CUA_OPERATIONS, SCREEN_OPERATIONS, CUA_BROWSER_OPERATIONS,
  ACTION_TARGET_OPERATIONS, SESSIONLESS_OPERATIONS } from "./operations.js";
import { uniqueWindowControl, prepareWindowFill } from "./control-lookup.js";
import { pageWindowTable } from "./table-read.js";
import { waitForBrowserCondition } from "./browser-wait.js";
import { describeAction, refusedByCua, refusalCode } from "./cua-results.js";
import { inspectImage, MAX_IMAGE_BYTES } from "../image-format.js";
import { createImageStore } from "../image-store.js";
import { recordDiagnostic } from "../diagnostics.js";
import { notExecuted, outcomeUnknown } from "../tool-results.js";
import { isScreenLocked } from "../screen-lock.js";
import { recordOwnWindowPids, recordedOwnWindowPids } from "./own-windows.js";

const MAX_RESULT_CHARS = 40_000;
let driverPromise;
let queue = Promise.resolve();
let session = `edith_${randomUUID()}`;
// Window handles and what was observed through them, one table per caller
// (each chat's agent): one chat's list_windows replaces only its own handles,
// never those another chat is using. Callers that name no owner share one.
const SHARED_OWNER = Object.freeze({});
let windowTables = new WeakMap();
// Bumped when the session restarts: every table's observations are forgotten.
let profileEpoch = 0;
let quarantined = false;
let closing = false;
let driverReady = false;
// Screenshots Cua returns, kept for one model request (src/image-store.js).
const screenshots = createImageStore({ kind: "cua-screens", file: "screen" });
process.once("exit", () => screenshots.dispose());
// Earlier versions kept them in edith-cua-<mkdtemp's six characters>.
const IMAGE_DIRECTORY_PATTERN = /^edith-cua-[A-Za-z0-9]{6}$/;
const STALE_IMAGE_DIRECTORY_MS = 86_400_000;
let authorizationPrompt;
let excludedPids = new Set([process.pid]);

// Foreground Cua input (foreground delivery, bring_to_front, launch_app)
// takes focus from the user, so only the user turns it on: EDITH_CUA_FOREGROUND=1
// at startup, or at any time with /foreground or the desktop switch. The
// model has no way to change it. Process-wide: there is one desktop.
let foregroundAllowed = process.env.EDITH_CUA_FOREGROUND === "1";
const foregroundListeners = new Set();

export function cuaForegroundAllowed() {
  return foregroundAllowed;
}

export function setCuaForegroundAllowed(allowed) {
  const next = allowed === true;
  if (next === foregroundAllowed) return foregroundAllowed;
  foregroundAllowed = next;
  for (const listener of foregroundListeners) { try { listener(next); } catch { /* a listener never blocks the change */ } }
  return foregroundAllowed;
}

// Returns a function that stops listening.
export function onCuaForegroundChange(listener) {
  foregroundListeners.add(listener);
  return () => foregroundListeners.delete(listener);
}

export function setCuaAuthorizationPrompt(prompt) {
  authorizationPrompt = prompt;
}

// The pids whose windows are this process's own (the desktop app's). They
// are never listed here, and are recorded so that no other Wingman process
// (a scheduled run, the scheduler, the terminal) lists them either.
export function setCuaExcludedPids(pids) {
  excludedPids = new Set([process.pid, ...pids.filter(Number.isSafeInteger)]);
  try { recordOwnWindowPids([...excludedPids]); }
  catch (error) { recordDiagnostic("cua_own_windows", { outcome: "failed", error }); }
}

// Every pid whose windows are Wingman's own: this process's, and those other
// running Wingman processes recorded (./own-windows.js). Throws when the
// records cannot be read, so an operation is refused instead of guessing.
function ownWindowPids() {
  try { return new Set([...excludedPids, ...recordedOwnWindowPids()]); }
  catch (error) {
    throw new Error(`Wingman could not read which windows are its own (${error.code ?? error.message}), so no window is listed or operated.`);
  }
}

// A handle whose window turned out to be Wingman's own (the desktop app
// started, or recorded itself, after the listing) is dropped when it is used.
function dropOwnWindow(table, handle) {
  if (!ownWindowPids().has(table.handles.get(handle).pid)) return false;
  table.handles.delete(handle);
  table.profiles.delete(handle);
  return true;
}

export function installCuaTestDriver(fake) {
  if (process.env.EDITH_TEST_CUA !== "1") throw new Error("Cua test injection is disabled.");
  driverPromise = Promise.resolve(fake);
  driverReady = true;
  queue = Promise.resolve();
  closing = false;
  quarantined = false;
  windowTables = new WeakMap();
  session = `edith_${randomUUID()}`;
}

// The caller's handle table.
function windowTable(owner) {
  const key = owner && typeof owner === "object" ? owner : SHARED_OWNER;
  let table = windowTables.get(key);
  if (!table) {
    table = { handles: new Map(), profiles: new Map(), epoch: profileEpoch };
    windowTables.set(key, table);
  }
  return table;
}

// The table that holds `handle` for this caller: its own, or else the shared
// one, which only callers outside any chat (tests, direct uses) fill. Every
// chat's computer calls name their owner, so no chat's listing reaches another.
function tableHolding(owner, handle) {
  const own = windowTable(owner);
  if (own.handles.has(handle)) return own;
  const shared = windowTable(SHARED_OWNER);
  return shared.handles.has(handle) ? shared : own;
}

// A table's observations; those from before a session restart are dropped.
function tableProfiles(table) {
  if (table.epoch !== profileEpoch) { table.profiles = new Map(); table.epoch = profileEpoch; }
  return table.profiles;
}

// The model cannot approve its own browser-profile access: a request is only put to
// the human prompt when it names the live session and has not expired, and the
// resulting action is Allow only for a strict-true, not-aborted human response.
export async function resolveAuthorization(request, options, currentSession, prompt, actions) {
  const digest = request.requestDigest;
  const valid = request.publicSession === currentSession && Date.now() < Number(request.expiresUnixMs)
    && typeof prompt === "function";
  let approved = false;
  if (valid) {
    try { approved = await prompt(request.humanSummary, options?.signal) === true; }
    catch { /* Denial is the safe result of an unavailable prompt. */ }
  }
  return { action: approved && !options?.signal?.aborted ? actions.Allow : actions.Deny, requestDigest: digest };
}

// Screenshot folders earlier versions left when they crashed before cleanup.
// Only exact mkdtemp names with their prefix, untouched for a day, are removed.
export function pruneStaleImageDirectories(directory = tmpdir(), now = Date.now()) {
  let names;
  try { names = readdirSync(directory).filter((name) => IMAGE_DIRECTORY_PATTERN.test(name)); } catch { return; }
  for (const name of names) {
    const path = join(directory, name);
    try {
      const stats = statSync(path);
      if (stats.isDirectory() && now - stats.mtimeMs > STALE_IMAGE_DIRECTORY_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* Another process may be removing it. */ }
  }
}

// The agent cursor is a session-owned overlay that shows where Wingman acts.
// Per the pinned SDK (0.28.2) it never moves the real mouse pointer: its move
// tool is documented as "Move the agent cursor overlay to (x, y). Does NOT move
// the real mouse cursor", and window-targeted actions move only the overlay.
// On by default; EDITH_AGENT_CURSOR=0 (or false/off/no) turns it off.
export function agentCursorWanted(env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(env.EDITH_AGENT_CURSOR ?? "1").trim());
}

// Applies the setting to a fresh session. Unsupported platforms or drivers
// degrade silently: the result is recorded as a diagnostic only.
export async function applyAgentCursor(cua, sessionName, env = process.env) {
  if (typeof cua?.setAgentCursorEnabled !== "function") {
    recordDiagnostic("cua_agent_cursor", { outcome: "unsupported" });
    return false;
  }
  const enabled = agentCursorWanted(env);
  try {
    const result = await cua.setAgentCursorEnabled({ session: sessionName, enabled }, { signal: AbortSignal.timeout(5_000) });
    if (result?.isError) throw new Error(`agent cursor refused (${result.errorCode ?? "unknown"})`);
    recordDiagnostic("cua_agent_cursor", { outcome: enabled ? "enabled" : "disabled" });
    return enabled;
  } catch (error) {
    recordDiagnostic("cua_agent_cursor", { outcome: "unavailable", error });
    return false;
  }
}

// Driver state without starting the driver, for diagnostics.
export function getCuaState() {
  return { driver: driverReady ? "ready" : driverPromise ? "starting" : "not_started", quarantined, closing };
}

// The driver ends a session that no call has used for about five minutes, and
// it never revives an ended session on its own: every later call using it is
// refused with session_ended until start_session is called again. A generic
// call returns the refusal; a typed call throws it.
// Wingman uses two sessions, and each one idles out separately: the named one
// that almost every call carries, and the transport's implicit one, used by
// the typed list_windows and list_apps calls, which cannot name a session.
const SESSION_ENDED = "session_ended";
const NAMED_SESSION = "named";
const IMPLICIT_SESSION = "implicit";
const SESSION_RESTARTED_NOTE = "The Cua session had ended after inactivity and was restarted before this call ran. " +
  "Element tokens, refs, target_id and tab_id from before the restart may no longer be valid: observe again before " +
  "acting, and call browser_prepare again if a browser call is refused.";
let sessionRestarts = 0; // Named session only: these are the restarts the model is told about.

function refusedForEndedSession(outcome) {
  return (outcome?.isError === true && outcome.errorCode === SESSION_ENDED) || outcome?.inner?.errorCode === SESSION_ENDED;
}

// The named session keeps its label, so authorization requests keep naming the
// live session. Browser bindings observed for the ended session are forgotten,
// not assumed. The implicit session owns nothing Wingman keeps.
async function restartEndedSession(cua, kind) {
  try {
    await cua.startSession(kind === NAMED_SESSION ? { session } : {}, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    recordDiagnostic("cua_session_restart", { outcome: "failed", kind, error });
    return false;
  }
  recordDiagnostic("cua_session_restart", { outcome: "restarted", kind });
  if (kind !== NAMED_SESSION) return true;
  sessionRestarts += 1;
  profileEpoch += 1;
  await applyAgentCursor(cua, session);
  return true;
}

// Runs one driver call that uses the given session. The refusal is decided
// before the operation runs, so dispatching once more after a restart cannot
// repeat an action. When the restart fails the original refusal is reported.
async function withLiveSession(cua, kind, call) {
  let refusal;
  try {
    const response = await call();
    if (!refusedForEndedSession(response)) return response;
    refusal = { response };
  } catch (error) {
    if (!refusedForEndedSession(error)) throw error;
    refusal = { error };
  }
  if (await restartEndedSession(cua, kind)) return call();
  if (refusal.error) throw refusal.error;
  return refusal.response;
}

async function driver() {
  if (!driverPromise) {
    pruneStaleImageDirectories();
    screenshots.prune();
    process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED = "false";
    process.env.CUA_DRIVER_RS_UPDATE_CHECK = "false";
    driverPromise = import("@trycua/cua-driver").then(async ({ CuaDriver, SessionPermissionMode, DriverAuthorizationAction }) => {
      const cua = CuaDriver.createConfiguredWithAuthorizationHost({
        claudeCodeCompatibility: false,
        authorization: { allowedModes: [SessionPermissionMode.Standard],
          compatibilityMode: SessionPermissionMode.Standard, unrestrictedAcknowledged: false,
          maxSessionTtlSeconds: 3600n, maxIdleTtlSeconds: 600n },
      }, { authorize: (request, options) => resolveAuthorization(request, options, session, authorizationPrompt, DriverAuthorizationAction) });
      try { await cua.startSession({ session }, { signal: AbortSignal.timeout(10_000) }); }
      catch (error) { await cua.shutdown().catch(() => {}); cua.uniffiDestroy(); throw error; }
      await applyAgentCursor(cua, session);
      return cua;
    });
    const pending = driverPromise;
    pending.then(() => { if (driverPromise === pending) driverReady = true; },
      () => { if (driverPromise === pending) driverPromise = undefined; });
  }
  return driverPromise;
}

function boundResult(data) {
  const output = JSON.stringify(data, (_key, value) => typeof value === "bigint" ? value.toString() : value);
  if (output.length > MAX_RESULT_CHARS) {
    const summary = {};
    for (const key of ["target_id", "tab_id", "snapshot_id", "continuation", "total_element_count", "returned_element_count", "status", "error_code"]) {
      if (["string", "number", "boolean"].includes(typeof data?.[key])) summary[key] = data[key];
    }
    return { data: summary, complete: false,
      result_notice: "Cua result exceeded 40,000 characters. Content was omitted; use a narrower query, lower max_elements, or the continuation handle. Omitted fields do not imply absence." };
  }
  return { data: JSON.parse(output), complete: true };
}

// Long clipboard text is cut before the size bound, which would otherwise
// drop all of it and leave a read that looks like "no text".
// Below the 60,000-character tool result budget, including JSON escaping.
export const MAX_CLIPBOARD_TEXT_CHARS = 25_000;
function clipClipboardText(data) {
  const holder = typeof data?.text === "string" ? data : typeof data?.content?.text === "string" ? data.content : null;
  if (!holder || holder.text.length <= MAX_CLIPBOARD_TEXT_CHARS) return data;
  const clipped = { ...holder, text: holder.text.slice(0, MAX_CLIPBOARD_TEXT_CHARS), truncated: true, total_chars: holder.text.length };
  return holder === data ? clipped : { ...data, content: clipped };
}

function saveImage(images) {
  const item = images?.find(entry => ["image/png", "image/jpeg"].includes(entry.mimeType));
  if (!item?.dataBase64 || item.dataBase64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 16) return undefined;
  const bytes = Buffer.from(item.dataBase64, "base64");
  const image = inspectImage(bytes);
  if (bytes.length > MAX_IMAGE_BYTES || !image || image.mime !== item.mimeType) return undefined;
  const path = screenshots.save(bytes, image.mime === "image/png" ? "png" : "jpg");
  return { path, mime_type: item.mimeType };
}

function targetFor(table, handle) {
  const target = table.handles.get(handle);
  if (!target) throw new Error("Unknown or expired window handle. Call list_windows again.");
  return target;
}

const unknownSupport = () => ({ browser_binding: "unknown", accessibility: "unknown", screenshots: "unknown",
  background_input: "unknown", verification: "unknown" });
function diagnosticForError(code, operation) {
  if (["authorization_required", "authorization_denied", "auth_required"].includes(code)) return "authentication_prompt";
  if (computerOperationEffect(operation) === "mutating") return "uncertain_action_effect";
  if (["stale_ref", "stale_reference", "expired_ref", "stale_element"].includes(code)) return "stale_reference";
  if (["wrong_target", "target_mismatch"].includes(code)) return "wrong_target";
  return "incomplete_observation";
}
function observeCapability(table, operation, args, result) {
  if (!result.ok || !args.window || !table.handles.has(args.window) || !result.complete) return;
  const profiles = tableProfiles(table);
  const profile = profiles.get(args.window) ?? { support: unknownSupport() };
  const data = result.data;
  if (operation === "browser_prepare" && typeof data?.target_id === "string" && data.target_id) {
    profile.target_id = data.target_id;
    profile.tab_id = undefined;
    profile.support.browser_binding = "observed";
  }
  if (operation === "get_browser_state" && typeof data?.target_id === "string" && data.target_id === profile.target_id
      && typeof data.tab_id === "string" && data.tab_id && (!args.tab_id || args.tab_id === data.tab_id)) {
    profile.tab_id = data.tab_id;
  }
  if (operation === "get_window_state" && data && typeof data === "object"
      && (data.accessibility_tree !== undefined || data.accessibilityTree !== undefined)) profile.support.accessibility = "observed";
  if (result.image) profile.support.screenshots = "observed";
  if (result.delivery === "background") profile.support.background_input = "observed";
  if (operation === "verify_state" && result.verified === true) profile.support.verification = "observed";
  profiles.set(args.window, profile);
}

// Wingman operations served by a differently named Cua tool. `fixed` fields are
// host-owned and set after the model's arguments, so they cannot be overridden.
const DRIVER_TOOLS = {
  browser_scroll: { name: "browser_pointer", fixed: { action: "scroll" } },
  browser_upload: { name: "browser_set_input_files" },
};
const driverToolName = (operation) => DRIVER_TOOLS[operation]?.name ?? operation;

// The SDK's generic JSON adapter requires uint64 window IDs as JSON numbers.
// Insert only host-owned bigint IDs after JSON encoding, never model text.
function wireArguments(table, operation, args) {
  const wire = { ...args, session };
  if (SESSIONLESS_OPERATIONS.has(operation)) delete wire.session;
  if (args.window) {
    const { pid, windowId } = targetFor(table, args.window);
    delete wire.window;
    if (ACTION_TARGET_OPERATIONS.has(operation)) {
      // The SDK rejects mixing an action target with legacy top-level IDs.
      wire.target = { kind: "window", pid, window_id: "__EDITH_WINDOW_ID__" };
      wire.delivery_mode ??= "background";
    } else {
      wire.pid = pid;
      wire.window_id = "__EDITH_WINDOW_ID__";
    }
  }
  if (operation === "browser_prepare") {
    wire.strategy = { kind: "existing_profile" };
    wire.allow_launch = false;
  }
  if (operation === "clipboard_read") wire.include_text = true;
  Object.assign(wire, DRIVER_TOOLS[operation]?.fixed);
  const encoded = JSON.stringify(wire);
  if (!args.window) return encoded;
  return encoded.replaceAll('"__EDITH_WINDOW_ID__"', targetFor(table, args.window).windowId.toString());
}

function responseData(response) {
  const content = response.structuredJson || response.text || response.rawJson || "{}";
  if (typeof content !== "string") return content;
  try { return JSON.parse(content); } catch { return content; } // Some SDK results are plain text.
}

function cuaErrorMessage(bounded) {
  if (!bounded.complete) return "Cua returned an error with oversized details. Inspect current state before retrying.";
  return typeof bounded.data === "string" ? bounded.data : JSON.stringify(bounded.data);
}

// An error from a state-changing operation may still have taken effect.
function cuaErrorResult(operation, code, bounded, image) {
  const result = { error: cuaErrorMessage(bounded), code, source: "cua", operation,
    diagnostic: diagnosticForError(code, operation) };
  if (computerOperationEffect(operation) === "mutating") result.outcome_unknown = true;
  if (image) result.image = image;
  return result;
}

// One read-only browser_wait_for sample. A Cua refusal arrives either as an
// error response or as a status other than "ok"; both end the wait.
async function sampleBrowserState(cua, request, options) {
  const response = await withLiveSession(cua, NAMED_SESSION, () => cua.callTool("get_browser_state", JSON.stringify({ ...request, session }), options));
  const data = responseData(response);
  const bounded = boundResult(data);
  if (response.isError) return { failure: cuaErrorResult("browser_wait_for", response.errorCode, bounded) };
  if (!data || typeof data !== "object" || (data.status !== undefined && data.status !== "ok")) {
    const code = data?.refusal?.code;
    return { failure: { error: cuaErrorMessage(bounded), code, source: "cua", operation: "browser_wait_for",
      diagnostic: diagnosticForError(code, "browser_wait_for") } };
  }
  return { data };
}

function cuaSuccessResult(operation, args, response, bounded, image) {
  const result = { ok: true, source: "cua", operation, ...bounded };
  if (args.window) result.target = args.window;
  if (image) result.image = image;
  if (response.verification) {
    const { status, stable } = response.verification;
    result.verified = status === 0 && stable === true;
  }
  return result;
}

// While the session is locked Windows shows the secure desktop: window
// screenshots come back blank and synthesized input does not reach apps.
// Operations on the screen (src/computer/operations.js) are refused before
// dispatch. Browser operations go through the browser's DevTools connection
// and stay allowed; host operations do not depend on what is on screen.
const LOCKED_IMAGE_NOTE = "The user's screen is locked: this screenshot may be blank or stale. Rely on the page refs and text.";
let lockedRefusals = 0;

// Refusals are counted per lock so a model that keeps trying hears it plainly.
function screenLockedResult(operation) {
  lockedRefusals += 1;
  recordDiagnostic("cua_screen_locked", { tool: "computer", action: operation, count: lockedRefusals });
  const repeat = lockedRefusals > 1
    ? ` ${lockedRefusals} desktop actions have been refused while locked; stop trying desktop actions in this request.` : "";
  return notExecuted("The user's screen is locked, so desktop windows cannot be seen or controlled. Nothing was done. " +
    "Do not retry desktop actions while locked. Continue with shell, file, web and browser operations, finish everything " +
    "else, and tell the user which steps need the unlocked desktop (they can unlock and send a message to continue)." + repeat,
  { source: "cua", operation, screen_locked: true, diagnostic: "screen_locked" });
}

async function execute(operation, args, signal, owner) {
  const table = typeof args.window === "string" ? tableHolding(owner, args.window) : windowTable(owner);
  if (signal?.aborted) return notExecuted("Cua operation cancelled before dispatch.");
  if (closing || quarantined) return notExecuted("Cua is unavailable after shutdown or an interrupted native action. Restart Wingman before another computer action.");
  if (SCREEN_OPERATIONS.has(operation)) {
    if (await isScreenLocked()) return screenLockedResult(operation);
    lockedRefusals = 0;
  }
  if (operation === "wait") {
    return new Promise(resolve => {
      const onAbort = () => { clearTimeout(timer); resolve(notExecuted("Wait cancelled.")); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve({ ok: true, operation, waited_ms: args.ms }); }, args.ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  let dispatched = false;
  if (operation === "capability_profile") {
    if (!table.handles.has(args.window)) return notExecuted("Unknown or expired window handle. Call list_windows again.", { diagnostic: "stale_reference" });
    const profile = tableProfiles(table).get(args.window) ?? { support: unknownSupport() };
    if ((args.target_id && args.target_id !== profile.target_id) || (args.tab_id && args.tab_id !== profile.tab_id)) {
      return notExecuted("Requested target has not been observed for this exact window.", { diagnostic: "wrong_target" });
    }
    return { ok: true, source: "cua", operation, data: structuredClone(profile), complete: true,
      note: "Only observed support is recorded; unknown is not unsupported. This does not verify application state." };
  }
  // Every operation on a window: an expired handle is a stale reference,
  // not an unavailable transport.
  if (typeof args.window === "string" && !table.handles.has(args.window)) {
    return notExecuted("Unknown or expired window handle. Call list_windows again.", { diagnostic: "stale_reference" });
  }
  let actionSignal;
  try {
    if (typeof args.window === "string" && dropOwnWindow(table, args.window)) {
      return notExecuted("Unknown or expired window handle. Call list_windows again.", { diagnostic: "stale_reference" });
    }
    const cua = await driver();
    const deadline = AbortSignal.timeout(120_000);
    actionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const options = { signal: actionSignal };
    if (actionSignal.aborted) return notExecuted("Cua operation cancelled before dispatch.");
    if (operation === "status") {
      return { ok: true, source: "cua", operation, available: cua.isAvailable(),
        platform: process.platform, session, backend: "cua", operations_admitted: CUA_OPERATIONS,
        note: "Availability does not prove every operation works on this desktop. Inspect each action result." };
    }
    if (operation === "list_windows") {
      dispatched = true;
      const response = await withLiveSession(cua, IMPLICIT_SESSION, () => cua.listWindows({ ...(args.pid === undefined ? {} : { pid: args.pid }),
        ...(args.on_screen_only === undefined ? {} : { onScreenOnly: args.on_screen_only }) }, options));
      // Read after the listing, so a Wingman window that opened meanwhile is known.
      const own = ownWindowPids();
      const next = new Map();
      const windows = response.windows.filter(window => !own.has(window.pid) && Number.isSafeInteger(window.pid) && window.pid > 0
        && typeof window.windowId === "bigint" && window.windowId >= 0n).map(window => {
        const handle = `w_${randomUUID().replaceAll("-", "")}`;
        next.set(handle, { pid: window.pid, windowId: window.windowId });
        return { handle, pid: window.pid, app_name: window.appName, title: window.title,
          bounds: window.bounds, is_on_screen: window.isOnScreen, minimized: window.minimized };
      });
      table.handles = next;
      table.profiles = new Map();
      table.epoch = profileEpoch;
      const bounded = boundResult({ windows });
      return { ok: true, source: "cua", operation, ...bounded };
    }
    if (operation === "list_apps") {
      dispatched = true;
      const bounded = boundResult(await withLiveSession(cua, IMPLICIT_SESSION, () => cua.listApps({}, options)));
      return { ok: true, source: "cua", operation, ...bounded };
    }
    if (["find_window_control", "prepare_window_fill", "read_window_table"].includes(operation)) {
      const target = targetFor(table, args.window);
      dispatched = true;
      const state = await withLiveSession(cua, NAMED_SESSION, () => cua.getWindowState({ pid: target.pid, windowId: target.windowId, session,
        includeAccessibilityTree: true, includeScreenshot: false, maxElements: operation === "read_window_table" ? 500 : args.max_elements ?? 500 }, options));
      if (actionSignal.aborted) return { error: "Window read cancelled.", diagnostic: "incomplete_observation", complete: false };
      const found = operation === "read_window_table"
        ? pageWindowTable(state, { ...target, handle: args.window }, args)
        : operation === "prepare_window_fill" ? prepareWindowFill(state, { ...target, handle: args.window }, args)
          : uniqueWindowControl(state, { ...target, handle: args.window }, args);
      if (found.ok) {
        const profiles = tableProfiles(table);
        const profile = profiles.get(args.window) ?? { support: unknownSupport() };
        profile.support.accessibility = "observed";
        profiles.set(args.window, profile);
      }
      return { source: "cua", operation, target: args.window, ...found };
    }
    if (operation === "browser_wait_for") {
      dispatched = true;
      return await waitForBrowserCondition({ args, signal: actionSignal, sample: (request) => sampleBrowserState(cua, request, options) });
    }
    const wireArgs = wireArguments(table, operation, args);
    dispatched = true;
    const response = await withLiveSession(cua, NAMED_SESSION, () => cua.callTool(driverToolName(operation), wireArgs, options));
    if (actionSignal.aborted && computerOperationEffect(operation) === "mutating") {
      quarantined = true;
      return outcomeUnknown("Cua action was interrupted; its outcome is unknown. Restart Wingman before another computer action.");
    }
    const image = saveImage(response.images);
    const data = responseData(response);
    // A refusal counts as a failure whether or not the driver set isError.
    const failed = response.isError || refusedByCua(response, data);
    const bounded = boundResult(operation === "clipboard_read" && !failed ? clipClipboardText(data) : data);
    const result = failed
      ? cuaErrorResult(operation, refusalCode(response, data), bounded, image)
      : cuaSuccessResult(operation, args, response, bounded, image);
    Object.assign(result, describeAction(response.action));
    if (result.ok && operation === "get_browser_state" && (bounded.data?.continuation || !bounded.data?.target_id || !bounded.data?.tab_id)) {
      result.diagnostic = "incomplete_observation";
    }
    observeCapability(table, operation, args, result);
    if (result.image && CUA_BROWSER_OPERATIONS.has(operation) && await isScreenLocked()) result.screen_locked_note = LOCKED_IMAGE_NOTE;
    return result;
  } catch (error) {
    // Only an interrupted state change is uncertain; an interrupted read is
    // simply incomplete. The user's cancel and the internal deadline count alike.
    if (dispatched && actionSignal?.aborted && computerOperationEffect(operation) === "mutating") quarantined = true;
    // A typed SDK call throws DriverError.Tool, whose reason is in `inner`.
    const code = error.inner?.errorCode ?? error.code;
    const mutating = computerOperationEffect(operation) === "mutating";
    return (dispatched && mutating ? outcomeUnknown : notExecuted)(error.inner?.message ?? error.message, { source: "cua", operation,
      diagnostic: !dispatched || code === "transport_unavailable" ? "transport_unavailable"
        : mutating ? "uncertain_action_effect" : diagnosticForError(code, operation) });
  }
}

// owner: the agent the call is for (each chat's handles are its own).
export async function runCuaOperation(operation, args = {}, signal, owner) {
  try { validateComputerOperation(operation, args); }
  catch (error) { return notExecuted(error.message); }
  args = structuredClone(args);
  if ((args.delivery_mode === "foreground" || ["bring_to_front", "launch_app"].includes(operation)) && !foregroundAllowed) {
    return notExecuted("Not executed: foreground control is off. This takes focus from the user, so only they can turn it on: ask them to switch on Foreground under the message box (or type /foreground on), then try again.", { foreground_off: true });
  }
  return enqueue(() => executeNotingRestart(operation, args, signal, owner));
}

// The queue runs one operation at a time, so a restart counted during this
// call belongs to it. The model is told, because what it observed earlier may
// have ended with the old session.
async function executeNotingRestart(operation, args, signal, owner) {
  const restartsBefore = sessionRestarts;
  const result = await execute(operation, args, signal, owner);
  if (sessionRestarts === restartsBefore) return result;
  return { ...result, session_restarted: true, session_note: SESSION_RESTARTED_NOTE };
}

// Every driver use, including session resets and shutdown, runs in this one
// queue: no operation sees a half-reset session, and a reset never destroys
// a driver another operation is still using.
function enqueue(task) {
  const result = queue.then(task);
  queue = result.then(() => undefined, () => undefined);
  return result;
}

async function discardDriver(cua) {
  driverPromise = undefined;
  driverReady = false;
  try { await cua.shutdown(); } catch { /* Already unusable. */ } finally { cua.uniffiDestroy(); }
}

// A quarantined driver is shut down and destroyed rather than given a new
// session: the interrupted native call belonged to it. The next computer
// call then starts a fresh driver, so the quarantine can end with the reset.
// The interrupted action's outcome stays recorded as unknown in its
// conversation; the reset only starts a new or resumed one.
async function resetSessionNow() {
  const oldSession = session;
  session = `edith_${randomUUID()}`;
  windowTables = new WeakMap();
  if (driverPromise) {
    const cua = await driverPromise.catch(() => null);
    if (cua) {
      await cua.endSession({ session: oldSession }, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
      if (quarantined && !closing) await discardDriver(cua);
      else if (!closing) {
        // A failed restart must not break /new or resume: drop this driver so
        // the next computer call starts a fresh one (and reports any error).
        try {
          await cua.startSession({ session }, { signal: AbortSignal.timeout(10_000) });
          await applyAgentCursor(cua, session);
        } catch { await discardDriver(cua); }
      }
    }
  }
  if (!driverPromise && !closing) quarantined = false;
  screenshots.dispose();
}

export function resetCuaSession() {
  return enqueue(resetSessionNow);
}

export function shutdownCua() {
  closing = true;
  return enqueue(async () => {
    await resetSessionNow();
    if (!driverPromise) return;
    const cua = await driverPromise.catch(() => null);
    driverPromise = undefined;
    driverReady = false;
    if (cua) { try { await cua.shutdown(); } finally { cua.uniffiDestroy(); } }
  });
}
