// Reads a CSV file as rows for a workbook sheet: the way a table too large
// to pass as tool arguments becomes an Excel file. Quoted cells may hold
// separators, quotes and line breaks. Plain numbers become numbers; nothing
// in a CSV file becomes a formula.
import { decodeText } from "../binary.js";

export const MAX_CSV_BYTES = 32 * 1024 * 1024;
const NUMBER = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,15})?$/;

// The separator of the first line: tab, semicolon or comma.
function separatorOf(text) {
  const first = text.slice(0, text.search(/[\r\n]|$/));
  const count = (mark) => first.split(mark).length - 1;
  return count("\t") > count(",") && count("\t") >= count(";") ? "\t" : count(";") > count(",") ? ";" : ",";
}

// A CSV cell as a workbook cell. Text that would read as a formula (or
// starts with an apostrophe) is marked as text.
function cellOf(text) {
  if (text === "") return null;
  if (NUMBER.test(text)) return Number(text);
  return /^[=']/.test(text) ? `'${text}` : text;
}

// bytes: the file. Returns { header: string[], rows: cell[][] }: the first
// row names the columns. Throws when a quote is left open or a limit is hit.
export function readCsvRows(bytes, { maxRows, maxColumns, maxCells }) {
  const { text } = decodeText(bytes);
  if (text.includes("\0")) throw new Error("The file is not a text CSV file.");
  const separator = separatorOf(text);
  const rows = [];
  let cells = [], cell = "", quoted = false, started = false, total = 0;
  const endCell = () => {
    cells.push(cell); cell = ""; started = false;
    if (cells.length > maxColumns) throw new Error(`The CSV file has more than ${maxColumns} columns.`);
  };
  const endRow = () => {
    endCell();
    if (cells.length > 1 || cells[0] !== "") {
      total += cells.length;
      if (rows.length > maxRows || total > maxCells) throw new Error(`The CSV file is too large for a workbook here (over ${maxRows.toLocaleString("en-US")} rows or ${maxCells.toLocaleString("en-US")} cells).`);
      rows.push(cells);
    }
    cells = [];
  };
  for (let at = 0; at < text.length; at++) {
    const character = text[at];
    if (quoted) {
      if (character === "\"" && text[at + 1] === "\"") { cell += "\""; at++; }
      else if (character === "\"") quoted = false;
      else cell += character;
    } else if (character === "\"" && !started) { quoted = true; started = true; }
    else if (character === separator) endCell();
    else if (character === "\n" || character === "\r") { if (character === "\r" && text[at + 1] === "\n") at++; endRow(); }
    else { cell += character; started = true; }
  }
  if (quoted) throw new Error("The CSV file has a quote that is never closed.");
  if (cell !== "" || cells.length) endRow();
  if (!rows.length) throw new Error("The CSV file is empty.");
  const [header, ...data] = rows;
  return { header: header.map((name) => name.trim()), rows: data.map((row) => row.map(cellOf)) };
}
