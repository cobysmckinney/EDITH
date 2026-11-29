// Writes an Excel workbook (.xlsx) from a plain description of its sheets.
// The package is the small, standard subset Excel itself writes for a plain
// workbook: one styles part, one part per sheet, text stored inline. No
// macros, links or external data can be expressed.
//
//   { sheets: [{ name, columns, rows, freeze_header, filter }] }
//
// columns: header texts, or { header, width, format } objects.
// rows: arrays of cells in column order, or objects keyed by header.
// A cell is a number, a boolean, text, null (empty), or { value, format,
// bold }. Text that starts with "=" is a formula; a leading apostrophe keeps
// such text as text. With a date format, "2026-11-26" becomes a real date.
import { XML_HEAD, xmlText, packParts } from "./package.js";
import { formatCodeOf, builtinFormatId, FIRST_CUSTOM_FORMAT_ID, isDateFormat, serialFromIso, formatNumber } from "./number-formats.js";
import { createCalculator, columnLetters } from "./formulas.js";

export const XLSX_LIMITS = Object.freeze({ sheets: 32, columns: 500, rows: 100_000, cells: 250_000, textChars: 32_767, formulaChars: 8_000 });
const SHEET_NAME = /^[^\\/?*[\]:]{1,31}$/;
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

const invalid = (message) => { throw new Error(message); };
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// --- The description, checked ---------------------------------------------------

function sheetName(value, index, taken) {
  const name = value === undefined || value === null ? `Sheet${index + 1}` : value;
  if (typeof name !== "string" || !SHEET_NAME.test(name) || name.startsWith("'") || name.endsWith("'") || !name.trim()) {
    invalid(`Sheet ${index + 1}: a sheet name is 1 to 31 characters without \\ / ? * [ ] : and does not start or end with an apostrophe.`);
  }
  if (taken.has(name.toLowerCase())) invalid(`Two sheets are named "${name}". Sheet names must differ.`);
  taken.add(name.toLowerCase());
  return name;
}

function columnOf(value, index, where) {
  if (typeof value === "string") return { header: value, width: null, code: "General" };
  if (!isRecord(value)) invalid(`${where}: column ${index + 1} must be a header text or { header, width, format }.`);
  const header = value.header === undefined || value.header === null ? "" : String(value.header);
  if (value.width !== undefined && !(typeof value.width === "number" && value.width >= 1 && value.width <= 255)) invalid(`${where}: column ${index + 1} width must be a number of characters from 1 to 255.`);
  return { header, width: value.width ?? null, code: formatCodeOf(value.format) };
}

// One cell: { kind: "number" | "text" | "boolean" | "formula", value, code, bold } or null (empty).
function cellOf(raw, columnCode, where) {
  let value = raw, code = columnCode, bold = false;
  if (isRecord(raw)) {
    const extra = Object.keys(raw).filter((key) => !["value", "format", "bold"].includes(key));
    if (extra.length) invalid(`${where}: a cell object may only have value, format and bold (found ${extra.join(", ")}).`);
    value = raw.value;
    if (raw.format !== undefined) code = formatCodeOf(raw.format);
    bold = raw.bold === true;
  }
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid(`${where}: a number must be finite.`);
    return { kind: "number", value, code, bold };
  }
  if (typeof value === "boolean") return { kind: "boolean", value, code, bold };
  if (typeof value !== "string") invalid(`${where}: a cell is a number, text, true/false, null or { value, format, bold }.`);
  if (value.startsWith("=") && value.length > 1) {
    if (value.length > XLSX_LIMITS.formulaChars) invalid(`${where}: a formula is at most ${XLSX_LIMITS.formulaChars} characters.`);
    return { kind: "formula", value: value.slice(1), code, bold };
  }
  const text = value.startsWith("'") ? value.slice(1) : value;
  if (text.length > XLSX_LIMITS.textChars) invalid(`${where}: a cell holds at most ${XLSX_LIMITS.textChars} characters.`);
  if (isDateFormat(code)) {
    const serial = serialFromIso(text);
    if (serial !== null) return { kind: "number", value: serial, code, bold };
  }
  return text === "" ? null : { kind: "text", value: text, code, bold };
}

// Headers for rows given as objects when no columns were given: every key,
// in the order first seen.
function headersOf(rows) {
  const headers = [];
  const seen = new Set();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    for (const key of Object.keys(row)) if (!seen.has(key)) { seen.add(key); headers.push(key); }
  }
  return headers;
}

