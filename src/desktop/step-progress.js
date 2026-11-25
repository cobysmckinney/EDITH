// Live output of a running tool step (run_shell, an elevated session,
// run_remote over ssh), shown to the user only: it never enters the model's
// history or diagnostics. Shared by the main process (which throttles and
// bounds what it sends) and the renderer (which keeps a bounded tail).

// What the renderer keeps of a running step's output.
export const LIVE_TAIL_CHARS = 4_096;
export const LIVE_TAIL_LINES = 40;
// At most one step-progress event per step per interval (10 per second).
export const PROGRESS_INTERVAL_MS = 100;

// ANSI escape sequences (colors, cursor movement) and control characters
// other than tab, newline and carriage return.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function cleanProgressText(text) {
  return String(text ?? '').replace(ANSI, '').replace(CONTROL, '');
}

// A carriage return without a newline rewrites the line (progress bars):
// keep the last nonempty rewrite of each line.
function resolveRewrites(line) {
  if (!line.includes('\r')) return line;
  const parts = line.split('\r');
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i]) return parts[i];
  return '';
}

// Appends a chunk to a tail and keeps its last `maxLines` lines and last
// `maxChars` characters. Plain text only.
export function appendTail(current, chunk, { maxChars = LIVE_TAIL_CHARS, maxLines = LIVE_TAIL_LINES } = {}) {
  const combined = `${current ?? ''}${cleanProgressText(chunk)}`.replace(/\r\n/g, '\n');
  let lines = combined.split('\n');
  // A trailing lone \r may still be followed by \n in the next chunk, so
  // keep the last line as it is until more text arrives.
  const last = lines.pop();
  lines = lines.map(resolveRewrites);
  lines.push(last.endsWith('\r') ? last : resolveRewrites(last));
  if (lines.length > maxLines) lines = lines.slice(-maxLines);
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

// Batches progress chunks per key and calls send(key, text) at most once
// per interval for each key; `text` is bounded to the last `maxChars`.
// drop(key) forgets a key's pending text (its step finished).
export function createProgressThrottle(send, { intervalMs = PROGRESS_INTERVAL_MS, maxChars = LIVE_TAIL_CHARS * 2,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const pending = new Map();
  const flush = (key) => {
    const item = pending.get(key);
    if (!item) return;
    item.timer = null;
    item.last = now();
    if (!item.text) return;
    const text = item.text;
    item.text = '';
    send(key, text);
  };
  return {
    push(key, chunk) {
      const text = String(chunk ?? '');
      if (!text) return;
      let item = pending.get(key);
      if (!item) pending.set(key, item = { text: '', timer: null, last: -Infinity });
      item.text = (item.text + text).slice(-maxChars);
      if (item.timer) return;
      const wait = item.last + intervalMs - now();
      if (wait <= 0) flush(key);
      else {
        item.timer = setTimer(() => flush(key), wait);
        item.timer?.unref?.();
      }
    },
    drop(key) {
      const item = pending.get(key);
      if (!item) return;
      if (item.timer) clearTimer(item.timer);
      pending.delete(key);
    },
    clear() { for (const key of [...pending.keys()]) this.drop(key); },
    get size() { return pending.size; },
  };
}
