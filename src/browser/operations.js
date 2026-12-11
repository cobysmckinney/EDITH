// The operations of Wingman's embedded browser (the `browser` tool), with the
// validation every call passes before anything is dispatched. Independent of
// Electron: the desktop's driver (src/desktop/browser-driver.js) carries
// them out.
import { createOperationCatalog, operation, isPlainRecord, checkLocalFiles, checkWaitCondition, checkWaitTimeout, COMMON_KINDS, MAX_SCROLL_DELTA,
  scrollsSomewhere } from "../operation-catalog.js";

// Operations that only look (scrolling moves the view and hovering the
// pointer, nothing more; show brings a tab to the user's panel). Everything
// else can change a page or the tabs.
const OBSERVE = new Set(["status", "tabs", "snapshot", "read", "screenshot", "scroll", "hover", "wait_for", "downloads", "show", "bookmarks"]);

// An action that can return the page's outline with its result (snapshot:
// true, optionally only the lines with query, with links' addresses).
const OUTLINED = { snapshot: "boolean", query: "query", links: "boolean" };
const acting = (fields, required) => operation({ ...fields, ...OUTLINED }, required);
const CATALOG = {
  status: operation({}),
  tabs: operation({}),
  open: acting({ url: "url" }, ["url"]),
  navigate: acting({ tab: "tab", url: "url" }, ["tab", "url"]),
  back: acting({ tab: "tab" }, ["tab"]),
  forward: acting({ tab: "tab" }, ["tab"]),
  reload: acting({ tab: "tab" }, ["tab"]),
  close_tab: operation({ tab: "tab" }, ["tab"]),
  show: operation({ tab: "tab", reason: "reason", wait: "boolean" }, ["tab"]),
  snapshot: operation({ tab: "tab", query: "query", offset: "uint", max_items: "uint", links: "boolean" }, ["tab"]),
  read: operation({ tab: "tab", ref: "ref", offset: "uint", max_chars: "uint", format: "read_format", save: "boolean", links: "boolean" }, ["tab"]),
  screenshot: operation({ tab: "tab" }, ["tab"]),
  click: acting({ tab: "tab", ref: "ref", x: "coordinate", y: "coordinate", button: "button", double: "boolean" }, ["tab"]),
  // The pointer rests on a control or point: menus and tips that open on hover.
  hover: acting({ tab: "tab", ref: "ref", x: "coordinate", y: "coordinate" }, ["tab"]),
  type: acting({ tab: "tab", ref: "ref", text: "text", replace: "boolean", submit: "boolean" }, ["tab", "ref", "text"]),
  press: acting({ tab: "tab", key: "key", ref: "ref" }, ["tab", "key"]),
  select: acting({ tab: "tab", ref: "ref", options: "options" }, ["tab", "ref", "options"]),
  fill: acting({ tab: "tab", fields: "fields", submit_ref: "ref" }, ["tab", "fields"]),
  scroll: operation({ tab: "tab", ref: "ref", delta_x: "delta", delta_y: "delta" }, ["tab"]),
  upload: operation({ tab: "tab", ref: "ref", files: "files" }, ["tab", "ref", "files"]),
  wait_for: acting({ tab: "tab", text: "query", text_gone: "query", url_contains: "query", settled: "boolean", download: "boolean", timeout_ms: "uint" }, ["tab"]),
  dialog: acting({ tab: "tab", accept: "boolean", text: "text" }, ["tab", "accept"]),
  downloads: operation({}),
  // Pages saved for later (src/browser/bookmarks.js): the list, saving a
  // tab's page or an address, and removing one by its id.
  bookmarks: operation({ query: "query" }),
  bookmark: operation({ tab: "tab", url: "url", title: "bookmark_title", note: "bookmark_note" }),
  remove_bookmark: operation({ bookmark_id: "bookmark_id" }, ["bookmark_id"]),
};

export const MAX_BOOKMARK_TITLE_CHARS = 200;
export const MAX_BOOKMARK_NOTE_CHARS = 300;
export const BOOKMARK_ID = /^b[1-9][0-9]{0,8}$/;
export const MAX_WAIT_MS = 15_000;
export const MAX_SNAPSHOT_ITEMS = 400;
export const MAX_READ_CHARS = 40_000;
export const MAX_REASON_CHARS = 200;
export const MAX_FILL_FIELDS = 30;

