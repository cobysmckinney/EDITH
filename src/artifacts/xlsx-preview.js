// Reads an Excel workbook into a plain description of its sheets, for the
// artifact preview: each cell as Excel would show it (number formats, dates),
// with bold, colors, column widths, merged cells and frozen rows. Read-only
// and bounded: a sheet is shown up to MAX_PREVIEW_ROWS rows, within the
// package reader's size limits. Formulas are not calculated; a formula cell
// shows the result stored in the file.
import { zipParts, parseXml } from "../ooxml-package.js";
import { xmlTree, child, children, path, relationshipsOf, integer } from "./xml-tree.js";
import { OFFICE_THEME_COLORS } from "./office-colors.js";
import { columnNumber } from "../cell-reference.js";
import { decodeCellText } from "../spreadsheet-text.js";
import { BUILTIN_FORMATS, formatNumber, formatGeneral } from "./number-formats.js";

const MAX_PREVIEW_ROWS = 2_000;
const MAX_PREVIEW_COLUMNS = 100;
const MAX_PREVIEW_SHEETS = 50;
const MAX_CELL_CHARS = 2_000;
const MAX_SHARED_STRINGS = 400_000;
const THEME_ORDER = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];
const THEME_DEFAULT = THEME_ORDER.map((name) => OFFICE_THEME_COLORS[name]);

class Stop extends Error {}

function themeColors(zip, check) {
  const part = zip.names.find((name) => /^xl\/theme\/theme\d+\.xml$/.test(name));
  if (!part) return THEME_DEFAULT;
  try {
    const scheme = path(xmlTree(zip.read(part), check), "themeElements", "clrScheme");
    return THEME_ORDER.map((name, index) => {
      const node = child(scheme, name)?.children[0];
      const value = node?.name === "srgbClr" ? node.attrs.val : node?.attrs.lastClr;
      return /^[0-9a-fA-F]{6}$/.test(value ?? "") ? value.toUpperCase() : THEME_DEFAULT[index];
    });
  } catch { return THEME_DEFAULT; }
}

// A <color> element (rgb, theme with tint) as RRGGBB, or null.
function colorOf(node, theme) {
  if (!node) return null;
  let hex = null;
  if (/^[0-9a-fA-F]{8}$/.test(node.attrs.rgb ?? "")) hex = node.attrs.rgb.slice(2).toUpperCase();
  else if (node.attrs.theme !== undefined) hex = theme[integer(node.attrs.theme, -1)] ?? null;
  if (!hex) return null;
  const tint = Number(node.attrs.tint);
  if (!Number.isFinite(tint) || !tint) return hex;
  return [0, 2, 4].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16);
    return Math.round(tint < 0 ? value * (1 + tint) : value + (255 - value) * tint).toString(16).padStart(2, "0");
  }).join("").toUpperCase();
}

// The cell styles of a workbook: for each style index, what the preview uses.
function stylesOf(zip, check, date1904) {
  if (!zip.names.includes("xl/styles.xml")) return [];
  const theme = themeColors(zip, check);
  const sheet = xmlTree(zip.read("xl/styles.xml"), check);
  const formats = new Map(children(child(sheet, "numFmts"), "numFmt").map((item) => [integer(item.attrs.numFmtId, -1), item.attrs.formatCode ?? "General"]));
  const fonts = children(child(sheet, "fonts"), "font").map((font) => ({ bold: Boolean(child(font, "b")) && child(font, "b").attrs.val !== "0",
    italic: Boolean(child(font, "i")) && child(font, "i").attrs.val !== "0", color: colorOf(child(font, "color"), theme) }));
  const fills = children(child(sheet, "fills"), "fill").map((fill) => {
    const pattern = child(fill, "patternFill");
    return pattern?.attrs.patternType === "solid" ? colorOf(child(pattern, "fgColor"), theme) : null;
  });
  return children(child(sheet, "cellXfs"), "xf").map((xf) => {
    const id = integer(xf.attrs.numFmtId);
    const font = fonts[integer(xf.attrs.fontId)] ?? {};
    return { code: formats.get(id) ?? BUILTIN_FORMATS[id] ?? "General", bold: font.bold === true, italic: font.italic === true, color: font.color ?? null,
      fill: fills[integer(xf.attrs.fillId)] ?? null, align: child(xf, "alignment")?.attrs.horizontal ?? null,
      wrap: child(xf, "alignment")?.attrs.wrapText === "1", date1904 };
  });
}

