// The browser tool's read with format "table", apart from the page and
// Electron: a table the page agent read (src/browser/page-agent.js
// readTable) turned into a page of rows for the model, and into CSV for a
// file. Rows are paged by size, so one page fits the tool's result budget.

export const DEFAULT_TABLE_CHARS = 12_000;

// The rows from `offset` that fit in about maxChars characters of JSON;
// always at least one row, however long.
export function tablePage(rows, { offset = 0, maxChars = DEFAULT_TABLE_CHARS } = {}) {
  const page = [];
  let used = 0;
  for (let index = offset; index < rows.length; index++) {
    const size = JSON.stringify(rows[index]).length + 1;
    if (page.length && used + size > maxChars) break;
    page.push(rows[index]);
    used += size;
  }
  const end = offset + page.length;
  return { rows: page, total_rows: rows.length, offset, ...(end < rows.length ? { next_offset: end } : {}) };
}

const csvCell = (text) => (/[",\r\n]/.test(text) || /^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

// RFC 4180 CSV: the header row first when the table has one.
export function tableCsv({ columns, rows }) {
  const lines = [...(columns ? [columns] : []), ...rows].map((cells) => cells.map((cell) => csvCell(String(cell))).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

// What the model is told about a table beyond its rows: that only the rows
// the page has drawn are there, or that it was cut.
export function tableNotes({ rendered, truncated }) {
  const notes = [];
  if (rendered) notes.push("These are the rows the page has drawn. A long grid draws more as it scrolls: scroll the table and read again for the rest.");
  if (truncated) notes.push("The table is too long to read whole; these are its first rows.");
  return notes.length ? { note: notes.join(" ") } : {};
}

// The result of a table read: one page of rows, and with save, the path of
// the whole table as a CSV file (saveCsv(text) writes it).
export function tableResult(table, { offset, maxChars, saveCsv = null } = {}) {
  const { rows, columns, rendered, truncated, ...where } = table;
  const saved = saveCsv ? { saved_csv: saveCsv(tableCsv({ columns, rows })) } : {};
  return { ...where, columns, ...tablePage(rows, { offset, maxChars }), ...saved, ...tableNotes({ rendered, truncated }) };
}
