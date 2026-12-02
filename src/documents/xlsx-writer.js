// An Excel workbook from { name, rows, header } sheets. Cells keep the type
// they were given: JSON numbers and booleans are numbers and booleans,
// strings are always text (an ID such as 00123 keeps its zeros, and is
// formatted as text so editing it in Excel keeps them too), null and ""
// are empty. No formulas: a cell holds a value, never something to run.
import { zipPackage } from "./zip-writer.js";
import { xmlText, xmlAttribute, unsupportedCharacter } from "./xml.js";
import { CONTENT_TYPES_NS as CONTENT_TYPES, PACKAGE_RELATIONSHIPS_NS as PACKAGE_RELATIONSHIPS, RELATIONSHIPS_NS as RELATIONSHIPS,
  MAX_ITEMS, MAX_ITEM_CHARS } from "../ooxml-package.js";
import { MAX_SHEETS as READER_SHEETS } from "../xlsx-extraction.js";
import { columnLetters, MAX_COLUMNS } from "../cell-reference.js";
import { encodeCellText } from "../spreadsheet-text.js";

const SHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const SHEET_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
// The limits of Wingman's own XLSX reader, so every workbook written can be
// read back whole: sheets, cells with a value, characters in one cell.
export const MAX_SHEETS = READER_SHEETS;
export const MAX_CELLS = MAX_ITEMS;
export const MAX_CELL_CHARS = MAX_ITEM_CHARS;
const MAX_ROWS = 100_000;
// A tab or line break in a name="..." attribute is read back as a space.
const NAME_FORBIDDEN = /[:\\/?*[\]\t\n\r]/;
const SHEET_FIELDS = new Set(["name", "rows", "header"]);
// Cell formats: 0 plain, 1 bold, 2 text, 3 bold text.
const STYLE = { plain: 0, bold: 1, text: 2, boldText: 3 };
const LOOKS_NUMERIC = /^[+-]?(?:\d|\.\d)/;

// Column index 0 is "A".
const columnName = (index) => columnLetters(index + 1);

function sheetName(value, index, seen) {
  const name = value === undefined ? `Sheet${index + 1}` : value;
  if (typeof name !== "string" || !name.trim() || name.length > 31 || NAME_FORBIDDEN.test(name) ||
      name.startsWith("'") || name.endsWith("'") || name.toLowerCase() === "history" || unsupportedCharacter(name)) {
    throw new Error(`Sheet ${index + 1} needs a name of 1 to 31 characters on one line, without tabs, : \\ / ? * [ ] or a leading or trailing apostrophe (and not "History").`);
  }
  if (seen.has(name.toLowerCase())) throw new Error(`Two sheets are named "${name}"; Excel needs different names.`);
  seen.add(name.toLowerCase());
  return name;
}

