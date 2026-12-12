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

// The transcript is plain text, one section per message under a label line
// (#790). A line inside a message that reads like a label is escaped, so a
// page or a file cannot start a message of its own.
const LABELS = { user: 'user', assistant: 'assistant', tool: 'tool result' };
const LABEL_LINE = /^(?=### (?:user|assistant|tool result)[ \t\r]*$)/gim;
const label = role => `### ${LABELS[role] ?? 'user'}\n`;

// A message's own text: what it says, its recorded tool calls (arguments as
// JSON), and the call a tool result answers.
function messageText(message, parts, images) {
  let text = parts ? partsText(parts, images) : String(message.content ?? '');
  if (message.tool_calls?.length) {
    text += (text ? '\n' : '') + message.tool_calls.map(call => `Tool call ${call.id}: ${call.function?.name}(${call.function?.arguments ?? ''})`).join('\n');
  }
  if (message.tool_call_id) text = `Result of ${message.tool_call_id}:\n${text}`;
  return text.replace(LABEL_LINE, '\\');
}

function instructionText(message) {
  const text = Array.isArray(message.content) && message.content.every(part => part.type === 'text' && typeof part.text === 'string')
    ? message.content.map(part => part.text).join('\n') : message.content;
  if (typeof text !== 'string') throw new Error('Unsupported runtime instruction content.');
  return text;
}

// The runtime's input:
//   instructions  system and developer messages: the runtime's system
//                 prompt, which it caches
//   blocks        the transcript, one block per message, then the turn
//                 context; `cache` marks the last block the next request
//                 repeats unchanged (a runtime that sets cache breakpoints
//                 sets one there)
//   text          the blocks as one text
//   images        attached images, in the order the transcript numbers them
export function runtimeInput(messages) {
  const instructions = [];
  const images = [];
  const sections = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      instructions.push(instructionText(message));
      continue;
    }
    const parts = Array.isArray(message.content) ? message.content : null;
    const at = parts ? parts.findIndex(part => part?.[TURN_TAIL]) : -1;
    if (at !== 0) sections.push({ text: label(message.role) + messageText(message, at < 0 ? parts : parts.slice(0, at), images) });
    if (at >= 0) sections.push({ text: (at === 0 ? label(message.role) : '') + partsText(parts.slice(at), images), tail: true });
  }
  const tailAt = sections.findIndex(section => section.tail);
  // Each block but the last ends in a blank line, so the blocks read as one
  // text and a block reads the same whether or not it is followed by more.
  const blocks = sections.map((section, index) => ({
    text: index < sections.length - 1 ? `${section.text}\n\n` : section.text,
    ...(index === tailAt - 1 ? { cache: true } : {}),
  }));
  return {
    instructions: instructions.join('\n\n') + '\n\nThe conversation below is Wingman conversation history, one section per message, ' +
      `each headed by a ### user or ### assistant line${tailAt >= 0 ? "; Wingman's turn context for the next step comes last" : ''}. Continue it as the ` +
      'assistant: write only your next message, without a heading. Use only the Wingman host request protocol for operations. ' +
      'Do not use runtime tools. Images are attached in the numbered order referenced in the history.',
    blocks, text: blocks.map(block => block.text).join(''), images,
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