function sharedStringsOf(zip, check) {
  if (!zip.names.includes("xl/sharedStrings.xml")) return [];
  const strings = [];
  // from: where the <t> being read starts in current; its _xHHHH_ escapes are decoded when it closes.
  let current = null, capture = false, phonetic = 0, from = 0;
  parseXml(zip.read("xl/sharedStrings.xml"), {
    open(tag) {
      if (tag.local === "si") current = "";
      else if (tag.local === "rPh") phonetic++;
      else if (tag.local === "t") { capture = current !== null && !phonetic; from = current?.length ?? 0; }
    },
    text(value) { if (capture && current.length < MAX_CELL_CHARS) current += value; },
    close(tag) {
      if (tag.local === "t") { if (capture) current = current.slice(0, from) + decodeCellText(current.slice(from)); capture = false; }
      else if (tag.local === "rPh") phonetic--;
      else if (tag.local === "si") { if (strings.length < MAX_SHARED_STRINGS) strings.push(current.slice(0, MAX_CELL_CHARS)); current = null; }
    },
  }, check);
  return strings;
}

const REFERENCE = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]*)$/;
function parseReference(text) {
  const match = REFERENCE.exec(text ?? "");
  return match ? { column: columnNumber(match[1]), row: Number(match[2]) } : null;
}

function cellView(cell, styles, shared) {
  const style = styles[cell.style] ?? {};
  let text = "", kind = "text";
  if (cell.type === "s") text = cell.value.trim() ? shared[integer(cell.value, -1)] ?? "" : "";
  else if (cell.type === "d") text = cell.value;
  else if (cell.type === "inlineStr" || cell.type === "str") text = cell.type === "str" ? cell.value : cell.inline;
  else if (cell.type === "b") {
    if (cell.value === "1" || cell.value === "0") { text = cell.value === "1" ? "TRUE" : "FALSE"; kind = "boolean"; }
    else text = cell.value;
  }
  else if (cell.type === "e") { text = cell.value; kind = "error"; }
  else if (cell.value !== "") {
    const number = Number(cell.value);
    text = Number.isFinite(number) ? (style.code && style.code !== "General" ? formatNumber(number, style.code, style) : formatGeneral(number)) : cell.value;
    kind = "number";
  }
  // A formula without a stored result shows the formula itself.
  if (text === "" && cell.formula) { text = `=${cell.formula}`; kind = "formula"; }
  if (text === "" && !style.fill) return null;
  return { column: cell.column, text: text.slice(0, MAX_CELL_CHARS), kind, bold: style.bold === true, italic: style.italic === true,
    color: style.color ?? null, fill: style.fill ?? null, wrap: style.wrap === true,
    align: ["left", "right", "center"].includes(style.align) ? style.align : kind === "number" ? "right" : kind === "boolean" || kind === "error" ? "center" : "left" };
}

