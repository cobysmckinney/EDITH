// Wingman's reviewed Cua surface. Vendor schemas are intentionally not forwarded
// to the provider: they contain variants our host validator cannot enforce.
import { isRecord } from "../is-record.js";
import { createOperationCatalog, operation, isPlainRecord, checkLocalFiles, checkWaitCondition, checkWaitTimeout, COMMON_KINDS, MAX_SCROLL_DELTA,
  scrollsSomewhere } from "../operation-catalog.js";
import { isWebUrl } from "../browser/operations.js";

const OBSERVE = new Set(["status", "capability_profile", "find_window_control", "prepare_window_fill", "read_window_table", "list_apps", "list_windows", "get_screen_size", "get_window_state",
  "get_desktop_state", "get_browser_state", "browser_wait_for", "clipboard_read", "zoom", "verify_state", "wait"]);

// What each operation works on, which decides how it is carried out:
//   screen   native windows or the screen. Refused while the screen is
//            locked: Windows then shows the secure desktop, screenshots come
//            back blank and input does not reach apps.
//   browser  a browser tab, through the browser's DevTools connection.
//   host     neither: status, lists of apps and windows, clipboard, wait.
// Tags: target (the SDK takes the window as an action target, not as
// top-level ids) and sessionless (the SDK tool takes no session).
const screen = (fields, required, tags) => operation(fields, required, { area: "screen", ...tags });
const browser = (fields, required, tags) => operation(fields, required, { area: "browser", ...tags });
const host = (fields, required, tags) => operation(fields, required, { area: "host", ...tags });

// Each operation lists its accepted fields (name -> argument kind) and which
// of them must be present.
const CATALOG = {
  status: host({}),
  capability_profile: host({ window: "handle", target_id: "string", tab_id: "string" }, ["window"]),
  find_window_control: screen({ window: "handle", role: "nonempty", label: "nonempty", max_elements: "uint" }, ["window", "role", "label"]),
  prepare_window_fill: screen({ window: "handle", role: "nonempty", label: "nonempty", max_elements: "uint", snapshot_id: "nonempty" }, ["window", "role", "label"]),
  read_window_table: screen({ window: "handle", label: "nonempty", page_size: "uint", offset: "uint", snapshot_id: "nonempty" }, ["window", "label"]),
  list_apps: host({}),
  list_windows: host({ pid: "uint", on_screen_only: "boolean" }),
  get_screen_size: host({}),
  get_window_state: screen({ window: "handle", include_accessibility_tree: "boolean", include_screenshot: "boolean",
    max_depth: "uint", max_elements: "uint", max_dimension: "uint", query: "string" }, ["window"]),
  get_desktop_state: screen({}),
  wait: host({ ms: "uint" }, ["ms"]),
  click: screen({ window: "handle", x: "number", y: "number", element_token: "string", button: "button", count: "uint",
    delivery_mode: "delivery" }, ["window"], { target: true }),
  drag: screen({ window: "handle", from_x: "number", from_y: "number", to_x: "number", to_y: "number", duration_ms: "uint",
    steps: "uint", button: "button", delivery_mode: "delivery" }, ["window", "from_x", "from_y", "to_x", "to_y"], { target: true }),
  type_text: screen({ window: "handle", text: "string", element_token: "string", x: "number", y: "number",
    delivery_mode: "delivery" }, ["window", "text"], { target: true }),
  set_value: screen({ window: "handle", element_token: "string", value: "string" }, ["window", "element_token", "value"]),
  press_key: screen({ window: "handle", key: "string", delivery_mode: "delivery" }, ["window", "key"], { target: true }),
  hotkey: screen({ window: "handle", keys: "keys", delivery_mode: "delivery" }, ["window", "keys"], { target: true }),
  scroll: screen({ window: "handle", x: "number", y: "number", direction: "direction", amount: "uint", by: "scroll_by",
    delivery_mode: "delivery" }, ["window"], { target: true }),
  clipboard_read: host({}),
  clipboard_write: host({ text: "string" }, ["text"]),
  verify_state: screen({ window: "handle", expect: "predicates", timeout_ms: "uint", stable_samples: "uint",
    include_screenshot: "boolean" }, ["window", "expect"]),
  zoom: screen({ window: "handle", x1: "number", y1: "number", x2: "number", y2: "number" }, ["window", "x1", "y1", "x2", "y2"], { sessionless: true }),
  bring_to_front: screen({ window: "handle" }, ["window"], { sessionless: true }),
  launch_app: screen({ name: "string" }, ["name"], { sessionless: true }),
  browser_prepare: browser({ window: "handle" }, ["window"]),
  get_browser_state: browser({ window: "handle", target_id: "string", tab_id: "string", query: "string",
    include_screenshot: "boolean", continuation: "string" }),
  browser_navigate: browser({ target_id: "string", tab_id: "string", url: "string" }, ["target_id", "tab_id", "url"]),
  browser_click: browser({ target_id: "string", tab_id: "string", ref: "string" }, ["target_id", "tab_id", "ref"]),
  browser_type: browser({ target_id: "string", tab_id: "string", ref: "string", text: "string", replace: "boolean" },
    ["target_id", "tab_id", "ref", "text"]),
  browser_scroll: browser({ target_id: "string", tab_id: "string", ref: "string", x: "number", y: "number",
    delta_x: "number", delta_y: "number" }, ["target_id", "tab_id"]),
  browser_upload: browser({ target_id: "string", tab_id: "string", ref: "string", files: "files" },
    ["target_id", "tab_id", "ref", "files"]),
  browser_wait_for: browser({ target_id: "string", tab_id: "string", text: "nonempty", url_contains: "nonempty",
    settled: "boolean", timeout_ms: "uint" }, ["target_id", "tab_id"]),
};