function sheetOf(raw, index, taken, budget) {
  if (!isRecord(raw)) invalid(`Sheet ${index + 1} must be an object with name, columns and rows.`);
  const name = sheetName(raw.name, index, taken);
  const where = `Sheet "${name}"`;
  const rawRows = raw.rows ?? [];
  if (!Array.isArray(rawRows)) invalid(`${where}: rows must be a list.`);
  if (rawRows.length > XLSX_LIMITS.rows) invalid(`${where}: at most ${XLSX_LIMITS.rows.toLocaleString("en-US")} rows.`);
  if (raw.columns !== undefined && !Array.isArray(raw.columns)) invalid(`${where}: columns must be a list.`);
  const given = raw.columns ?? (rawRows.some(isRecord) ? headersOf(rawRows) : []);
  if (given.length > XLSX_LIMITS.columns) invalid(`${where}: at most ${XLSX_LIMITS.columns} columns.`);
  const columns = given.map((column, position) => columnOf(column, position, where));
  const hasHeader = columns.some((column) => column.header !== "");
  const position = new Map(columns.map((column, at) => [column.header, at]));
  const rows = rawRows.map((rawRow, rowIndex) => {
    const rowWhere = `${where}, row ${rowIndex + 1}`;
    let cells;
    if (Array.isArray(rawRow)) cells = rawRow;
    else if (isRecord(rawRow)) {
      cells = new Array(columns.length).fill(null);
      for (const [key, value] of Object.entries(rawRow)) {
        if (!position.has(key)) invalid(`${rowWhere}: "${key}" is not one of the column headers.`);
        cells[position.get(key)] = value;
      }
    } else invalid(`${rowWhere} must be a list of cells or an object keyed by column header.`);
    if (cells.length > XLSX_LIMITS.columns) invalid(`${rowWhere}: at most ${XLSX_LIMITS.columns} columns.`);
    budget.cells += cells.length;
    if (budget.cells > XLSX_LIMITS.cells) invalid(`A workbook holds at most ${XLSX_LIMITS.cells.toLocaleString("en-US")} cells here. Split the data or write a CSV file instead.`);
    return cells.map((cell, at) => cellOf(cell, columns[at]?.code ?? "General", `${rowWhere}, column ${columnLetters(at + 1)}`));
  });
  const width = Math.max(columns.length, ...rows.map((row) => row.length), 0);
  return { name, columns, rows, hasHeader, width,
    freezeHeader: hasHeader && raw.freeze_header !== false, filter: hasHeader && raw.filter === true };
}

// Throws an Error that says what to change when the description is not a workbook.
export function validateWorkbookSpec(spec) {
  if (!isRecord(spec) || !Array.isArray(spec.sheets) || !spec.sheets.length) invalid("sheets must be a list with at least one sheet: [{ name, columns, rows }].");
  if (spec.sheets.length > XLSX_LIMITS.sheets) invalid(`At most ${XLSX_LIMITS.sheets} sheets.`);
  const taken = new Set(), budget = { cells: 0 };
  return { sheets: spec.sheets.map((sheet, index) => sheetOf(sheet, index, taken, budget)) };
}

// --- Styles ---------------------------------------------------------------------