// Key names accepted by press: one key, optionally with modifiers
// ("Enter", "Control+A", "Shift+Tab"). The driver maps them to key codes.
export const KEY_NAMES = Object.freeze(["Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft",
  "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"]);
const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta"]);

// { key, modifiers } for a press key, or null when it is not one this tool sends.
export function parseKey(value) {
  if (typeof value !== "string" || !value || value.length > 40) return null;
  const parts = value.split("+");
  const key = parts.pop();
  if (parts.some((part) => !MODIFIERS.has(part)) || new Set(parts).size !== parts.length) return null;
  const single = /^[A-Za-z0-9]$/.test(key);
  if (!single && !KEY_NAMES.includes(key)) return null;
  return { key: single && parts.length ? key.toLowerCase() : key, modifiers: parts };
}

// The longest address the tool takes as an argument. Addresses a page goes
// to by itself are not held to it: sign-in redirects (SAML, OpenID Connect)
// and app state in the address run longer.
export const MAX_URL_CHARS = 4_096;

// An http or https address (or the blank page), of any length. Also the
// guard for where a page may navigate, redirect or open a tab.
export function isWebUrl(value) {
  if (typeof value !== "string") return false;
  if (value === "about:blank") return true;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch { return false; }
}

// A tab's id ("t1"), as the tool, the Browser panel and the desktop's
// handlers name it.
export const isTabId = (value) => typeof value === "string" && /^t[1-9][0-9]{0,5}$/.test(value);

// One line of plain text, shown to the user as it is: not blank, no control characters.
const plainLine = (max) => (value) => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/\p{Cc}/u.test(value);