function sheetOf(xml, styles, shared, check) {
  const sheet = { columns: [], rows: [], merges: [], frozenRows: 0, lastRow: 0, lastColumn: 0, truncated: false, defaultWidth: null };
  let row = null, cell = null, capture = null, rowNumber = 0, phonetic = 0, rowsDone = false;
  try {
    parseXml(xml, {
      open(tag) {
        const name = tag.local, attribute = (key) => tag.attributes[key]?.value;
        if (rowsDone && name !== "mergeCell") return;
        if (name === "col") {
          const width = Number(attribute("width"));
          // Columns are numbered from 1; a range the file states outside the preview is skipped, not walked.
          const first = Math.max(Math.trunc(integer(attribute("min"), 1)), 1);
          const last = Math.min(Math.trunc(integer(attribute("max"), first)), MAX_PREVIEW_COLUMNS);
          if (attribute("hidden") !== "1" && Number.isFinite(width) && first <= last) {
            for (let at = first; at <= last; at++) { check(); sheet.columns[at - 1] = width; }
          }
        } else if (name === "sheetFormatPr") {
          const width = Number(attribute("defaultColWidth"));
          if (Number.isFinite(width) && width > 0) sheet.defaultWidth = width;
        } else if (name === "pane" && /frozen/i.test(attribute("state") ?? "")) {
          sheet.frozenRows = Math.min(integer(attribute("ySplit")), 20);
        } else if (name === "mergeCell") {
          const [from, to] = String(attribute("ref") ?? "").split(":").map(parseReference);
          if (from && to && from.row <= MAX_PREVIEW_ROWS && from.column <= MAX_PREVIEW_COLUMNS && sheet.merges.length < 5_000) {
            sheet.merges.push({ row: from.row, column: from.column, lastRow: to.row, lastColumn: to.column });
          }
        } else if (name === "row") {
          rowNumber = integer(attribute("r"), rowNumber + 1);
          if (rowNumber > MAX_PREVIEW_ROWS || sheet.rows.length >= MAX_PREVIEW_ROWS) {
            sheet.truncated = true;
            // Merges for visible headings are declared after all the rows.
            if (!xml.includes("mergeCell")) throw new Stop();
            rowsDone = true;
            return;
          }
          row = { index: rowNumber, cells: [], next: 1 };
        } else if (name === "c" && row) {
          const reference = parseReference(attribute("r"));
          const column = reference?.column ?? row.next;
          row.next = column + 1;
          cell = { column, type: attribute("t") ?? "n", style: integer(attribute("s")), value: "", inline: "", formula: "" };
        } else if (name === "rPh") phonetic++;
        else if (cell && (name === "v" || name === "f" || (name === "t" && !phonetic))) { capture = name; cell.textFrom = cell.inline.length; }
      },
      text(value) {
        if (!cell || !capture) return;
        const key = capture === "v" ? "value" : capture === "f" ? "formula" : "inline";
        if (cell[key].length < MAX_CELL_CHARS) cell[key] += value;
      },
      close(tag) {
        if (rowsDone) return;
        const name = tag.local;
        if (name === "rPh") phonetic--;
        // An inline string's _xHHHH_ escapes, one <t> at a time.
        if (name === "t" && cell && capture === "t") cell.inline = cell.inline.slice(0, cell.textFrom) + decodeCellText(cell.inline.slice(cell.textFrom));
        if (name === "v" || name === "f" || name === "t") capture = null;
        else if (name === "c" && cell) {
          if (cell.column <= MAX_PREVIEW_COLUMNS) {
            const view = cellView(cell, styles, shared);
            if (view) { row.cells.push(view); sheet.lastColumn = Math.max(sheet.lastColumn, cell.column); }
          } else sheet.truncated = true;
          cell = null;
        } else if (name === "row" && row) {
          if (row.cells.length) { sheet.rows.push({ index: row.index, cells: row.cells }); sheet.lastRow = row.index; }
          row = null;
        }
      },
    }, check);
  } catch (error) { if (!(error instanceof Stop)) throw error; }
  return sheet;
}

// bytes: the file. Throws when it is not a readable workbook.
export function parseWorkbook(bytes, { check = () => {} } = {}) {
  const zip = zipParts(bytes, check, "XLSX");
  const main = "xl/workbook.xml";
  if (!zip.names.includes(main)) throw new Error("This is not an Excel workbook.");
  const workbook = xmlTree(zip.read(main), check);
  const relationships = relationshipsOf(zip, main, check);
  const date1904 = ["1", "true"].includes(child(workbook, "workbookPr")?.attrs.date1904);
  const styles = stylesOf(zip, check, date1904);
  const shared = sharedStringsOf(zip, check);
  const warnings = new Set();
  const listed = children(child(workbook, "sheets"), "sheet")
    .filter(entry => entry.attrs.state !== "hidden" && entry.attrs.state !== "veryHidden");
  if (listed.length > MAX_PREVIEW_SHEETS) warnings.add(`Showing the first ${MAX_PREVIEW_SHEETS} of ${listed.length} sheets.`);
  const sheets = [];
  for (const entry of listed.slice(0, MAX_PREVIEW_SHEETS)) {
    check();
    const relationship = relationships.get(entry.attrs["r:id"]);
    const name = String(entry.attrs.name ?? `Sheet${sheets.length + 1}`).slice(0, 80);
    if (!relationship || relationship.type !== "worksheet" || !zip.names.includes(relationship.target)) {
      sheets.push({ name, note: "This sheet is a chart or dialog sheet; it has no cells to show.", columns: [], rows: [], merges: [], frozenRows: 0, lastRow: 0, lastColumn: 0, truncated: false, defaultWidth: null });
      continue;
    }
    sheets.push({ name, ...sheetOf(zip.read(relationship.target), styles, shared, check) });
  }
  if (!sheets.length) throw new Error("The workbook has no visible sheets.");
  if (sheets.some((sheet) => sheet.truncated)) warnings.add(`Large sheets show their first ${MAX_PREVIEW_ROWS.toLocaleString("en-US")} rows and ${MAX_PREVIEW_COLUMNS} columns.`);
  if (zip.names.some((name) => /^xl\/(charts|drawings)\//.test(name))) warnings.add("Charts and pictures in the workbook are not shown in the preview.");
  return { sheets, warnings: [...warnings] };
}
