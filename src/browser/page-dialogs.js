// Page dialogs (alert, confirm, prompt) in Wingman's browser, without native
// windows. Electron would show each as a message box on the user's screen,
// even for a tab that is not on display, and cannot close it again when the
// dialog is answered another way. So tabs run with native dialogs disabled
// and the page's dialog functions are replaced: each asks through a blocking
// request to the page's own origin, which the tab's DevTools connection holds
// (it never reaches the network) until the user answers in the Browser panel
// or Wingman answers with the browser tool. The page waits meanwhile, as it
// does for a real dialog.
//
// Where a site forbids blocking requests the dialog is declined at once,
// as it is for frames this does not reach (other sites' frames).
//
// The same script takes away what else would open a window of the operating
// system from a page. print() prints nothing, and tells Wingman it was asked
// (through the same kind of request, answered at once). The file pickers of
// the File System Access API are removed, so a site falls back to a file
// field and to downloads; a file field's own chooser is intercepted by the
// tab's DevTools connection (src/desktop/browser-driver.js). A color field
// opens no color window (on Windows, the system's): its click and showPicker()
// do nothing, and Wingman is told the page asked, as for print (#396).

import { randomBytes } from "node:crypto";

// The page can see this path (in its own dialog functions' source, and in
// the requests they make), so it names no program: a site cannot tell
// Wingman's browser by it (#768). It is drawn anew for each process, so no
// fixed name gives it away either, and a site's own path is never taken for it.
export const DIALOG_PATH = `/_${randomBytes(8).toString("hex")}/`;
export const DIALOG_URL_PATTERN = `*${DIALOG_PATH}*`;
const TYPES = new Set(["alert", "confirm", "prompt"]);
// Asked the same way, but never held: the page only says that it happened.
export const PRINT_REQUEST = "print";
export const COLOR_REQUEST = "color";
const PICKERS = ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"];
const REMOVE_PICKERS = `for (const name of ${JSON.stringify(PICKERS)}) { try { delete window[name]; } catch { /* stays */ } }`;
// A color field's chooser opens from its click (a key press on the field
// clicks it too) or from showPicker(). Both are stopped before the page's own
// scripts can see them, in this document and in the shadow roots its scripts
// attach (a closed one hides the field from a listener on the window).
// refused() is told once per click or call.
const BLOCK_COLOR_CHOOSER = (refused) => `{
  const { HTMLInputElement, Element } = window;
  const isColorField = (node) => node instanceof HTMLInputElement && node.type === "color";
  const stopped = new WeakSet();
  const stopColorClick = (event) => {
    if (stopped.has(event) || !isColorField(event.composedPath()[0])) return;
    stopped.add(event);
    event.preventDefault();
    ${refused}
  };
  window.addEventListener("click", stopColorClick, true);
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (...parameters) {
    const root = attachShadow.apply(this, parameters);
    root.addEventListener("click", stopColorClick, true);
    return root;
  };
  const showPicker = HTMLInputElement.prototype.showPicker;
  if (showPicker) {
    HTMLInputElement.prototype.showPicker = function (...parameters) {
      if (isColorField(this)) { ${refused} return; }
      return showPicker.apply(this, parameters);
    };
  }
}`;
const MAX_MESSAGE = 2_000;
const MAX_ANSWER = 2_000;

// Runs in the page's own world, before its scripts, in every document.
export function pageDialogScript(token) {
  if (!/^[a-f0-9]{16,64}$/.test(token)) throw new Error("Invalid dialog token.");
  return `(() => {
  const ask = (type, message, defaultText) => {
    try {
      const details = JSON.stringify({ type, message: String(message ?? "").slice(0, ${MAX_MESSAGE}), defaultText });
      const request = new XMLHttpRequest();
      request.open("GET", ${JSON.stringify(DIALOG_PATH)} + ${JSON.stringify(token)} + "?d=" + encodeURIComponent(details), false);
      request.send();
      return request.status === 200 ? JSON.parse(request.responseText) : { accept: false };
    } catch { return { accept: false }; }
  };
  window.alert = (message) => { ask("alert", message); };
  window.confirm = (message) => ask("confirm", message).accept === true;
  window.prompt = (message, value = "") => {
    const answer = ask("prompt", message, String(value ?? "").slice(0, ${MAX_ANSWER}));
    return answer.accept === true ? String(answer.text ?? value ?? "") : null;
  };
  const print = () => { ask(${JSON.stringify(PRINT_REQUEST)}); };
  window.print = print;
  ${REMOVE_PICKERS}
  ${BLOCK_COLOR_CHOOSER(`ask(${JSON.stringify(COLOR_REQUEST)});`)}
  // A window this page opens and fills in itself (a print view) is used
  // before anything else can reach it: its print is this page's.
  const open = window.open;
  window.open = function (...parameters) {
    const opened = open.apply(this, parameters);
    try { opened.print = print; } catch { /* nothing opened, or another site's window */ }
    return opened;
  };
})();`;
}

// For another site's frame inside a page, which has a process and a
// connection of its own: no system window from there either. Its dialogs are
// declined by the tab itself, so nothing is asked.
export function frameWindowScript() {
  return `(() => {
  window.print = () => {};
  ${REMOVE_PICKERS}
  ${BLOCK_COLOR_CHOOSER("")}
})();`;
}

// The dialog a held request asks for: { type, message, defaultText? }, or
// null when the request is not one of this tab's dialogs. A page that asked
// to print is { type: "print" }, and one that asked for a color window
// { type: "color" }: there is nothing to hold or answer.
export function parseDialogRequest(url, token) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.pathname !== `${DIALOG_PATH}${token}`) return null;
  let details;
  try { details = JSON.parse(parsed.searchParams.get("d") ?? ""); } catch { return null; }
  if (details?.type === PRINT_REQUEST || details?.type === COLOR_REQUEST) return { type: details.type };
  if (!details || !TYPES.has(details.type)) return null;
  return {
    type: details.type, message: String(details.message ?? "").slice(0, MAX_MESSAGE),
    ...(details.type === "prompt" ? { defaultText: String(details.defaultText ?? "").slice(0, MAX_ANSWER) } : {}),
  };
}

// The response that answers a held dialog request (Fetch.fulfillRequest).
export function dialogResponse(accept, text) {
  const answer = { accept: accept === true, ...(typeof text === "string" ? { text: text.slice(0, MAX_ANSWER) } : {}) };
  return {
    responseCode: 200,
    responseHeaders: [
      { name: "Content-Type", value: "application/json" },
      { name: "Cache-Control", value: "no-store" },
      { name: "Access-Control-Allow-Origin", value: "*" },
    ],
    body: Buffer.from(JSON.stringify(answer), "utf8").toString("base64"),
  };
}