const KINDS = {
  ...COMMON_KINDS,
  bookmark_title: plainLine(MAX_BOOKMARK_TITLE_CHARS),
  bookmark_note: plainLine(MAX_BOOKMARK_NOTE_CHARS),
  bookmark_id: (value) => typeof value === "string" && BOOKMARK_ID.test(value),
  tab: isTabId,
  // Numbered for the tab's whole life, across every page it loads.
  ref: (value) => typeof value === "string" && /^e[1-9][0-9]{0,8}$/.test(value),
  // As typed, with nothing the URL parser drops or a prompt draws another
  // way: "https://bank.example\n.evil.example/" opens bank.example.evil.example.
  url: (value) => isWebUrl(value) && value.length <= MAX_URL_CHARS && !/[\p{Cc}\p{Bidi_Control}]/u.test(value),
  text: (value) => typeof value === "string" && value.length <= 16_000,
  query: (value) => typeof value === "string" && value.length > 0 && value.length <= 200,
  // show: what Wingman needs the user to do, shown as plain text in the panel.
  reason: (value) => typeof value === "string" && value.trim().length > 0 && value.length <= MAX_REASON_CHARS && !/[\u0000-\u001f\u007f]/.test(value),
  key: (value) => parseKey(value) !== null,
  coordinate: (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100_000,
  delta: (value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_SCROLL_DELTA,
  read_format: (value) => value === "text" || value === "table",
  options: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 50
    && value.every((option) => typeof option === "string" && option.length <= 500),
  // fill: each field is checked on its own, so the message can name it (checkFillFields).
  fields: (value) => Array.isArray(value),
};

// The value a field of a fill may carry, and its kind. Exactly one per field.
const FILL_VALUES = { text: "text", options: "options", checked: "boolean" };

// fill: every field names its control once and carries exactly one value.
// The control to click afterwards is not one of them.
function checkFillFields(fields, submitRef) {
  if (fields.length < 1 || fields.length > MAX_FILL_FIELDS) throw new Error(`fill takes 1-${MAX_FILL_FIELDS} fields.`);
  const refs = new Set();
  fields.forEach((field, index) => {
    const where = `fill: field ${index + 1}`;
    if (!isPlainRecord(field)) throw new Error(`${where} must be an object with a ref and one of text, options or checked.`);
    const { ref, replace, ...values } = field;
    if (!KINDS.ref(ref)) throw new Error(`${where} needs a ref from a snapshot.`);
    if (refs.has(ref)) throw new Error(`${where} repeats ref ${ref}; a control is filled once.`);
    refs.add(ref);
    const [name, ...more] = Object.keys(values);
    if (!name || more.length || !Object.hasOwn(FILL_VALUES, name)) throw new Error(`${where} needs exactly one of text, options or checked, and nothing else.`);
    if (!KINDS[FILL_VALUES[name]](values[name])) throw new Error(`${where}: invalid ${name}.`);
    if (replace !== undefined && (name !== "text" || typeof replace !== "boolean")) throw new Error(`${where}: replace is true or false and goes with text only.`);
  });
  if (submitRef !== undefined && refs.has(submitRef)) throw new Error("fill: submit_ref is the control to click after the fields, not one of them.");
}

// Constraints that span several fields or bound a value's range.
function checkOperationRules(name, args) {
  if (name === "click" || name === "hover") {
    const hasPoint = args.x !== undefined || args.y !== undefined;
    if (args.ref !== undefined ? hasPoint : args.x === undefined || args.y === undefined) {
      throw new Error(`${name} needs either a ref from a snapshot, or both x and y from a screenshot, not both.`);
    }
  }
  if (name === "scroll") {
    if (!scrollsSomewhere(args)) throw new Error("scroll needs a nonzero delta_y or delta_x in CSS pixels (positive is down or right).");
  }
  if (name === "snapshot" && args.max_items !== undefined && (args.max_items < 1 || args.max_items > MAX_SNAPSHOT_ITEMS)) {
    throw new Error(`snapshot max_items must be 1-${MAX_SNAPSHOT_ITEMS}.`);
  }
  if (name === "read" && args.max_chars !== undefined && (args.max_chars < 1 || args.max_chars > MAX_READ_CHARS)) {
    throw new Error(`read max_chars must be 1-${MAX_READ_CHARS}.`);
  }
  if (name === "read") {
    if (args.format !== "table" && (args.save !== undefined || args.links !== undefined)) throw new Error('read: save and links go with format "table".');
    if (args.format === "table" && args.ref === undefined) throw new Error('read with format "table" needs the ref of a table line from a snapshot.');
  }
  if (Object.hasOwn(CATALOG[name].fields, "snapshot") && args.snapshot !== true && (args.query !== undefined || args.links !== undefined)) {
    throw new Error(`${name}: query and links go with snapshot: true.`);
  }
  if (name === "wait_for") {
    checkWaitCondition(args, { label: "wait_for", values: ["text", "text_gone", "url_contains"], flags: ["settled", "download"] });
    if (args.download && args.snapshot !== undefined) throw new Error("wait_for download does not take snapshot.");
    checkWaitTimeout(args, { label: "wait_for", maxMs: MAX_WAIT_MS });
  }
  if (name === "dialog" && args.text !== undefined && args.text.length > 2_000) throw new Error("dialog text is limited to 2,000 characters.");
  if (name === "upload") checkLocalFiles(args.files, "upload");
  if (name === "fill") checkFillFields(args.fields, args.submit_ref);
  if (name === "bookmark") {
    if ((args.tab === undefined) === (args.url === undefined)) throw new Error("bookmark needs either a tab (its page is saved) or a url, not both.");
    if (args.url === "about:blank") throw new Error("bookmark: invalid url.");
  }
}

const catalog = createOperationCatalog({ operations: CATALOG, kinds: KINDS, observing: OBSERVE, rules: checkOperationRules, clipArgumentNames: 40 });

export const BROWSER_OPERATIONS = catalog.names;
// Every argument some operation takes (the tool's schema lists exactly these).
export const BROWSER_FIELDS = catalog.fieldNames();
export const browserOperationEffect = catalog.effect;

// The arguments of one call, checked. `call` is the tool's flat argument
// object ({ operation, tab, ref, ... }); returns { operation, args }.
export function validateBrowserCall(call) {
  if (!isPlainRecord(call)) throw new Error("Browser arguments must be a JSON object.");
  const { operation: name, ...args } = call;
  if (!catalog.has(name)) {
    throw new Error(`Unsupported browser operation: ${typeof name === "string" ? name.slice(0, 40) : "(none)"}. Use one of: ${BROWSER_OPERATIONS.join(", ")}.`);
  }
  return { operation: name, args: catalog.check(name, args) };
}

// One line per operation for the tool description. An action that can
// return the outline is marked + instead of listing those fields.
export function browserOperationGuide() {
  return catalog.guide({ fold: { fields: OUTLINED, mark: "+", applies: (name, fields) => name !== "snapshot" && Object.hasOwn(fields, "snapshot") } });
}
