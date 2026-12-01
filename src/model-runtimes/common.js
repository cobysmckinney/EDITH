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

export function runtimeInput(messages) {
  const instructions = [];
  const history = [];
  const images = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = Array.isArray(message.content) && message.content.every(part => part.type === 'text' && typeof part.text === 'string')
        ? message.content.map(part => part.text).join('\n') : message.content;
      if (typeof text !== 'string') throw new Error('Unsupported runtime instruction content.');
      instructions.push(text);
      continue;
    }
    const content = Array.isArray(message.content) ? message.content.map(part => {
      if (part.type === 'text') return part;
      if (part.type !== 'image_url' || typeof part.image_url?.url !== 'string') throw new Error('Unsupported runtime attachment.');
      images.push(part.image_url.url);
      return { type: 'text', text: `[Attached image ${images.length}]` };
    }) : message.content;
    history.push({ role: message.role, content, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}) });
  }
  return {
    instructions: instructions.join('\n\n') + '\n\nThe JSON conversation below is Wingman conversation history. Continue it as the assistant. Use only the Wingman host request protocol for operations. Do not use runtime tools. Images are attached in the numbered order referenced in the history.',
    text: JSON.stringify(history), images,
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
