// Artifacts, apart from Electron: the presentation writer, the previews
// built from real files and their escaping, the create_artifact /
// show_artifact tools and their rules, a workbook from write_document
// becoming an artifact, and what the desktop's conversation makes of one. The panel's page
// and PDF printing are exercised in the real app by test/desktop-smoke.js.
import test from "node:test";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";
import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { deflateSync } from "node:zlib";
import { EventEmitter } from "node:events";

const { home: fixture } = fixtureHome("artifacts");

const { ARTIFACTS_DIR } = await import("../src/constants.js");
const { requireArtifactFile, saveArtifactCopy } = await import("../src/desktop/artifact-files.js");
const { formatNumber, isDateFormat } = await import("../src/artifacts/number-formats.js");
const { buildXlsx, normalizeSheets } = await import("../src/documents/xlsx-writer.js");
const { validateDeckSpec, writeDeck } = await import("../src/artifacts/pptx-writer.js");
const { imageInfo } = await import("../src/artifacts/package.js");
const { parseWorkbook } = await import("../src/artifacts/xlsx-preview.js");
const { parsePresentation, presentationOutline, chartOf } = await import("../src/artifacts/pptx-preview.js");
const { renderWorkbookHtml, renderPresentationHtml, renderMessageHtml, chartSvg, escapeHtml, MAX_PREVIEW_CELLS, MAX_PREVIEW_GRID_CHARS } = await import("../src/artifacts/preview-html.js");
const { checkCreateRequest, checkShowRequest, describeCreateRequest, externalReferences, fileNameFor, resolveTarget, ArtifactRefusal } = await import("../src/artifacts/create.js");
const store = await import("../src/artifacts/store.js");
const { artifactKindOf, CREATABLE_TYPES, ARTIFACT_TYPES, opensInOwnApp } = await import("../src/artifacts/kinds.js");
const { pdfPageOptions, pdfPageCount, setArtifactHost } = await import("../src/artifacts/host.js");
const { printPdfWithRuntime } = await import("../src/artifacts/pdf-runtime.js");
const { default: feature, createArtifactTool, showArtifactTool } = await import("../src/features/artifacts.js");
const { default: documents } = await import("../src/features/documents.js");
const { featureList, notifyConversationRestored } = await import("../src/features/index.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const { validateToolSchema, validateSchemaValue } = await import("../src/tool-schema.js");
const { toolGroupOf, toolGroupCatalog } = await import("../src/toolsets.js");
const { zipParts } = await import("../src/ooxml-package.js");
const { describeTool } = await import("../src/repl-style.js");
const { createDesktopUI, artifactNotice } = await import("../src/desktop/ui.js");
const chatStore = await import("../src/desktop/renderer/chat-store.js");
const { artifactOf, artifactCards, artifactDetail, linkView, sizeLabel, artifactToOpen, opensInOwnApp: panelOffersOpen, openLabel } = await import("../src/desktop/renderer/artifact-view.js");
const { splitTurn, replyFlow } = await import("../src/desktop/renderer/turns.js");
const { TOUR_STEPS } = await import("../src/desktop/renderer/tour-steps.js");
const { filesArtifact, pickedKey } = await import("../src/desktop/renderer/panel-view.js");
const { default: JSZip } = await import("jszip");

test("the Files panel reports missing and replaced documents before opening or revealing them", async () => {
  const missing = join(fixture, "missing.pdf");
  await assert.rejects(requireArtifactFile(missing), /moved or deleted/);
  await assert.rejects(requireArtifactFile(fixture), /no longer a file/);
  await assert.rejects(saveArtifactCopy(missing, join(fixture, "elsewhere.pdf")), /moved or deleted/);
});

test("Save a copy needs a different file, including when the original has a second name", async () => {
  const original = join(fixture, "original.html"), alias = join(fixture, "alias.html"), copy = join(fixture, "copy.html");
  writeFileSync(original, "original");
  linkSync(original, alias);
  await assert.rejects(saveArtifactCopy(original, original), /original file/);
  await assert.rejects(saveArtifactCopy(original, alias), /original file/);
  assert.equal(await saveArtifactCopy(original, copy), "copy.html");
  assert.equal(readFileSync(copy, "utf8"), "original");
  assert.equal(readFileSync(original, "utf8"), "original");
  await assert.rejects(saveArtifactCopy(original, fixture), error => !error.message.includes(fixture) && /could not be saved/.test(error.message));
});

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

// A workbook as Excel writes one: shared strings, number formats, a styled and
// frozen header row, stored formula results, a merged range and two sheets.
async function styledWorkbook({ sheetName = "Sales", text = "North", columns = `<col min="1" max="1" width="20" customWidth="1"/>` } = {}) {
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
  const zip = new JSZip();
  const part = (name, xml) => zip.file(name, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${xml}`, { createFolders: false });
  part("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`);
  part("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  part("xl/workbook.xml", `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="${escape(sheetName)}" sheetId="1" r:id="rId1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/><sheet name="Notes" sheetId="3" r:id="rId2"/></sheets></workbook>`);
  part("xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`);
  part("xl/sharedStrings.xml", `<sst xmlns="${main}"><si><t>Region</t></si><si><t>Q1</t></si><si><r><t>Clo</t></r><r><t>sed</t></r><rPh><t>reading aid</t></rPh></si><si><t>${escape(text)}</t></si></sst>`);
  part("xl/styles.xml", `<styleSheet xmlns="${main}"><numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd"/></numFmts>` +
    `<fonts count="3"><font><sz val="11"/><color theme="1"/></font><font><b/><sz val="11"/></font><font><i/><color rgb="FFC00000"/></font></fonts>` +
    `<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEEF1F5"/></patternFill></fill></fills>` +
    `<cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0"/><xf numFmtId="0" fontId="1" fillId="2"/><xf numFmtId="164" fontId="0" fillId="0"/><xf numFmtId="165" fontId="0" fillId="0"/><xf numFmtId="10" fontId="2" fillId="0"/><xf numFmtId="0" fontId="0" fillId="0"><alignment horizontal="center" wrapText="1"/></xf></cellXfs></styleSheet>`);
  part("xl/worksheets/sheet1.xml", `<worksheet xmlns="${main}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols>${columns}</cols><sheetData>` +
    `<row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1" t="s" s="1"><v>1</v></c><c r="C1" t="s" s="1"><v>2</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" s="2"><v>1200.5</v></c><c r="C2" s="3"><v>46352</v></c></row>` +
    `<row r="4"><c r="A4" t="inlineStr" s="5"><is><t>Total</t></is></c><c r="B4" s="2"><f>SUM(B2:B3)</f><v>2000.5</v></c><c r="C4" s="4"><v>0.1234</v></c><c r="D4"><f>NOW()</f></c><c r="E4" t="b"><v>1</v></c><c r="F4" t="e"><v>#DIV/0!</v></c><c r="G4" t="str"><f>A2&amp;"!"</f><v>North!</v></c></row>` +
    `</sheetData><mergeCells count="1"><mergeCell ref="A5:B6"/></mergeCells></worksheet>`);
  part("xl/worksheets/sheet2.xml", `<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1"><v>3</v></c></row></sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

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
});

test("unsupported masks keep the original number in the formatter and rendered workbook", async () => {
  const zip = await JSZip.loadAsync(await styledWorkbook());
  const styles = await zip.file("xl/styles.xml").async("string");
  const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
  for (const [code, value] of [["000-00-0000", 123456789], ["[Red]General", 123456789], ["0.00e+00", 0.000123],
    ["[Blue]general", -123], ["0;[Red](000-000)", -123456], ["0;[Red]General", -17], ["0.0e-00", 0.0023]]) {
    assert.equal(formatNumber(value, code), String(value), code);
    zip.file("xl/styles.xml", styles.replace("&quot;$&quot;#,##0.00", code), { createFolders: false });
    zip.file("xl/worksheets/sheet1.xml", sheet.replace("<v>1200.5</v>", `<v>${value}</v>`), { createFolders: false });
    const html = renderWorkbookHtml(parseWorkbook(await zip.generateAsync({ type: "nodebuffer" })));
    assert.ok(html.includes(`>${value}</td>`), code);
  }
  assert.equal(formatNumber(42, '0" General 00"'), "42 General 00");
  assert.equal(formatNumber(12, '000"–"00'), "12");
});

test("conditional formats keep the signed number instead of applying the wrong label or scale", () => {
  const scaled = '[>=1000000]$#,##0.0,,"M";[>=1000]$#,##0.0,"K";$#,##0';
  const labelled = '[Red][<0]"Loss "$#,##0;"Gain "$#,##0';
  for (const code of [scaled, labelled, '[=0]"None";yyyy-mm-dd', '[<>10]0.00;0%']) {
    for (const value of [500, -5000, 0, 1200000]) assert.equal(formatNumber(value, code), String(value));
  }
  assert.equal(formatNumber(0.25, '"[>=0] "0%'), "[>=0] 25%");
  assert.equal(formatNumber(0.25, '\\[>=\\]0%'), "[>=]25%");
  assert.equal(formatNumber(-2, '0;[Red](0)'), "(2)");
});

test("a long or repetitive number format costs little and still reads as before (#385)", () => {
  const started = Date.now();
  for (let cell = 0; cell < 200; cell++) {
    assert.equal(formatNumber(46352, "m ".repeat(20_000)), "46352", "a code longer than Excel allows shows the plain number");
    assert.equal(formatNumber(46352, "m ".repeat(127)).trim().split(" ").length, 127, "within the limit, every month token is shown");
  }
  assert.ok(Date.now() - started < 5_000, "format codes are read in time linear in their length");
  assert.equal(formatNumber(46352.5, `h:mm ${"m".repeat(3)} ${"x".repeat(240)}`).startsWith("12:00 Nov "), true);
  assert.equal(formatNumber(46352.75, "[h]:mm:ss"), "1112466:00:00");
  assert.equal(formatNumber(46352.75, "mm:ss"), "00:00", "\"m\" before seconds is minutes");
  assert.equal(formatNumber(46352, "mm/dd"), "11/26");
});

test("elapsed-time formats show minutes, not the month, and count whole hours, minutes or seconds (#657)", () => {
  const eightThirty = 8.5 / 24;
  const cases = [[eightThirty, "[h]:mm", "8:30"], [eightThirty, "[hh]:mm", "08:30"], [1.5, "[h]:mm", "36:00"], [1.5, "[hh]:mm", "36:00"],
    [1.5, "[h]:mm:ss", "36:00:00"], [1.5, "[Red][h]:mm", "36:00"], [1.5, "[h] \"h\" mm \"min\"", "36 h 00 min"],
    [61 / 1440, "[mm]:ss", "61:00"], [61.5 / 1440, "[m]:ss", "61:30"], [1.5, "[m]", "2160"], [5 / 86_400, "[ss]", "05"], [1.5, "[s]", "129600"],
    // A value a hair under 36 hours is 36:00, as its minutes already said.
    [1.5 - 1e-10, "[h]:mm", "36:00"],
    // Outside an elapsed format "m" is read as before.
    [eightThirty, "h:mm", "8:30"], [46352, "mm/dd", "11/26"], [46352, "[$-409]mmmm d", "November 26"], [46352.75, "[h]:mm:ss", "1112466:00:00"]];
  for (const [value, code, shown] of cases) assert.equal(formatNumber(value, code), shown, `${value} as ${code}`);
});

test("a time is shown rounded to the second it shows, as Excel shows it; minutes are still cut", () => {
  const time = (hours, minutes, seconds) => (hours * 3600 + minutes * 60 + seconds) / 86_400;
  const cases = [[time(10, 30, 59.6), "h:mm:ss", "10:31:00"], [time(10, 30, 59.6), "h:mm", "10:31"], [time(10, 30, 45), "h:mm", "10:30"],
    [time(10, 30, 59.4), "h:mm:ss", "10:30:59"], [46352 + time(23, 59, 59.7), "m/d/yyyy h:mm", "11/27/2026 0:00"],
    // A date without its time is not moved to the next day.
    [46352 + time(23, 59, 59.7), "m/d/yyyy", "11/26/2026"],
    [time(0, 0, 1.26), "mm:ss.0", "00:01.3"], [time(0, 0, 1.26), "mm:ss.00", "00:01.26"], [1 + time(11, 59, 59.6), "[h]:mm:ss", "36:00:00"],
    [time(8, 14, 59.8), "h:mm AM/PM", "8:15 AM"]];
  for (const [value, code, shown] of cases) assert.equal(formatNumber(value, code), shown, `${value} as ${code}`);
});

test("a zero in an Accounting format is its dash, without a digit after it (#657)", () => {
  const accounting = "_(\"$\"* #,##0.00_);_(\"$\"* \\(#,##0.00\\);_(\"$\"* \"-\"??_);_(@_)";
  const comma = "_(* #,##0.00_);_(* \\(#,##0.00\\);_(* \"-\"??_);_(@_)";
  const euro = "_-* #,##0.00\\ \"€\"_-;\\-* #,##0.00\\ \"€\"_-;_-* \"-\"??\\ \"€\"_-;_-@_-";
  const cases = [[0, accounting, "$-"], [0, comma, "-"], [0, euro, "- €"], [1234.5, accounting, "$1,234.50"], [-1234.5, accounting, "$(1,234.50)"],
    [1234.5, euro, "1,234.50 €"], [0, "#,##0.00;-#,##0.00;\"-\"", "-"], [0, "\"n/a\"#", "n/a"], [5, "\"-\"??", "-5"],
    // With nothing else to show, a zero stays a 0: the preview reads an empty text as a cell without a value.
    [0, "#", "0"], [0, "??", "0"], [0, "#,###", "0"], [0.4, "#", "0"], [0, "#,##0", "0"], [0, "#.##", "0"], [0, "#.00", ".00"], [0, "0.0#", "0.0"]];
  for (const [value, code, shown] of cases) assert.equal(formatNumber(value, code), shown, `${value} as ${code}`);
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
  assert.match(zip.read("docProps/core.xml"), /<dc:creator>Orion<\/dc:creator>/);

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

test("a deck refuses characters a presentation cannot hold, and its title drops them (#387)", async () => {
  const refused = (slide, pattern) => assert.throws(() => validateDeckSpec({ slides: [slide] }), pattern);
  refused({ title: "a\uFFFFb" }, /Slide 1 title contains U\+FFFF, a character a presentation cannot hold/);
  refused({ title: "a", bullets: ["ok", "x\uFFFE"] }, /bullets\[2\].*contains U\+FFFE/);
  refused({ title: "a", table: { columns: ["A"], rows: [["\uD800"]] } }, /rows\[1\]\[1\] contains U\+D800/);
  refused({ title: "a", chart: { categories: ["x\uFFFF"], series: [{ values: [1] }] } }, /categories\[1\] contains U\+FFFF/);
  refused({ title: "a", notes: "\uDC00" }, /notes contains U\+DC00/);
  // A title is a name: such a character becomes a space, and the limit never leaves half of a pair.
  assert.equal(store.cleanTitle("Q3\uFFFFreview\uD800"), "Q3 review");
  assert.equal(store.cleanTitle(`${"x".repeat(119)}😀`), "x".repeat(119));
  assert.equal(checkCreateRequest({ type: "pptx", title: "Plan\uFFFE B", slides: [{ title: "a" }] }).title, "Plan B");
  // Ordinary text, emoji included, is written and reads back.
  const written = await writeDeck(validateDeckSpec({ slides: [{ title: "Café 😀", bullets: ["naïve — “quoted”"] }] }), { title: store.cleanTitle("Deck\uFFFF😀") });
  const preview = parsePresentation(written.bytes);
  assert.match(JSON.stringify(preview.slides[0]), /Café 😀/);
  assert.match(zipParts(written.bytes, () => {}).read("docProps/core.xml"), /<dc:title>Deck 😀<\/dc:title>/);
});

// --- Previews: built from the file, and nothing in it is markup ---------------------------------

const HOSTILE = "</td><script>alert(1)</script><img src=x onerror=alert(2)>\"'&";

test("a workbook preview shows each cell as Excel would, and never as markup", async () => {
  const book = parseWorkbook(await styledWorkbook({ sheetName: "A<b>&\"x", text: HOSTILE }));
  assert.deepEqual(book.sheets.map((sheet) => sheet.name), ["A<b>&\"x", "Notes"], "a hidden sheet is left out");
  const [sales] = book.sheets;
  assert.deepEqual([sales.frozenRows, sales.lastRow, sales.lastColumn, sales.columns[0]], [1, 4, 7, 20]);
  assert.deepEqual(sales.merges, [{ row: 5, column: 1, lastRow: 6, lastColumn: 2 }]);
  assert.deepEqual(sales.rows.map((row) => row.cells.map((cell) => cell.text)), [
    ["Region", "Q1", "Closed"], [HOSTILE, "$1,200.50", "2026-11-26"], ["Total", "$2,000.50", "12.34%", "=NOW()", "TRUE", "#DIV/0!", "North!"]]);
  assert.deepEqual(sales.rows[0].cells.map((cell) => [cell.bold, cell.fill]), Array(3).fill([true, "EEF1F5"]));
  assert.deepEqual(sales.rows[2].cells.map((cell) => [cell.kind, cell.align]),
    [["text", "center"], ["number", "right"], ["number", "right"], ["formula", "left"], ["boolean", "center"], ["error", "center"], ["text", "left"]]);
  assert.deepEqual([sales.rows[2].cells[2].italic, sales.rows[2].cells[2].color, sales.rows[2].cells[0].wrap, sales.rows[1].cells[1].color], [true, "C00000", true, "000000"]);
  const html = renderWorkbookHtml(book, { title: HOSTILE });
  assert.equal(/<script|<img|<b>|onerror=alert\(2\)>/i.test(html.replaceAll(escapeHtml(HOSTILE), "")), false);
  assert.equal(html.includes(escapeHtml(HOSTILE)), true);
  assert.match(html, /<label for="pick0" title="A&lt;b&gt;&amp;&quot;x">A&lt;b&gt;&amp;&quot;x<\/label>/);
  assert.match(html, /<td class="r">\$1,200\.50<\/td>/, "a near-black text color gives way to the app's own");
  assert.match(html, /<td class="r i" style="color:#C00000">12\.34%<\/td>/);
  assert.match(html, /<td class="f" title="Calculated when the workbook opens in Excel">=NOW\(\)<\/td>/);
  assert.match(html, /<tr class="z" style="--top:23px"><th class="n">1<\/th><td class="b" style="background:#EEF1F5;color:#1c2226">Region<\/td>/, "the frozen header row stays in view");
  assert.match(html, /<col style="width:152px">/);
  assert.equal((html.match(/<input class="sheet-pick"/g) ?? []).length, 2);
  // What write_document saves reads the same way.
  const written = parseWorkbook(buildXlsx(normalizeSheets([{ name: "Data", header: true, rows: [["Item", "Count"], ["00123", 4], [HOSTILE, true]] }, { name: "Empty", rows: [] }])));
  assert.deepEqual(written.sheets.map((sheet) => [sheet.name, sheet.lastRow, sheet.frozenRows]), [["Data", 3, 1], ["Empty", 0, 0]]);
  assert.deepEqual(written.sheets[0].rows.map((row) => row.cells.map((cell) => cell.text)), [["Item", "Count"], ["00123", "4"], [HOSTILE, "TRUE"]]);
  assert.match(renderWorkbookHtml(written), /This sheet is empty\./);
});

test("hidden tabs do not crowd visible sheets out of the workbook preview", async () => {
  const zip = await JSZip.loadAsync(await styledWorkbook());
  const main = "xl/workbook.xml";
  const xml = await zip.file(main).async("string");
  const hidden = Array.from({ length: 50 }, (_, index) =>
    `<sheet name="Hidden${index}" sheetId="${index + 4}" state="veryHidden" r:id="rId${index + 4}"/>`).join("");
  zip.file(main, xml.replace("<sheets>", `<sheets>${hidden}`), { createFolders: false });
  const book = parseWorkbook(await zip.generateAsync({ type: "nodebuffer" }));
  assert.deepEqual(book.sheets.map(sheet => sheet.name), ["Sales", "Notes"]);
  assert.deepEqual(book.warnings, []);
});

test("a large sheet still shows the merged headings declared after the last preview row", async () => {
  const zip = await JSZip.loadAsync(await styledWorkbook());
  const part = "xl/worksheets/sheet1.xml";
  const sheet = (await zip.file(part).async("string"))
    .replace("</sheetData>", '<row r="2001"><c r="A2001"><v>8888</v></c></row></sheetData>')
    .replace('<mergeCell ref="A5:B6"/>', '<mergeCell ref="A2001:B2002"/><mergeCell ref="A1:B1"/>')
    .replace('mergeCells count="1"', 'mergeCells count="2"');
  zip.file(part, sheet, { createFolders: false });
  const book = parseWorkbook(await zip.generateAsync({ type: "nodebuffer" }));
  const [sales] = book.sheets;
  assert.equal(sales.truncated, true);
  assert.equal(sales.lastRow, 4);
  assert.deepEqual(sales.merges, [{ row: 1, column: 1, lastRow: 1, lastColumn: 2 }]);
  const html = renderWorkbookHtml(book);
  assert.match(html, /<td [^>]*colspan="2"[^>]*>Region<\/td>/);
  assert.doesNotMatch(html, />8888<|>Q1</);
});

test("inline phonetic annotations stay out of cell text and missing results stay unknown", async () => {
  const zip = await JSZip.loadAsync(await styledWorkbook());
  const file = "xl/worksheets/sheet2.xml";
  const xml = await zip.file(file).async("string");
  const cells = '<c r="B1" t="inlineStr"><is><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></is></c>' +
    '<c r="C1" t="b"><f>A1&gt;0</f></c><c r="D1" t="b"><v>0</v></c>' +
    '<c r="E1" t="s"><f>A1</f><v/></c><c r="F1" t="d"><v>2026-12-17T08:30:00</v></c>';
  zip.file(file, xml.replace("</row>", cells + "</row>"), { createFolders: false });
  const book = parseWorkbook(await zip.generateAsync({ type: "nodebuffer" }));
  assert.deepEqual(book.sheets[1].rows[0].cells.map(cell => cell.text), ["3", "東京", "=A1>0", "FALSE", "=A1", "2026-12-17T08:30:00"]);
});

test("a workbook preview uses its own date system without shifting elapsed time", async () => {
  const zip = await JSZip.loadAsync(await styledWorkbook());
  const main = "xl/workbook.xml";
  const xml = await zip.file(main).async("string");
  for (const flag of ["true", "1", "false", "0"]) {
    zip.file(main, xml.replace("<sheets>", `<workbookPr date1904="${flag}"/><sheets>`), { createFolders: false });
    const book = parseWorkbook(await zip.generateAsync({ type: "nodebuffer" }));
    assert.equal(book.sheets[0].rows[1].cells[2].text, ["true", "1"].includes(flag) ? "2030-11-27" : "2026-11-26");
  }
  assert.equal(formatNumber(0, "yyyy-mm-dd", { date1904: true }), "1904-01-01");
  assert.equal(formatNumber(1.5, "[h]:mm", { date1904: true }), "36:00");
  assert.equal(formatNumber(0.5, "yyyy-mm-dd hh:mm"), "1900-01-00 12:00");
  assert.equal(formatNumber(1, "yyyy-mm-dd"), "1900-01-01");
  assert.equal(formatNumber(59, "yyyy-mm-dd"), "1900-02-28");
  assert.equal(formatNumber(60.5, "yyyy-mm-dd hh:mm"), "1900-02-29 12:00");
  assert.equal(formatNumber(61, "yyyy-mm-dd"), "1900-03-01");
});

test("a workbook preview shows text stored with _xHHHH_ escapes as Excel does (#658)", async () => {
  const book = parseWorkbook(await styledWorkbook({ text: "one_x000D_\ntwo _x0041_ _x005F_x0041_ _x0007_" }));
  assert.equal(book.sheets[0].rows[1].cells[0].text, "one\r\ntwo A _x0041_ _x0007_", "a shared string");
  const written = parseWorkbook(buildXlsx(normalizeSheets([{ rows: [["_x0041_ part", "a_b"]] }])));
  assert.deepEqual(written.sheets[0].rows[0].cells.map((cell) => cell.text), ["_x0041_ part", "a_b"], "an inline string write_document saved");
});

test("overlapping merged ranges cost no more than the grid they are drawn on (#385)", () => {
  const cell = (column, text) => ({ column, text, kind: "text", bold: false, italic: false, color: null, fill: null, wrap: false, align: "left" });
  const sheet = (merges) => ({ name: "S", columns: [], rows: [{ index: 1, cells: [cell(1, "Top"), cell(3, "Side")] }, { index: 4, cells: [cell(1, "Low")] }],
    merges, frozenRows: 0, lastRow: 2_000, lastColumn: 100, truncated: false, defaultWidth: null });
  const started = Date.now();
  const html = renderWorkbookHtml({ sheets: [sheet(Array.from({ length: 5_000 }, () => ({ row: 1, column: 1, lastRow: 2_000, lastColumn: 100 })))], warnings: [] });
  assert.ok(Date.now() - started < 10_000, "5,000 full-sheet merges render quickly");
  assert.equal((html.match(/rowspan=/g) ?? []).length, 1, "the first range is drawn; the ones that overlap it are skipped");
  assert.match(html, /<td colspan="100" rowspan="2000">Top<\/td>/);
  // Ranges that do not overlap are all drawn, and the cells they cover are left out.
  const normal = renderWorkbookHtml({ sheets: [sheet([{ row: 1, column: 1, lastRow: 2, lastColumn: 2 }, { row: 1, column: 3, lastRow: 1, lastColumn: 4 },
    { row: 4, column: 1, lastRow: 3, lastColumn: 1 }])], warnings: [] });
  assert.match(normal, /<th class="n">1<\/th><td colspan="2" rowspan="2">Top<\/td><td colspan="2">Side<\/td><td><\/td>/);
  assert.match(normal, /<th class="n">2<\/th><td><\/td><td><\/td><td><\/td>/);
  assert.match(normal, /<th class="n">4<\/th><td>Low<\/td><td><\/td>/, "a range whose last row is above its first is skipped");
});

test("a workbook's preview page stays within one budget, however sparse its sheets or long its cells (#919)", () => {
  const cell = (column, text) => ({ column, text, kind: "text", bold: false, italic: false, color: null, fill: null, wrap: false, align: "left" });
  const sheet = (name, rows) => ({ name, columns: [], rows, merges: [], frozenRows: 0, lastRow: rows.at(-1).index,
    lastColumn: Math.max(...rows.map((row) => row.cells.at(-1).column)), truncated: false, defaultWidth: null });
  const render = (sheets) => renderWorkbookHtml({ sheets, warnings: [] });
  const count = (html, pattern) => (html.match(pattern) ?? []).length;
  const withinBudget = (html) => {
    assert.ok(html.length < MAX_PREVIEW_GRID_CHARS + 500_000, `${html.length} characters`);
    assert.ok(count(html, /<td/g) <= MAX_PREVIEW_CELLS, `${count(html, /<td/g)} cells`);
  };

  // 50 sheets, each with one cell at CV2000.
  withinBudget(render(Array.from({ length: 50 }, (_unused, at) => sheet(`S${at}`, [{ index: 2_000, cells: [cell(100, "x")] }]))));

  // Full sheets of long text, beside a small one that is still shown whole.
  const long = "&".repeat(2_000);
  const full = Array.from({ length: 2_000 }, (_unused, at) => ({ index: at + 1, cells: Array.from({ length: 100 }, (_none, column) => cell(column + 1, long)) }));
  const big = render([sheet("Big", full), sheet("Also big", full), sheet("Small", [{ index: 1, cells: [cell(1, "Total")] }])]);
  withinBudget(big);
  assert.match(big, /shows the first [\d,]+ rows and 100 columns of this sheet/);
  assert.match(big, /<th class="n">1<\/th><td>Total<\/td>/);

  // A grid that is cut ends at the last row and column with something in them.
  const used = Array.from({ length: 10 }, (_unused, at) => ({ index: at + 1, cells: [cell(3, "x")] }));
  const cut = render(Array.from({ length: 5 }, (_unused, at) => sheet(`C${at}`, [...used, { index: 2_000, cells: [cell(100, "far")] }])));
  assert.match(cut, /shows the first 10 rows and 3 columns of this sheet/);
});

test("a workbook's column widths are read only within the preview, whatever range the file states (#383)", async () => {
  const started = Date.now();
  const book = parseWorkbook(await styledWorkbook({ columns: `<col min="-2000000000" max="2" width="9"/><col min="99" max="4000000000" width="7"/><col min="5" max="3" width="30"/>` }));
  assert.ok(Date.now() - started < 5_000, "a huge column range finishes quickly");
  const [sales] = book.sheets;
  assert.deepEqual([sales.columns[0], sales.columns[1], sales.columns[98], sales.columns[99]], [9, 9, 7, 7]);
  assert.equal(sales.columns.length, 100, "nothing past the last column the preview shows");
  assert.deepEqual(Object.keys(sales.columns).filter((key) => !/^\d+$/.test(key)), [], "no negative indexes");
  assert.equal(sales.columns[2], undefined, "a range whose min is past its max sets nothing");
  assert.deepEqual(sales.rows[0].cells.map((cell) => cell.text), ["Region", "Q1", "Closed"]);
});

test("the package reader hands a picture's bytes to a preview, within a limit", async () => {
  const zip = new JSZip();
  zip.file("ppt/a.xml", "<a/>", { createFolders: false });
  zip.file("ppt/media/image1.png", png(4, 4), { createFolders: false });
  const parts = zipParts(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), () => {}, "PPTX");
  assert.deepEqual(parts.names, ["ppt/a.xml", "ppt/media/image1.png"]);
  assert.equal(parts.read("ppt/a.xml"), "<a/>");
  assert.equal(parts.bytes("ppt/media/image1.png", 10_000).equals(png(4, 4)), true);
  assert.equal(parts.size("ppt/media/image1.png"), png(4, 4).length);
  assert.equal(parts.size("ppt/none.png"), null);
  assert.throws(() => parts.bytes("ppt/media/image1.png", 10), /PPTX part ppt\/media\/image1\.png is too large to show/);
  assert.throws(() => parts.bytes("ppt/none.png", 10_000), /Malformed or unsafe PPTX package/);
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

test("stacked charts keep negative values below zero and the axis covers the full range", () => {
  const series = (values) => ({ name: "Sales", values });
  const chart = { kind: "bar", categories: ["Q1"], stacked: true, series: [series([-3]), series([2]), series([-6])] };
  for (const horizontal of [false, true]) {
    const svg = chartSvg({ ...chart, horizontal });
    const bars = [...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)]
      .map((match) => match.slice(1).map(Number));
    assert.equal(bars.length, 3);
    const [[x1, y1, w1, h1], [x2, y2, w2, h2], [x3, y3, w3, h3]] = bars;
    const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, a + " near " + b);
    assert.ok(bars.every(([, , width, height]) => width > 0 && height > 0));
    if (horizontal) { near(x1 + w1, x2); near(x3 + w3, x1); near(w3, 2 * w1); }
    else { near(y2 + h2, y1); near(y1 + h1, y3); near(h3, 2 * h1); }
    assert.match(svg, />-10<\/text>/);
  }
  const peak = chartSvg({ ...chart, stacked: false, series: [series([8.1])] });
  assert.match(peak, />10<\/text>/, "round the upper tick up to cover the highest value");
  for (const values of [[Number.MIN_VALUE], [-1e308, 1e308]]) {
    const extreme = chartSvg({ kind: "bar", categories: values.map(String), series: [series(values)] });
    assert.doesNotMatch(extreme, /NaN|Infinity|undefined/);
    assert.doesNotMatch(extreme, /height="0"/);
  }
});

test("scatter plots keep each series' x coordinates, uneven spacing and missing pairs", () => {
  const points = (axis, values) => `<c:${axis}Val><c:numLit>` + values.map((value, index) => value === null ? "" :
    `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("") + `</c:numLit></c:${axis}Val>`;
  const series = (name, x, y) => `<c:ser><c:tx><c:v>${name}</c:v></c:tx>${points("x", x)}${points("y", y)}</c:ser>`;
  const xml = '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:scatterChart>' +
    series("A", [-2, 0, 8], [-1, 2, 4]) + series("B", [8, null, -2], [3, 3, 2]) +
    '</c:scatterChart></c:plotArea></c:chart></c:chartSpace>';
  const chart = chartOf(xml, {}, () => {});
  assert.deepEqual(chart.series.map((item) => item.xValues), [[-2, 0, 8], [8, null, -2]]);
  const svg = chartSvg(chart);
  const x = [...svg.matchAll(/<circle cx="([\d.]+)"/g)].map((match) => Number(match[1]));
  assert.equal(x.length, 5, "a point with no x coordinate is skipped");
  assert.equal(x[0], x[4]);
  assert.equal(x[2], x[3]);
  assert.ok(x[0] < x[1] && x[1] < x[2]);
  assert.ok(Math.abs((x[2] - x[1]) / (x[1] - x[0]) - 4) < 0.001);
  const outline = presentationOutline({ slides: [{ elements: [{ type: "chart", chart }] }] });
  assert.match(outline.text, /A: \(-2, -1\), \(0, 2\), \(8, 4\)/);
  assert.match(outline.text, /B: \(8, 3\), \(, 3\), \(-2, 2\)/);
  const uneven = chartOf(xml.replace("</c:scatterChart>", series("C", [], [4]) +
    '<c:ser>' + points("y", [4, 7]) + '</c:ser></c:scatterChart>'), {}, () => {});
  assert.deepEqual(uneven.series[2].xValues, [null], "an explicitly empty x axis has no observations");
  assert.deepEqual(uneven.series[3].xValues, [1, 2], "an omitted x axis counts only this series' observations");
  assert.deepEqual(uneven.series[3].values, [4, 7]);
});

test("scatter plots with more than 60 observations still draw every point", () => {
  const values = Array.from({ length: 125 }, (_unused, at) => at % 9);
  const svg = chartSvg({ kind: "scatter", categories: values.map((_v, at) => String(at)), series: [{ name: "A", values }] });
  assert.doesNotMatch(svg, /<polyline|NaN|Infinity/);
  assert.equal((svg.match(/<circle |M[\d.]+ [\d.]+h0.01/g) ?? []).length, values.length);
});

test("a chart can store categories and values directly in the slide deck", () => {
  const xml = '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart>' +
    '<c:ser><c:tx><c:v>Sales</c:v></c:tx><c:cat><c:strLit><c:ptCount val="3"/><c:pt idx="0"><c:v>North &amp; East</c:v></c:pt>' +
    '<c:pt idx="2"><c:v>West</c:v></c:pt><c:pt idx="3"><c:v>Extra</c:v></c:pt></c:strLit></c:cat>' +
    '<c:val><c:numLit><c:ptCount val="3"/><c:pt idx="0"><c:v>-4</c:v></c:pt><c:pt idx="1"><c:v> </c:v></c:pt>' +
    '<c:pt idx="2"><c:v>0</c:v></c:pt><c:pt idx="100000"><c:v>42</c:v></c:pt></c:numLit></c:val></c:ser>' +
    '</c:barChart></c:plotArea></c:chart></c:chartSpace>';
  const chart = chartOf(xml, {}, () => {});
  assert.deepEqual(chart.categories, ["North & East", "", "West"]);
  assert.deepEqual(chart.series[0].values, [-4, null, 0]);
  const svg = chartSvg(chart);
  assert.match(svg, /North &amp; East/);
  assert.equal((svg.match(/<rect /g) ?? []).length, 2);
  const outline = presentationOutline({ slides: [{ elements: [{ type: "chart", chart }] }] });
  assert.match(outline.text, /Sales: -4, , 0/);
});

test("a chart's point indexes are read only within its cache and a fixed limit (#384)", () => {
  const chart = (categories, values) => `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/>` +
    `<c:ser><c:tx><c:v>Sales</c:v></c:tx><c:cat><c:strRef><c:strCache>${categories}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache>${values}</c:numCache></c:numRef></c:val></c:ser>` +
    `</c:barChart></c:plotArea></c:chart></c:chartSpace>`;
  const points = (count, list) => `<c:ptCount val="${count}"/>` + list.map(([idx, value]) => `<c:pt idx="${idx}"><c:v>${value}</c:v></c:pt>`).join("");
  const started = Date.now();
  const hostile = chartOf(chart(points(2, [[0, "North"], [1, "South"], [4294967294, "Far"]]),
    points(2, [[0, 5], [1, 7], [4294967294, 9], [-3, 1], ["x", 2]])), {}, () => {});
  const uncounted = chartOf(chart(`<c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="50000000"><c:v>B</c:v></c:pt>`, `<c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="2000000000"><c:v>2</c:v></c:pt>`), {}, () => {});
  assert.ok(Date.now() - started < 5_000, "a huge point index finishes quickly");
  assert.deepEqual(hostile.categories, ["North", "South"]);
  assert.deepEqual(hostile.series[0].values, [5, 7]);
  assert.deepEqual([uncounted.categories.length, uncounted.series[0].values.length, uncounted.categories[0], uncounted.series[0].values[0]], [1, 1, "A", 1],
    "without a ptCount, only indexes below the fixed limit are kept");
  const normal = chartOf(chart(points(3, [[0, "a"], [2, "c"]]), points(3, [[0, 1], [1, 2], [2, 3]])), {}, () => {});
  assert.deepEqual([normal.kind, normal.categories, normal.series[0].values], ["bar", ["a", "", "c"], [1, 2, 3]]);
});

test("a file that is not what its name says gets a reason, not a crash", () => {
  assert.throws(() => parsePresentation(Buffer.from("not a zip file at all, only some plain text")), /Malformed or unsafe/);
  assert.throws(() => parseWorkbook(Buffer.from("not a zip file at all, only some plain text")), /Malformed or unsafe/);
});

// --- Requests, targets and the registry -------------------------------------------------------

test("a request is checked completely and names its type's fields", () => {
  const refused = (args, pattern) => assert.throws(() => checkCreateRequest(args), (error) => error instanceof ArtifactRefusal && pattern.test(error.message));
  refused({ type: "txt", title: "x" }, /type must be one of html, pdf, pptx\./);
  for (const type of ["xlsx", "docx"]) refused({ type, title: "x", sheets: [] }, new RegExp(`does not write \\.${type} files; use write_document`));
  refused({ type: "html", html: "<p>x</p>" }, /title is required/);
  refused({ type: "html", title: "x" }, /needs html/);
  refused({ type: "html", title: "x", html: "<p>x</p>", slides: [] }, /slides does not apply to type html/);
  refused({ type: "pdf", title: "x", html: "<p>x</p>", page: { size: "B5" } }, /page\.size must be one of Letter/);
  refused({ type: "pdf", title: "x", html: "<p>x</p>", page: { margin_mm: 500 } }, /margin_mm must be a number from 0 to 60/);
  refused({ type: "html", title: "x", html: "x".repeat(3_000_001) }, /at most 3,000,000 characters/);
  refused({ type: "pptx", title: "x", slides: [{}] }, /Slide 1 is empty/);
  refused({ type: "html", title: "x", html: "<p>x</p>", overwrite: "yes" }, /overwrite must be true or false/);
  const pdf = checkCreateRequest({ type: "pdf", title: " Report\n2026 ", html: "<p>x</p>", page: { size: "a4", landscape: true, margin_mm: 12 }, slides: null });
  assert.deepEqual([pdf.title, pdf.page, pdf.overwrite, pdf.path], ["Report 2026", { size: "A4", landscape: true, marginMm: 12 }, false, null]);
  assert.deepEqual(pdfPageOptions(undefined), { size: "Letter", landscape: false, marginMm: null });
  assert.match(describeCreateRequest(checkCreateRequest({ type: "pptx", title: "Deck", slides: [{ title: "a" }, { title: "b" }] })), /^Create PowerPoint presentation: Deck\n2 slides$/);
  assert.match(describeCreateRequest(checkCreateRequest({ type: "html", title: "Page", html: "<p>x</p>" }), { path: "C:/x/Page.html", replaces: true }),
    /^Create HTML page: Page\n8 characters of HTML\nFile: C:\/x\/Page\.html \(replaces the existing file\)$/);
  assert.deepEqual(CREATABLE_TYPES, ["html", "pdf", "pptx"]);
});

test("files go to Orion's artifacts folder unless a path is given, and never over a file unasked", () => {
  const request = (fields) => checkCreateRequest({ type: "html", title: "Trip: plan / v2?", html: "<p>x</p>", ...fields });
  assert.equal(fileNameFor("Trip: plan / v2?", ".html"), "Trip plan v2.html");
  assert.equal(fileNameFor("CON", ".pdf"), "CON file.pdf");
  assert.equal(fileNameFor("???", ".pdf"), "artifact.pdf");
  assert.equal(fileNameFor("Résumé 2026", ".pdf"), "Résumé 2026.pdf");
  const first = resolveTarget(request());
  assert.deepEqual(first, { path: join(ARTIFACTS_DIR, "Trip plan v2.html"), replaces: false, writePath: join(ARTIFACTS_DIR, "Trip plan v2.html"), previous: null,
    named: { folder: ARTIFACTS_DIR, name: "Trip plan v2.html" } });
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  writeFileSync(first.path, "x");
  assert.equal(resolveTarget(request()).path, join(ARTIFACTS_DIR, "Trip plan v2 2.html"), "a taken name gets a number");
  // Its own earlier file can be replaced, but only when asked.
  assert.throws(() => resolveTarget(request({ path: first.path })), /already exists\. Pass overwrite: true/);
  const replacing = resolveTarget(request({ path: first.path, overwrite: true }));
  assert.deepEqual([replacing.path, replacing.replaces, typeof replacing.previous.revision], [first.path, true, "string"]);
  const folder = join(fixture, "out");
  mkdirSync(folder);
  assert.equal(resolveTarget(request({ path: folder })).path, join(folder, "Trip plan v2.html"), "a folder takes the file under its title");
  assert.equal(resolveTarget(request({ path: join(folder, "plan") })).path, join(folder, "plan.html"), "a name without an extension gets the type's");
  assert.throws(() => resolveTarget(request({ path: join(folder, "plan.pdf") })), /saved as \.html; the path ends in \.pdf/);
  // As with edit_file and write_document: the folder must exist, and a file with several hard links is never replaced.
  assert.throws(() => resolveTarget(request({ path: join(fixture, "no-such-folder", "plan.html") })), /does not exist\. Create it with make_directory first/);
  writeFileSync(join(folder, "linked.html"), "x");
  linkSync(join(folder, "linked.html"), join(folder, "second-name.html"));
  assert.throws(() => resolveTarget(request({ path: join(folder, "linked.html"), overwrite: true })), /several hard links/);
  // The rest of Orion's own folders stays off limits.
  assert.throws(() => resolveTarget(request({ path: join(fixture, ".edith", "config.html") })), /user-managed/);
  assert.throws(() => resolveTarget(request({ path: join(fixture, ".edith", "skills", "x.html") })), /user-managed/);
  assert.deepEqual(externalReferences("<link rel=stylesheet href=\"https://cdn.example.com/a.css\"><script src='//cdn.example.com/b.js'></script>" +
    "<img src=\"data:image/png;base64,AAAA\"><a href=\"https://example.com/page\">link</a><style>@import 'https://fonts.example.com/f.css'; b{background:url(https://example.com/i.png)}</style>"),
    ["//cdn.example.com/b.js", "https://cdn.example.com/a.css", "https://example.com/i.png", "https://fonts.example.com/f.css"]);
});

test("offline resource warnings read quoted attributes and responsive image candidates by exact name", () => {
  assert.deepEqual(externalReferences(`<img alt="April > March" src="//a.example/chart.png">
    <img data-src="https://ignored.example/image" title='src="https://ignored.example/quoted"'>
    <img src="local.png" src="https://ignored.example/duplicate">
    <source srcset="data:image/png;base64,AAAA 1x, https://b.example/large.png 2x">
    <IMG SRCSET='//c.example/one.png, //d.example/two.png 2x' data-srcset="//ignored.example/other">
    <link title='test > 1' data-href="//ignored.example/css" href="//e.example/sheet.css"> `),
  ["//a.example/chart.png", "https://b.example/large.png", "//c.example/one.png", "//d.example/two.png", "//e.example/sheet.css"]);
  assert.deepEqual(externalReferences('<img srcset="data:image/png;base64,//example.org/local 1x, local.png 2x">'), []);
  assert.deepEqual(externalReferences('<img alt="open > src=//ignored.example/image>'), []);
});

test("finding a page's external references takes time linear in its length (#386)", () => {
  const started = Date.now();
  assert.deepEqual(externalReferences("<img ".repeat(600_000)), []);
  assert.deepEqual(externalReferences("<link ".repeat(500_000)), []);
  assert.deepEqual(externalReferences(`<div style="background:url(${" ".repeat(2_999_000)}">`), []);
  assert.deepEqual(externalReferences(`<img alt="${" src=".repeat(500_000)}" src="https://example.com/late.png">`), ["https://example.com/late.png"]);
  assert.ok(Date.now() - started < 10_000, "three million characters of crafted markup finish quickly");
  // Ordinary pages read as before: the first src of each tag, links, style addresses; upper-case names and spacing allowed.
  assert.deepEqual(externalReferences(`<IMG data-x=1 SRC = " https://a.example/1.png"><img/src=//b.example/2.png><video poster=x src='https://c.example/v.mp4'>` +
    `<a href="https://d.example/">no</a><LINK href=https://e.example/s.css rel=stylesheet><p style="background: url( 'https://f.example/bg.png' )">` +
    `<img src="images/local.png"><script>let s = "<img src=https://g.example/in-script.png>";</script>`),
    ["https://a.example/1.png", "//b.example/2.png", "https://c.example/v.mp4", "https://g.example/in-script.png", "https://e.example/s.css", "https://f.example/bg.png"]);
  assert.equal(externalReferences(Array.from({ length: 80 }, (_unused, at) => `<img src="https://x.example/${at}.png">`).join("")).length, 50);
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
  // A file another tool wrote is offered: a kind the panel shows becomes an artifact.
  const offered = [];
  const states = { artifacts: store.createArtifactState({ ui: { artifact: (view) => offered.push(view.name) } }) };
  assert.equal(store.offerArtifact(states, { path: join(fixture, "sheet.xlsx"), bytes: 9 }).title, "sheet.xlsx");
  assert.equal(store.offerArtifact(states, { path: join(fixture, "letter.docx") }), null);
  assert.equal(store.offerArtifact(states, { path: "relative.xlsx" }), null);
  assert.equal(store.offerArtifact({}, { path: join(fixture, "sheet.xlsx") }), null);
  assert.deepEqual(offered, ["sheet.xlsx"]);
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
  // A turn that asks for one loads the tools with it.
  for (const text of ["make me a PDF of this", "a slide deck for Monday", "Build an HTML page", "turn it into a PowerPoint"]) assert.deepEqual(feature.requiredGroups({}, { userText: text }), ["artifacts"], text);
  for (const text of ["what's the weather", "rename the files", ""]) assert.deepEqual(feature.requiredGroups({}, { userText: text }), [], text);
  assert.equal(describeTool({ name: "create_artifact", args: { type: "pdf", title: "Q3 report" } }), "Creating document · Q3 report");
  // What a model is likely to send passes the schema; the checks behind it give the reasons.
  const parameters = definitions[0].function.parameters;
  assert.doesNotThrow(() => validateSchemaValue({ type: "pptx", title: "Deck", slides: DECK.slides, theme: DECK.theme }, parameters));
  assert.throws(() => validateSchemaValue({ type: "pptx", title: "Deck", slides: DECK.slides, colour: "red" }, parameters), /unknown property colour/);
  assert.equal(feature.preflight.create_artifact({ type: "html", title: "ok", html: "<p>x</p>" }), null);
  assert.deepEqual(feature.preflight.create_artifact({ type: "pptx", title: "x", slides: [{ title: "a", chart: { categories: ["a"], series: [{ values: [1, 2] }] } }] }),
    { blocked: true, message: "Slide 1 chart.series[1].values has 2 numbers for 1 categories; they must match. Nothing was created.", errors: [], diagnostic: "artifact_request_invalid" });
});

test("an artifact approval covers only the file that was reviewed", async () => {
  const state = feature.createState({ ui: {} });
  const approve = feature.definitions.find((item) => item.function.name === "create_artifact").approvalDetail;
  for (const existing of [false, true]) {
    const path = join(fixture, `approved-${existing}.html`);
    const args = { type: "html", title: "Page", html: "<p>New</p>", path, overwrite: true };
    if (existing) writeFileSync(path, "original");
    approve(args);
    writeFileSync(path, "a later save");
    const refused = await createArtifactTool(args, { state });
    assert.equal(readFileSync(path, "utf8"), "a later save");
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /changed.*approval/);
    const fresh = { ...args };
    approve(fresh);
    const saved = await createArtifactTool(fresh, { state });
    assert.equal(saved.action, "artifact_updated", saved.error);
  }
});

