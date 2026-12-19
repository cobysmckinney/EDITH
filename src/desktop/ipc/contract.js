// What both ends of the desktop bridge share: the names the window and main
// use for it, the id formats, and the checks every method's arguments pass
// before its handler runs. main.js imports this module; scripts/build-ipc.js
// copies it unchanged (only `export` is dropped) into the sandboxed preload,
// which cannot import. So it imports nothing, and every name it uses is
// defined here or built into JavaScript.
//
// A method's declaration (src/desktop/ipc/<domain>.js) is plain data:
//   { path, channel, params: [{ name, check?, message?, default?, optional?,
//     last?, prepare?, shape? }], invalid, rules? }
// check and shape are [name, options?]; prepare is a preload-only step that
// turns what the page passed into what is sent (dropped files into paths).

// The bridge's names: the renderer's window.orion and its channels (#766;
// there is no alias under the old name). They are written nowhere else.
export const BRIDGE_NAME = 'orion';
export const CHANNEL_PREFIX = 'orion:';
export const EVENT_CHANNEL = 'orion:event';

// Id formats. test/desktop-ipc-parity.test.js pins them to the main
// process's own (src/desktop/ids.js, src/artifacts/store.js).
export const CHAT_ID = /^chat-[0-9a-f]{12}$/;
export const BOT_ID = /^[a-f0-9]{8}$/;
export const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const CHANGE_ID = /^CHG-\d{8}-\d{3,}$/;
export const TAB_ID = /^t[1-9][0-9]{0,5}$/;
export const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;
export const BOOKMARK_ID = /^b[1-9][0-9]{0,8}$/;
export const DOWNLOAD_ID = /^d[1-9][0-9]{0,8}$/;
export const CERTIFICATE_REQUEST_ID = /^c[1-9][0-9]{0,8}$/;
export const HELP_TOPIC_ID = /^[a-z0-9-]{1,64}$/;
export const IMPORT_TOKEN = /^[0-9a-f]{32}$/;
export const PERMISSION_RULE_ID = /^[0-9a-f]{16}$/;
export const ERROR_AREA = /^[a-z][a-z-]{0,29}$/;
export const ID_PATTERNS = Object.freeze({
  CHAT_ID, BOT_ID, SCRIPT_NAME, CHANGE_ID, TAB_ID, ARTIFACT_ID, BOOKMARK_ID, DOWNLOAD_ID,
  CERTIFICATE_REQUEST_ID, HELP_TOPIC_ID, IMPORT_TOKEN, PERMISSION_RULE_ID,
});

// A dictation recording: 16 kHz mono samples, at most five minutes.
export const MAX_DICTATION_SAMPLES = 16000 * 300;
export const BOUNDS_KEYS = ['x', 'y', 'width', 'height'];
export const MAX_BOUNDS = 20000;
// The fields a bookmark's editor sets, with their longest length.
export const BOOKMARK_FIELDS = Object.freeze({ title: 200, note: 300, folder: 60 });
export const RENDERER_ERROR_KINDS = ['component', 'script', 'rejection'];
export const SIGN_IN_CLOUDS = ['Global', 'USGov', 'USGovDoD'];
export const SIGN_IN_METHODS = ['browser', 'device_code'];
// What Restart hands the next window: the open chat and its message box's
// text, at most this long (src/desktop/restart-restore-store.js).
export const MAX_RESTORE_TEXT = 100_000;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// An error report's frame names: at most 25, each at most 200 characters.
const validFrames = list => Array.isArray(list) && list.length <= 25 && list.every(frame => typeof frame === 'string' && frame.length <= 200);

