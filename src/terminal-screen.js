import { stripVTControlCharacters } from "node:util";

const SGR = /\x1b\[[0-9;]*m/g;
const cellWidth = (char) => /\p{Mark}/u.test(char) ? 0 :
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]|\p{Extended_Pictographic}/u.test(char) ? 2 : 1;

// Wrap by terminal cells while carrying our own SGR styles across rows.
export function terminalRows(text, width) {
  const rows = [];
  let row = "", cells = 0, style = "";
  for (const token of String(text).replace(/\t/g, "    ").match(/\x1b\[[0-9;]*m|[^]/gu) || []) {
    if (token.startsWith("\x1b[")) {
      style = token === "\x1b[0m" ? "" : style + token;
      row += token;
    } else if (token === "\n") {
      rows.push(row + "\x1b[0m"); row = style; cells = 0;
    } else {
      const size = cellWidth(token);
      if (cells + size > width) { rows.push(row + "\x1b[0m"); row = style; cells = 0; }
      row += token; cells += size;
    }
  }
  rows.push(row + "\x1b[0m");
  return rows;
}

// An ANSI viewport around plain readline, with no terminal framework. The
// alternate buffer keeps the shell intact; PageUp/PageDown browse our bounded
// transcript. Raw readline cursor commands never touch this display.
export function createTerminalScreen(stdout) {
  let transcript = "", preview = "";
  let prompt = "  › ", input = "", cursor = 0;
  let status = "", picker = [], offset = 0, closed = false, suspended = false, timer;
  const dimensions = () => ({ width: Math.max(8, (stdout.columns || 80) - 1), height: Math.max(4, stdout.rows || 24) });
  stdout.write("\x1b[?1049h\x1b[2J\x1b[H");

  function draw() {
    if (closed || suspended) return;
    clearTimeout(timer); timer = null;
    const { width, height } = dimensions();
    const menu = picker.slice(0, Math.max(0, height - 5));
    const available = height - menu.length - 2;
    const rows = terminalRows(transcript + preview, width);
    if ((transcript + preview).endsWith("\n")) rows.pop();
    offset = Math.min(offset, Math.max(0, rows.length - available));
    const end = rows.length - offset;
    const visible = rows.slice(Math.max(0, end - available), end);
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
    if (!timer && !closed) { timer = setTimeout(draw, 16); timer.unref?.(); }
  }

  return {
    write(text) {
      // Only trusted SGR formatting is allowed to control the terminal.
      const styles = [];
      const protectedText = String(text).replace(SGR, (code) => { styles.push(code); return `\u0000${styles.length - 1}\u0000`; });
      transcript += stripVTControlCharacters(protectedText).replace(/\u0000(\d+)\u0000/g, (_, i) => styles[Number(i)]);
      if (transcript.length > 200_000) {
        const boundary = transcript.indexOf("\n", transcript.length - 160_000);
        transcript = transcript.slice(boundary === -1 ? -160_000 : boundary + 1);
      }
      schedule();
    },
    setInput(value, line, position) { prompt = value; input = line; cursor = position; draw(); },
    setPreview(value) { preview = value; schedule(); },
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
