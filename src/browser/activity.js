// What Wingman is doing in a tab, for the activity line under the page in
// the Browser panel (direction C, #848). Independent of Electron: the
// desktop's browser (src/desktop/browser-view.js) keeps one per tab while the
// browser tool works there, and the panel words it
// (src/desktop/renderer/browser-panel-view.js).
//
// An activity says which operation runs and on what, in a form the panel
// can check: never text Wingman types, a form's values or a page's content
// beyond the name of the control it acts on, which the user sees on the page.
import { isWebUrl } from "./operations.js";

// The longest control name the line shows.
export const MAX_ACTIVITY_TARGET_CHARS = 80;
// Operations the line names; others (status, tabs, bookmarks, show, ...) are
// not work in a tab's page.
export const ACTIVITY_OPERATIONS = Object.freeze(["open", "navigate", "back", "forward", "reload", "snapshot", "read", "screenshot", "click", "hover",
  "type", "press", "select", "fill", "scroll", "upload", "wait_for", "dialog"]);
const NAMED = new Set(ACTIVITY_OPERATIONS);
const hostOf = (url) => { try { return new URL(url).host; } catch { return ""; } };

// One plain line of at most max characters.
function plainLine(value, max) {
  const line = String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// The activity of a browser tool call: { operation, host?, count?, key?,
// download? }, or null when it is not work in a page. args arrive validated.
export function activityOf(operation, args = {}) {
  if (!NAMED.has(operation)) return null;
  const activity = { operation };
  if ((operation === "open" || operation === "navigate") && isWebUrl(args.url)) activity.host = hostOf(args.url);
  if (operation === "fill" && Array.isArray(args.fields)) activity.count = args.fields.length;
  if (operation === "upload" && Array.isArray(args.files)) activity.count = args.files.length;
  if (operation === "press" && typeof args.key === "string") activity.key = args.key.slice(0, 40);
  if (operation === "wait_for" && args.download === true) activity.download = true;
  return activity;
}

// The name of the control a ref stands for, from the page agent's
// description of it (`[e12] button "Save"`): its quoted name, else its
// role; "" when there is none.
export function targetName(described) {
  if (typeof described !== "string") return "";
  const quoted = /"((?:[^"\\]|\\.)*)"/.exec(described);
  if (quoted) return plainLine(quoted[1].replace(/\\(.)/g, "$1"), MAX_ACTIVITY_TARGET_CHARS);
  const role = /^\[e\d+\]\s+([a-z][a-z -]{0,40})/i.exec(described);
  return role ? plainLine(role[1], MAX_ACTIVITY_TARGET_CHARS) : "";
}
