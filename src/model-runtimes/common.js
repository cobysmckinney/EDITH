// Vendor runtimes own credentials. Wingman only passes conversation input and
// accepts a complete reply; host operations still use Wingman's bridge parser.
export const RUNTIME_KINDS = ['api', 'codex', 'claude'];
export function runtimeKind(value = 'api') {
  if (!RUNTIME_KINDS.includes(value)) throw new Error('Choose API, Codex, or Claude Code.');
  return value;
}

export function runtimeEnvironment(kind, env = process.env) {
  const result = { ...env, ELECTRON_RUN_AS_NODE: '1' };
  // Selecting a local sign-in must not silently use an inherited paid API key
  // or a custom API gateway instead. Keep HOME/CODEX_HOME/CLAUDE_CONFIG_DIR.
  for (const key of ['API_KEY', 'API_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete result[key];
  if (kind === 'claude') delete result.CLAUDECODE;
  return result;
}

// The part of a request's final message that changes every step (the turn
// context), as the request builder marks it for a sign-in runtime
// (turnTail "part", src/model-profiles.js). Everything before it is history
// the next request repeats unchanged.
export const TURN_TAIL = 'wingman_turn_tail';

// A message's parts as text; attached images become numbered references,
// collected in `images`.
function partsText(parts, images) {
  return parts.map(part => {
    if (part.type === 'text' && typeof part.text === 'string') return part.text;
    if (part.type !== 'image_url' || typeof part.image_url?.url !== 'string') throw new Error('Unsupported runtime attachment.');
    images.push(part.image_url.url);
    return `[Attached image ${images.length}]`;
  }).join('');
}

// The runtime's input: system and developer messages become its
// instructions (its system prompt, which the runtime caches), the rest the
// transcript, with the turn context after it.
export function runtimeInput(messages) {
  const instructions = [];
  const history = [];
  const images = [];
  let tail = '';
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = Array.isArray(message.content) && message.content.every(part => part.type === 'text' && typeof part.text === 'string')
        ? message.content.map(part => part.text).join('\n') : message.content;
      if (typeof text !== 'string') throw new Error('Unsupported runtime instruction content.');
      instructions.push(text);
      continue;
    }
    let content = message.content;
    if (Array.isArray(content)) {
      const at = content.findIndex(part => part?.[TURN_TAIL]);
      const own = at < 0 ? content : content.slice(0, at);
      // One string, as the message is when it is not the last one: the
      // history reads the same from one request to the next.
      content = partsText(own, images);
      if (at >= 0) tail += partsText(message.content.slice(at), images);
      if (at === 0) continue;
    }
    history.push({ role: message.role, content, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}) });
  }
  return {
    instructions: instructions.join('\n\n') + '\n\nThe JSON conversation below is Wingman conversation history' +
      (tail ? ", followed by Wingman's turn context for the next step" : '') + '. Continue it as the assistant. ' +
      'Use only the Wingman host request protocol for operations. Do not use runtime tools. Images are attached in the numbered order referenced in the history.',
    text: JSON.stringify(history) + (tail ? `\n\n${tail}` : ''), images,
  };
}

// Settles like `promise`, or rejects with the signal's reason if it aborts first.
export function orAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { promise.catch(() => {}); return reject(signal.reason); }
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
