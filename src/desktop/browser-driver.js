// Carries out the browser tool's page operations on one tab of Orion's
// embedded browser, through the tab's own DevTools protocol connection
// (webContents.debugger): no extra dependency and no port to open.
//
// Input is dispatched to the page itself, so it never takes keyboard focus
// from the chat and works while the tab is not on screen. Page scripts run in
// an isolated world (src/browser/page-agent.js); the page cannot see them.
// A frame of another origin inside the page gets a world of its own, through
// the connection that reaches it: its controls are in the outline with refs
// like any other, and a click on one lands where it is on screen.
//
// Takes the tab's webContents and nothing else from Electron, so it can be
// exercised with a stand-in.
import { randomBytes } from "node:crypto";
import { abortableSleep as sleep, waitOrAbort } from "../abortable-sleep.js";
import { pageAgentCall, PAGE_AGENT_INSTALL, PAGE_AGENT_MISSING } from "../browser/page-agent.js";
import { pageDialogScript, frameWindowScript, parseDialogRequest, dialogResponse, DIALOG_URL_PATTERN, PRINT_REQUEST, COLOR_REQUEST } from "../browser/page-dialogs.js";
import { parseKey } from "../browser/operations.js";
import { fillQuestion, fillRefusal, fillStopMessage } from "../browser/fill-form.js";
import { tableResult } from "../browser/page-table.js";
import { pageOutline, withFrameLines, createRefSpans } from "../browser/outline.js";
import { notExecuted, outcomeUnknown } from "../tool-results.js";

// The initial blank page is an implementation detail of a new tab.
export function canGoBack(history) {
  if (!history.canGoBack()) return false;
  try { return history.getActiveIndex() !== 1 || history.getEntryAtIndex(0)?.url !== "about:blank"; }
  catch { return false; }
}

const COMMAND_TIMEOUT_MS = 10_000;
// The whole setup of a tab's connection (connect).
const CONNECT_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 20_000;
const SETTLE_MS = 150;
const SETTLE_LOAD_MS = 8_000;
// After an action, the page counts as settled once it has not changed for
// QUIET_MS (a list filling in, a menu opening), waiting at most QUIET_LIMIT_MS.
const QUIET_MS = 300;
const QUIET_LIMIT_MS = 2_000;
// How long the page gets to react to the pointer arriving before a click.
const AIM_MS = 50;
// How long a list the page draws itself may take to show its options (select).
const OPTION_WAIT_MS = 2_500;
// Frames of other origins read into one outline, how deep inside each other,
// and how long one may take to answer before its line stands as it is.
const MAX_FRAMES = 12;
const MAX_FRAME_DEPTH = 3;
const FRAME_TIMEOUT_MS = 4_000;
// The requests an action may set going that its result waits for (bounded
// like the rest of settling): the page asking its server for data.
const TRACKED_REQUESTS = new Set(["Fetch", "XHR"]);
const MAX_TRACKED_REQUESTS = 500;
const POLL_MS = 250;
const DEFAULT_WAIT_MS = 5_000;
// The pause after each field of a fill, in which the page reacts to it.
const FILL_STEP_MS = 30;
// How long a clicked checkbox may take to show its new state.
const CHECK_WAIT_MS = 1_000;
// The isolated world's name. Page scripts cannot reach an isolated world or
// list it (only DevTools can), but it names no program all the same (#768).
export const WORLD_NAME = "page-tools";
// PNG screenshots above this are sent as JPEG instead.
const MAX_PNG_BYTES = 3_500_000;
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
// Page dialogs one tab may hold at once; a page asking for more is declined.
export const MAX_HELD_DIALOGS = 20;
// A sleeping tab gets a new driver when it wakes. A late answer from the
// old page must not match the new driver's first dialog.
let nextDialogId = 1;
// The longest page address a result gives (a page can make its own any length).
const URL_CHARS = 2_000;
// The outline returned with an action's result (snapshot: true): smaller than
// a snapshot's, so the result around it still fits.
const OUTLINE_CHARS = 20_000;
const clipText = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
// Another site's frame inside the page runs in a process of its own and is
// reached through a connection of its own, held until it is prepared.
const FRAME_CONNECTIONS = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }] };
const KEY_CODES = {
  Enter: [13, "Enter", "\r"], Tab: [9, "Tab"], Escape: [27, "Escape"], Backspace: [8, "Backspace"], Delete: [46, "Delete"],
  Space: [32, "Space", " "], ArrowLeft: [37, "ArrowLeft"], ArrowUp: [38, "ArrowUp"], ArrowRight: [39, "ArrowRight"], ArrowDown: [40, "ArrowDown"],
  Home: [36, "Home"], End: [35, "End"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"], Insert: [45, "Insert"],
};

export class PageRefusal extends Error {}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The DevTools key events for one parsed key ({ key, modifiers }).
export function keyEvents({ key, modifiers }) {
  const bits = modifiers.reduce((sum, name) => sum | MODIFIER_BITS[name], 0);
  let code, virtualKey, text, name = key;
  if (KEY_CODES[key]) {
    [virtualKey, code, text] = KEY_CODES[key];
    if (key === "Space") name = " ";
  } else if (/^F\d{1,2}$/.test(key)) {
    virtualKey = 111 + Number(key.slice(1)); code = key;
  } else {
    const upper = key.toUpperCase();
    virtualKey = upper.charCodeAt(0);
    code = /[0-9]/.test(key) ? `Digit${key}` : `Key${upper}`;
    name = modifiers.includes("Shift") ? upper : key;
    text = name;
  }
  // With Control, Alt or Meta held a key is a shortcut and types nothing.
  const types = text !== undefined && !(bits & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta));
  const base = { key: name, code, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers: bits };
  return [{ type: types ? "keyDown" : "rawKeyDown", ...base, ...(types ? { text, unmodifiedText: text } : {}) }, { type: "keyUp", ...base }];
}

function evaluationError(details) {
  const description = String(details?.exception?.description ?? details?.text ?? "The page script failed.");
  return description.split("\n")[0].replace(/^(?:Uncaught )?(?:\w*Error): /, "");
}

