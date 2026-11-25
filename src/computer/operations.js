// EDITH's reviewed Cua surface. Vendor schemas are intentionally not forwarded
// to the provider: they contain variants our host validator cannot enforce.
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";

const OBSERVE = new Set(["status", "capability_profile", "find_window_control", "prepare_window_fill", "read_window_table", "list_apps", "list_windows", "get_screen_size", "get_window_state",
  "get_desktop_state", "get_browser_state", "browser_wait_for", "clipboard_read", "zoom", "verify_state", "wait"]);

// Each operation lists its accepted fields (name -> argument kind) and which
// of them must be present.
const operation = (fields, required = []) => ({ fields, required });
const CATALOG = {
  status: operation({}),
  capability_profile: operation({ window: "handle", target_id: "string", tab_id: "string" }, ["window"]),
  find_window_control: operation({ window: "handle", role: "nonempty", label: "nonempty", max_elements: "uint" }, ["window", "role", "label"]),
  prepare_window_fill: operation({ window: "handle", role: "nonempty", label: "nonempty", max_elements: "uint", snapshot_id: "nonempty" }, ["window", "role", "label"]),
  read_window_table: operation({ window: "handle", label: "nonempty", page_size: "uint", offset: "uint", snapshot_id: "nonempty" }, ["window", "label"]),
  list_apps: operation({}),
  list_windows: operation({ pid: "uint", on_screen_only: "boolean" }),
  get_screen_size: operation({}),
  get_window_state: operation({ window: "handle", include_accessibility_tree: "boolean", include_screenshot: "boolean",
    max_depth: "uint", max_elements: "uint", max_dimension: "uint", query: "string" }, ["window"]),
  get_desktop_state: operation({}),
  wait: operation({ ms: "uint" }, ["ms"]),
  click: operation({ window: "handle", x: "number", y: "number", element_token: "string", button: "button", count: "uint",
    delivery_mode: "delivery" }, ["window"]),
  drag: operation({ window: "handle", from_x: "number", from_y: "number", to_x: "number", to_y: "number", duration_ms: "uint",
    steps: "uint", button: "button", delivery_mode: "delivery" }, ["window", "from_x", "from_y", "to_x", "to_y"]),
  type_text: operation({ window: "handle", text: "string", element_token: "string", x: "number", y: "number",
    delivery_mode: "delivery" }, ["window", "text"]),
  set_value: operation({ window: "handle", element_token: "string", value: "string" }, ["window", "element_token", "value"]),
  press_key: operation({ window: "handle", key: "string", delivery_mode: "delivery" }, ["window", "key"]),
  hotkey: operation({ window: "handle", keys: "keys", delivery_mode: "delivery" }, ["window", "keys"]),
  scroll: operation({ window: "handle", x: "number", y: "number", direction: "direction", amount: "uint", by: "scroll_by",
    delivery_mode: "delivery" }, ["window"]),
  clipboard_read: operation({}),
  clipboard_write: operation({ text: "string" }, ["text"]),
  verify_state: operation({ window: "handle", expect: "predicates", timeout_ms: "uint", stable_samples: "uint",
    include_screenshot: "boolean" }, ["window", "expect"]),
  zoom: operation({ window: "handle", x1: "number", y1: "number", x2: "number", y2: "number" }, ["window", "x1", "y1", "x2", "y2"]),
  bring_to_front: operation({ window: "handle" }, ["window"]),
  launch_app: operation({ name: "string" }, ["name"]),
  browser_prepare: operation({ window: "handle" }, ["window"]),
  get_browser_state: operation({ window: "handle", target_id: "string", tab_id: "string", query: "string",
    include_screenshot: "boolean", continuation: "string" }),
  browser_navigate: operation({ target_id: "string", tab_id: "string", url: "string" }, ["target_id", "tab_id", "url"]),
  browser_click: operation({ target_id: "string", tab_id: "string", ref: "string" }, ["target_id", "tab_id", "ref"]),
  browser_type: operation({ target_id: "string", tab_id: "string", ref: "string", text: "string", replace: "boolean" },
    ["target_id", "tab_id", "ref", "text"]),
  browser_scroll: operation({ target_id: "string", tab_id: "string", ref: "string", x: "number", y: "number",
    delta_x: "number", delta_y: "number" }, ["target_id", "tab_id"]),
  browser_upload: operation({ target_id: "string", tab_id: "string", ref: "string", files: "files" },
    ["target_id", "tab_id", "ref", "files"]),
  browser_wait_for: operation({ target_id: "string", tab_id: "string", text: "nonempty", url_contains: "nonempty",
    settled: "boolean", timeout_ms: "uint" }, ["target_id", "tab_id"]),
};

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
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
  string: (value) => typeof value === "string" && value.length <= 16_000,
  nonempty: (value) => typeof value === "string" && value.length > 0 && value.length <= 200,
  handle: (value) => typeof value === "string" && /^w_[A-Za-z0-9_-]{8,80}$/.test(value),
  number: (value) => typeof value === "number" && Number.isFinite(value),
  uint: (value) => Number.isSafeInteger(value) && value >= 0,
  boolean: (value) => typeof value === "boolean",
  button: oneOf("left", "right", "middle"),
  direction: oneOf("up", "down", "left", "right"),
  scroll_by: oneOf("line", "page"),
  delivery: oneOf("background", "foreground"),
  keys: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 6 && value.every(isKeyName),
  predicates: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 8 && value.every(isValidPredicate),
  files: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 32
    && value.every((path) => typeof path === "string" && path.length > 0 && path.length <= 4_096),
};