const oneOf = (...options) => (value) => options.includes(value);
const isKeyName = (key) => typeof key === "string" && key.length > 0 && key.length <= 30;

// verify_state predicates: either {"window":{"exists":true}} or an element
// check {"element":{"selector":{role?,label_contains?}, value_equals?, ...}}.
const ELEMENT_FIELDS = new Set(["selector", "value_equals", "enabled", "selected", "exists"]);
const SELECTOR_FIELDS = new Set(["role", "label_contains"]);

function isValidSelector(selector) {
  return isRecord(selector) && Object.entries(selector).every(([key, part]) =>
    SELECTOR_FIELDS.has(key) && typeof part === "string" && part.length > 0 && part.length <= 200);
}

function isValidElementCheck(element) {
  if (!isRecord(element) || !Object.keys(element).every((key) => ELEMENT_FIELDS.has(key))) return false;
  if (!isValidSelector(element.selector)) return false;
  return (element.value_equals === undefined || typeof element.value_equals === "string")
    && (element.enabled === undefined || typeof element.enabled === "boolean")
    && (element.selected === undefined || typeof element.selected === "boolean")
    && (element.exists === undefined || element.exists === true);
}

function isValidPredicate(predicate) {
  if (!isRecord(predicate) || Object.keys(predicate).length !== 1) return false;
  if (predicate.window) {
    return predicate.window.exists === true && Object.keys(predicate.window).length === 1;
  }
  return isValidElementCheck(predicate.element);
}

// Argument kinds used in CATALOG. Each returns true for an acceptable value.
const KINDS = {
  ...COMMON_KINDS,
  string: (value) => typeof value === "string" && value.length <= 16_000,
  nonempty: (value) => typeof value === "string" && value.length > 0 && value.length <= 200,
  handle: (value) => typeof value === "string" && /^w_[A-Za-z0-9_-]{8,80}$/.test(value),
  number: (value) => typeof value === "number" && Number.isFinite(value),
  direction: oneOf("up", "down", "left", "right"),
  scroll_by: oneOf("line", "page"),
  delivery: oneOf("background", "foreground"),
  keys: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 6 && value.every(isKeyName),
  predicates: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 8 && value.every(isValidPredicate),
};

for (const [name, entry] of Object.entries(CATALOG)) {
  if (!["screen", "browser", "host"].includes(entry.tags.area)) throw new Error(`${name}: say what it works on (screen, browser or host).`);
}
const catalog = createOperationCatalog({ operations: CATALOG, kinds: KINDS, observing: OBSERVE, rules: checkOperationRules });

export const CUA_OPERATIONS = catalog.names;
export const CUA_OBSERVING_OPERATIONS = OBSERVE;
export const SCREEN_OPERATIONS = catalog.select((tags) => tags.area === "screen");
export const CUA_BROWSER_OPERATIONS = catalog.select((tags) => tags.area === "browser");
export const ACTION_TARGET_OPERATIONS = catalog.select((tags) => tags.target === true);
export const SESSIONLESS_OPERATIONS = catalog.select((tags) => tags.sessionless === true);

// For the tool description. A field's kind is shown unless it is string.
export function computerOperationGuide() {
  return catalog.guide({ showKind: (kind) => kind !== "string" });
}

export function computerOperationEffect(operation) {
  if (!catalog.has(operation)) throw new Error(`Unsupported Cua operation: ${operation}.`);
  return catalog.effect(operation);
}