// One cell as { kind, value } or null for an empty cell. Throws naming the cell.
function cellValue(value, where) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Cell ${where} is not a finite number.`);
    return { kind: "number", value };
  }
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value !== "string") throw new Error(`Cell ${where} must be a string, number, boolean or null.`);
  // Excel keeps a line break in a cell as "\n".
  const text = value.replace(/\r\n?/g, "\n");
  if (text.length > MAX_CELL_CHARS) throw new Error(`Cell ${where} holds more than ${MAX_CELL_CHARS} characters.`);
  // The reader counts the text as stored, where each "_xHHHH_" in it is six characters longer.
  if (encodeCellText(text).length > MAX_CELL_CHARS) {
    throw new Error(`Cell ${where} holds more than ${MAX_CELL_CHARS} characters as a workbook stores it (each "_xHHHH_" in the text takes six more).`);
  }
  const bad = unsupportedCharacter(text);
  if (bad) throw new Error(`Cell ${where} contains ${bad}, a control character a workbook cannot hold.`);
  return { kind: "text", value: text };
}

// Validated sheets: [{ name, header, rows: [[cell | null]] }]. Throws with a
// message for the model.
export function normalizeSheets(sheets) {
  if (!Array.isArray(sheets) || !sheets.length) throw new Error("sheets must list at least one sheet.");
  if (sheets.length > MAX_SHEETS) throw new Error(`A workbook holds at most ${MAX_SHEETS} sheets here.`);
  const seen = new Set();
  let cells = 0;
  return sheets.map((sheet, index) => {
    if (!sheet || typeof sheet !== "object" || Array.isArray(sheet)) throw new Error(`Sheet ${index + 1} must be an object with name and rows.`);
    const unknown = Object.keys(sheet).find((key) => !SHEET_FIELDS.has(key));
    if (unknown) throw new Error(`Sheet ${index + 1} has an unknown field ${JSON.stringify(unknown).slice(0, 40)}; use name, rows and header.`);
    const name = sheetName(sheet.name, index, seen);
    if (!Array.isArray(sheet.rows)) throw new Error(`Sheet "${name}" needs rows: an array of rows, each an array of cells.`);
    if (sheet.rows.length > MAX_ROWS) throw new Error(`Sheet "${name}" has more than ${MAX_ROWS} rows.`);
    const rows = sheet.rows.map((row, rowIndex) => {
      if (!Array.isArray(row)) throw new Error(`Row ${rowIndex + 1} of sheet "${name}" must be an array of cells.`);
      if (row.length > MAX_COLUMNS) throw new Error(`Row ${rowIndex + 1} of sheet "${name}" has more than ${MAX_COLUMNS} columns.`);
      return row.map((value, column) => {
        const cell = cellValue(value, `${columnName(column)}${rowIndex + 1} of sheet "${name}"`);
        if (cell && ++cells > MAX_CELLS) throw new Error(`The workbook has more than ${MAX_CELLS} filled cells; split it into several files.`);
        return cell;
      });
    });
    if (sheet.header !== undefined && typeof sheet.header !== "boolean") throw new Error(`header of sheet "${name}" must be true or false.`);
    return { name, header: sheet.header === true, rows };
  });
}

function cellXml(cell, address, bold) {
  if (cell.kind === "number") return `<c r="${address}"${bold ? ` s="${STYLE.bold}"` : ""}><v>${String(cell.value)}</v></c>`;
  if (cell.kind === "boolean") return `<c r="${address}" t="b"${bold ? ` s="${STYLE.bold}"` : ""}><v>${cell.value ? 1 : 0}</v></c>`;
  const asText = LOOKS_NUMERIC.test(cell.value);
  const style = bold ? (asText ? STYLE.boldText : STYLE.bold) : (asText ? STYLE.text : STYLE.plain);
  return `<c r="${address}" t="inlineStr"${style ? ` s="${style}"` : ""}><is><t xml:space="preserve">${xmlText(encodeCellText(cell.value))}</t></is></c>`;
}

const displayLength = (cell) => !cell ? 0 : cell.kind === "text" ? Math.max(...cell.value.split("\n").map((line) => line.length)) : String(cell.value).length;

// Column widths from the longest value, within reason.
function columnsXml(rows) {
  const widths = [];
  for (const row of rows) row.forEach((cell, column) => { widths[column] = Math.max(widths[column] ?? 0, displayLength(cell)); });
  if (!widths.length) return "";
  return `<cols>${widths.map((length, column) => {
    const width = Math.min(60, Math.max(8, (length ?? 0) + 2));
    return `<col min="${column + 1}" max="${column + 1}" width="${width}" customWidth="1"/>`;
  }).join("")}</cols>`;
}

function sheetXml(sheet) {
  let lastColumn = 0, lastRow = 0;
  const rows = sheet.rows.map((row, rowIndex) => {
    const bold = sheet.header && rowIndex === 0;
    const cells = row.map((cell, column) => {
      if (!cell) return "";
      lastColumn = Math.max(lastColumn, column);
      return cellXml(cell, `${columnName(column)}${rowIndex + 1}`, bold);
    }).join("");
    if (!cells) return "";
    lastRow = rowIndex + 1;
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  const dimension = lastRow ? `A1:${columnName(lastColumn)}${lastRow}` : "A1";
  const frozen = sheet.header && sheet.rows.length > 1 ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : "";
  return `${HEADER}<worksheet xmlns="${SHEET_NS}" xmlns:r="${RELATIONSHIPS}"><dimension ref="${dimension}"/>` +
    `<sheetViews><sheetView workbookViewId="0">${frozen}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>` +
    `${columnsXml(sheet.rows)}<sheetData>${rows}</sheetData></worksheet>`;
}

const STYLES = `${HEADER}<styleSheet xmlns="${SHEET_NS}">` +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function workbookXml(sheets) {
  const entries = sheets.map((sheet, index) => `<sheet name="${xmlAttribute(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("");
  return `${HEADER}<workbook xmlns="${SHEET_NS}" xmlns:r="${RELATIONSHIPS}"><bookViews><workbookView/></bookViews>` +
    `<sheets>${entries}</sheets></workbook>`;
}

function workbookRelationshipsXml(sheets) {
  const entries = sheets.map((_, index) =>
    `<Relationship Id="rId${index + 1}" Type="${RELATIONSHIPS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("");
  return `${HEADER}<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">${entries}` +
    `<Relationship Id="rId${sheets.length + 1}" Type="${RELATIONSHIPS}/styles" Target="styles.xml"/></Relationships>`;
}

function contentTypesXml(sheets) {
  const overrides = sheets.map((_, index) =>
    `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${SHEET_TYPE}.worksheet+xml"/>`).join("");
  return `${HEADER}<Types xmlns="${CONTENT_TYPES}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="/xl/workbook.xml" ContentType="${SHEET_TYPE}.sheet.main+xml"/>${overrides}` +
    `<Override PartName="/xl/styles.xml" ContentType="${SHEET_TYPE}.styles+xml"/></Types>`;
}

const ROOT_RELATIONSHIPS = `${HEADER}<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">` +
  `<Relationship Id="rId1" Type="${RELATIONSHIPS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

// The cells extract_document's reader gives back: { sheet, address, kind, value }
// with numbers as their lexical form, in sheet and row order.
export function expectedCells(sheets) {
  return sheets.flatMap((sheet) => sheet.rows.flatMap((row, rowIndex) => row.flatMap((cell, column) => (!cell ? [] : [{
    sheet: sheet.name, address: `${columnName(column)}${rowIndex + 1}`, kind: cell.kind,
    value: cell.kind === "number" ? String(cell.value) : cell.value,
  }]))));
}

// sheets: the output of normalizeSheets.
export function buildXlsx(sheets, { date } = {}) {
  const parts = {
    "[Content_Types].xml": contentTypesXml(sheets),
    "_rels/.rels": ROOT_RELATIONSHIPS,
    "xl/workbook.xml": workbookXml(sheets),
    "xl/_rels/workbook.xml.rels": workbookRelationshipsXml(sheets),
    "xl/styles.xml": STYLES,
  };
  sheets.forEach((sheet, index) => { parts[`xl/worksheets/sheet${index + 1}.xml`] = sheetXml(sheet); });
  return zipPackage(parts, { date });
}