function createStyles() {
  const formats = new Map(), xfs = new Map([["0|0|0", 0]]);
  const formatId = (code) => {
    const builtin = builtinFormatId(code);
    if (builtin !== undefined) return builtin;
    if (!formats.has(code)) formats.set(code, FIRST_CUSTOM_FORMAT_ID + formats.size);
    return formats.get(code);
  };
  return {
    // The style index of a cell: its number format, bold, and the header look.
    id(code, bold, header = false) {
      const key = `${formatId(code)}|${bold || header ? 1 : 0}|${header ? 1 : 0}`;
      if (!xfs.has(key)) xfs.set(key, xfs.size);
      return xfs.get(key);
    },
    xml() {
      const numFmts = formats.size ? `<numFmts count="${formats.size}">${[...formats].map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${xmlText(code)}"/>`).join("")}</numFmts>` : "";
      const cellXfs = [...xfs.keys()].map((key) => {
        const [format, bold, header] = key.split("|").map(Number);
        return `<xf numFmtId="${format}" fontId="${bold}" fillId="${header ? 2 : 0}" borderId="${header}" xfId="0"` +
          `${format ? " applyNumberFormat=\"1\"" : ""}${bold ? " applyFont=\"1\"" : ""}${header ? " applyFill=\"1\" applyBorder=\"1\"" : ""}/>`;
      }).join("");
      return `${XML_HEAD}<styleSheet xmlns="${MAIN}">${numFmts}` +
        "<fonts count=\"2\"><font><sz val=\"11\"/><name val=\"Calibri\"/><family val=\"2\"/></font><font><b/><sz val=\"11\"/><name val=\"Calibri\"/><family val=\"2\"/></font></fonts>" +
        "<fills count=\"3\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill>" +
        "<fill><patternFill patternType=\"solid\"><fgColor rgb=\"FFEEF1F5\"/><bgColor indexed=\"64\"/></patternFill></fill></fills>" +
        "<borders count=\"2\"><border><left/><right/><top/><bottom/><diagonal/></border>" +
        "<border><left/><right/><top/><bottom style=\"thin\"><color rgb=\"FF9AA4B2\"/></bottom><diagonal/></border></borders>" +
        "<cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs>" +
        `<cellXfs count="${xfs.size}">${cellXfs}</cellXfs>` +
        "<cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles></styleSheet>";
    },
  };
}

// --- Sheets ---------------------------------------------------------------------

const numberText = (value) => (Object.is(value, -0) ? "0" : String(value));

// What a cell shows, for sizing its column.
function shownLength(cell) {
  if (!cell) return 0;
  if (cell.kind === "number") return formatNumber(cell.value, cell.code).length;
  if (cell.kind === "formula") return 10;
  return Math.max(...String(cell.value).split("\n").map((line) => line.length));
}

function columnWidths(sheet) {
  const widths = [];
  for (let at = 0; at < sheet.width; at++) {
    const column = sheet.columns[at];
    if (column?.width) { widths.push(column.width); continue; }
    let longest = column?.header.length ?? 0;
    for (const row of sheet.rows.slice(0, 500)) longest = Math.max(longest, shownLength(row[at]));
    widths.push(Math.min(60, Math.max(8, longest + 2)));
  }
  return widths;
}

function cellXml(reference, cell, style, cached) {
  const head = `<c r="${reference}"${style ? ` s="${style}"` : ""}`;
  if (cell.kind === "number") return `${head}><v>${numberText(cell.value)}</v></c>`;
  if (cell.kind === "boolean") return `${head} t="b"><v>${cell.value ? 1 : 0}</v></c>`;
  if (cell.kind === "text") return `${head} t="inlineStr"><is><t xml:space="preserve">${xmlText(cell.value)}</t></is></c>`;
  const formula = `<f>${xmlText(cell.value)}</f>`;
  if (typeof cached === "number") return `${head}>${formula}<v>${numberText(cached)}</v></c>`;
  if (typeof cached === "boolean") return `${head} t="b">${formula}<v>${cached ? 1 : 0}</v></c>`;
  if (typeof cached === "string") return `${head} t="str">${formula}<v>${xmlText(cached)}</v></c>`;
  return `${head}>${formula}</c>`;
}

function sheetXml(sheet, index, styles, calculate, counts) {
  const offset = sheet.hasHeader ? 1 : 0;
  const lines = [];
  if (sheet.hasHeader) {
    const cells = sheet.columns.map((column, at) => (column.header === "" ? "" :
      cellXml(`${columnLetters(at + 1)}1`, { kind: "text", value: column.header }, styles.id("General", true, true))));
    lines.push(`<row r="1">${cells.join("")}</row>`);
  }
  sheet.rows.forEach((row, rowIndex) => {
    const number = rowIndex + 1 + offset;
    const cells = row.map((cell, at) => {
      if (!cell) return "";
      let cached;
      if (cell.kind === "formula") {
        counts.formulas++;
        cached = calculate(index, at + 1, number);
        if (cached === null) counts.uncalculated++;
      }
      return cellXml(`${columnLetters(at + 1)}${number}`, cell, styles.id(cell.code, cell.bold), cached);
    }).join("");
    if (cells) lines.push(`<row r="${number}">${cells}</row>`);
  });
  const lastRow = sheet.rows.length + offset;
  const lastCell = `${columnLetters(Math.max(sheet.width, 1))}${Math.max(lastRow, 1)}`;
  const pane = sheet.freezeHeader ? "<pane ySplit=\"1\" topLeftCell=\"A2\" activePane=\"bottomLeft\" state=\"frozen\"/><selection pane=\"bottomLeft\" activeCell=\"A2\" sqref=\"A2\"/>" : "";
  const cols = columnWidths(sheet).map((width, at) => `<col min="${at + 1}" max="${at + 1}" width="${width}" customWidth="1"/>`).join("");
  return `${XML_HEAD}<worksheet xmlns="${MAIN}"><dimension ref="A1${lastCell === "A1" ? "" : `:${lastCell}`}"/>` +
    `<sheetViews><sheetView${index === 0 ? " tabSelected=\"1\"" : ""} workbookViewId="0">${pane}</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>${cols ? `<cols>${cols}</cols>` : ""}` +
    `${lines.length ? `<sheetData>${lines.join("")}</sheetData>` : "<sheetData/>"}` +
    `${sheet.filter && lastRow > 1 ? `<autoFilter ref="A1:${lastCell}"/>` : ""}` +
    "<pageMargins left=\"0.7\" right=\"0.7\" top=\"0.75\" bottom=\"0.75\" header=\"0.3\" footer=\"0.3\"/></worksheet>";
}

// The cells of every sheet as the calculator reads them.
function calculatorSheets(workbook) {
  return workbook.sheets.map((sheet) => {
    const cells = new Map();
    const offset = sheet.hasHeader ? 1 : 0;
    if (sheet.hasHeader) sheet.columns.forEach((column, at) => { if (column.header !== "") cells.set(`${at + 1},1`, { value: column.header }); });
    sheet.rows.forEach((row, rowIndex) => row.forEach((cell, at) => {
      if (cell) cells.set(`${at + 1},${rowIndex + 1 + offset}`, cell.kind === "formula" ? { formula: cell.value } : { value: cell.value });
    }));
    return { name: sheet.name, cells };
  });
}

// --- The package ----------------------------------------------------------------

function coreProperties(title, now) {
  return `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:dcterms=\"http://purl.org/dc/terms/\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">" +
    `<dc:title>${xmlText(title)}</dc:title><dc:creator>EDITH</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${now.toISOString().replace(/\.\d+Z$/, "Z")}</dcterms:created></cp:coreProperties>`;
}