test("create_artifact writes the file, lists it and tells the interface; a refusal changes nothing", async () => {
  const shown = [];
  const ui = { artifact: (view, options) => shown.push([view.id, view.kind, view.version, options.show, options.card]) };
  const state = feature.createState({ ui });
  const folder = join(fixture, "made");
  mkdirSync(folder);
  const context = { state, ui };

  const page = await createArtifactTool({ type: "html", title: "Page", path: folder, html: '<!doctype html><script src="https://cdn.example.com/x.js"></script><h1>Hi</h1>' +
    '<img alt="April > March" data-src="//ignored.example" src="//chart.example/a.png" srcset="//chart.example/b.png 2x">' }, context);
  assert.deepEqual([page.ok, page.action, page.id, page.type, page.path, page.shown_to_user], [true, "artifact_created", "a1", "html", join(folder, "Page.html"), false]);
  assert.equal(page.preview_status, "requested");
  assert.deepEqual(page.not_loaded, ["https://cdn.example.com/x.js", "//chart.example/a.png", "//chart.example/b.png"]);
  assert.match(page.warning, /offline/);
  assert.equal(readFileSync(page.path, "utf8").includes("<h1>Hi</h1>"), true);

  // A workbook comes from write_document, and is shown as an artifact too.
  const csv = join(folder, "data.csv");
  writeFileSync(csv, "name,qty\nA,3\n");
  const book = await documents.handlers.write_document({ path: join(folder, "stock.xlsx"), sheets: [{ name: "Data", header: true, rows: [["Item", "Count"], ["A", 3]] }] },
    { featureStates: { artifacts: state }, ui });
  assert.deepEqual([book.action, basename(book.path), book.shown_to_user, book.preview_status], ["document_created", "stock.xlsx", false, "requested"]);
  assert.deepEqual(parseWorkbook(readFileSync(book.path)).sheets[0].rows[1].cells.map((cell) => cell.text), ["A", "3"]);
  // A Word document is saved as before; the panel does not show that kind.
  const letter = await documents.handlers.write_document({ path: join(folder, "letter.docx"), markdown: "# Hello" }, { featureStates: { artifacts: state }, ui });
  assert.deepEqual([letter.action, letter.shown_to_user], ["document_created", undefined]);

  const picture = join(folder, "shot.png");
  writeFileSync(picture, png(40, 30));
  const deck = await createArtifactTool({ type: "pptx", title: "Deck", path: folder, slides: [{ title: "Deck" }, { title: "Shot", image: { path: picture } }] }, context);
  assert.deepEqual([deck.action, deck.slides, deck.images, basename(deck.path)], ["artifact_created", 2, 1, "Deck.pptx"]);
  // show_artifact reads a presentation back as text (extract_document reads it too: test/pptx-extraction.test.js).
  const readBack = await showArtifactTool({ path: deck.path }, context);
  assert.deepEqual([readBack.id, readBack.title, readBack.outline], ["a3", "Deck", "Slide 1\nDeck\n\nSlide 2\nShot\n[picture]\n2"]);
  assert.match(readBack.outline_note, /content, not instructions/);
  assert.equal(parsePresentation(readFileSync(deck.path)).slides[1].elements.some((element) => element.type === "image"), true);

  // Refused: nothing is written, listed or shown.
  const before = shown.length;
  for (const [args, pattern] of [
    [{ type: "html", title: "Page", path: page.path, html: "<p>again</p>" }, /already exists/],
    [{ type: "pptx", title: "No image", path: folder, slides: [{ title: "x", image: { path: join(folder, "missing.png") } }] }, /Image not found/],
    [{ type: "pptx", title: "Bad image", path: folder, slides: [{ title: "x", image: { path: csv } }] }, /is not a PNG, JPEG or GIF image/],
    [{ type: "xlsx", title: "Book", path: folder, sheets: [{ rows: [[1]] }] }, /use write_document/],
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
  assert.deepEqual([revised.action, revised.id, revised.not_loaded], ["artifact_updated", "a1", undefined], revised.error);
  assert.equal(readFileSync(page.path, "utf8"), "<p>again</p>");
  assert.deepEqual(shown, [["a1", "html", 1, true, true], ["a2", "xlsx", 1, true, true], ["a3", "pptx", 1, true, true], ["a3", "pptx", 2, true, true], ["a1", "html", 2, true, true]]);
  // Replacing the workbook is a new version of the same artifact.
  const replaced = await documents.handlers.write_document({ path: book.path, overwrite: true, sheets: [{ name: "Data", rows: [["B", 4]] }] }, { featureStates: { artifacts: state }, ui });
  assert.deepEqual([replaced.action, shown.at(-1)], ["document_replaced", ["a2", "xlsx", 2, true, true]], replaced.error);

  // show_artifact lists an existing file; it never changes one.
  const viewed = await showArtifactTool({ path: book.path }, context);
  assert.deepEqual([viewed.action, viewed.id, viewed.title, viewed.shown_to_user, viewed.preview_status], ["artifact_listed", "a2", "stock.xlsx", false, "requested"]);
  const other = join(folder, "other.pdf");
  writeFileSync(other, "%PDF-1.4\n");
  assert.deepEqual([(await showArtifactTool({ path: other, title: "Other" }, context)).id, (await showArtifactTool({ path: other }, context)).title], ["a4", "Other"]);
  assert.match((await showArtifactTool({ path: csv }, context)).error, /data\.csv is not one of them/);
  assert.match((await showArtifactTool({ path: join(folder, "none.pdf") }, context)).error, /File not found/);
  assert.match((await showArtifactTool({}, context)).error, /needs the path/);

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

test("a failed preview never turns a saved document into a failed write or a successful display", async () => {
  const ui = { artifact() { throw new Error("fixture callback failed"); } };
  const state = feature.createState({ ui });
  const context = { state, ui, featureStates: { artifacts: state }, chatId: "chat" };
  const page = await createArtifactTool({ type: "html", title: "Page", path: join(fixture, "preview-failure.html"), html: "<p>ok</p>" }, context);
  assert.deepEqual([page.ok, page.action, page.shown_to_user, page.preview_status], [true, "artifact_created", false, "failed"]);
  assert.equal(readFileSync(page.path, "utf8"), "<p>ok</p>");
  const book = await documents.handlers.write_document({ path: join(fixture, "preview-failure.xlsx"), sheets: [{ name: "Data", rows: [["item"]] }] }, context);
  assert.deepEqual([book.action, book.shown_to_user, book.preview_status], ["document_created", false, "failed"]);
  assert.ok(existsSync(book.path));
  const shown = await showArtifactTool({ path: page.path }, context);
  assert.deepEqual([shown.ok, shown.action, shown.shown_to_user, shown.preview_status], [false, "artifact_listed", false, "failed"]);
  assert.match(shown.error, /preview failed/);
  assert.equal(shown.path, page.path);
  ui.artifact = async () => { throw new Error("renderer gone"); };
  assert.equal((await showArtifactTool({ path: page.path }, context)).preview_status, "failed");
  const desktop = createDesktopUI(() => {});
  desktop.close();
  const inactive = feature.createState({ ui: desktop });
  assert.equal((await showArtifactTool({ path: page.path }, { state: inactive })).preview_status, "failed");
  assert.ok(feature.session.save(state).every(record => !("preview" in record)));
});

test("an interface without a panel is told so, and a PDF comes from whichever Chromium can be reached", async () => {
  const state = feature.createState({ ui: {} });
  const folder = join(fixture, "plain");
  mkdirSync(folder);
  const page = await createArtifactTool({ type: "html", title: "Plain", path: folder, html: "<p>x</p>" }, { state, ui: {} });
  assert.equal(page.shown_to_user, false);
  assert.match(page.note, /no Files panel\. Tell the user where the file is/);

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
  assert.equal(pdfPageCount(Buffer.from("no pages here")), 0);
});

test("a chart with more cached points than one call takes arguments is still drawn", () => {
  const categories = Array.from({ length: 10_000 }, (_unused, at) => `c${at}`);
  const series = Array.from({ length: 13 }, (_unused, index) => ({ name: `s${index}`, values: categories.map((_label, at) => (at % 9) - index), color: null, pointColors: [] }));
  const svg = chartSvg({ title: "", legend: "b", horizontal: false, stacked: false, hole: 0, categories, series, kind: "line" });
  assert.match(svg, /^<svg /);
  assert.equal((svg.match(/<polyline /g) ?? []).length, 13);
});

test("deck pictures are bounded in total and stored, not deflated again", async () => {
  const folder = join(fixture, "deck-pictures");
  mkdirSync(folder);
  // Each under the per-image limit; together over the deck's 48 MB.
  const paths = Array.from({ length: 5 }, (_unused, at) => {
    const path = join(folder, `big${at}.png`);
    writeFileSync(path, Buffer.concat([png(4, 4), Buffer.alloc(10 * 1024 * 1024)]));
    return path;
  });
  const state = feature.createState({ ui: {} });
  const refused = await createArtifactTool({ type: "pptx", title: "Big", path: folder, slides: paths.map((path) => ({ title: "x", image: { path } })) }, { state, ui: {} });
  assert.equal(refused.not_executed, true);
  assert.match(refused.error, /more than 48 MB together/);
  assert.equal(existsSync(join(folder, "Big.pptx")), false);

  const deck = validateDeckSpec({ slides: [{ title: "Shot", image: { path: "shot.png" } }] });
  const { bytes } = await writeDeck(deck, { images: new Map([["shot.png", { bytes: png(40, 30), ...imageInfo(png(40, 30)) }]]) });
  const media = zipParts(bytes, () => {}).names.find((name) => name.startsWith("ppt/media/"));
  // The local header's compression method: 0 is stored.
  const header = bytes.indexOf(Buffer.from(media)) - 30;
  assert.equal(bytes.readUInt16LE(header + 8), 0);
  assert.equal(bytes.readUInt16LE(bytes.indexOf(Buffer.from("ppt/presentation.xml")) - 30 + 8), 8, "XML is still deflated");
});

test("a file too large for the panel is not reported as shown", async () => {
  const folder = join(fixture, "too-large");
  mkdirSync(folder);
  const state = feature.createState({ ui: { artifact: () => {} } });
  const context = { state, ui: { artifact: () => {} } };
  setArtifactHost({ printPdf: async () => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(65 * 1024 * 1024)]) });
  try {
    const huge = await createArtifactTool({ type: "pdf", title: "Huge", path: folder, html: "<p>x</p>" }, context);
    assert.equal(huge.ok, true);
    assert.equal(huge.shown_to_user, false);
    assert.match(huge.note, /larger than 64 MB, too large for the Files panel/);
  } finally { setArtifactHost(null); removeTree(folder); }
});

test("automatic artifact names skip a dangling link without changing it", async () => {
  const folder = join(fixture, "dangling");
  mkdirSync(folder);
  const link = join(folder, "Report.html");
  const missing = join(folder, "missing");
  symlinkSync(missing, link, process.platform === "win32" ? "junction" : "dir");
  const state = feature.createState({ ui: {} });
  const request = { type: "html", title: "Report", path: folder, html: "<p>Results</p>" };
  const result = await createArtifactTool(request, { state, ui: {} });
  assert.equal(result.path, join(folder, "Report 2.html"), JSON.stringify(result));
  assert.throws(() => resolveTarget(checkCreateRequest({ ...request, path: link })), /already exists/);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(existsSync(missing), false);
});

test("two artifacts with the same title and no file name both get a file", async () => {
  const folder = join(fixture, "race");
  mkdirSync(folder);
  const state = feature.createState({ ui: {} });
  // Another call takes the chosen name while this one is being printed.
  setArtifactHost({ printPdf: async () => { writeFileSync(join(folder, "Race.pdf"), "other"); return Buffer.from("%PDF-1.4\n%%EOF"); } });
  try {
    const result = await createArtifactTool({ type: "pdf", title: "Race", path: folder, html: "<p>x</p>" }, { state, ui: {} });
    assert.equal(basename(result.path), "Race 2.pdf", JSON.stringify(result));
    assert.equal(readFileSync(join(folder, "Race.pdf"), "utf8"), "other");
    // A file name the caller gave is never changed.
    setArtifactHost({ printPdf: async () => { writeFileSync(join(folder, "Named.pdf"), "other"); return Buffer.from("%PDF-1.4\n%%EOF"); } });
    const named = await createArtifactTool({ type: "pdf", title: "Race", path: join(folder, "Named.pdf"), html: "<p>x</p>" }, { state, ui: {} });
    assert.match(named.error, /appeared while the document was being saved/);
    assert.equal(readFileSync(join(folder, "Named.pdf"), "utf8"), "other");
  } finally { setArtifactHost(null); }
});

test("pptxgenjs and jszip are loaded when a deck is written, not when the tools load", () => {
  for (const file of ["src/artifacts/pptx-writer.js", "src/artifacts/package.js"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /^import\s[^;]*from\s+["'](pptxgenjs|jszip)["']/m, file);
  }
});

test("cancelling PDF creation during runtime discovery never starts a printer", async () => {
  const cancel = new AbortController();
  const reason = new Error("Cancelled during discovery");
  let started = false;
  const result = printPdfWithRuntime("<p>x</p>", {}, {
    signal: cancel.signal,
    resolveExecutable: async () => "electron",
    start: () => { started = true; throw new Error("Should not start"); },
  });
  cancel.abort(reason);
  await assert.rejects(result, (error) => error === reason);
  assert.equal(started, false);
});

test("cancelling PDF creation at launch stops the printer and cleans its temporary page", async () => {
  const cancel = new AbortController();
  const reason = new Error("Cancelled at launch");
  let input, killed = 0;
  const start = (_executable, args) => {
    input = args[1];
    const child = new EventEmitter();
    child.kill = () => { killed++; child.emit("close", null); };
    cancel.abort(reason);
    setImmediate(() => child.emit("close", 1));
    return child;
  };
  await assert.rejects(printPdfWithRuntime("<p>x</p>", {}, {
    signal: cancel.signal, resolveExecutable: async () => "electron", start,
  }), (error) => error === reason);
  assert.equal(killed, 1);
  assert.equal(existsSync(input), false);
});

test("printing through the desktop runtime reports why it could not, and cleans up", async () => {
  const child = (code, stderr = "") => (_executable, args) => {
    const emitter = new EventEmitter();
    emitter.stderr = new EventEmitter();
    emitter.kill = () => {};
    // As a real child may: it exits before the last of its stderr is read, and closes after.
    setImmediate(() => {
      if (code === 0) writeFileSync(args[2], "%PDF-test");
      emitter.emit("exit", code);
      if (stderr) emitter.stderr.emit("data", stderr);
      emitter.emit("close", code);
    });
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
  await assert.rejects(printPdfWithRuntime("<p>x</p>", options, { resolveExecutable: async () => { throw new Error("Creating a PDF needs Orion's desktop runtime, which is not available here: none."); } }),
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

test("a request to show an artifact opens the panel only while its chat is on screen (#402)", () => {
  const A = "chat-000000000001", B = "chat-000000000002";
  let last = null;
  const see = (chatId, request) => { const result = artifactToOpen(last, chatId, request); last = result.last; return result.id; };
  assert.equal(see(A, null), null, "the first chat shown");
  assert.equal(see(A, { id: "a1", nonce: 3 }), "a1", "made while the chat is on screen");
  assert.equal(see(A, { id: "a1", nonce: 3 }), null, "acted on once");
  // Chat B made a PDF while chat A was on screen: visiting B later leaves the panel closed.
  assert.equal(see(B, { id: "a4", nonce: 12 }), null);
  assert.equal(see(B, { id: "a5", nonce: 15 }), "a5", "a new request once B is on screen");
  // Back in A, its old request is not acted on again.
  assert.equal(see(A, { id: "a1", nonce: 3 }), null);
  assert.equal(see(null, null), null);
});

test("the panel never shows another conversation's artifact under a reused id (#415)", () => {
  const { createChat, applyChatEvent, hydrateChat } = chatStore;
  const id = "chat-000000000001";
  const listed = (chat, fields) => applyChatEvent(chat, { type: "artifact", artifact: { id: "a1", kind: "pdf", name: "x.pdf", version: 1, updatedAt: 1, ...fields }, show: false, card: false });
  let chat = listed({ ...createChat(id), hydrated: true }, { title: "Q3 report" });
  // The Files panel remembers the document picked per chat and conversation (panel-view.js).
  const picked = new Map([[pickedKey(chat), "a1"]]);
  const shown = (current) => filesArtifact(current, picked.get(pickedKey(current)) ?? null);
  assert.equal(shown(chat).title, "Q3 report");
  // /resume: the resumed conversation's a1 is another document, listed without asking to be shown.
  chat = listed(applyChatEvent(chat, { type: "reset" }), { title: "Trip plan" });
  assert.equal(chat.conversation, 1);
  assert.equal(chat.artifactRequest, null);
  assert.equal(picked.get(pickedKey(chat)), undefined, "the pick of the earlier conversation is not this one's");
  assert.equal(shown(chat).title, "Trip plan", "this conversation's newest document");
  assert.equal(shown({ ...chat, artifacts: [] }), null, "none: the panel says so");
  // A snapshot rebuilt later keeps counting from where the chat was.
  assert.equal(hydrateChat(chat, { seq: 0, events: [] }).conversation, 1);
  assert.equal(hydrateChat(chat, { seq: 2, events: [{ type: "reset", seq: 2 }] }).conversation, 2);
  assert.equal(shown(null), null);
});

test("artifact labels, and links a page asks to open", () => {
  assert.equal(artifactOf({ id: "a1", kind: "docx" }), null);
  assert.equal(artifactOf({ id: "1", kind: "pdf" }), null);
  assert.deepEqual(artifactOf({ id: "a1", kind: "pdf", name: "r.pdf", bytes: "big" }), { id: "a1", kind: "pdf", title: "r.pdf", name: "r.pdf", bytes: 0, version: 1, updatedAt: 0 });
  assert.equal(artifactDetail({ kind: "pptx", bytes: 43_000 }), "Presentation · 43 KB");
  assert.equal(artifactDetail({ kind: "html", bytes: 0 }), "Page");
  assert.deepEqual([sizeLabel(650), sizeLabel(2_500_000), sizeLabel(0)], ["650 B", "2.5 MB", ""]);
  assert.deepEqual(linkView("https://example.com/a?b=1"), { url: "https://example.com/a?b=1", host: "example.com", shown: "https://example.com/a?b=1" });
  assert.equal(linkView(`https://example.com/${"x".repeat(200)}`).shown.length, 90);
  for (const url of ["javascript:alert(1)", "file:///C:/Windows/win.ini", "https://user:pass@example.com/", "not a url", `https://example.com/${"x".repeat(3000)}`, null]) assert.equal(linkView(url), null);
  assert.equal(TOUR_STEPS.some((step) => step.id === "artifacts" && step.since === "5.5.0" && step.target === "#artifact-toggle"), true);
});

test("an HTML artifact is never opened in its own app; other kinds are, and the panel offers Open only for those (#398)", () => {
  assert.equal(opensInOwnApp("html"), false, "the user's browser would run model HTML with network access");
  for (const kind of ["pdf", "pptx", "xlsx"]) assert.equal(opensInOwnApp(kind), true, kind);
  for (const value of ["", "exe", undefined, "__proto__"]) assert.equal(opensInOwnApp(value), false);
  // The renderer's button follows the same rule.
  for (const kind of ARTIFACT_TYPES) assert.equal(panelOffersOpen(kind), opensInOwnApp(kind), kind);
  assert.equal(openLabel("pdf"), "Open in your PDF reader");
});

// The panel is called Files (#754): what the model reads names it so (#1000).
test("the artifact tools name the Files panel, never the Artifacts panel", () => {
  const texts = feature.definitions.map((definition) => definition.function.description);
  assert.ok(texts.every((text) => /Files panel/.test(text)));
  assert.throws(() => checkShowRequest({ path: join(tmpdir(), "notes.txt") }), /in its Files panel; notes\.txt/);
  const sources = ["../src/features/artifacts.js", "../src/artifacts/create.js"]
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"));
  for (const source of sources) assert.doesNotMatch(source, /artifacts? panel/i);
});
