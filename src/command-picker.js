import { commandSuggestions, compactLine } from "./repl-style.js";

// Readline owns editing and history. This small adapter only intercepts picker
// keys before readline handles them. _ttyWrite is Node's internal key dispatch;
// keep that dependency isolated here and exercise it with real readline tests.
export function createCommandPicker({ rl, stdout, color, screen, onInput = () => {}, intercept }) {
  let enabled = false;
  let drawn = false;
  let dismissed = false;
  let query = "";
  let selected = 0;
  let matches = [];
  const originalWrite = rl._ttyWrite;

  function clear() {
    if (!drawn) return;
    if (screen) { drawn = false; screen.setPicker([]); return; }
    // The picker owns the rows below the input, never the input row itself.
    stdout.write("\x1b[1B\r\x1b[J\x1b[1A");
    stdout.write(`\r${rl.getCursorPos().cols ? `\x1b[${rl.getCursorPos().cols}C` : ""}`);
    drawn = false;
  }

  function render() {
    clear();
    if (!enabled || dismissed || rl.cursor !== rl.line.length) return;
    const width = (stdout.columns || 80) - 2;
    const count = Math.min(6, (stdout.rows || 24) - (screen ? 8 : 5));
    // Avoid wrapping the input or squeezing a popup into tiny terminals.
    if (width < 30 || count < 1 || (!screen && rl.getCursorPos().rows > 0)) return;
    matches = commandSuggestions(rl.line);
    if (!matches.length) return;
    selected = Math.min(selected, matches.length - 1);
    const start = Math.max(0, selected - count + 1);
    const clip = (text) => compactLine(text, width, { preserveSpacing: true });
    const rows = [color.dim(clip(`  ╭─ Commands · ${selected + 1}/${matches.length}`))];
    for (const [index, item] of matches.slice(start, start + count).entries()) {
      const active = start + index === selected;
      const text = clip(`  │ ${active ? "›" : " "} ${item.command.padEnd(16)} ${item.description}`);
      rows.push(active ? color.cyan(text) : color.dim(text));
    }
    const item = matches[selected];
    rows.push(color.dim(clip(item.usage ? `  │ ${item.command} ${item.usage}` : "  │ Choose a command to add it to your prompt")));
    rows.push(color.dim(clip("  ╰─ ↑↓ browse · Tab/Enter insert · Esc close")));
    if (screen) { drawn = true; screen.setPicker(rows); return; }
    const column = rl.getCursorPos().cols;
    // Newlines reserve space even at the bottom of the terminal; move back to
    // the input afterward so typing never occurs inside the popup.
    stdout.write(rows.map((row) => `\r\n\x1b[K${row}`).join(""));
    stdout.write(`\x1b[${rows.length}A\r${column ? `\x1b[${column}C` : ""}`);
    drawn = true;
  }

  function handleKey(text, key = {}) {
    if (screen && ["pageup", "pagedown"].includes(key.name)) {
      screen.scroll(key.name === "pageup" ? 1 : -1);
      return;
    }
    if (intercept?.(text, key)) return;
    const visible = drawn;
    clear();
    if (visible && !key.ctrl && !key.meta) {
      if (key.name === "up" || key.name === "down") {
        selected = (selected + (key.name === "up" ? -1 : 1) + matches.length) % matches.length;
        render();
        return;
      }
      if (key.name === "escape") { dismissed = true; return; }
      if (["tab", "return", "enter"].includes(key.name)) {
        const command = matches[selected].command;
        dismissed = true;
        // Insertion never executes a command. A subsequent Enter submits it.
        originalWrite.call(rl, null, { ctrl: true, name: "u" });
        originalWrite.call(rl, `${command} `, {});
        query = rl.line;
        onInput();
        return;
      }
    }
    originalWrite.call(rl, text, key);
    onInput();
    if (query !== rl.line) {
      query = rl.line;
      selected = 0;
      dismissed = false;
    }
    render();
  }

  rl._ttyWrite = handleKey;
  return {
    clear,
    render,
    setEnabled(value) {
      clear();
      enabled = value;
      dismissed = false;
      selected = 0;
      query = rl.line;
    },
    dispose() { clear(); enabled = false; rl._ttyWrite = originalWrite; },
  };
}