// workbook: the result of validateWorkbookSpec. Resolves { bytes, sheets,
// formulas, uncalculated }: uncalculated counts the formulas written
// without a result (Excel calculates them when it opens the file).
export async function writeWorkbook(workbook, { title = "Workbook", now = new Date() } = {}) {
  const styles = createStyles();
  const calculate = createCalculator(calculatorSheets(workbook));
  const counts = { formulas: 0, uncalculated: 0 };
  const sheetParts = workbook.sheets.map((sheet, index) => [`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet, index, styles, calculate, counts)]);
  const overrides = [
    ["/xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"],
    ...sheetParts.map(([name]) => [`/${name}`, "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"]),
    ["/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
  ];
  const contentTypes = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/>" +
    `${overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join("")}</Types>`;
  const rootRels = `${XML_HEAD}<Relationships xmlns="${PACKAGE_REL}">` +
    `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>` +
    "<Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties\" Target=\"docProps/core.xml\"/></Relationships>";
  const workbookXml = `${XML_HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews><sheets>` +
    `${workbook.sheets.map((sheet, index) => `<sheet name="${xmlText(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}` +
    "</sheets><calcPr calcId=\"191029\" fullCalcOnLoad=\"1\"/></workbook>";
  const workbookRels = `${XML_HEAD}<Relationships xmlns="${PACKAGE_REL}">` +
    `${workbook.sheets.map((_sheet, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}` +
    `<Relationship Id="rId${workbook.sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`;
  const bytes = await packParts([
    ["[Content_Types].xml", contentTypes], ["_rels/.rels", rootRels], ["docProps/core.xml", coreProperties(title, now)],
    ["xl/workbook.xml", workbookXml], ["xl/_rels/workbook.xml.rels", workbookRels], ["xl/styles.xml", styles.xml()], ...sheetParts,
  ]);
  return { bytes, formulas: counts.formulas, uncalculated: counts.uncalculated,
    sheets: workbook.sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows.length + (sheet.hasHeader ? 1 : 0), columns: sheet.width })) };
}