// Browser-tab actions cannot use a window-only verify_state as exact-tab proof.
export function validateComputerExpectation(operation, args, expect) {
  if (expect === undefined) return;
  if (computerOperationEffect(operation) !== 'mutating' || !args.window) {
    throw new Error('Computer expect requires a mutating window-targeted action.');
  }
  validateComputerOperation('verify_state', { window: args.window, expect });
}

// Cua's browser_pointer scrolls at an exact page ref or viewport point; it
// refuses a scroll with neither, so Wingman rejects that before dispatch.
function checkBrowserScroll(args) {
  const hasPoint = args.x !== undefined || args.y !== undefined;
  if (args.ref !== undefined ? hasPoint || !args.ref : args.x === undefined || args.y === undefined) {
    throw new Error("browser_scroll needs either a ref or both x and y, not both.");
  }
  if (!scrollsSomewhere(args) || [args.delta_x ?? 0, args.delta_y ?? 0].some((delta) => Math.abs(delta) > MAX_SCROLL_DELTA)) {
    throw new Error("browser_scroll needs a nonzero delta_x or delta_y of at most 20000 CSS pixels.");
  }
}

// Constraints that span several fields or bound a value's range.
function checkOperationRules(operation, args) {
  if (operation === "read_window_table" && ((args.page_size !== undefined && (args.page_size < 1 || args.page_size > 20))
      || (args.offset !== undefined && args.offset > 0 && !args.snapshot_id)
      || (args.snapshot_id !== undefined && args.snapshot_id.length > 200))) {
    throw new Error("read_window_table requires page_size 1-20 and snapshot_id for an offset page (max 200 characters).");
  }
  if (["find_window_control", "prepare_window_fill"].includes(operation) && args.max_elements !== undefined
      && (args.max_elements < 1 || args.max_elements > 500)) {
    throw new Error(`${operation} max_elements must be 1-500.`);
  }
  if (operation === "get_window_state" && args.include_accessibility_tree === false && args.include_screenshot === false) {
    throw new Error("get_window_state needs at least one observation mode.");
  }
  if (operation === "click" && !args.element_token && (!Number.isFinite(args.x) || !Number.isFinite(args.y))) {
    throw new Error("click needs an element_token or x and y from a current observation.");
  }
  if (operation === "scroll" && (!args.direction || (args.amount !== undefined && (args.amount < 1 || args.amount > 50)))) {
    throw new Error("scroll needs a direction and an amount from 1 to 50.");
  }
  if (operation === "verify_state") {
    const timeoutTooLong = args.timeout_ms !== undefined && args.timeout_ms > 10_000;
    const samplesOutOfRange = args.stable_samples !== undefined && (args.stable_samples < 1 || args.stable_samples > 5);
    if (timeoutTooLong || samplesOutOfRange) throw new Error("verify_state limits: timeout_ms <= 10000 and stable_samples 1-5.");
  }
  if (operation === "zoom" && (args.x2 <= args.x1 || args.y2 <= args.y1)) {
    throw new Error("zoom needs positive rectangle dimensions.");
  }
  if (operation === "wait" && args.ms > 10_000) {
    throw new Error("wait is limited to 10,000 ms.");
  }
  // The user's own browser: a web address or the blank page, never other
  // about: pages (settings, saved passwords, crash pages).
  if (operation === "browser_navigate" && !isWebUrl(args.url)) {
    throw new Error("browser_navigate needs an http or https URL, or about:blank.");
  }
  if (operation === "browser_scroll") checkBrowserScroll(args);
  // Cua assigns files to an exact <input type=file> ref through CDP and
  // rejects symlinks and non-regular files itself; Wingman checks the same
  // before dispatch so a bad path is never sent.
  if (operation === "browser_upload") checkLocalFiles(args.files, "browser_upload");
  if (operation === "browser_wait_for") {
    checkWaitCondition(args, { label: "browser_wait_for", values: ["text", "url_contains"], flags: ["settled"] });
    checkWaitTimeout(args, { label: "browser_wait_for", maxMs: 10_000 });
  }
  if (operation === "get_browser_state" && !args.window && !args.target_id) {
    throw new Error("get_browser_state needs a window handle or target_id.");
  }
}

export function validateComputerOperation(operation, args) {
  if (!catalog.has(operation)) throw new Error(`Unsupported Cua operation: ${operation}.`);
  if (!isPlainRecord(args)) throw new Error("Computer arguments must be a JSON object.");
  return catalog.check(operation, args);
}
