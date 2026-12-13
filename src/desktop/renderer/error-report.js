// What the window tells main about an error in it (window.wingman.reportRendererError,
// saved as a renderer_error debug pack): where it happened, the error's
// type, and the names and bundle positions of the functions and components
// it passed through. Never its message, a component's props or any text on
// the page: a message can quote a chat, a file or a password.

const MAX_FRAMES = 25;
const MAX_REPORTS = 20;
const NAME = /^[A-Za-z_$][\w$.<>]{0,79}$/;
// "    at Name (file:///C:/.../assets/index.js:12:345)", "    at file:///...:1:2",
// "    in Name" (older React component stacks).
const FRAME = /^\s*(?:at\s+(?:async\s+)?(?:new\s+)?(?:([^\s(]+)(?:\s+\[as [^\]\s]+\])?\s+\()?([^\s()]+?):(\d+):(\d+)\)?|in\s+([^\s(]+))\s*$/;

// The file's name only, without its folder, query or the user's path.
function fileName(url) {
  const name = String(url).split(/[?#]/)[0].split(/[\\/]/).pop();
  return /^[\w.-]{1,80}$/.test(name) ? name : '';
}

function frameOf(line) {
  const match = FRAME.exec(line);
  if (!match) return null;
  const name = match[1] ?? match[5] ?? '';
  const position = match[2] ? fileName(match[2]) : '';
  const shown = NAME.test(name) ? name : '<anonymous>';
  return position ? `${shown} (${position}:${match[3]}:${match[4]})` : shown;
}

// Frames of a stack or React component stack: names and positions only.
// Frames are the lines that end the stack; the message above them (which
// may have several lines, one of them looking like a frame) is never read.
export function stackFrames(stack) {
  if (typeof stack !== 'string') return [];
  const lines = stack.split('\n').filter(line => line.trim());
  const lastOther = lines.findLastIndex(line => !FRAME.test(line) && !/^\s*at\s/.test(line));
  return lines.slice(lastOther + 1).map(frameOf).filter(Boolean).slice(0, MAX_FRAMES);
}

const errorName = error => (typeof error?.name === 'string' && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error');

// kind: component (caught by an error boundary), script (window error) or
// rejection (a promise nobody handled). area: the part of the window.
export function rendererErrorReport({ kind, area, error, componentStack }) {
  return { kind, area, name: errorName(error), frames: stackFrames(error?.stack), components: stackFrames(componentStack) };
}

// At most MAX_REPORTS a page, each different one once: a view that keeps
// failing must not flood main.
const sent = new Set();
export function reportRendererError(details, bridge = globalThis.window?.wingman) {
  try {
    const report = rendererErrorReport(details);
    const key = JSON.stringify(report);
    if (sent.has(key) || sent.size >= MAX_REPORTS) return;
    sent.add(key);
    bridge?.reportRendererError?.(report)?.catch?.(() => {});
  } catch { /* reporting an error must not cause another */ }
}
