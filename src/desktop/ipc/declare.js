// How the method tables (src/desktop/ipc/<domain>.js) are written. Each
// helper returns plain data: scripts/build-ipc.js writes it into the
// preload as it is, and main checks calls against the same data
// (checkArguments in ./contract.js).

// Checks: [name, options] pairs that ./contract.js CHECKS runs.
export const v = Object.freeze({
  boolean: () => ['boolean'],
  // { min, max, nonBlank, pattern } (pattern: a name in contract.js ID_PATTERNS).
  string: (options) => (options ? ['string', options] : ['string']),
  // { min, max, safe: false for any integer }
  integer: (options) => (options ? ['integer', options] : ['integer']),
  oneOf: (...choices) => ['oneOf', choices],
  nullOr: (inner) => ['nullOr', inner],
  plainObject: () => ['plainObject'],
  bounds: () => ['bounds'],
  bookmarkFields: () => ['bookmarkFields'],
  signIn: () => ['signIn'],
  credential: () => ['credential'],
  errorReport: () => ['errorReport'],
  scriptImport: () => ['scriptImport'],
  samples: () => ['samples'],
  botInvites: max => ['botInvites', max],
  restartRestore: () => ['restartRestore'],
});

// One parameter. check: a check from `v`, or null when main alone decides.
// options: default (a JSON value used for undefined), optional (undefined
// passes and is not sent), message (its own refusal), last (checked after
// the others), shape ([name, options] of contract.js SHAPES), prepare (a
// preload-only step).
export function arg(name, check = null, options = {}) {
  return Object.freeze({ name, ...(check ? { check } : {}), ...options });
}

// The chat a call addresses: checked last, refused as "Invalid chat.".
export const chat = (options = {}) => arg('chatId', v.string({ pattern: 'CHAT_ID' }), { message: 'Invalid chat.', last: true, ...options });
// A tab of Orion's browser: checked last, refused as "Invalid tab.".
export const tab = () => arg('tabId', v.string({ pattern: 'TAB_ID' }), { message: 'Invalid tab.', last: true });
// An artifact of the chat named before it.
export const artifact = () => arg('id', v.string({ pattern: 'ARTIFACT_ID' }), { message: 'Invalid artifact.' });

// A method of window.orion: its dotted path there ("chats.settle"), the
// channel main handles (without the bridge's prefix), and
//   params   its parameters, in order;
//   invalid  the refusal when a check without its own message fails;
//   rules    checks across parameters ([name, ...options] of contract.js RULES);
//   doc      its row in a PROTOCOL.md table: { table, returns?, notes?,
//            signature? (when the parameters read better spelled out),
//            joinPrevious? (shares the row above) }.
export function method(path, channel, { params = [], invalid, rules, doc } = {}) {
  return Object.freeze({
    path, channel, params: Object.freeze(params),
    ...(invalid ? { invalid } : {}), ...(rules ? { rules } : {}), ...(doc ? { doc } : {}),
  });
}

// A documented family shares its table and its path on window.orion.
// A blank scope means a top-level method. Keep wire channels explicit.
export function methodsFor(table, scope = table) {
  return (name, channel, { params, invalid, rules, ...row }) => {
    const path = scope ? `${scope}.${name}` : name;
    for (const key of Object.keys(row)) {
      if (!['returns', 'notes', 'signature', 'joinPrevious'].includes(key)) throw new Error(`${path}: unknown field ${key}`);
    }
    return method(path, channel, { params, invalid, rules, doc: { table, ...row } });
  };
}

// window.orion.chats.onEvent: a subscription to the event channel, not a call.
export function events(path, { doc } = {}) {
  return Object.freeze({ path, events: true, params: Object.freeze([arg('cb')]), ...(doc ? { doc } : {}) });
}
