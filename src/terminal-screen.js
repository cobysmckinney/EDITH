import { constants as osConstants } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { terminalText } from "./ui-helpers.js";

const SGR = /(\x1b\[[0-9;]*m)/;
// Two cells: the East Asian Wide and Fullwidth ranges (Hangul Jamo, CJK and
// its extensions up to U+3FFFD, Hangul, compatibility and vertical forms,
// fullwidth forms and signs, historic kana) and emoji.
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\u{1B000}-\u{1B2FF}\u{20000}-\u{3FFFD}]|\p{Extended_Pictographic}/u;
const cellWidth = (char) => /\p{Mark}/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1;

// Wrapping state: finished rows, plus the row being filled and the SGR styles
// carried into the next row.
const newWrapState = () => ({ rows: [], row: "", cells: 0, style: "" });

// Wrap by terminal cells while carrying our own SGR styles across rows. Text
// may be fed in pieces: the result is the same as wrapping it all at once.
function wrapInto(state, text, width) {
  for (const token of String(text).replace(/\t/g, "    ").match(/\x1b\[[0-9;]*m|[^]/gu) || []) {
    if (token.startsWith("\x1b[")) {
      state.style = token === "\x1b[0m" ? "" : state.style + token;
      state.row += token;
    } else if (token === "\n") {
      state.rows.push(state.row + "\x1b[0m"); state.row = state.style; state.cells = 0;
    } else {
      const size = cellWidth(token);
      if (state.cells + size > width) { state.rows.push(state.row + "\x1b[0m"); state.row = state.style; state.cells = 0; }
      state.row += token; state.cells += size;
    }
  }
}

export function terminalRows(text, width) {
  const state = newWrapState();
  wrapInto(state, text, width);
  state.rows.push(state.row + "\x1b[0m");
  return state.rows;
}

// Wrapped rows of a transcript that only grows at the end. Only text appended
// since the last call is wrapped; a width change or reset() (after trimming
// the transcript's start) starts over. rows(transcript, preview, width) gives
// terminalRows(transcript + preview, width), without the empty last row when
// that text ends in a newline, as cached rows followed by tail rows.
export function createRowCache() {
  let state = newWrapState(), width = 0, wrappedLength = 0;
  const reset = () => { state = newWrapState(); wrappedLength = 0; };
  return {
    reset,
    rows(transcript, preview, columns) {
      if (columns !== width || transcript.length < wrappedLength) { reset(); width = columns; }
      if (transcript.length > wrappedLength) {
        wrapInto(state, transcript.slice(wrappedLength), width);
        wrappedLength = transcript.length;
      }
      // The preview continues the partial row without disturbing the cache.
      const tail = { rows: [], row: state.row, cells: state.cells, style: state.style };
      wrapInto(tail, preview, width);
      tail.rows.push(tail.row + "\x1b[0m");
      if ((preview || transcript).endsWith("\n")) tail.rows.pop();
      return { committed: state.rows, tail: tail.rows, length: state.rows.length + tail.rows.length };
    },
  };
}

// The rows [start, end) of committed rows followed by tail rows.
function sliceRows({ committed, tail }, start, end) {
  const fromCommitted = committed.slice(Math.min(start, committed.length), Math.min(end, committed.length));
  return fromCommitted.concat(tail.slice(Math.max(0, start - committed.length), Math.max(0, end - committed.length)));
}

// Only trusted SGR formatting may control the terminal: other escape
// sequences and bare control characters (\r, \b, BEL, DEL) are removed.
export function screenText(text) {
  return String(text).split(SGR).map((part, index) => index % 2 ? part : terminalText(stripVTControlCharacters(part))).join("");
}

// The signals that end the process when nothing listens for them.
const ENDING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGBREAK"].filter((name) => name in osConstants.signals);
const hookSignalListeners = new Set();

// Calls restore() once if the process ends before the returned function is
// called: a normal exit, process.exit(), an uncaught error or unhandled
// rejection (Node emits "exit" before it prints the error, so the stack lands
// on the restored shell screen), or a signal. How the process ends is not
// changed. A signal something else listens for (a clean shutdown) is left to
// that listener; one only this hook listens for is raised again after
// restoring, so the process still dies from it.
export function restoreOnExit(restore, host = process) {
  const signalListeners = new Map();
  function unhook() {
    host.removeListener("exit", restoreOnce);
    for (const [signal, listener] of signalListeners) {
      host.removeListener(signal, listener);
      hookSignalListeners.delete(listener);
    }
    signalListeners.clear();
  }
  function restoreOnce() {
    unhook();
    try { restore(); } catch {}
  }
  for (const signal of ENDING_SIGNALS) {
    const listener = () => {
      if (host.listeners(signal).some((other) => !hookSignalListeners.has(other))) return;
      restoreOnce();
      // Windows can raise only some signals again: end with the code a
      // shell reports for a signal instead.
      try { host.kill(host.pid, signal); } catch { host.exit(128 + osConstants.signals[signal]); }
    };
    signalListeners.set(signal, listener);
    hookSignalListeners.add(listener);
    // First in line, so a once() listener added by anyone is still counted.
    host.prependListener(signal, listener);
  }
  host.once("exit", restoreOnce);
  return unhook;
}

const FRAME_MS = 16;

// An ANSI viewport around plain readline, with no terminal framework. The
// alternate buffer keeps the shell intact; PageUp/PageDown browse our bounded
// transcript. Raw readline cursor commands never touch this display.
export function createTerminalScreen(stdout) {
  let transcript = "", preview = "";
  let prompt = "  › ", input = "", cursor = 0;
  let status = "", picker = [], offset = 0, closed = false, suspended = false, timer, lastDraw = 0;
  const cache = createRowCache();
  const dimensions = () => ({ width: Math.max(8, (stdout.columns || 80) - 1), height: Math.max(4, stdout.rows || 24) });
  stdout.write("\x1b[?1049h\x1b[2J\x1b[H");

  function draw() {
    if (closed || suspended) return;
    clearTimeout(timer); timer = null;
    lastDraw = Date.now();
    const { width, height } = dimensions();
    const menu = picker.slice(0, Math.max(0, height - 5));
    const available = height - menu.length - 2;
    const rows = cache.rows(transcript, preview, width);
    const total = rows.length;
    offset = Math.min(offset, Math.max(0, total - available));
    const end = total - offset;
    const visible = sliceRows(rows, Math.max(0, end - available), end);
    const hint = offset ? "Earlier responses · PageDown to return" : status || "PageUp/PageDown scroll · / commands";
    const body = [...visible, ...Array(Math.max(0, available - visible.length)).fill(""), ...menu,
      `\x1b[2m${terminalRows(stripVTControlCharacters(hint), width)[0]}\x1b[0m`];
    // Horizontally scroll long input, keeping the editing cursor in view.
    const prefix = [...stripVTControlCharacters(prompt)].slice(0, Math.floor(width / 2)).join("");
    const prefixWidth = [...prefix].reduce((sum, char) => sum + cellWidth(char), 0);
    const before = [...input.slice(0, cursor)];
    const room = Math.max(1, width - prefixWidth - 1);
    let used = before.reduce((sum, char) => sum + cellWidth(char), 0);
    while (used > room && before.length) used -= cellWidth(before.shift());
    const tail = before.join("") + input.slice(cursor);
    const inputRow = terminalRows(prefix + tail, width)[0];
    body.push(inputRow);
    stdout.write("\x1b[?25l" + body.map((row, index) => `\x1b[${index + 1};1H\x1b[2K${row}`).join("") +
      `\x1b[${height};${prefixWidth + used + 1}H\x1b[?25h`);
  }

  function schedule() {
    if (!timer && !closed) { timer = setTimeout(draw, FRAME_MS); timer.unref?.(); }
  }

  // Typing should feel immediate, but one key can update the input several
  // times: draw at once at most once per frame and coalesce the rest.
  function drawSoon() {
    if (Date.now() - lastDraw >= FRAME_MS) draw();
    else schedule();
  }

  return {
    write(text) {
      transcript += screenText(text);
      if (transcript.length > 200_000) {
        const boundary = transcript.indexOf("\n", transcript.length - 160_000);
        transcript = transcript.slice(boundary === -1 ? -160_000 : boundary + 1);
        cache.reset();
      }
      schedule();
    },
    setInput(value, line, position) { prompt = value; input = line; cursor = position; drawSoon(); },
    setPreview(value) { preview = screenText(value); schedule(); },
    setStatus(value) { status = value; schedule(); },
    setPicker(rows) { picker = rows; draw(); },
    scroll(direction) { offset = Math.max(0, offset + direction * Math.max(1, dimensions().height - 4)); draw(); },
    resize: draw,
    suspend() { suspended = true; stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l"); },
    resume() { suspended = false; stdout.write("\x1b[?1049h\x1b[2J"); draw(); },
    close() {
      if (closed) return;
      clearTimeout(timer); closed = true;
      stdout.write("\x1b[0m\x1b[r\x1b[?25h\x1b[?1049l");
    },
  };
}