// options: isDisplayed() says whether the tab is on screen; saveImage(bytes,
// extension) stores a screenshot and returns its path; onDialogChange() is
// called when a page dialog opens or closes; waitingForUser() says whether
// the page is held until the user answers something only they can (a
// certificate choice), so that nothing here waits for a load meanwhile;
// onPageRequest(request) is called when the page asks for what would open a
// system window: { kind: "print" }, { kind: "color_chooser" }, or { kind: "file_chooser", multiple,
// setFiles(paths) } for a file field (setFiles gives the field its files);
// saveTable(csv) stores a table read with save and returns its path;
// connectTimeoutMs bounds setting up the tab's connection.
export function createPageDriver(webContents, { isDisplayed = () => true, saveImage, saveTable, onDialogChange = () => {}, waitingForUser = () => false, onPageRequest = () => {},
  connectTimeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const debug = webContents.debugger;
  const dialogToken = randomBytes(12).toString("hex");
  // The page's own document: its frame id (once asked) and its isolated world.
  const page = { id: null, session: null, parent: null, world: null };
  // Frames of other origins the outline has met, by frame id: the connection
  // that reaches each (session; null: the page's own), the frame its frame
  // element is in (parent; null: the page) and its world.
  const frames = new Map();
  // The connections of other sites' frames, by frame id (they run in a process of their own).
  const frameSessions = new Map();
  // Which frame handed out each ref.
  const refSpans = createRefSpans();
  // The page's own requests for data (fetch, XHR) in flight: when each started.
  const requests = new Map();
  // When the operation in hand started: what it set going is waited for.
  let operationStarted = 0;
  // Refs are numbered for the tab, not for each document: a new document's
  // refs start after the last one any earlier document handed out, so a ref
  // the model kept from a page that is gone fails instead of naming another
  // control (src/browser/page-agent.js).
  let nextRef = 1;
  // Whether the operation in hand has started sending the page its input
  // (one operation runs at a time in a tab).
  let dispatched = false;
  // The tab is gone for good: the DevTools connection ends with "target
  // closed" as the page goes, which can be a moment before isDestroyed().
  let targetClosed = false;
  const tabClosed = () => targetClosed || webContents.isDestroyed();
  // Page dialogs waiting for an answer (src/browser/page-dialogs.js), oldest
  // first; `dialog` is the one to answer next, in the tool's words. Each held
  // dialog has an id of its own in this tab, so a page that asks the same
  // thing twice asks anew (the panel's card starts over, #997).
  let heldDialogs = [];
  let dialog = null;
  let reportedDialogId = 0;
  let dialogWaiters = [];

  function dialogsChanged() {
    const first = heldDialogs[0];
    dialog = first ? { type: first.type, message: first.message, ...(first.type === "prompt" ? { default_text: first.defaultText } : {}) } : null;
    if (dialog) for (const waiter of dialogWaiters.splice(0)) waiter();
    try { onDialogChange(); } catch { /* display only */ }
  }

  const pageRequested = (request) => { try { onPageRequest(request); } catch { /* the tab decides; nothing depends on it here */ } };
  // sessionId: the connection of another site's frame (none: the page's own).
  const send = (method, params, sessionId) => (sessionId ? debug.sendCommand(method, params, sessionId) : debug.sendCommand(method, params));

  // A file field asked for its chooser. The system's file window never
  // opens (the connection intercepts it): the field gets its files from
  // operation upload, or from the user through the tab's owner.
  function fileChooserOpened({ mode, backendNodeId }, sessionId) {
    pageRequested({ kind: "file_chooser", multiple: mode === "selectMultiple",
      setFiles: async (files) => { await send("DOM.setFileInputFiles", { files, backendNodeId }, sessionId); } });
  }

  // Another site's frame: no system window from there either, before any of
  // its scripts run and in the document it may already show.
  async function prepareFrame(sessionId) {
    const script = frameWindowScript();
    try {
      await send("Page.enable", {}, sessionId);
      await send("Page.addScriptToEvaluateOnNewDocument", { source: script }, sessionId);
      await send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId);
      await send("Target.setAutoAttach", FRAME_CONNECTIONS, sessionId);
    } catch { /* the frame went away */ }
    send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    send("Runtime.evaluate", { expression: script }, sessionId).catch(() => {});
  }

  // A frame's document was replaced: its world went with it.
  function frameDocumentChanged(id) {
    const frame = frames.get(id);
    if (frame) frame.world = null;
  }

  // A frame's connection ended: the frames it reached are gone, and so are
  // those inside them.
  function connectionEnded(sessionId) {
    for (const [id, session] of frameSessions) if (session === sessionId) frameSessions.delete(id);
    let removed = true;
    while (removed) {
      removed = false;
      for (const [id, frame] of frames) {
        if (frame.session === sessionId || (frame.parent && !frames.has(frame.parent))) { frames.delete(id); removed = true; }
      }
    }
    refSpans.forget((id) => !frames.has(id));
  }

  // The page itself was replaced: every frame and world of the old one is gone.
  function pageReplaced() {
    page.world = null;
    frames.clear();
    refSpans.clear();
  }

  debug.on("message", (_event, method, params, sessionId) => {
    if (method === "Page.fileChooserOpened") { fileChooserOpened(params, sessionId); return; }
    if (method === "Target.attachedToTarget") {
      if (params.targetInfo?.type === "iframe") frameSessions.set(params.targetInfo.targetId, params.sessionId);
      prepareFrame(params.sessionId);
      return;
    }
    if (method === "Target.detachedFromTarget") { connectionEnded(params.sessionId); return; }
    // A frame's own document changed (in its connection, or one inside the page's process).
    if (method === "Page.frameNavigated" && (sessionId || params.frame?.parentId)) { frameDocumentChanged(params.frame?.id); return; }
    // The rest is about the page itself; a frame's connection has no part in it.
    if (sessionId) return;
    if (method === "Network.requestWillBeSent") {
      if (TRACKED_REQUESTS.has(params.type) && requests.size < MAX_TRACKED_REQUESTS) requests.set(params.requestId, Date.now());
      return;
    }
    if (method === "Network.loadingFinished" || method === "Network.loadingFailed") { requests.delete(params.requestId); return; }
    if (method === "Fetch.requestPaused") {
      const asked = parseDialogRequest(params.request?.url, dialogToken);
      // Anything else matching the pattern is the site's own request.
      if (!asked) { debug.sendCommand("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {}); return; }
      // Nothing is printed and no print or color window opens: the page goes on at once.
      if (asked.type === PRINT_REQUEST || asked.type === COLOR_REQUEST) {
        debug.sendCommand("Fetch.fulfillRequest", { requestId: params.requestId, ...dialogResponse(false) }).catch(() => {});
        pageRequested({ kind: asked.type === PRINT_REQUEST ? "print" : "color_chooser" });
        return;
      }
      // A page asking again and again cannot pile up dialogs: past the cap, it gets "Cancel" at once.
      if (heldDialogs.length >= MAX_HELD_DIALOGS) {
        debug.sendCommand("Fetch.fulfillRequest", { requestId: params.requestId, ...dialogResponse(false) }).catch(() => {});
        return;
      }
      heldDialogs.push({ id: nextDialogId++, requestId: params.requestId, ...asked });
      dialogsChanged();
    } else if (method === "Page.frameNavigated" && !params.frame?.parentId) {
      pageReplaced();
      // The page that asked is gone, and its dialogs with it.
      if (heldDialogs.length) { heldDialogs = []; dialogsChanged(); }
    }
  });
  debug.on("detach", (_event, reason) => {
    if (reason === "target closed") targetClosed = true;
    attached = null;
    pageReplaced();
    frameSessions.clear();
    if (heldDialogs.length) { heldDialogs = []; dialogsChanged(); }
  });

  // One connection, set up once; callers arriving meanwhile wait for the same setup.
  // A page that does not answer its setup in time is tried again next time,
  // instead of holding the tab for good.
  let attached = null;
  function attach() {
    if (!attached || !debug.isAttached()) {
      const setup = withTimeout(connect(), connectTimeoutMs, "The page did not respond in time. It may be busy; try again in a moment.");
      attached = setup;
      setup.catch(() => { if (attached === setup) attached = null; });
    }
    return attached;
  }

  async function connect() {
    if (!debug.isAttached()) debug.attach("1.3");
    pageReplaced();
    await debug.sendCommand("Page.enable");
    // The page behaves as focused (focus events, document.hasFocus) without
    // taking the real keyboard focus. A tab that is not on screen ignores
    // input without it.
    await debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Page dialogs are held here instead of opening native windows: in every
    // later document, and in the one already loaded.
    const script = pageDialogScript(dialogToken);
    await debug.sendCommand("Fetch.enable", { patterns: [{ urlPattern: DIALOG_URL_PATTERN, requestStage: "Request" }] });
    await debug.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: script });
    await debug.sendCommand("Runtime.evaluate", { expression: script }).catch(() => {});
    // No system file window for a file field, in the page or in the frames
    // of other sites inside it (prepareFrame).
    await debug.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
    await debug.sendCommand("Target.setAutoAttach", FRAME_CONNECTIONS);
    // Which requests are in flight, for settling; no response is kept.
    requests.clear();
    await debug.sendCommand("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }).catch(() => {});
  }

  // Match and remove the question before yielding, so a second click cannot
  // answer the next one even if it has the same wording.
  async function answerDialog(id, accept, text) {
    if (!heldDialogs.length || heldDialogs[0].id !== id) return false;
    const held = heldDialogs.shift();
    dialogsChanged();
    try { await debug.sendCommand("Fetch.fulfillRequest", { requestId: held.requestId, ...dialogResponse(accept, text) }); }
    catch { /* the page that asked went away */ }
    return true;
  }

  // sessionId: the connection of another site's frame (none: the page's own).
  async function cdp(method, params = {}, timeoutMs = COMMAND_TIMEOUT_MS, sessionId = null) {
    await attach();
    return withTimeout(send(method, params, sessionId), timeoutMs ?? COMMAND_TIMEOUT_MS, "The page did not respond in time. It may be busy or showing a dialog; take a snapshot to see its state.");
  }

  // The isolated world of the page (frame: page) or of one of its frames.
  async function worldContext(frame) {
    if (frame.world !== null) return frame.world;
    const frameId = frame === page ? (await cdp("Page.getFrameTree")).frameTree.frame.id : frame.id;
    const { executionContextId } = await cdp("Page.createIsolatedWorld", { frameId, worldName: WORLD_NAME }, undefined, frame.session);
    // The page agent goes into the new world once; later calls name it.
    const installed = await cdp("Runtime.evaluate", { expression: PAGE_AGENT_INSTALL, contextId: executionContextId, returnByValue: true }, undefined, frame.session);
    if (installed.exceptionDetails) throw new Error(evaluationError(installed.exceptionDetails));
    frame.world = executionContextId;
    return executionContextId;
  }

  const frameGone = (ref) => new PageRefusal(`${ref ? `Ref ${ref}` : "That control"} is not on this page any more (the frame it was in changed or closed). Take a new snapshot and use its refs.`);

  // The frame a ref belongs to (null: the page's own document).
  function frameOfRef(ref) {
    if (ref === undefined) return null;
    const id = refSpans.frameOf(ref);
    if (id === null) return null;
    const frame = frames.get(id);
    if (!frame) throw frameGone(ref);
    return frame;
  }

  function dialogRefusal(reason = "") {
    const error = new PageRefusal(
      `${reason}The page is showing a ${dialog.type} dialog: ${JSON.stringify(dialog.message)}. Answer it first with operation dialog (accept true or false).`);
    error.dialogId = heldDialogs[0].id;
    return error;
  }

  // Runs a page-agent method, in the frame of args.ref unless frame names
  // one (null: the page's own document). handle: true returns the result's
  // remote object id (an element) instead of its value.
  async function evaluate(method, args = {}, { handle = false, frame = frameOfRef(args.ref), timeoutMs } = {}) {
    if (dialog) throw dialogRefusal();
    const where = frame ?? page;
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        const expression = pageAgentCall(method, { ...args, firstRef: nextRef, reportRefs: !handle });
        response = await cdp("Runtime.evaluate", { expression, contextId: await worldContext(where), returnByValue: !handle, awaitPromise: false }, timeoutMs, where.session);
      } catch (error) {
        // The document changed under us: its world is gone. Try the new one once.
        if (attempt === 0 && /context|Execution context|uniqueContextId/i.test(error.message)) { where.world = null; continue; }
        // A frame whose connection ended, or that is no longer in the page.
        if (where !== page && /session|target|frame/i.test(error.message)) throw frameGone(args.ref);
        throw error;
      }
      if (response.exceptionDetails) {
        const message = evaluationError(response.exceptionDetails);
        // A world without the page agent: make a new one, which gets it.
        if (attempt === 0 && message.includes(PAGE_AGENT_MISSING)) { where.world = null; continue; }
        throw new PageRefusal(message);
      }
      if (handle) return response.result.objectId;
      const { result, nextRef: reached } = response.result.value;
      if (reached > nextRef) {
        if (where !== page) refSpans.add(nextRef, reached, where.id);
        nextRef = reached;
      }
      return result;
    }
  }

  // --- Frames of other origins ------------------------------------------------

  // The frame behind slot `slot` of the latest outline of `parent` (the page
  // or a frame): found through its frame element, reached through its own
  // connection when it runs in a process of its own.
  async function childFrame(parent, slot) {
    const objectId = await evaluate("frameSlot", { slot }, { handle: true, frame: parent === page ? null : parent, timeoutMs: FRAME_TIMEOUT_MS });
    let node;
    try { ({ node } = await cdp("DOM.describeNode", { objectId }, FRAME_TIMEOUT_MS, parent.session)); }
    finally { cdp("Runtime.releaseObject", { objectId }, undefined, parent.session).catch(() => {}); }
    const id = node?.frameId;
    if (!id) throw new Error("The frame has no document yet.");
    // The parent's agent keeps the frame element under its frame id, for clicks in the frame.
    await evaluate("nameFrame", { slot, frame: id }, { frame: parent === page ? null : parent, timeoutMs: FRAME_TIMEOUT_MS });
    const session = frameSessions.get(id) ?? parent.session;
    const known = frames.get(id);
    if (known && known.session === session) return known;
    const frame = { id, session, parent: parent === page ? null : parent.id, world: null };
    frames.set(id, frame);
    return frame;
  }

  // The page's whole outline, with the lines of the frames of other origins
  // in their places. A frame that cannot be read keeps the line that says so.
  async function wholeOutline(links) {
    let budget = MAX_FRAMES;
    const read = async (frame, depth) => {
      const whole = await evaluate("outline", { links }, { frame, ...(frame ? { timeoutMs: FRAME_TIMEOUT_MS } : {}) });
      const composed = await withFrameLines(whole, async ({ slot }) => {
        if (depth >= MAX_FRAME_DEPTH || budget <= 0) return null;
        budget--;
        try { return await read(await childFrame(frame ?? page, slot), depth + 1); }
        catch { if (dialog) throw dialogRefusal(); return null; }
      });
      return { ...whole, ...composed, truncated: whole.truncated || composed.truncated };
    };
    return read(null, 0);
  }

  // A frame and those it sits in, outermost first.
  function frameChain(frame) {
    const chain = [];
    for (let current = frame; current; current = current.parent ? frames.get(current.parent) : null) chain.unshift(current);
    if (chain[0].parent) throw frameGone();
    return chain;
  }

  // The document a frame's element is in: its parent frame's (null: the page's).
  const parentOf = (frame) => (frame.parent ? frames.get(frame.parent) : null);

  // Brings a frame into view, in each document it sits in, outermost first.
  async function revealFrame(frame) {
    for (const current of frameChain(frame)) await evaluate("revealFrame", { frame: current.id }, { frame: parentOf(current) });
  }

  // A point of a frame's viewport as a point of the page's: each document on
  // the way places it through the frame element it shows the frame in, and
  // checks that nothing covers that element there. { x, y }, or { refused }.
  async function pagePoint(frame, x, y) {
    let point = { x, y };
    for (const current of frameChain(frame).reverse()) {
      point = await evaluate("framePoint", { frame: current.id, ...point }, { frame: parentOf(current) });
      if (point.refused) return point;
    }
    return { x: Math.round(point.x), y: Math.round(point.y) };
  }

  // Where a ref is once the pointer is over it: a page can move its layout
  // as the pointer leaves something (a menu that opened on hover closes), so
  // the pointer goes there first and the control is located again.
  async function aimAt(ref, signal) {
    const first = await pointFor(ref);
    if (first.refused) return first;
    dispatched = true;
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: first.x, y: first.y, modifiers: 0, button: "none" });
    await sleep(AIM_MS, signal);
    return pointFor(ref);
  }

  // Where to click a ref, in the page's viewport: { x, y, target }, or { refused }.
  async function pointFor(ref) {
    const frame = frameOfRef(ref);
    if (frame) await revealFrame(frame);
    const found = await evaluate("locate", { ref }, { frame });
    if (found.refused || !frame) return found;
    const placed = await pagePoint(frame, found.x, found.y);
    return placed.refused ? { refused: `${found.target} ${placed.refused}` } : { ...found, ...placed };
  }

  // Resolves when the promise does, or with { dialog } when a page dialog
  // opens first (a click on "Delete" that asks "Are you sure?").
  // The work goes on after a dialog opens; if it then fails, nobody waits
  // for it any more, and its failure is not left unhandled.
  function untilDialog(promise) {
    const settled = promise.then((value) => ({ value }));
    settled.catch(() => {});
    if (dialog) return Promise.resolve({ dialog });
    let waiter;
    const opened = new Promise((resolve) => { waiter = () => resolve({ dialog }); dialogWaiters.push(waiter); });
    return Promise.race([settled, opened]).finally(() => { dialogWaiters = dialogWaiters.filter((item) => item !== waiter); });
  }

  // A tab that is not on screen can stop drawing frames after input (its
  // animations and observers then wait forever). A one-pixel capture starts
  // them again.
  async function nudge() {
    if (isDisplayed() || tabClosed()) return;
    try { await withTimeout(webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 }), 2_000, "nudge"); } catch { /* best effort */ }
  }

  // The page as an image. A tab that just moved between the panel and the
  // holder may have no frame to capture for a moment: try a few times.
  async function capture() {
    let problem = "The page could not be captured (it has no size yet).";
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) await sleep(200);
      try {
        const image = await withTimeout(webContents.capturePage(), COMMAND_TIMEOUT_MS, "The page could not be captured in time.");
        if (!image.isEmpty()) return image;
      } catch (error) { problem = `The page could not be captured: ${error.message}.`; }
    }
    throw new Error(`${problem} Use snapshot or read instead, or try again after wait_for.`);
  }

  const holding = () => Boolean(dialog) || waitingForUser() || tabClosed();

  // Whether a request for data the operation in hand set going is still in flight.
  const awaitingData = () => [...requests.values()].some((started) => started >= operationStarted);

  // Waits (bounded) until the page has not changed for a moment and has no
  // answer to wait for: what an action set going (a list filling in from
  // the server, a menu opening) has then happened.
  async function untilQuiet(signal) {
    const deadline = Date.now() + QUIET_LIMIT_MS;
    for (;;) {
      if (holding() || webContents.isLoadingMainFrame()) return;
      let age;
      try { ({ age } = await evaluate("quiet", {}, { frame: null, timeoutMs: 1_000 })); } catch { return; }
      const left = deadline - Date.now();
      if (left <= 0 || typeof age !== "number") return;
      if (age >= QUIET_MS && !awaitingData()) return;
      await sleep(age < QUIET_MS ? Math.min(QUIET_MS - age, left) + 20 : Math.min(POLL_MS, left), signal);
    }
  }

  // Lets an action take effect: a short pause, then the end of any page load
  // it started and of the changes it set going (both bounded). Returns
  // whether the page is still loading.
  async function settle(signal) {
    await sleep(SETTLE_MS, signal);
    const deadline = Date.now() + SETTLE_LOAD_MS;
    while (!holding() && webContents.isLoadingMainFrame() && Date.now() < deadline) await sleep(100, signal);
    await nudge();
    await untilQuiet(signal);
    return !tabClosed() && webContents.isLoadingMainFrame();
  }

  const location = () => ({ url: clipText(String(webContents.getURL() ?? ""), URL_CHARS), title: String(webContents.getTitle() ?? "").slice(0, 200) });

  // An action can close its own tab: a sign-in or consent window closes
  // itself on the click that finishes it. That is where the page ended up.
  const closedTab = () => ({ tab_closed: true,
    note: "The action was sent, and the tab then closed: the page closed it (sign-in and consent windows do when they are done) or the user did. Use operation tabs for the tabs still open." });

  // What an action left behind: where the page is, and any dialog it opened.
  async function afterAction(before, signal, extra = {}) {
    const loading = await settle(signal);
    if (tabClosed()) return { ok: true, ...extra, ...closedTab() };
    const now = location();
    if (dialog) reportedDialogId = heldDialogs[0].id;
    return {
      ok: true, ...extra, ...now,
      ...(now.url !== before.url ? { navigated: true } : {}),
      ...(loading ? { loading: true, note: "The page is still loading; use wait_for before reading it." } : {}),
      ...(dialog ? { dialog: { ...dialog }, note: "The page opened a dialog. Answer it with operation dialog before anything else." } : {}),
    };
  }

  async function mouseClick(x, y, { button = "left", double = false } = {}, signal) {
    dispatched = true;
    const point = { x, y, modifiers: 0 };
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "none" });
    for (let count = 1; count <= (double ? 2 : 1); count++) {
      signal?.throwIfAborted();
      await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button, clickCount: count });
      await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button, clickCount: count });
    }
  }

  async function pressKey(parsed) {
    dispatched = true;
    for (const event of keyEvents(parsed)) await cdp("Input.dispatchKeyEvent", event);
  }

  // What a text field holds after typing, for a result. Never a password.
  const heldText = (value) => (value?.password ? { field_holds: `${value.length} hidden characters` }
    : value ? { field_holds: value.value, ...(value.length > value.value.length ? { field_chars: value.length } : {}) } : {});

  // Types text into a field and reads back what it then holds (null when the
  // field went away as it was filled). beforeSend() runs right before the
  // page gets the input.
  async function enterText({ ref, text, replace }, beforeSend = () => {}) {
    const field = await evaluate("focusField", { ref, replace });
    if (field.refused) throw new PageRefusal(field.refused);
    if (text) { beforeSend(); dispatched = true; await cdp("Input.insertText", { text }); }
    else if (replace && field.had_text) { beforeSend(); await pressKey({ key: "Delete", modifiers: [] }); }
    let value = null;
    try { value = await evaluate("fieldValue", { ref }); } catch { /* the field went away as it was filled */ }
    return { target: field.target, value };
  }

  // --- fill: a whole form in one operation ------------------------------------

  // A form's fields as the page has them now; changes nothing. Each frame
  // is asked about its own fields.
  async function inspectFill(fields, submitRef) {
    const question = fillQuestion(fields, submitRef);
    const answer = { fields: [] };
    const groups = new Map();
    const groupOf = (frame) => { if (!groups.has(frame)) groups.set(frame, { indices: [], submit: false }); return groups.get(frame); };
    question.fields.forEach((field, index) => {
      try { groupOf(frameOfRef(field.ref)).indices.push(index); } catch (error) { answer.fields[index] = { refused: error.message }; }
    });
    if (question.submit !== undefined) {
      try { groupOf(frameOfRef(question.submit)).submit = true; } catch (error) { answer.submit = { refused: error.message }; }
    }
    for (const [frame, group] of groups) {
      const seen = await evaluate("inspectFill", { fields: group.indices.map((index) => question.fields[index]), ...(group.submit ? { submit: question.submit } : {}) }, { frame });
      group.indices.forEach((index, at) => { answer.fields[index] = seen.fields[at]; });
      if (group.submit) answer.submit = seen.submit;
    }
    return answer;
  }

  // Brings a checkbox, radio button or switch to the wanted state: one
  // click, and only when its state differs.
  async function setChecked({ ref, checked }, beforeSend, signal) {
    const state = async () => (await inspectFill([{ ref, checked }])).fields[0];
    const seen = await state();
    if (seen.refused) throw new PageRefusal(seen.refused);
    if (seen.checked === checked) return { checked, unchanged: true };
    const found = await aimAt(ref, signal);
    if (found.refused) throw new PageRefusal(found.refused);
    beforeSend();
    await mouseClick(found.x, found.y, {}, signal);
    // Some pages show the new state a moment after the click.
    let now;
    for (const deadline = Date.now() + CHECK_WAIT_MS; ;) {
      await sleep(FILL_STEP_MS, signal);
      now = await state();
      if (now.checked === checked || !now.target || Date.now() >= deadline) break;
    }
    if (now.checked !== checked) throw new Error(now.target ? `It was clicked and still shows as ${checked ? "not checked" : "checked"}.` : "It was clicked, and is not on the page any more.");
    return { checked };
  }

  // One field of a fill, entered. progress.sending turns true once the page
  // is sent input for it; progress.stopped makes that the point of no entry.
  async function enterField(field, progress, signal) {
    const beforeSend = () => { if (progress.stopped) throw new PageRefusal("The fill had stopped."); progress.sending = true; };
    if (field.checked !== undefined) return setChecked(field, beforeSend, signal);
    if (field.options !== undefined) {
      beforeSend();
      dispatched = true;
      const chosen = await evaluate("chooseOptions", { ref: field.ref, options: field.options });
      // A refusal comes before any change.
      if (chosen.refused) { progress.sending = false; throw new PageRefusal(chosen.refused); }
      return { selected: chosen.selected };
    }
    const { value } = await enterText({ ref: field.ref, text: field.text, replace: field.replace ?? true }, beforeSend);
    return value ? heldText(value) : { unconfirmed: "The text was sent, but the field was gone before it could be read back." };
  }

  // Enters one field and says how it went: { entry } when it was entered,
  // with { reason } when the fill must stop here. `uncertain`: the page was
  // sent input for this field, and it is not known whether it took it.
  // more: fields follow, so the page gets a moment to react to this one.
  async function fillStep(field, more, signal) {
    if (dialog) return { reason: dialogRefusal().message, uncertain: false };
    const progress = { stopped: false, sending: false };
    let outcome;
    try { outcome = await untilDialog(enterField(field, progress, signal)); }
    catch (error) {
      if (signal?.aborted) throw error;
      return { reason: tabClosed() ? "The tab closed." : error.message, uncertain: progress.sending, error };
    }
    // What was not sent yet is not sent later, once the dialog is answered.
    if (outcome.dialog) { progress.stopped = true; return { reason: "The page opened a dialog while this field was being entered.", uncertain: progress.sending }; }
    const entry = outcome.value;
    if (!more) return { entry };
    await sleep(FILL_STEP_MS, signal);
    if (tabClosed()) return { entry, reason: "The tab closed after the field before this one was entered." };
    if (webContents.isLoadingMainFrame()) return { entry, reason: "The page began to load after the field before this one was entered, so the form is going away." };
    return { entry };
  }

  // The click on a fill's submit control, after its fields: { target }, or
  // { reason } when it was not clicked or that is not known (uncertain).
  async function clickAfterFill(ref, signal) {
    let sending = false;
    try {
      // Only the pointer has moved until the press: the submit is not sent before it.
      const found = await aimAt(ref, signal);
      if (found.refused) return { reason: found.refused };
      sending = true;
      await untilDialog(mouseClick(found.x, found.y, {}, signal));
      return { target: found.target };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { reason: tabClosed() ? "The tab closed." : error.message, uncertain: sending };
    }
  }

  // --- select in a list the page draws itself ------------------------------

  // The option a label names, once the list shows it (it may take a moment
  // to open or to fill in): { ref, label }, { refused }, or { shown } when
  // the time is up without one.
  async function waitForOption(ref, label, signal) {
    const deadline = Date.now() + OPTION_WAIT_MS;
    for (;;) {
      const found = await evaluate("findOption", { ref, label });
      if (found.ref || found.refused || Date.now() + POLL_MS > deadline || dialog) return found;
      await sleep(POLL_MS, signal);
      await nudge();
    }
  }

  // select on a control that is not a <select>: a combobox, a button that
  // opens a list, or a list on the page. Opens it (a click, or typing the
  // label into a field that lists matches), then clicks each option.
  async function chooseInList(ref, options, before, signal) {
    const kind = await evaluate("choiceKind", { ref });
    if (kind.refused) throw new PageRefusal(kind.refused);
    if (options.length > 1 && !(kind.kind === "listbox" && kind.multiple)) throw new PageRefusal(`${kind.target} takes one option.`);
    let opened = false;
    if (kind.kind !== "listbox") await evaluate("markOptions", { ref });
    if (kind.kind === "field") {
      await enterText({ ref, text: options[0], replace: true });
      opened = true;
    } else if (kind.kind === "opener" && !kind.expanded) {
      const spot = await aimAt(ref, signal);
      if (spot.refused) throw new PageRefusal(spot.refused);
      if ((await untilDialog(mouseClick(spot.x, spot.y, {}, signal))).dialog) return afterAction(before, signal, { in: kind.target });
      opened = true;
    }
    const selected = [];
    for (const label of options) {
      const option = await waitForOption(ref, label, signal);
      if (dialog) return afterAction(before, signal, { selected, in: kind.target });
      const spot = option.ref ? await aimAt(option.ref, signal) : null;
      if (!option.ref || spot.refused) {
        // What this call opened is closed again, so the page is as it was.
        if (opened && !selected.length) await pressKey({ key: "Escape", modifiers: [] });
        const reason = option.refused ?? spot?.refused ?? (option.shown?.length
          ? `No option ${JSON.stringify(label)} in ${kind.target}. It shows: ${option.shown.map((name) => JSON.stringify(name)).join(", ")}${option.count > option.shown.length ? ` and ${option.count - option.shown.length} more` : ""}.`
          : `${kind.target} showed no list of options${kind.kind === "field" ? " after its text was typed" : ""}.`);
        const { ok: _ok, ...where } = await afterAction(before, signal, { selected, in: kind.target });
        const undone = opened && !selected.length ? (kind.kind === "field" ? " The text typed stays in the field; Escape was pressed." : " The list this call opened was closed with Escape.") : "";
        return { error: `${reason}${undone} Take a snapshot to see the options as the page shows them.`, ...where };
      }
      if ((await untilDialog(mouseClick(spot.x, spot.y, {}, signal))).dialog) return afterAction(before, signal, { selected, in: kind.target });
      selected.push(option.label);
      if (options.length > 1) await sleep(FILL_STEP_MS, signal);
    }
    const result = await afterAction(before, signal, { selected, in: kind.target });
    if (!result.navigated && !result.dialog && !result.tab_closed) {
      try { const now = await evaluate("describeRef", { ref }); if (now) result.now = now; } catch { /* the page moved on */ }
    }
    return result;
  }

  const operations = {
    async snapshot({ query, offset, max_items: maxItems, links }) {
      await nudge();
      return { ok: true, ...pageOutline(await wholeOutline(links), { query, offset, maxItems }) };
    },

    async read({ ref, offset, max_chars: maxChars, format, save, links }) {
      if (format === "table" && save && typeof saveTable !== "function") throw new PageRefusal("Saving a table is not available here.");
      await nudge();
      if (format !== "table") return { ok: true, ...(await evaluate("read", { ref, offset, maxChars })) };
      const table = await evaluate("readTable", { ref, links });
      return { ok: true, ...tableResult(table, { offset, maxChars, saveCsv: save ? saveTable : null }) };
    },

    async screenshot() {
      if (typeof saveImage !== "function") throw new Error("Screenshots are not available.");
      const info = dialog ? null : await evaluate("pageInfo");
      let image = await capture();
      // One image pixel per CSS pixel, so a point in the image is a click x, y.
      const size = image.getSize();
      const width = info?.viewport.width || size.width, height = info?.viewport.height || size.height;
      if (size.width !== width) image = image.resize({ width, height, quality: "best" });
      let bytes = image.toPNG(), extension = "png";
      if (bytes.length > MAX_PNG_BYTES) { bytes = image.toJPEG(82); extension = "jpg"; }
      const path = saveImage(bytes, extension);
      return { ok: true, ...location(), image: { path, mime_type: extension === "png" ? "image/png" : "image/jpeg", width, height },
        note: "The screenshot is shown with your next step. A point in it is a click x, y." };
    },

    async click({ ref, x, y, button, double }, signal) {
      const before = location();
      let target;
      if (ref !== undefined) {
        const found = await aimAt(ref, signal);
        if (found.refused) throw new PageRefusal(found.refused);
        ({ x, y, target } = found);
      } else if (dialog) throw dialogRefusal();
      await untilDialog(mouseClick(x, y, { button, double }, signal));
      const result = await afterAction(before, signal, { clicked: target ?? { x, y } });
      // The same control after the click (checked, expanded, ...), when it is still there.
      if (ref !== undefined && !result.navigated && !result.dialog && !result.tab_closed) {
        try { const now = await evaluate("describeRef", { ref }); if (now && now !== target) result.now = now; } catch { /* the page moved on */ }
      }
      return result;
    },

    // The pointer goes to a control (or a point) and stays there: what opens
    // on hover (a menu, a tip) is then on the page.
    async hover({ ref, x, y }, signal) {
      const before = location();
      let target;
      if (ref !== undefined) {
        const found = await pointFor(ref);
        if (found.refused) throw new PageRefusal(found.refused);
        ({ x, y, target } = found);
      } else if (dialog) throw dialogRefusal();
      dispatched = true;
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: 0, button: "none" });
      return afterAction(before, signal, { hovering: target ?? { x, y } });
    },

    async type({ ref, text, replace = false, submit = false }, signal) {
      const before = location();
      const { target, value } = await enterText({ ref, text, replace });
      if (submit) await untilDialog(pressKey({ key: "Enter", modifiers: [] }));
      return afterAction(before, signal, { typed_into: target, ...heldText(value), ...(submit ? { submitted: "Enter pressed" } : {}) });
    },

    // A whole form in one call: every field is checked before any is
    // changed, then they are entered in order. A fill that cannot finish
    // says which fields were entered and which were not.
    async fill({ fields, submit_ref: submitRef }, signal) {
      const before = location();
      const refusal = fillRefusal(fields, await inspectFill(fields, submitRef));
      if (refusal) throw new PageRefusal(`${refusal} No field was changed.`);
      const filled = [];
      let stop = null;
      for (const [index, field] of fields.entries()) {
        const step = await fillStep(field, index < fields.length - 1, signal);
        if (step.entry) filled.push({ ref: field.ref, ...step.entry });
        if (step.reason) { stop = { ...step, at: step.entry ? index + 1 : index }; break; }
      }
      // Nothing reached the page: the call did nothing. (A closed tab is
      // reported by carryOut.)
      if (stop && !filled.length && !stop.uncertain) {
        if (tabClosed()) throw stop.error ?? new Error("The tab closed.");
        throw new PageRefusal(`fill field 1 of ${fields.length} (${fields[0].ref}): ${stop.reason} No field was changed.`);
      }
      let submitted;
      if (!stop && submitRef !== undefined) {
        const click = await clickAfterFill(submitRef, signal);
        if (click.reason) stop = { at: fields.length, ...click }; else submitted = click.target;
      }
      if (!stop) return afterAction(before, signal, { filled, ...(submitted ? { submitted } : {}) });
      const left = fields.slice(stop.at + (stop.uncertain ? 1 : 0)).map((field) => field.ref);
      const { ok: _ok, ...where } = await afterAction(before, signal, {
        filled, ...(stop.uncertain && stop.at < fields.length ? { uncertain: [fields[stop.at].ref] } : {}), ...(left.length ? { not_filled: left } : {}),
      });
      // A field (or the submit click) the page was sent and may not have taken.
      const message = fillStopMessage({ fields, ...stop, submitRef });
      return stop.uncertain ? outcomeUnknown(message, where) : { error: message, ...where };
    },

    async press({ key, ref }, signal) {
      const before = location();
      let target;
      if (ref !== undefined) {
        const focused = await evaluate("focusRef", { ref });
        if (focused.refused) throw new PageRefusal(focused.refused);
        ({ target } = focused);
      } else if (dialog) throw dialogRefusal();
      await untilDialog(pressKey(parseKey(key)));
      return afterAction(before, signal, { pressed: key, ...(target ? { on: target } : {}) });
    },

    async select({ ref, options }, signal) {
      const before = location();
      dispatched = true;
      const chosen = await evaluate("chooseOptions", { ref, options });
      if (chosen.custom) { dispatched = false; return chooseInList(ref, options, before, signal); }
      if (chosen.refused) throw new PageRefusal(chosen.refused);
      return afterAction(before, signal, { selected: chosen.selected, in: chosen.target });
    },

    async scroll({ ref, delta_x: deltaX, delta_y: deltaY }) {
      const result = await evaluate("scroll", { ref, deltaX, deltaY });
      await nudge();
      return { ok: true, ...result, ...location(), ...(result.moved.x || result.moved.y ? {} : { note: "Nothing scrolled: already at the end in that direction, or this area does not scroll." }) };
    },

    async upload({ ref, files }) {
      const frame = frameOfRef(ref);
      const session = frame?.session ?? null;
      const objectId = await evaluate("fileInput", { ref, count: files.length }, { handle: true, frame });
      dispatched = true;
      try { await cdp("DOM.setFileInputFiles", { files, objectId }, undefined, session); }
      finally { cdp("Runtime.releaseObject", { objectId }, undefined, session).catch(() => {}); }
      // Many upload widgets replace their field once it has a file: the
      // files were given to it all the same.
      let attached = null;
      try { attached = (await evaluate("fileNames", { ref })).files; } catch { /* the field went away once it had its files */ }
      await nudge();
      if (attached) return { ok: true, attached, ...location() };
      return { ok: true, attached_count: files.length, ...location(),
        note: "The files were given to the field, but it was gone before they could be read back (pages often replace the field once it has a file). Take a snapshot to check; do not attach them again." };
    },

    async wait_for({ text, text_gone: textGone, url_contains: urlContains, settled, timeout_ms: timeoutMs = DEFAULT_WAIT_MS }, signal) {
      const started = Date.now();
      let previous = null, state = null;
      for (;;) {
        await waitOrAbort(nudge(), signal);
        // A stop ends the wait at once, also while a busy page has not answered.
        state = await waitOrAbort(evaluate("waitState", { text: text ?? textGone, settled: settled === true }), signal);
        signal?.throwIfAborted();
        const satisfied = text !== undefined ? state.found === true
          : textGone !== undefined ? state.found === false
          : urlContains !== undefined ? state.url.includes(urlContains)
          : state.ready === "complete" && !webContents.isLoadingMainFrame() && previous === `${state.url} ${state.size}`;
        if (satisfied) return { ok: true, satisfied: true, elapsed_ms: Date.now() - started, ...location() };
        if (Date.now() - started + POLL_MS > timeoutMs) break;
        previous = settled ? `${state.url} ${state.size}` : null;
        await sleep(POLL_MS, signal);
      }
      return { ok: true, satisfied: false, timed_out: true, elapsed_ms: Date.now() - started, ...location(),
        note: "Not seen within the time limit. That does not mean it will not appear: take a snapshot to see the page." };
    },

    async dialog({ accept, text, dialogId = reportedDialogId }, signal) {
      if (!dialog) throw new PageRefusal("No page dialog is open.");
      if (heldDialogs[0].id !== dialogId) throw dialogRefusal("The page dialog changed. Nothing was answered. ");
      const answered = { ...dialog };
      const before = location();
      dispatched = true;
      await answerDialog(dialogId, accept, text);
      return afterAction(before, signal, { answered: { type: answered.type, accepted: accept } });
    },
  };

  // Loads a URL and reports where the tab ended up. A slow page returns
  // while still loading instead of holding the turn.
  async function navigate(url, signal) {
    dispatched = true;
    const loaded = webContents.loadURL(url).then(() => ({ status: "loaded" }), (error) => ({ status: "failed", code: error.code ?? "", message: error.message }));
    // A load held for the user's answer is reported as still loading at once.
    let over = false;
    const held = (async () => { while (!over && !waitingForUser()) await sleep(100, signal); return { status: "loading" }; })();
    // The time limit's wait ends with the race, so no timer outlives the call.
    const raceOver = new AbortController();
    const limit = sleep(LOAD_TIMEOUT_MS, signal ? AbortSignal.any([signal, raceOver.signal]) : raceOver.signal, { settle: "resolve" }).then(() => ({ status: "loading" }));
    const outcome = await Promise.race([loaded, held, limit]).finally(() => { over = true; raceOver.abort(); });
    signal?.throwIfAborted();
    // ERR_ABORTED: the page redirected itself or the address was a download.
    if (outcome.status === "failed" && outcome.code !== "ERR_ABORTED") {
      return { error: `The page could not be loaded: ${outcome.code || outcome.message}.`, ...location() };
    }
    const loading = await settle(signal);
    if (tabClosed()) return { ok: true, ...closedTab() };
    return { ok: true, ...location(), ...(loading || outcome.status === "loading" ? { loading: true, note: "The page is still loading; use wait_for before reading it." } : {}) };
  }

  // back, forward or reload, then the same report as navigate.
  async function travel(direction, signal) {
    const history = webContents.navigationHistory;
    if (direction === "back" && !canGoBack(history)) throw new PageRefusal("There is no earlier page in this tab.");
    if (direction === "forward" && !history.canGoForward()) throw new PageRefusal("There is no later page in this tab.");
    const before = location();
    dispatched = true;
    if (direction === "back") history.goBack(); else if (direction === "forward") history.goForward(); else webContents.reload();
    return afterAction(before, signal);
  }

  // A ref's control in words, for an approval prompt; null when it is gone.
  async function describeRef(ref) {
    try { return await evaluate("describeRef", { ref }); } catch { return null; }
  }

  // A fill's fields as the page has them now, for an approval prompt; null
  // when the page cannot be asked.
  async function describeFill(fields, submitRef) {
    try { return await inspectFill(fields, submitRef); } catch { return null; }
  }

  // An action's result with the page's outline as it left it, when that was
  // asked for (view: { snapshot, query, links }). Not while a dialog is open
  // or the page is still loading: the outline would be of a page in passing.
  async function withOutline(result, view) {
    if (view?.snapshot !== true || !result || result.tab_closed || (result.ok !== true && !result.filled)) return result;
    const skipped = dialog ? "the page is showing a dialog; answer it first" : result.loading ? "the page is still loading; use wait_for, then snapshot" : null;
    if (skipped) return { ...result, page_note: `No outline: ${skipped}.` };
    try {
      await nudge();
      const { items, total_items: totalItems, next_offset: nextOffset, page_truncated: truncated, content } = pageOutline(await wholeOutline(view.links), { query: view.query, maxChars: OUTLINE_CHARS });
      return { ...result, page: { items, total_items: totalItems, ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}), ...(truncated ? { page_truncated: true } : {}), content } };
    } catch (error) {
      if (tabClosed()) return result;
      return { ...result, page_note: `No outline: ${error.message}` };
    }
  }

  // The arguments of an action, apart from those that ask for the outline.
  const outlineView = ({ snapshot, query, links, ...rest }) => ({ view: { snapshot, query, links }, rest });

  // Carries out one operation. A tab that closes under it ends the operation
  // with what is known: nothing was sent, or it is not known whether the
  // page received what was being sent. (A tab that closes after its input
  // was delivered is a result, not an error: see afterAction.)
  async function carryOut(work, signal) {
    dispatched = false;
    operationStarted = Date.now();
    try { return await work(); }
    catch (error) {
      if (signal?.aborted) throw error;
      if (!tabClosed()) {
        // Only a refusal returned to Orion counts. A lookup for an activity
        // label or an approval can meet the dialog without reporting it.
        if (error instanceof PageRefusal && error.dialogId) reportedDialogId = error.dialogId;
        // A failure once input was on its way (a timeout between a mouse
        // press and its release): whether the page took it is not known.
        // A refusal is the page agent's and changed nothing.
        if (dispatched && error instanceof Error && !(error instanceof PageRefusal)) error.sentToPage = true;
        throw error;
      }
      return dispatched
        ? outcomeUnknown("This tab closed while the action was being sent, so it is not known whether the page received it. Use operation tabs for the tabs still open.", { tab_closed: true })
        : notExecuted("This tab closed before anything was sent to it. Use operation tabs for the tabs still open.", { tab_closed: true });
    }
  }

  return {
    describeRef, describeFill, answerDialog,
    reportedDialogId: () => reportedDialogId,
    // Connects to the page (once it has a document) so its dialogs are held
    // from the start, also in tabs only the user browses.
    prepare: () => attach(),
    run(name, args, signal) {
      // Validation lets query and links go with an action only beside snapshot.
      if (args.snapshot === undefined) return carryOut(() => operations[name](args, signal), signal);
      const { view, rest } = outlineView(args);
      return carryOut(async () => withOutline(await operations[name](rest, signal), view), signal);
    },
    // view: { snapshot, query, links }, for the outline of where it ends up.
    navigate: (url, signal, view) => carryOut(async () => withOutline(await navigate(url, signal), view), signal),
    travel: (direction, signal, view) => carryOut(async () => withOutline(await travel(direction, signal), view), signal),
    location,
    // The dialog to answer next, with its id (for the panel; not the model's).
    pendingDialog: () => (dialog ? { ...dialog, id: heldDialogs[0].id } : null),
    dispose() { try { if (debug.isAttached()) debug.detach(); } catch { /* already gone */ } },
  };
}