export const CUA_OPERATIONS = Object.freeze(Object.keys(CATALOG));
export const CUA_OBSERVING_OPERATIONS = OBSERVE;

export function computerOperationGuide() {
  return Object.entries(CATALOG).map(([name, { fields }]) =>
    `${name}(${Object.entries(fields).map(([field, kind]) => `${field}:${kind}`).join(", ")})`).join("; ");
}

export function computerOperationEffect(operation) {
  if (!Object.hasOwn(CATALOG, operation)) throw new Error(`Unsupported Cua operation: ${operation}.`);
  return OBSERVE.has(operation) ? "read-only" : "mutating";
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
// refuses a scroll with neither, so EDITH rejects that before dispatch.
const MAX_SCROLL_DELTA = 20_000;
function checkBrowserScroll(args) {
  const hasPoint = args.x !== undefined || args.y !== undefined;
  if (args.ref !== undefined ? hasPoint || !args.ref : args.x === undefined || args.y === undefined) {
    throw new Error("browser_scroll needs either a ref or both x and y, not both.");
  }
  const deltas = [args.delta_x ?? 0, args.delta_y ?? 0];
  if (deltas.every((delta) => delta === 0) || deltas.some((delta) => Math.abs(delta) > MAX_SCROLL_DELTA)) {
    throw new Error("browser_scroll needs a nonzero delta_x or delta_y of at most 20000 CSS pixels.");
  }
}

// Cua assigns files to an exact <input type=file> ref through CDP and rejects
// symlinks and non-regular files itself; EDITH checks the same before dispatch
// so a bad path is never sent. Messages name the file by position only:
// local paths stay out of results and diagnostics.
function checkUploadFiles(files) {
  if (new Set(files).size !== files.length) throw new Error("browser_upload: files must not repeat.");
  files.forEach((path, index) => {
    if (!isAbsolute(path)) throw new Error(`browser_upload: file ${index + 1} must be an absolute path.`);
    let stats;
    try { stats = lstatSync(path); } catch { throw new Error(`browser_upload: file ${index + 1} does not exist or cannot be read.`); }
    if (!stats.isFile()) throw new Error(`browser_upload: file ${index + 1} must be a regular file, not a folder or link.`);
  });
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
  if (operation === "browser_navigate" && !/^(https?:\/\/|about:)/i.test(args.url)) {
    throw new Error("browser_navigate needs an http, https, or about URL.");
  }
  if (operation === "browser_scroll") checkBrowserScroll(args);
  if (operation === "browser_upload") checkUploadFiles(args.files);
  if (operation === "browser_wait_for") {
    const conditions = [args.text !== undefined, args.url_contains !== undefined, args.settled !== undefined];
    if (conditions.filter(Boolean).length !== 1 || args.settled === false) {
      throw new Error("browser_wait_for needs exactly one condition: text, url_contains or settled:true.");
    }
    if (args.timeout_ms !== undefined && (args.timeout_ms < 1 || args.timeout_ms > 10_000)) {
      throw new Error("browser_wait_for timeout_ms must be 1-10000.");
    }
  }
  if (operation === "get_browser_state" && !args.window && !args.target_id) {
    throw new Error("get_browser_state needs a window handle or target_id.");
  }
}

export function validateComputerOperation(operation, args) {
  if (!Object.hasOwn(CATALOG, operation)) throw new Error(`Unsupported Cua operation: ${operation}.`);
  if (!isRecord(args) || Object.getPrototypeOf(args) !== Object.prototype) {
    throw new Error("Computer arguments must be a JSON object.");
  }
  const { fields, required } = CATALOG[operation];
  for (const [name, value] of Object.entries(args)) {
    const kind = fields[name];
    if (!kind) throw new Error(`${operation}: unknown argument ${name}.`);
    if (!KINDS[kind](value)) throw new Error(`${operation}: invalid ${name}.`);
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new Error(`${operation}: missing ${key}.`);
  }
  checkOperationRules(operation, args);
  return args;
}