// check name -> (value, options) => boolean
export const CHECKS = Object.freeze({
  boolean: value => typeof value === 'boolean',
  // options: min/max length, nonBlank (more than white space), pattern (a name in ID_PATTERNS).
  string: (value, { min, max, nonBlank, pattern } = {}) => typeof value === 'string'
    && (!nonBlank || value.trim() !== '')
    && (min === undefined || value.length >= min) && (max === undefined || value.length <= max)
    && (pattern === undefined || ID_PATTERNS[pattern].test(value)),
  // A safe integer (any integer with safe: false), within min and max.
  integer: (value, { min, max, safe = true } = {}) => (safe ? Number.isSafeInteger(value) : Number.isInteger(value))
    && (min === undefined || value >= min) && (max === undefined || value <= max),
  oneOf: (value, choices) => choices.includes(value),
  nullOr: (value, inner) => value === null || passes(inner, value),
  plainObject: value => isPlainObject(value),
  // Where a panel shows its page, in window coordinates; null hides it.
  bounds: value => value === null || (Boolean(value) && typeof value === 'object'
    && BOUNDS_KEYS.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= MAX_BOUNDS)),
  bookmarkFields: value => isPlainObject(value)
    && Object.entries(value).every(([key, text]) => Object.hasOwn(BOOKMARK_FIELDS, key) && typeof text === 'string' && text.length <= BOOKMARK_FIELDS[key]),
  // A sign-in request from Settings, Accounts: a cloud, optionally a tenant,
  // a method and whether to ask only for permissions already granted.
  signIn: value => isPlainObject(value) && SIGN_IN_CLOUDS.includes(value.cloud)
    && (value.tenant === undefined || (typeof value.tenant === 'string' && value.tenant.length <= 253))
    && (value.method === undefined || SIGN_IN_METHODS.includes(value.method))
    && (value.grantedOnly === undefined || typeof value.grantedOnly === 'boolean'),
  // A secure credential prompt's answer: { username, password } (strings), or null to cancel.
  credential: value => value === null
    || (Boolean(value) && typeof value === 'object' && typeof value.username === 'string' && typeof value.password === 'string'),
  // An error the window caught (src/desktop/renderer/error-report.js): where,
  // the error's type, and frame names only; main checks every frame again.
  errorReport: value => Boolean(value) && typeof value === 'object' && RENDERER_ERROR_KINDS.includes(value.kind)
    && typeof value.area === 'string' && ERROR_AREA.test(value.area)
    && typeof value.name === 'string' && value.name.length <= 40 && validFrames(value.frames) && validFrames(value.components),
  scriptImport: value => Boolean(value) && typeof value === 'object' && typeof value.name === 'string' && SCRIPT_NAME.test(value.name)
    && typeof value.description === 'string' && value.description.length <= 2000,
  botInvites: (ids, max) => Array.isArray(ids) && ids.length <= max && new Set(ids).size === ids.length
    && ids.every(id => id === 'main' || (typeof id === 'string' && BOT_ID.test(id))),
  samples: value => value instanceof Float32Array && value.length > 0 && value.length <= MAX_DICTATION_SAMPLES,
  // What Restart hands the next window: null, or { chatId, text }.
  restartRestore: value => value === null || (isPlainObject(value) && typeof value.chatId === 'string' && CHAT_ID.test(value.chatId)
    && typeof value.text === 'string' && value.text.length <= MAX_RESTORE_TEXT),
});

// shape name -> (value, options) => the value sent on: a copy with only the
// fields the method takes, so nothing else the page attached travels.
export const SHAPES = Object.freeze({
  copy: value => ({ ...value }),
  bounds: value => (value === null ? null : { x: value.x, y: value.y, width: value.width, height: value.height }),
  credential: value => (value === null ? null : { username: value.username, password: value.password }),
  errorReport: value => ({ kind: value.kind, area: value.area, name: value.name, frames: [...value.frames], components: [...value.components] }),
  scriptImport: value => ({ name: value.name, description: value.description, overwrite: value.overwrite === true }),
  dictationOptions: value => ({ draft: value?.draft === true }),
  restartRestore: value => (value === null ? null : { chatId: value.chatId, text: value.text }),
  // Text of at most max characters, or null for anything else.
  textOrNull: (value, { max }) => (typeof value === 'string' && value.length <= max ? value : null),
});

// rule name -> (values by parameter name, ...options) => boolean: checks
// that need more than one argument.
export const RULES = Object.freeze({
  // `param` may be other than null only when `other` is `value`.
  nullUnless: (values, param, other, value) => values[param] === null || values[other] === value,
});

export function passes([name, options], value) {
  const check = CHECKS[name];
  if (!check) throw new Error(`Unknown check ${name}.`);
  return check(value, options);
}

// A default is a JSON value; each call gets its own copy.
const defaultOf = param => JSON.parse(JSON.stringify(param.default));

// The arguments a method's handler receives, from the ones it was called
// with: defaults filled in, every check passed, values shaped. Throws an
// Error with the method's message (or the parameter's own) on the first
// failed check; the chat or tab an argument names is checked last. The
// preload passes `prepares` (its own steps); main has already received
// prepared values.
export function checkArguments(method, args, prepares = null) {
  const params = method.params;
  const values = params.map((param, index) => {
    let value = args[index];
    if (value === undefined && Object.hasOwn(param, 'default')) value = defaultOf(param);
    if (prepares && param.prepare) value = prepares[param.prepare](value);
    return value;
  });
  const fail = param => { throw new Error(param?.message ?? method.invalid ?? 'Invalid request.'); };
  const checkParam = (param, index) => {
    if (!param.check || (param.optional && values[index] === undefined)) return;
    if (!passes(param.check, values[index])) fail(param);
  };
  params.forEach((param, index) => { if (!param.last) checkParam(param, index); });
  if (method.rules) {
    const named = Object.fromEntries(params.map((param, index) => [param.name, values[index]]));
    for (const [name, ...options] of method.rules) if (!RULES[name](named, ...options)) fail(null);
  }
  params.forEach((param, index) => { if (param.last) checkParam(param, index); });
  const shaped = values.map((value, index) => {
    const shape = params[index].shape;
    return shape && !(params[index].optional && value === undefined) ? SHAPES[shape[0]](value, shape[1]) : value;
  });
  while (shaped.length && shaped.at(-1) === undefined && params[shaped.length - 1].optional) shaped.pop();
  return shaped;
}
