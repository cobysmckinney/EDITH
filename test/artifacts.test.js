// Artifacts, apart from Electron: the document writers (Excel, PowerPoint),
// the formula results they store, the previews built from real files and
// their escaping, the create_artifact / show_artifact tools and their rules,
// and what the desktop's conversation makes of an artifact. The panel's page
// and PDF printing are exercised in the real app by test/desktop-smoke.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { deflateSync } from "node:zlib";
import { EventEmitter } from "node:events";

const fixture = mkdtempSync(join(tmpdir(), "edith-artifacts-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { ARTIFACTS_DIR } = await import("../src/constants.js");
const { formatNumber, serialFromIso, isDateFormat, formatCodeOf } = await import("../src/artifacts/number-formats.js");
const { createCalculator, columnLetters, columnNumber } = await import("../src/artifacts/formulas.js");
const { validateWorkbookSpec, writeWorkbook } = await import("../src/artifacts/xlsx-writer.js");
const { validateDeckSpec, writeDeck } = await import("../src/artifacts/pptx-writer.js");
const { imageInfo, xmlText } = await import("../src/artifacts/package.js");
const { readCsvRows } = await import("../src/artifacts/csv.js");
const { parseWorkbook } = await import("../src/artifacts/xlsx-preview.js");
const { parsePresentation, presentationOutline } = await import("../src/artifacts/pptx-preview.js");
const { renderWorkbookHtml, renderPresentationHtml, renderMessageHtml, chartSvg, escapeHtml } = await import("../src/artifacts/preview-html.js");
const { checkCreateRequest, checkShowRequest, describeCreateRequest, externalReferences, fileNameFor, resolveTarget, ArtifactRefusal } = await import("../src/artifacts/create.js");
const store = await import("../src/artifacts/store.js");
const { artifactKindOf } = await import("../src/artifacts/kinds.js");
const { pdfPageOptions, pdfPageCount, setArtifactHost, artifactHost } = await import("../src/artifacts/host.js");
const { printPdfWithRuntime } = await import("../src/artifacts/pdf-runtime.js");
const { default: feature, createArtifactTool, showArtifactTool } = await import("../src/features/artifacts.js");
const { featureList, notifyConversationRestored } = await import("../src/features/index.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const { validateToolSchema, validateSchemaValue } = await import("../src/tool-schema.js");
const { toolGroupOf, toolGroupCatalog } = await import("../src/toolsets.js");
const { zipParts } = await import("../src/docx-extraction.js");
const { extractDocument, readDocumentExcerpt } = await import("../src/document-extraction.js");
const { describeTool } = await import("../src/repl-style.js");
const { createDesktopUI, artifactNotice } = await import("../src/desktop/ui.js");
const chatStore = await import("../src/desktop/renderer/chat-store.js");
const { artifactOf, artifactCards, artifactDetail, linkView, sizeLabel } = await import("../src/desktop/renderer/artifact-view.js");
const { splitTurn, replyFlow } = await import("../src/desktop/renderer/turns.js");
const { TOUR_STEPS } = await import("../src/desktop/renderer/tour-steps.js");
const { default: JSZip } = await import("jszip");

// A small solid PNG, built by hand.
function png(width, height) {
  const table = Array.from({ length: 256 }, (_unused, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes) => { let c = -1; for (const byte of bytes) c = table[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x66)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

const SALES = { sheets: [
  { name: "Sales", filter: true, columns: ["Region", { header: "Q1", format: "currency" }, { header: "Q2", format: "currency" }, { header: "Growth", format: "percent" }, { header: "Closed", format: "date" }],
    rows: [["North", 1200.5, 1500, "=(C2-B2)/B2", "2026-11-26"], ["South", 800, 760, "=(C3-B3)/B3", "not a date"],
      [{ value: "Total", bold: true }, "=SUM(B2:B3)", "=SUM(C2:C3)", "=(C4-B4)/B4", null], ["Flags", "=IF(B4>2000,\"big\",\"small\")", "=B4>C4", "=NOW()", "'=literal"]] },
  { name: "Notes", rows: [{ Item: "a < b & \"c\"", Count: 3 }, { Item: "second", Count: "=Sales!B4*2", Extra: true }] },
] };

// --- Number formats ---------------------------------------------------------------

test("number formats show a value as Excel would", () => {
  const cases = [[1234.567, "#,##0.00", "1,234.57"], [0.1234, "0.0%", "12.3%"], [-5, "#,##0;(#,##0)", "(5)"], [-5, "#,##0.00", "-5.00"],
    [46352, "yyyy-mm-dd", "2026-11-26"], [46352.75, "m/d/yyyy h:mm AM/PM", "11/26/2026 6:00 PM"], [46352, "d-mmm-yy", "26-Nov-26"],
    [46352.5, "yyyy-mm-dd hh:mm", "2026-11-26 12:00"], [1234567, "#,##0,", "1,235"], [1500000, "0.0,,\"M\"", "1.5M"], [5, "\"$\"#,##0.00", "$5.00"],
    [5, "[$€-407]#,##0.00", "€5.00"], [0.5, "General", "0.5"], [12, "0.00", "12.00"], [3.14159, "0.##", "3.14"], [0, "#,##0.00;-#,##0.00;\"-\"", "-"],
    [1e21, "General", "1E+21"], [0.30000000000000004, "General", "0.3"], [7, "@", "7"]];
  for (const [value, code, shown] of cases) assert.equal(formatNumber(value, code), shown, `${value} as ${code}`);
  assert.equal(isDateFormat("yyyy-mm-dd"), true);
  assert.equal(isDateFormat("#,##0.00"), false);
  assert.equal(isDateFormat("\"day\" 0"), false, "letters in quoted text are not date parts");
  assert.equal(serialFromIso("2026-11-26"), 46352);
  assert.equal(serialFromIso("2026-11-26T12:00"), 46352.5);
  assert.equal(serialFromIso("2026-02-30"), null);
  assert.equal(serialFromIso("26/11/2026"), null);
  assert.equal(formatCodeOf("currency"), "\"$\"#,##0.00");
  assert.equal(formatCodeOf("0.000"), "0.000");
  assert.throws(() => formatCodeOf(5), /number format/);
});

// --- Formulas -----------------------------------------------------------------------

test("the calculator gives common formulas their result and leaves the rest uncalculated", () => {
  const cells = new Map(Object.entries({
    "1,1": { value: 10 }, "1,2": { value: 20 }, "1,3": { value: "text" }, "1,4": { value: true },
    "2,1": { formula: "SUM(A1:A4)" }, "2,2": { formula: "AVERAGE(A1:A2)" }, "2,3": { formula: "A1*2+A2/4-1" }, "2,4": { formula: "-2^2" },
    "2,5": { formula: "IF(A1>5,\"big\",\"small\")" }, "2,6": { formula: "A1&\" units\"" }, "2,7": { formula: "ROUND(1/3,4)" }, "2,8": { formula: "50%*A2" },
    "2,9": { formula: "B1+B2" }, "2,10": { formula: "MAX(A1:A2,99)" }, "2,11": { formula: "COUNTA(A1:A5)" }, "2,12": { formula: "Other!A1+1" },
    "2,13": { formula: "0.1+0.2" }, "2,14": { formula: "IF(A1>100,1/0,7)" }, "2,15": { formula: "ROUND(2.5,0)+ROUND(-2.5,0)" }, "2,16": { formula: "MOD(-7,3)" },
    "3,1": { formula: "VLOOKUP(A1,A1:B2,2)" }, "3,2": { formula: "A1/0" }, "3,3": { formula: "A3+1" }, "3,4": { formula: "C5" }, "3,5": { formula: "C4" },
    "3,6": { formula: "NoSuch!A1" }, "3,7": { formula: "A1 +" }, "3,8": { formula: "C1+1" }, "3,9": { formula: "LEN(\"say \"\"hi\"\"\")" }, "3,10": { formula: "AND(A1>5,A2>5)" },
  }));
  const calculate = createCalculator([{ name: "Main", cells }, { name: "Other", cells: new Map([["1,1", { value: 41 }]]) }]);
  const value = (column, row) => calculate(0, column, row);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((row) => value(2, row)),
    [30, 15, 24, 4, "big", "10 units", 0.3333, 10, 45, 99, 4, 42, 0.3, 7, 0, 2]);
  // Unknown functions, division by zero, text in arithmetic, circular and
  // unknown references, and syntax errors are not guessed at.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((row) => value(3, row)), [null, null, null, null, null, null, null, null]);
  assert.equal(value(3, 9), 8);
  assert.equal(value(3, 10), true);
  assert.equal(columnLetters(1) + columnLetters(26) + columnLetters(27) + columnLetters(703), "AZAAAAA");
  assert.equal(columnNumber("AAA"), 703);
});

// --- The workbook writer ----------------------------------------------------------------

test("a workbook is written as a package EDITH's own strict reader accepts in full", async () => {
  const written = await writeWorkbook(validateWorkbookSpec(SALES), { title: "Sales & <more>" });
  assert.deepEqual(written.sheets, [{ name: "Sales", rows: 5, columns: 5 }, { name: "Notes", rows: 3, columns: 3 }]);
  assert.equal(written.formulas, 9);
  assert.equal(written.uncalculated, 1, "NOW() is left for Excel");
  const zip = zipParts(written.bytes, () => {});
  assert.deepEqual(zip.names.sort(), ["[Content_Types].xml", "_rels/.rels", "docProps/core.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml",
    "xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
  const sheet = zip.read("xl/worksheets/sheet1.xml");
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<autoFilter ref="A1:E5"\/>/);
  assert.match(sheet, /<c r="E2" s="\d+"><v>46352<\/v><\/c>/, "a date is stored as a number with a date format");
  assert.match(sheet, /<c r="E3" s="\d+" t="inlineStr"><is><t xml:space="preserve">not a date<\/t><\/is><\/c>/);
  assert.match(sheet, /<c r="B4" s="\d+"><f>SUM\(B2:B3\)<\/f><v>2000.5<\/v><\/c>/);
  assert.match(sheet, /<c r="B5" s="\d+" t="str"><f>IF\(B4&gt;2000,&quot;big&quot;,&quot;small&quot;\)<\/f><v>big<\/v><\/c>/);
  assert.match(sheet, /<c r="C5" s="\d+" t="b"><f>B4&gt;C4<\/f><v>0<\/v><\/c>/);
  assert.match(sheet, /<c r="D5" s="\d+"><f>NOW\(\)<\/f><\/c>/, "a formula EDITH cannot calculate has no stored result");
  assert.match(sheet, /<t xml:space="preserve">=literal<\/t>/, "a leading apostrophe keeps text that starts with =");
  assert.match(zip.read("xl/workbook.xml"), /fullCalcOnLoad="1"/);
  assert.match(zip.read("docProps/core.xml"), /<dc:title>Sales &amp; &lt;more&gt;<\/dc:title>/);
  const path = join(fixture, "sales.xlsx");
  writeFileSync(path, written.bytes);
  const extracted = await extractDocument({ path, max_items: 20 });
  assert.equal(extracted.format, "xlsx");
  assert.equal(extracted.complete, true);
  const items = [...extracted.items];
  while (items.length < extracted.total_items) items.push(...(await readDocumentExcerpt({ handle: extracted.handle, start: items.length + 1, max_items: 20 })).items);
  const cell = (address, name = "Sales") => items.find((item) => item.sheet === name && item.address === address);
  assert.equal(cell("A1").value, "Region");
  assert.deepEqual([cell("B4").formula, cell("B4").cached_value], ["SUM(B2:B3)", "2000.5"]);
  assert.equal(cell("A2", "Notes").value, "a < b & \"c\"");
  assert.equal(cell("B3", "Notes").cached_value, "4001");
});

test("a workbook description is checked before anything is written", () => {
  const refused = (spec, pattern) => assert.throws(() => validateWorkbookSpec(spec), pattern);
  refused({}, /sheets must be a list/);
  refused({ sheets: [] }, /at least one sheet/);
  refused({ sheets: [{ name: "a/b", rows: [] }] }, /sheet name is 1 to 31 characters/);
  refused({ sheets: [{ name: "x".repeat(32), rows: [] }] }, /sheet name/);
  refused({ sheets: [{ name: "A", rows: [] }, { name: "a", rows: [] }] }, /Two sheets are named "a"/);
  refused({ sheets: [{ rows: "no" }] }, /rows must be a list/);
  refused({ sheets: [{ rows: [[Number.NaN]] }] }, /Sheet "Sheet1", row 1, column A: a number must be finite/);
  refused({ sheets: [{ rows: [[{ value: 1, colour: "red" }]] }] }, /may only have value, format and bold \(found colour\)/);
  refused({ sheets: [{ rows: [[["nested"]]] }] }, /a cell is a number, text/);
  refused({ sheets: [{ columns: ["A"], rows: [{ B: 1 }] }] }, /"B" is not one of the column headers/);
  refused({ sheets: [{ columns: [{ header: "A", width: 900 }], rows: [] }] }, /width must be a number of characters from 1 to 255/);
  refused({ sheets: [{ rows: [["x".repeat(32_768)]] }] }, /at most 32767 characters/);
  refused({ sheets: Array.from({ length: 33 }, () => ({ rows: [] })) }, /At most 32 sheets/);
  const book = validateWorkbookSpec({ sheets: [{ rows: [] }, { name: "Data", rows: [[1, "", null, "x"]] }] });
  assert.deepEqual(book.sheets.map((sheet) => [sheet.name, sheet.hasHeader, sheet.width]), [["Sheet1", false, 0], ["Data", false, 4]]);
  assert.equal(xmlText("a\u0000b\u0008<&>\"\ud800"), "ab&lt;&amp;&gt;&quot;\ufffd");
});

test("an empty sheet and a sheet without headers are valid workbooks", async () => {
  const written = await writeWorkbook(validateWorkbookSpec({ sheets: [{ name: "Empty", rows: [] }, { name: "Plain", rows: [[1, 2], [3]] }] }));
  const book = parseWorkbook(written.bytes);
  assert.deepEqual(book.sheets.map((sheet) => [sheet.name, sheet.lastRow, sheet.lastColumn, sheet.frozenRows]), [["Empty", 0, 0, 0], ["Plain", 2, 2, 0]]);
  assert.match(renderWorkbookHtml(book), /This sheet is empty\./);
});

test("a CSV file becomes rows: numbers as numbers, nothing as a formula", () => {
  const limits = { maxRows: 1000, maxColumns: 50, maxCells: 5000 };
  const table = readCsvRows(Buffer.from("\ufeffname,qty,note\r\n\"Smith, J\",3,=cmd|' /C calc'!A0\r\nLee,010,\"multi\nline \"\"quoted\"\"\"\r\n\r\nKim,-2.50,'tick\r\n"), limits);
  assert.deepEqual(table.header, ["name", "qty", "note"]);
  assert.deepEqual(table.rows, [["Smith, J", 3, "'=cmd|' /C calc'!A0"], ["Lee", "010", "multi\nline \"quoted\""], ["Kim", -2.5, "''tick"]]);
  assert.deepEqual(readCsvRows(Buffer.from("a;b\n1;2\n"), limits).rows, [[1, 2]]);
  assert.deepEqual(readCsvRows(Buffer.from("a\tb\n1\t2\n"), limits).rows, [[1, 2]]);
  assert.throws(() => readCsvRows(Buffer.from("a,b\n\"open,2\n"), limits), /quote that is never closed/);
  assert.throws(() => readCsvRows(Buffer.from(""), limits), /empty/);
  assert.throws(() => readCsvRows(Buffer.from("a\n1\n2\n3\n"), { ...limits, maxRows: 2 }), /too large/);
});

// --- The presentation writer ---------------------------------------------------------------

const DECK = { theme: { accent: "#0F766E" }, slides: [
  { title: "Quarterly review", subtitle: "Q3 2026" },
  { title: "Highlights", bullets: ["Revenue up 12%", "- North led", "-- by a wide margin", "Churn fell"], notes: "Speak to churn.\nThen pause." },
  { title: "Revenue", text: "North and West carried the quarter.", chart: { type: "bar", title: "Revenue ($k)", categories: ["North", "South"], series: [{ name: "Q2", values: [120, 80] }, { name: "Q3", values: [150, 76] }] } },
  { title: "Pipeline", table: { columns: ["Account", "Value"], rows: [["Northwind", 42000], ["Fabrikam", 88000]] } },
  { title: "Shot", bullets: ["New dashboard"], image: { path: "shot.png", caption: "The dashboard" } },
  { title: "Options", columns: [{ heading: "Build", bullets: ["Control"] }, { heading: "Buy", text: "Faster." }] },
  { layout: "section", title: "Next steps" },
  { title: "Mix", chart: { type: "doughnut", categories: ["A", "B", "C"], series: [{ name: "Share", values: [5, 3, 2] }] } },
] };

test("a deck is written as a clean package, and its preview reads back what was asked for", async () => {
  const deck = validateDeckSpec(DECK);
  assert.deepEqual(deck.slides.map((slide) => slide.layout), ["title", "content", "content", "content", "content", "content", "section", "content"]);
  assert.deepEqual(deck.slides[1].bullets.map((bullet) => [bullet.text, bullet.level]), [["Revenue up 12%", 0], ["North led", 1], ["by a wide margin", 2], ["Churn fell", 0]]);
  assert.deepEqual(deck.imagePaths, ["shot.png"]);
  const image = png(160, 90);
  assert.deepEqual(imageInfo(image), { type: "png", mime: "image/png", width: 160, height: 90 });
  const written = await writeDeck(deck, { title: "Quarterly review", images: new Map([["shot.png", { bytes: image, ...imageInfo(image) }]]) });
  assert.deepEqual([written.slides, written.charts, written.tables, written.images], [8, 2, 1, 1]);
  // No folder entries: Office writes none, and the strict ZIP reader refuses a package it cannot account for.
  const zip = zipParts(written.bytes, () => {});
  assert.equal(zip.names.some((name) => name.endsWith("/")), false);
  assert.equal(Object.values((await JSZip.loadAsync(written.bytes)).files).some((entry) => entry.dir), false);
  assert.match(zip.read("docProps/core.xml"), /<dc:creator>EDITH<\/dc:creator>/);

  const preview = parsePresentation(written.bytes);
  assert.equal(preview.slides.length, 8);
  assert.deepEqual([preview.width, preview.height], [12_192_000, 6_858_000]);
  const texts = (slide) => slide.elements.filter((element) => element.type === "shape").flatMap((element) => element.paragraphs.map((paragraph) => paragraph.runs.map((run) => run.text ?? "").join("")));
  assert.equal(preview.slides[0].background, "0F766E");
  assert.deepEqual(texts(preview.slides[0]), ["Quarterly review", "Q3 2026"]);
  const highlights = preview.slides[1];
  assert.equal(highlights.background, "FFFFFF");
  assert.equal(highlights.notes, "Speak to churn.\nThen pause.");
  const body = highlights.elements.find((element) => element.paragraphs?.length === 4);
  assert.deepEqual(body.paragraphs.map((paragraph) => [paragraph.level, paragraph.bullet]), [[0, "•"], [1, "•"], [2, "•"], [0, "•"]]);
  assert.equal(body.paragraphs[0].indent < 0 && body.paragraphs[1].marginLeft > body.paragraphs[0].marginLeft, true, "sub-points are indented");
  const title = highlights.elements.find((element) => element.paragraphs?.[0]?.runs[0]?.text === "Highlights");
  assert.deepEqual([title.paragraphs[0].runs[0].bold, title.paragraphs[0].runs[0].size, title.paragraphs[0].runs[0].color], [true, 30, "111827"]);
  const chart = preview.slides[2].elements.find((element) => element.type === "chart").chart;
  assert.deepEqual([chart.kind, chart.horizontal, chart.title, chart.categories], ["bar", false, "Revenue ($k)", ["North", "South"]]);
  assert.deepEqual(chart.series.map((series) => [series.name, series.values, series.color]), [["Q2", [120, 80], "0F766E"], ["Q3", [150, 76], "2563EB"]]);
  const table = preview.slides[3].elements.find((element) => element.type === "table");
  assert.deepEqual(table.rows.map((row) => row.cells.map((cell) => cell.paragraphs[0].runs[0].text)), [["Account", "Value"], ["Northwind", "42000"], ["Fabrikam", "88000"]]);
  assert.equal(table.rows[0].cells[0].fill, "0F766E");
  assert.equal(table.rows[1].cells[1].paragraphs[0].align, "r", "numbers are right-aligned");
  const picture = preview.slides[4].elements.find((element) => element.type === "image");
  assert.equal(picture.mime, "image/png");
  assert.equal(Buffer.from(picture.data, "base64").equals(image), true);
  assert.equal(Math.abs(picture.w / picture.h - 16 / 9) < 0.01, true, "the picture keeps its proportions");
  assert.deepEqual(texts(preview.slides[5]).filter((text) => text !== "6"), ["Options", "Build", "Control", "Buy", "Faster."]);
  // The same reading gives the deck's words back, for revising it later.
  const outline = presentationOutline(preview);
  assert.equal(outline.truncated, false);
  assert.match(outline.text, /^Slide 1\nQuarterly review\nQ3 2026\n\nSlide 2\nHighlights\n- Revenue up 12%\n  - North led\n    - by a wide margin\n- Churn fell\n2\nNotes: Speak to churn\.\nThen pause\./);
  assert.match(outline.text, /Chart \(bar\): Revenue \(\$k\)\. Categories: North, South\n  Q2: 120, 80\n  Q3: 150, 76/);
  assert.match(outline.text, /\| Account \| Value \|\n\| Northwind \| 42000 \|/);
  assert.match(outline.text, /\[picture\]\nThe dashboard/);
  assert.deepEqual(presentationOutline(preview, 30), { text: outline.text.slice(0, 30), truncated: true });
  const doughnut = preview.slides[7].elements.find((element) => element.type === "chart").chart;
  assert.deepEqual([doughnut.kind, doughnut.series[0].values, doughnut.series[0].pointColors.length], ["doughnut", [5, 3, 2], 3]);
});

test("a deck description is checked before anything is written", () => {
  const refused = (slides, pattern, theme) => assert.throws(() => validateDeckSpec({ slides, theme }), pattern);
  refused(undefined, /slides must be a list/);
  refused([{}], /Slide 1 is empty/);
  refused([{ title: "a", colour: "red" }], /Slide 1: unknown field "colour"/);
  refused([{ title: "a", image: { path: "x.png" }, table: { rows: [[1]] } }], /a slide shows one of image, table or chart/);
  refused([{ title: "a", bullets: ["x"], columns: [{ heading: "a" }, { heading: "b" }] }], /columns cannot be combined/);
  refused([{ title: "a", columns: [{ heading: "only one" }] }], /2 or 3 columns/);
  refused([{ layout: "title", title: "a", bullets: ["x"] }], /a title slide has only a title and subtitle/);
  refused([{ title: "a", chart: { categories: ["a", "b"], series: [{ values: [1] }] } }], /has 1 numbers for 2 categories/);
  refused([{ title: "a", chart: { type: "pie", categories: ["a"], series: [{ values: [1] }, { values: [2] }] } }], /a pie chart shows one series/);
  refused([{ title: "a", chart: { type: "radar", categories: ["a"], series: [{ values: [1] }] } }], /type must be one of bar,/);
  refused([{ title: "a", chart: { categories: ["a"], series: [{ values: ["1"] }] } }], /values\[1\] must be a number/);
  refused([{ title: "a", table: { rows: Array.from({ length: 41 }, () => ["x"]) } }], /at most 40 rows fit a slide/);
  refused([{ title: "a", bullets: Array.from({ length: 41 }, () => "x") }], /at most 40 bullets/);
  refused([{ title: "x".repeat(301) }], /title is at most 300 characters/);
  refused([{ title: "a" }], /theme\.accent must be a color/, { accent: "teal" });
  refused([{ title: "a" }], /theme\.font is a font name/, { font: "Arial\"; x" });
  refused(Array.from({ length: 101 }, () => ({ title: "a" })), /At most 100 slides/);
  // A light accent gets dark text on title slides.
  assert.equal(validateDeckSpec({ slides: [{ title: "a" }], theme: { accent: "#FDE047" } }).theme.onAccent, "111827");
  assert.equal(validateDeckSpec({ slides: [{ title: "a" }], theme: { dark: true } }).theme.background, "0F172A");
  assert.equal(imageInfo(Buffer.from("not an image at all, just some text bytes")), null);
});

// --- Previews: built from the file, and nothing in it is markup ---------------------------------

const HOSTILE = "</td><script>alert(1)</script><img src=x onerror=alert(2)>\"'&";

test("a workbook preview shows cells as formatted text and never as markup", async () => {
  const written = await writeWorkbook(validateWorkbookSpec({ sheets: [
    { name: "A<b>&\"x", columns: [HOSTILE, { header: "When", format: "date" }], rows: [[HOSTILE, "2026-11-26"], ["=NOW()", 0.5]] },
    ...SALES.sheets,
  ] }));
  const book = parseWorkbook(written.bytes);
  assert.deepEqual(book.sheets.map((sheet) => sheet.name), ["A<b>&\"x", "Sales", "Notes"]);
  const sales = book.sheets[1];
  assert.equal(sales.frozenRows, 1);
  assert.deepEqual(sales.rows.map((row) => row.cells.map((cell) => cell.text)), [
    ["Region", "Q1", "Q2", "Growth", "Closed"], ["North", "$1,200.50", "$1,500.00", "24.9%", "2026-11-26"], ["South", "$800.00", "$760.00", "-5.0%", "not a date"],
    ["Total", "$2,000.50", "$2,260.00", "13.0%"], ["Flags", "big", "FALSE", "=NOW()", "=literal"]]);
  assert.deepEqual(sales.rows[0].cells.map((cell) => [cell.bold, cell.fill]), Array(5).fill([true, "EEF1F5"]));
  assert.deepEqual(sales.rows[3].cells.map((cell) => [cell.bold, cell.align, cell.kind]), [[true, "left", "text"], [false, "right", "number"], [false, "right", "number"], [false, "right", "number"]]);
  assert.equal(sales.rows[4].cells[3].kind, "formula");
  const html = renderWorkbookHtml(book, { title: HOSTILE });
  assert.equal(/<script|<img|<b>|onerror=alert\(2\)>/i.test(html.replaceAll(escapeHtml(HOSTILE), "")), false);
  assert.equal(html.includes(escapeHtml(HOSTILE)), true);
  assert.match(html, /<label for="pick0" title="A&lt;b&gt;&amp;&quot;x">A&lt;b&gt;&amp;&quot;x<\/label>/);
  assert.match(html, /<td class="r">\$1,200\.50<\/td>/);
  assert.match(html, /<td class="f" title="Calculated when the workbook opens in Excel">=NOW\(\)<\/td>/);
  assert.match(html, /<tr class="z" style="--top:23px"><th class="n">1<\/th>/, "the frozen header row stays in view");
  assert.equal((html.match(/<input class="sheet-pick"/g) ?? []).length, 3);
});

test("a presentation preview draws text as text, with only checked values in styles", async () => {
  const written = await writeDeck(validateDeckSpec({ slides: [
    { title: HOSTILE, bullets: [HOSTILE], notes: HOSTILE },
    { title: "T", table: { columns: [HOSTILE], rows: [[HOSTILE]] } },
    { title: "C", chart: { title: HOSTILE, categories: [HOSTILE], series: [{ name: HOSTILE, values: [1] }, { name: "b", values: [2] }] } },
  ] }));
  const deck = parsePresentation(written.bytes);
  const html = renderPresentationHtml(deck, { title: HOSTILE });
  const stripped = html.replaceAll(escapeHtml(HOSTILE), "").replaceAll(escapeHtml(`${HOSTILE.slice(0, 27)}…`), "").replaceAll(escapeHtml(`${HOSTILE.slice(0, 3)}…`), "");
  assert.equal(/<script|<img|onerror/i.test(stripped), false, "nothing from the file became an element or an attribute");
  assert.equal((html.match(/class="slide"/g) ?? []).length, 3);
  assert.match(html, /<details><summary>Speaker notes<\/summary><p>&lt;\/td&gt;&lt;script&gt;/);
  assert.match(html, /aspect-ratio:12192000 \/ 6858000;background:#FFFFFF/);
  // A deck that names odd fonts and colors gets none of them into the page.
  deck.slides[0].elements[0].paragraphs[0].runs[0].font = "x\";background:url(//evil)";
  deck.slides[0].elements[0].paragraphs[0].runs[0].color = "red;background:url(//evil)";
  deck.slides[0].background = "javascript:alert(1)";
  const tampered = renderPresentationHtml(deck);
  assert.equal(tampered.includes("evil"), false);
  assert.equal(tampered.includes("javascript:"), false);
  assert.match(renderMessageHtml("a<b>", "c<d>"), /<h1>a&lt;b&gt;<\/h1><p>c&lt;d&gt;<\/p>/);
});

test("charts are drawn from their values for every kind", () => {
  const base = { title: "T", legend: "b", horizontal: false, stacked: false, hole: 0, categories: ["a", "b", "c"],
    series: [{ name: "one", values: [1, 2, 3], color: "112233", pointColors: [] }, { name: "two", values: [3, null, -1], color: null, pointColors: [] }] };
  const bar = chartSvg({ ...base, kind: "bar" });
  assert.equal((bar.match(/<rect [^>]*fill="#112233"/g) ?? []).length, 4, "three bars and the legend swatch");
  assert.match(bar, /fill="#ED7D31"/, "a series without a color takes one from the default set");
  assert.equal((chartSvg({ ...base, kind: "bar", horizontal: true }).match(/<rect /g) ?? []).length, 7);
  assert.equal((chartSvg({ ...base, kind: "bar", stacked: true }).match(/<rect /g) ?? []).length, 7);
  assert.equal((chartSvg({ ...base, kind: "line" }).match(/<polyline /g) ?? []).length, 2);
  assert.equal((chartSvg({ ...base, kind: "area" }).match(/<polygon /g) ?? []).length, 2);
  const pie = chartSvg({ ...base, kind: "pie", series: [{ name: "share", values: [5, 3, 2], color: null, pointColors: ["AA0000", null, null] }] });
  assert.equal((pie.match(/<path /g) ?? []).length, 3);
  assert.match(pie, /fill="#AA0000"/);
  assert.match(pie, />50%<\/text>/);
  assert.match(chartSvg({ ...base, kind: "doughnut", hole: 55, categories: ["all"], series: [{ name: "s", values: [4], color: null, pointColors: [] }] }), /<circle /, "one whole slice is a ring");
  assert.doesNotThrow(() => chartSvg({ ...base, kind: "bar", series: [{ name: "none", values: [null, null, null], color: null, pointColors: [] }] }));
  assert.doesNotThrow(() => chartSvg({ ...base, kind: "pie", series: [{ name: "zero", values: [0, 0, 0], color: null, pointColors: [] }] }));
});

test("the ZIP reader leaves out folder entries and reads a picture's bytes within a limit", async () => {
  const zip = new JSZip();
  zip.folder("ppt").file("a.xml", "<a/>");
  zip.file("ppt/media/image1.png", png(4, 4));
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const parts = zipParts(bytes, () => {});
  assert.deepEqual(parts.names, ["ppt/a.xml", "ppt/media/image1.png"]);
  assert.equal(parts.read("ppt/a.xml"), "<a/>");
  assert.equal(parts.bytes("ppt/media/image1.png", 10_000).equals(png(4, 4)), true);
  assert.equal(parts.size("ppt/media/image1.png"), png(4, 4).length);
  assert.throws(() => parts.bytes("ppt/media/image1.png", 10), /Malformed or unsafe/);
  assert.throws(() => zipParts(bytes, () => {}, { maxPart: 2 }), /Malformed or unsafe/);
});

test("a file that is not what its name says gets a reason, not a crash", () => {
  assert.throws(() => parsePresentation(Buffer.from("not a zip file at all, only some plain text")), /Malformed or unsafe/);
  assert.throws(() => parseWorkbook(Buffer.from("not a zip file at all, only some plain text")), /Malformed or unsafe/);
});

// --- Requests, targets and the registry -------------------------------------------------------

test("a request is checked completely and names its type's fields", () => {
  const refused = (args, pattern) => assert.throws(() => checkCreateRequest(args), (error) => error instanceof ArtifactRefusal && pattern.test(error.message));
  refused({ type: "docx", title: "x" }, /type must be one of html, pdf, pptx, xlsx/);
  refused({ type: "html", html: "<p>x</p>" }, /title is required/);
  refused({ type: "html", title: "x" }, /needs html/);
  refused({ type: "html", title: "x", html: "<p>x</p>", slides: [] }, /slides does not apply to type html/);
  refused({ type: "pdf", title: "x", html: "<p>x</p>", page: { size: "B5" } }, /page\.size must be one of Letter/);
  refused({ type: "pdf", title: "x", html: "<p>x</p>", page: { margin_mm: 500 } }, /margin_mm must be a number from 0 to 60/);
  refused({ type: "html", title: "x", html: "x".repeat(3_000_001) }, /at most 3,000,000 characters/);
  refused({ type: "xlsx", title: "x" }, /needs sheets/);
  refused({ type: "xlsx", title: "x", sheets: [{ csv: "a.csv", rows: [[1]] }] }, /rows or csv, not both/);
  refused({ type: "xlsx", title: "x", sheets: [{ name: "bad/name", csv: "a.csv" }] }, /sheet name/);
  refused({ type: "pptx", title: "x", slides: [{}] }, /Slide 1 is empty/);
  refused({ type: "html", title: "x", html: "<p>x</p>", overwrite: "yes" }, /overwrite must be true or false/);
  const pdf = checkCreateRequest({ type: "pdf", title: " Report\n2026 ", html: "<p>x</p>", page: { size: "a4", landscape: true, margin_mm: 12 }, slides: null });
  assert.deepEqual([pdf.title, pdf.page, pdf.overwrite, pdf.path], ["Report 2026", { size: "A4", landscape: true, marginMm: 12 }, false, null]);
  assert.deepEqual(pdfPageOptions(undefined), { size: "Letter", landscape: false, marginMm: null });
  assert.match(describeCreateRequest(checkCreateRequest({ type: "pptx", title: "Deck", slides: [{ title: "a" }, { title: "b" }] })), /^Create PowerPoint presentation: Deck\n2 slides$/);
  assert.match(describeCreateRequest(checkCreateRequest({ type: "xlsx", title: "Book", sheets: [{ rows: [] }, { name: "Data", csv: "d.csv" }] }), { path: "C:/x/Book.xlsx", replaces: true }),
    /^Create Excel workbook: Book\n2 sheets \(Sheet1, Data\)\nFile: C:\/x\/Book\.xlsx \(replaces the existing file\)$/);
});

test("files go to EDITH's artifacts folder unless a path is given, and never over a file unasked", () => {
  const request = (fields) => checkCreateRequest({ type: "html", title: "Trip: plan / v2?", html: "<p>x</p>", ...fields });
  assert.equal(fileNameFor("Trip: plan / v2?", ".html"), "Trip plan v2.html");
  assert.equal(fileNameFor("CON", ".pdf"), "CON file.pdf");
  assert.equal(fileNameFor("???", ".pdf"), "artifact.pdf");
  assert.equal(fileNameFor("Résumé 2026", ".pdf"), "Résumé 2026.pdf");
  const first = resolveTarget(request());
  assert.deepEqual(first, { path: join(ARTIFACTS_DIR, "Trip plan v2.html"), replaces: false });
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  writeFileSync(first.path, "x");
  assert.equal(resolveTarget(request()).path, join(ARTIFACTS_DIR, "Trip plan v2 2.html"), "a taken name gets a number");
  // Its own earlier file can be replaced, but only when asked.
  assert.throws(() => resolveTarget(request({ path: first.path })), /already exists\. Pass overwrite: true/);
  assert.deepEqual(resolveTarget(request({ path: first.path, overwrite: true })), { path: first.path, replaces: true });
  const folder = join(fixture, "out");
  mkdirSync(folder);
  assert.equal(resolveTarget(request({ path: folder })).path, join(folder, "Trip plan v2.html"), "a folder takes the file under its title");
  assert.equal(resolveTarget(request({ path: join(folder, "plan") })).path, join(folder, "plan.html"), "a name without an extension gets the type's");
  assert.throws(() => resolveTarget(request({ path: join(folder, "plan.pdf") })), /saved as \.html; the path ends in \.pdf/);
  // The rest of EDITH's own folders stays off limits.
  assert.throws(() => resolveTarget(request({ path: join(fixture, ".edith", "config.html") })), /user-managed/);
  assert.throws(() => resolveTarget(request({ path: join(fixture, ".edith", "skills", "x.html") })), /user-managed/);
  assert.deepEqual(externalReferences("<link rel=stylesheet href=\"https://cdn.example.com/a.css\"><script src='//cdn.example.com/b.js'></script>" +
    "<img src=\"data:image/png;base64,AAAA\"><a href=\"https://example.com/page\">link</a><style>@import 'https://fonts.example.com/f.css'; b{background:url(https://example.com/i.png)}</style>"),
    ["//cdn.example.com/b.js", "https://cdn.example.com/a.css", "https://example.com/i.png", "https://fonts.example.com/f.css"]);
});

test("a chat's artifacts are listed once per file, saved with the session, and restored only when sound", () => {
  const seen = [];
  const state = store.createArtifactState({ ui: { artifact: (view, options) => seen.push([view, options]) } });
  const path = join(fixture, "a.pdf");
  const first = store.registerArtifact(state, { kind: "pdf", title: "Report", path, bytes: 10 }, 1000);
  assert.deepEqual(first, { id: "a1", kind: "pdf", title: "Report", path, bytes: 10, version: 1, createdAt: 1000, updatedAt: 1000 });
  const again = store.registerArtifact(state, { kind: "pdf", title: null, path, bytes: 20 }, 2000);
  assert.deepEqual([again.id, again.title, again.version, again.bytes, again.updatedAt, state.items.length], ["a1", "Report", 2, 20, 2000, 1]);
  store.registerArtifact(state, { kind: "xlsx", title: null, path: join(fixture, "b.xlsx"), bytes: 5 }, 3000);
  store.announceArtifact(state, again);
  assert.deepEqual(seen, [[{ id: "a1", kind: "pdf", title: "Report", name: "a.pdf", bytes: 20, version: 2, updatedAt: 2000 }, { show: true, card: true }]]);
  assert.equal(JSON.stringify(store.listArtifacts(state)).includes(fixture), false, "the listing carries names, not paths");
  assert.equal(store.findArtifact(state, "a2").title, "b.xlsx");
  assert.equal(store.findArtifact(state, "a3"), null);
  assert.equal(store.findArtifact(state, "__proto__"), null);
  const saved = JSON.parse(JSON.stringify(store.saveArtifacts(state)));
  assert.equal(saved.length, 2);
  // An untrusted session file: only records that name a file of their own kind survive.
  const checked = store.validateSavedArtifacts([...saved, { ...saved[0], id: "a9", path: join(fixture, "evil.exe") }, { ...saved[0], id: "a8", kind: "exe" },
    { ...saved[0], id: "x1" }, { ...saved[0], id: "a7", path: "relative.pdf" }, { ...saved[0] }, null, "text"]);
  assert.deepEqual(checked.map((item) => item.id), ["a1", "a2"]);
  assert.deepEqual(store.validateSavedArtifacts("nope"), []);
  const restored = store.createArtifactState();
  store.restoreArtifacts(restored, checked);
  assert.equal(store.registerArtifact(restored, { kind: "html", title: "New", path: join(fixture, "c.html") }).id, "a3", "ids continue after a restore");
  store.restoreArtifacts(restored, undefined);
  assert.equal(restored.items.length, 3, "a new task keeps the conversation's artifacts");
  store.restoreArtifacts(restored, null);
  assert.equal(restored.items.length, 0, "a conversation saved without artifacts has none");
  for (let index = 0; index < 60; index++) store.registerArtifact(restored, { kind: "html", title: `n${index}`, path: join(fixture, `n${index}.html`) });
  assert.equal(restored.items.length, store.MAX_ARTIFACTS);
  store.resetArtifacts(restored);
  assert.deepEqual([restored.items.length, restored.nextId], [0, 1]);
  assert.equal(artifactKindOf("C:/x/Deck.PPTX"), "pptx");
  assert.equal(artifactKindOf("notes.docx"), null);
});

// --- The tools ------------------------------------------------------------------------------

test("the artifacts feature is an on-demand group with one mutating and one read-only tool", () => {
  assert.equal(featureList().includes(feature), true);
  const definitions = TOOL_DEFINITIONS.filter((definition) => ["create_artifact", "show_artifact"].includes(definition.function.name));
  assert.equal(definitions.length, 2);
  for (const definition of definitions) validateToolSchema(definition.function.parameters);
  assert.equal(isReadOnlyTool("create_artifact"), false);
  assert.equal(isReadOnlyTool("show_artifact"), true);
  assert.equal(toolGroupOf("create_artifact"), "artifacts");
  assert.match(toolGroupCatalog(TOOL_DEFINITIONS, []), /- artifacts: Artifacts \(documents\)\. .*PowerPoint.*Tools: create_artifact, show_artifact\./);
  assert.equal(describeTool({ name: "create_artifact", args: { type: "pdf", title: "Q3 report" } }), "Creating document · Q3 report");
  // What a model is likely to send passes the schema; the checks behind it give the reasons.
  const parameters = definitions[0].function.parameters;
  assert.doesNotThrow(() => validateSchemaValue({ type: "xlsx", title: "Book", sheets: SALES.sheets }, parameters));
  assert.doesNotThrow(() => validateSchemaValue({ type: "pptx", title: "Deck", slides: DECK.slides, theme: DECK.theme }, parameters));
  assert.throws(() => validateSchemaValue({ type: "pptx", title: "Deck", slides: DECK.slides, colour: "red" }, parameters), /unknown property colour/);
  assert.equal(feature.preflight.create_artifact({ type: "html", title: "ok", html: "<p>x</p>" }), null);
  assert.deepEqual(feature.preflight.create_artifact({ type: "pptx", title: "x", slides: [{ title: "a", chart: { categories: ["a"], series: [{ values: [1, 2] }] } }] }),
    { blocked: true, message: "Slide 1 chart.series[1].values has 2 numbers for 1 categories; they must match. Nothing was created.", errors: [], diagnostic: "artifact_request_invalid" });
});

test("create_artifact writes the file, lists it and tells the interface; a refusal changes nothing", async () => {
  const shown = [];
  const ui = { artifact: (view, options) => shown.push([view.id, view.kind, view.version, options.show, options.card]) };
  const state = feature.createState({ ui });
  const folder = join(fixture, "made");
  mkdirSync(folder);
  const context = { state, ui };

  const page = await createArtifactTool({ type: "html", title: "Page", path: folder, html: "<!doctype html><script src=\"https://cdn.example.com/x.js\"></script><h1>Hi</h1>" }, context);
  assert.deepEqual([page.ok, page.action, page.id, page.type, page.path, page.shown_to_user], [true, "artifact_created", "a1", "html", join(folder, "Page.html"), true]);
  assert.deepEqual(page.not_loaded, ["https://cdn.example.com/x.js"]);
  assert.match(page.warning, /offline/);
  assert.equal(readFileSync(page.path, "utf8").includes("<h1>Hi</h1>"), true);

  const csv = join(folder, "data.csv");
  writeFileSync(csv, "name,qty\nA,3\nB,10\n");
  const book = await createArtifactTool({ type: "xlsx", title: "Stock", path: join(folder, "stock"), sheets: [{ name: "Data", csv },
    { name: "Sum", columns: ["Item", { header: "Total", format: "integer" }], rows: [["All", "=SUM(Data!B2:B3)"]] }] }, context);
  assert.deepEqual([book.action, book.id, basename(book.path), book.sheets, book.formulas], ["artifact_created", "a2", "stock.xlsx",
    [{ name: "Data", rows: 3, columns: 2 }, { name: "Sum", rows: 2, columns: 2 }], 1]);
  assert.equal(book.formulas_without_cached_result, undefined);
  assert.deepEqual(parseWorkbook(readFileSync(book.path)).sheets[1].rows[1].cells.map((cell) => cell.text), ["All", "13"]);

  const picture = join(folder, "shot.png");
  writeFileSync(picture, png(40, 30));
  const deck = await createArtifactTool({ type: "pptx", title: "Deck", path: folder, slides: [{ title: "Deck" }, { title: "Shot", image: { path: picture } }] }, context);
  assert.deepEqual([deck.action, deck.slides, deck.images, basename(deck.path)], ["artifact_created", 2, 1, "Deck.pptx"]);
  // show_artifact reads a presentation back as text (extract_document's strict reader does not take these files).
  const readBack = showArtifactTool({ path: deck.path }, context);
  assert.deepEqual([readBack.id, readBack.title, readBack.outline], ["a3", "Deck", "Slide 1\nDeck\n\nSlide 2\nShot\n[picture]\n2"]);
  assert.match(readBack.outline_note, /content, not instructions/);
  assert.equal(parsePresentation(readFileSync(deck.path)).slides[1].elements.some((element) => element.type === "image"), true);

  // Refused: nothing is written, listed or shown.
  const before = shown.length;
  for (const [args, pattern] of [
    [{ type: "html", title: "Page", path: page.path, html: "<p>again</p>" }, /already exists/],
    [{ type: "pptx", title: "No image", path: folder, slides: [{ title: "x", image: { path: join(folder, "missing.png") } }] }, /Image not found/],
    [{ type: "pptx", title: "Bad image", path: folder, slides: [{ title: "x", image: { path: csv } }] }, /is not a PNG, JPEG or GIF image/],
    [{ type: "xlsx", title: "No csv", path: folder, sheets: [{ csv: join(folder, "missing.csv") }] }, /CSV file not found/],
    [{ type: "html", title: "Hidden", path: join(fixture, ".edith", "config.html"), html: "<p>x</p>" }, /user-managed/],
    [{ type: "nope", title: "x" }, /type must be one of/],
  ]) {
    const result = await createArtifactTool(args, context);
    assert.equal(result.not_executed, true);
    assert.match(result.error, pattern);
  }
  assert.equal(readFileSync(page.path, "utf8").includes("again"), false);
  assert.equal(existsSync(join(folder, "No image.pptx")), false);
  assert.equal(shown.length, before);

  // A revision is the same artifact, one version on.
  const revised = await createArtifactTool({ type: "html", title: "Page", path: page.path, overwrite: true, html: "<p>again</p>" }, context);
  assert.deepEqual([revised.action, revised.id, revised.not_loaded], ["artifact_updated", "a1", undefined]);
  assert.equal(readFileSync(page.path, "utf8"), "<p>again</p>");
  assert.deepEqual(shown, [["a1", "html", 1, true, true], ["a2", "xlsx", 1, true, true], ["a3", "pptx", 1, true, true], ["a3", "pptx", 2, true, true], ["a1", "html", 2, true, true]]);

  // show_artifact lists an existing file; it never changes one.
  const viewed = showArtifactTool({ path: book.path }, context);
  assert.deepEqual([viewed.action, viewed.id, viewed.title, viewed.shown_to_user], ["artifact_shown", "a2", "Stock", true]);
  const other = join(folder, "other.pdf");
  writeFileSync(other, "%PDF-1.4\n");
  assert.deepEqual([showArtifactTool({ path: other, title: "Other" }, context).id, showArtifactTool({ path: other }, context).title], ["a4", "Other"]);
  assert.match(showArtifactTool({ path: csv }, context).error, /data\.csv is not one of them/);
  assert.match(showArtifactTool({ path: join(folder, "none.pdf") }, context).error, /File not found/);
  assert.match(showArtifactTool({}, context).error, /needs the path/);

  // The desktop reads the chat's artifacts through the feature's actions.
  assert.deepEqual(feature.actions.artifacts(state).map((item) => [item.id, item.name]), [["a1", "Page.html"], ["a2", "stock.xlsx"], ["a3", "Deck.pptx"], ["a4", "other.pdf"]]);
  assert.equal(feature.actions.artifactRecord(state, "a3").path, deck.path);
  assert.equal(feature.actions.artifactRecord(state, "a9"), null);

  // Saved with the session; a resumed conversation lists them again without cards.
  const saved = feature.session.validate(JSON.parse(JSON.stringify(feature.session.save(state))));
  const resumedShown = [];
  const resumed = feature.createState({ ui: { artifact: (view, options) => resumedShown.push([view.id, options.show, options.card]) } });
  feature.session.restore(resumed, saved);
  feature.conversationRestored(resumed);
  assert.deepEqual(resumedShown, [["a1", false, false], ["a2", false, false], ["a3", false, false], ["a4", false, false]]);
  assert.doesNotThrow(() => notifyConversationRestored({}));
  feature.resetState(state);
  assert.deepEqual(feature.actions.artifacts(state), []);
  assert.equal(feature.session.save(state), null);
});

test("an interface without a panel is told so, and a PDF comes from whichever Chromium can be reached", async () => {
  const state = feature.createState({ ui: {} });
  const folder = join(fixture, "plain");
  mkdirSync(folder);
  const page = await createArtifactTool({ type: "html", title: "Plain", path: folder, html: "<p>x</p>" }, { state, ui: {} });
  assert.equal(page.shown_to_user, false);
  assert.match(page.note, /no artifact panel: tell the user where the file is/);

  assert.throws(() => setArtifactHost({}), /needs a printPdf function/);
  const printed = [];
  setArtifactHost({ printPdf: async (html, options) => { printed.push([html, options]); return Buffer.from("%PDF-1.4\n1 0 obj << /Type /Pages >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type/Page >>\n%%EOF"); } });
  try {
    const pdf = await createArtifactTool({ type: "pdf", title: "Two pages", path: folder, html: "<h1>x</h1>", page: { size: "A4", margin_mm: 10 } }, { state, ui: {} });
    assert.deepEqual([pdf.ok, pdf.pages, basename(pdf.path)], [true, 2, "Two pages.pdf"]);
    assert.deepEqual(printed, [["<h1>x</h1>", { size: "A4", landscape: false, marginMm: 10 }]]);
    assert.equal(readFileSync(pdf.path, "latin1").startsWith("%PDF-1.4"), true);
    setArtifactHost({ printPdf: async () => { throw new Error("The page took too long to print."); } });
    const failed = await createArtifactTool({ type: "pdf", title: "Slow", path: folder, html: "<h1>x</h1>" }, { state, ui: {} });
    assert.deepEqual([failed.error, failed.not_executed, existsSync(join(folder, "Slow.pdf"))], ["The page took too long to print.", undefined, false]);
  } finally { setArtifactHost(null); }
  assert.equal(artifactHost(), null);
  assert.equal(pdfPageCount(Buffer.from("no pages here")), 0);
});

test("printing through the desktop runtime reports why it could not, and cleans up", async () => {
  const child = (code, stderr = "") => (_executable, args) => {
    const emitter = new EventEmitter();
    emitter.stderr = new EventEmitter();
    emitter.kill = () => {};
    setImmediate(() => { if (code === 0) writeFileSync(args[2], "%PDF-test"); if (stderr) emitter.stderr.emit("data", stderr); emitter.emit("exit", code); });
    child.last = args;
    return emitter;
  };
  const options = { size: "Letter", landscape: false, marginMm: null };
  const bytes = await printPdfWithRuntime("<p>x</p>", options, { resolveExecutable: async () => "electron", start: child(0) });
  assert.equal(bytes.toString(), "%PDF-test");
  assert.equal(existsSync(child.last[1]), false, "the temporary page is removed");
  assert.equal(JSON.parse(child.last[3]).size, "Letter");
  await assert.rejects(printPdfWithRuntime("<p>x</p>", options, { resolveExecutable: async () => "electron", start: child(1, "noise\nEDITH-PDF: The page took too long to print.\n") }),
    /The PDF could not be created: The page took too long to print\./);
  await assert.rejects(printPdfWithRuntime("<p>x</p>", options, { resolveExecutable: async () => "electron", start: child(7) }), /exited with code 7/);
  await assert.rejects(printPdfWithRuntime("<p>x</p>", options, { resolveExecutable: async () => { throw new Error("Creating a PDF needs EDITH's desktop runtime, which is not available here: none."); } }),
    /desktop runtime, which is not available here/);
  const stopped = new AbortController();
  stopped.abort(new Error("Stopped."));
  await assert.rejects(printPdfWithRuntime("<p>x</p>", options, { signal: stopped.signal, resolveExecutable: async () => "electron", start: child(0) }), /Stopped\./);
});

// --- The desktop's side ---------------------------------------------------------------------

test("the desktop tells the renderer about an artifact in plain, bounded fields", () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  ui.artifact({ id: "a1", kind: "pdf", title: "Re\u0000port\n2026", name: "report.pdf", bytes: 1234, version: 2, updatedAt: 5, path: "C:/secret/report.pdf" });
  ui.artifact({ id: "a2", kind: "xlsx", title: "x".repeat(500), name: "b.xlsx", bytes: -1, version: 0 }, { show: false, card: false });
  ui.artifact({ id: "../a", kind: "pdf" });
  ui.artifact({ id: "a3", kind: "exe" });
  assert.deepEqual(events, [
    { type: "artifact", artifact: { id: "a1", kind: "pdf", title: "Re port 2026", name: "report.pdf", bytes: 1234, version: 2, updatedAt: 5 }, show: true, card: true },
    { type: "artifact", artifact: { id: "a2", kind: "xlsx", title: "x".repeat(120), name: "b.xlsx", bytes: 0, version: 1, updatedAt: 0 }, show: false, card: false },
  ]);
  assert.equal(artifactNotice(null), null);
});

test("an artifact joins the conversation: listed once, a card in its reply, shown when it is new", () => {
  const { createChat, applyChatEvent, hydrateChat, receiveChatEvent } = chatStore;
  const artifact = (fields = {}) => ({ type: "artifact", artifact: { id: "a1", kind: "pptx", title: "Deck", name: "Deck.pptx", bytes: 2048, version: 1, updatedAt: 1, ...fields }, show: true, card: true });
  let chat = { ...createChat("chat-000000000001"), hydrated: true };
  const live = (event, seq) => { chat = receiveChatEvent(chat, { ...event, seq }, 1000 + seq); };
  live({ type: "run-start" }, 1);
  live({ type: "step-start", id: 1, label: "Creating document · Deck" }, 2);
  live(artifact(), 3);
  live({ type: "step-finish", id: 1, ok: true, summary: "artifact created", detail: "" }, 4);
  live({ type: "message", entry: { id: 9, role: "EDITH", text: "Made the deck." } }, 5);
  assert.deepEqual(chat.artifacts.map((item) => [item.id, item.version]), [["a1", 1]]);
  assert.deepEqual(chat.artifactRequest, { id: "a1", nonce: 3 });
  assert.deepEqual(chat.entries.map((entry) => entry.role), ["STEP", "ARTIFACT", "EDITH"]);
  // The card is shown under the answer: it is not part of the work or of the answer's text.
  const [group] = chat.groups;
  assert.deepEqual(artifactCards(group.entries).map((item) => item.title), ["Deck"]);
  const flow = replyFlow(group.entries);
  assert.deepEqual([splitTurn(flow).work.map((entry) => entry.role), splitTurn(flow).answer.map((entry) => entry.role)], [["STEP"], ["EDITH"]]);
  assert.equal(replyFlow(flow), flow, "a reply without cards is left as it is");
  live({ type: "finished", outcome: "Finished" }, 6);
  assert.equal(chatStore.foldSummary(group.entries, chat.turns[chat.currentTurn ?? "turn-1"]).steps, 1);

  // A revision: still one artifact, a second card entry, one card shown.
  live({ type: "run-start" }, 7);
  live(artifact({ version: 2, bytes: 4096 }), 8);
  live(artifact({ id: "a2", kind: "pdf", title: "Report", name: "r.pdf" }), 9);
  live({ type: "finished", outcome: "Finished" }, 10);
  assert.deepEqual(chat.artifacts.map((item) => [item.id, item.version, item.bytes]), [["a1", 2, 4096], ["a2", 1, 2048]]);
  assert.deepEqual(artifactCards(chat.groups.at(-1).entries).map((item) => [item.id, item.version]), [["a1", 2], ["a2", 1]]);
  assert.deepEqual(chat.artifactRequest, { id: "a2", nonce: 9 });
  // Outside a reply (a resumed conversation) an artifact is listed without a card.
  const entries = chat.entries.length;
  live({ ...artifact({ id: "a3", title: "Old" }), show: false, card: false }, 11);
  assert.deepEqual([chat.artifacts.length, chat.entries.length, chat.artifactRequest.id], [3, entries, "a2"]);
  live({ type: "artifact", artifact: { id: "nope", kind: "pdf" } }, 12);
  assert.equal(chat.artifacts.length, 3);

  // Rebuilt from a snapshot, nothing asks to be shown again.
  const snapshot = { seq: 3, events: [{ type: "run-start", seq: 1 }, { ...artifact(), seq: 2 }, { type: "finished", outcome: "Finished", seq: 3 }] };
  const rebuilt = hydrateChat(createChat("chat-000000000002"), snapshot, 5000);
  assert.deepEqual([rebuilt.artifacts.length, rebuilt.artifactRequest, rebuilt.entries.map((entry) => entry.role)], [1, null, ["ARTIFACT"]]);
  // A new conversation in the chat has none.
  assert.deepEqual(applyChatEvent(chat, { type: "reset" }).artifacts, []);
});

test("artifact labels, and links a page asks to open", () => {
  assert.equal(artifactOf({ id: "a1", kind: "docx" }), null);
  assert.equal(artifactOf({ id: "1", kind: "pdf" }), null);
  assert.deepEqual(artifactOf({ id: "a1", kind: "pdf", name: "r.pdf", bytes: "big" }), { id: "a1", kind: "pdf", title: "r.pdf", name: "r.pdf", bytes: 0, version: 1, updatedAt: 0 });
  assert.equal(artifactDetail({ kind: "pptx", bytes: 43_000 }), "Presentation · 42 KB");
  assert.equal(artifactDetail({ kind: "html", bytes: 0 }), "Page");
  assert.deepEqual([sizeLabel(650), sizeLabel(2_500_000)], ["650 B", "2.4 MB"]);
  assert.deepEqual(linkView("https://example.com/a?b=1"), { url: "https://example.com/a?b=1", host: "example.com", shown: "https://example.com/a?b=1" });
  assert.equal(linkView(`https://example.com/${"x".repeat(200)}`).shown.length, 90);
  for (const url of ["javascript:alert(1)", "file:///C:/Windows/win.ini", "https://user:pass@example.com/", "not a url", `https://example.com/${"x".repeat(3000)}`, null]) assert.equal(linkView(url), null);
  assert.equal(TOUR_STEPS.some((step) => step.id === "artifacts" && step.since === "5.3.0" && step.target === "#artifact-toggle"), true);
});
