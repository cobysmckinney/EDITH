import { stripVTControlCharacters } from "node:util";
import { terminalText } from "./ui-helpers.js";

// Model text: drop every escape sequence and bare control character (CR,
// backspace, BEL, DEL); only the renderer's own colors reach the terminal.
const plainText = (text) => terminalText(stripVTControlCharacters(text));

function inline(text, color) {
  // Code spans are opaque: underscores, asterisks and paths stay literal.
  return text.split(/(`[^`]+`)/g).map((part) => {
    if (part.startsWith("`") && part.endsWith("`")) return color.cyan(part.slice(1, -1));
    return part.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
      .replace(/\*\*([^*]+)\*\*/g, (_, value) => color.bold(value))
      .replace(/(?<!\w)_([^_]+)_(?!\w)|(?<!\*)\*([^*]+)\*(?!\*)/g, (_, a, b) => color.dim(a || b));
  }).join("");
}

const cells = (line) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
const separator = (line) => line.includes("|") && cells(line).every((cell) => /^:?-{3,}:?$/.test(cell));

// Buffer incomplete lines, not the entire answer, so tokens may split any
// Markdown delimiter without leaking half-rendered syntax into the transcript.
export function createMarkdownRenderer(color, emit, preview = () => {}) {
  let pending = "", fence = null, candidate = null, headers = null;
  function renderLine(raw, newline = "\n") {
    const line = plainText(raw);
    const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = null;
      } else emit(`    ${line}${newline}`);
      return;
    }
    if (candidate !== null) {
      if (separator(line)) { headers = cells(candidate); candidate = null; return; }
      emit(inline(candidate, color) + "\n"); candidate = null;
    }
    if (headers) {
      if (line.includes("|") && line.trim()) {
        const values = cells(line);
        emit(values.map((value, i) => `  ${color.bold(headers[i] || `Column ${i + 1}`)}: ${inline(value, color)}`).join("\n") + "\n\n");
        return;
      }
      headers = null;
    }
    if (marker) {
      fence = marker[1];
      if (marker[2].trim()) emit(color.dim(`  ${marker[2].trim()}`) + newline);
      return;
    }
    if (cells(line).length > 1 && newline) { candidate = line; return; }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?$/.exec(line);
    if (heading) emit(color.bold(inline(heading[1], color)) + newline);
    else if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) emit(newline);
    else if (/^(?: {4}|\t)/.test(line)) emit(line + newline);
    else emit(inline(line.replace(/^(\s*)[-*+]\s+/, "$1• ").replace(/^>\s?/, "│ "), color) + newline);
  }
  return {
    write(text) {
      pending += text;
      let index;
      while ((index = pending.indexOf("\n")) !== -1) {
        renderLine(pending.slice(0, index)); pending = pending.slice(index + 1);
      }
      const partial = plainText(pending);
      preview(fence ? `    ${partial}` : inline(partial.replace(/^#{1,6}\s+/, ""), color));
    },
    flush() {
      preview("");
      if (pending) { renderLine(pending, ""); pending = ""; }
      if (candidate !== null) { emit(inline(candidate, color)); candidate = null; }
    },
  };
}
