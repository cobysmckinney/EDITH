// Feature module: write_document saves a Word (.docx) or Excel (.xlsx) file
// that Orion builds itself (src/documents/), so a report or a sheet reaches
// the user as the file they would forward, without Office or a script.
//
// It follows the same rules as edit_file: the destination must not be one of
// Orion's protected paths (also through a link), an existing file is
// replaced only with overwrite: true, a hard-linked file never, and the call
// follows the approval rules, with the destination and an outline of
// the document in the approval. Before anything is written, the document is
// read back with the strict readers extract_document uses; a file they would
// refuse or read differently is never saved.
import { lstatSync, readFileSync, existsSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { resolveAbsPath, describeProtection } from "../paths.js";
import { fileRevision } from "../file-writes.js";
import { destinationRefusal, rememberDestination, replaceableFile, writeDocumentBytes, writeFailureMessage } from "../file-destination.js";
import { parseDocx } from "../docx-extraction.js";
import { MAX_ITEMS, MAX_ITEM_CHARS } from "../ooxml-package.js";
import { parseXlsx } from "../xlsx-extraction.js";
import { buildDocx, expectedTexts } from "../documents/docx-writer.js";
import { buildXlsx, normalizeSheets, expectedCells } from "../documents/xlsx-writer.js";
import { runsText } from "../documents/markdown.js";
import { unsupportedCharacter } from "../documents/xml.js";
import { offerArtifact } from "../artifacts/store.js";
import { previewResult } from "../artifacts/host.js";

const TOOL = "write_document";
const FORMATS = { ".docx": "docx", ".xlsx": "xlsx" };
const FORMAT_NAMES = { docx: "a Word document", xlsx: "an Excel workbook" };
const MAX_MARKDOWN_CHARS = 1_000_000;
// The DOCX reader's limits: paragraphs with text, and characters in one.
const MAX_PARAGRAPHS = MAX_ITEMS;
const MAX_PARAGRAPH_CHARS = MAX_ITEM_CHARS;
const READ_BACK_MS = 10_000;
const MAX_OUTLINE_HEADINGS = 30;
const MAX_PREVIEW_CELLS = 8;

const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

function docxContent(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) throw new Error("A .docx needs markdown: the document's text in Markdown.");
  if (markdown.length > MAX_MARKDOWN_CHARS) throw new Error(`markdown is longer than ${MAX_MARKDOWN_CHARS} characters; split the document.`);
  const bad = unsupportedCharacter(markdown.replace(/\r/g, ""));
  if (bad) throw new Error(`markdown contains ${bad}, a control character a Word document cannot hold.`);
  // A line longer than a paragraph may be is refused before it is parsed.
  if (markdown.split("\n").some((line) => line.length > MAX_PARAGRAPH_CHARS)) {
    throw new Error(`A paragraph is longer than ${MAX_PARAGRAPH_CHARS} characters; split it.`);
  }
  const { bytes, blocks } = buildDocx(markdown);
  const texts = expectedTexts(blocks);
  if (texts.length > MAX_PARAGRAPHS) throw new Error(`The document has more than ${MAX_PARAGRAPHS} paragraphs; split it into several files.`);
  if (texts.some((text) => text.length > MAX_PARAGRAPH_CHARS)) throw new Error(`A paragraph is longer than ${MAX_PARAGRAPH_CHARS} characters; split it.`);
  return { bytes, outline: docxOutline(blocks, texts), readBack: (check) => readBackDocx(bytes, texts, check) };
}

function xlsxContent(sheets) {
  const normalized = normalizeSheets(sheets);
  const bytes = buildXlsx(normalized);
  const cells = expectedCells(normalized);
  return { bytes, outline: xlsxOutline(normalized, cells.length), readBack: (check) => readBackXlsx(bytes, cells, check) };
}

function docxOutline(blocks, texts) {
  const count = (type) => blocks.filter((block) => block.type === type).length;
  const words = texts.join(" ").split(/\s+/).filter(Boolean).length;
  const headings = blocks.filter((block) => block.type === "heading");
  const lines = [`Word document: ${count("paragraph")} paragraphs, ${headings.length} headings, ${count("item")} list items, ` +
    `${count("table")} tables, about ${words} words.`];
  if (headings.length) {
    lines.push("Outline:", ...headings.slice(0, MAX_OUTLINE_HEADINGS).map((block) =>
      `${"  ".repeat(block.level)}${clip(block.lines.map(runsText).join(" "), 100) || "(empty heading)"}`));
    if (headings.length > MAX_OUTLINE_HEADINGS) lines.push(`  … and ${headings.length - MAX_OUTLINE_HEADINGS} more headings`);
  } else if (texts.length) lines.push(`Starts with: ${clip(texts[0].replace(/\s+/g, " "), 160)}`);
  return lines.join("\n");
}

const previewCell = (cell) => (!cell ? "" : clip(String(cell.value).replace(/\s+/g, " "), 24));

function xlsxOutline(sheets, cellCount) {
  const lines = [`Excel workbook: ${sheets.length} sheet${sheets.length === 1 ? "" : "s"}, ${cellCount} filled cells.`];
  for (const sheet of sheets) {
    // A loop, not Math.max(...rows): a sheet may have more rows than one call takes arguments.
    const columns = sheet.rows.reduce((widest, row) => Math.max(widest, row.length), 0);
    const first = sheet.rows[0] ?? [];
    const preview = first.slice(0, MAX_PREVIEW_CELLS).map(previewCell).join(" | ") + (first.length > MAX_PREVIEW_CELLS ? " | …" : "");
    lines.push(`- ${sheet.name}: ${sheet.rows.length} rows × ${columns} columns` +
      (preview.replace(/[ |]/g, "") ? `; ${sheet.header ? "header" : "first row"}: ${preview}` : ""));
  }
  return lines.join("\n");
}

const NOT_READ_BACK = "Orion's own reader did not read the document back as it was written, so nothing was saved. This is a fault in Orion; " +
  "simplify the content (plain paragraphs and tables) and try again.";

function readBackDocx(bytes, texts, check) {
  const parsed = parseDocx(bytes, check);
  const read = parsed.items.map((item) => item.text);
  if (!parsed.complete || read.length !== texts.length || read.some((text, index) => text !== texts[index])) throw new Error(NOT_READ_BACK);
  return { paragraphs: read.length };
}

function readBackXlsx(bytes, cells, check) {
  const parsed = parseXlsx(bytes, check);
  const same = (item, index) => {
    const cell = cells[index];
    return item.sheet === cell.sheet && item.address === cell.address && item.kind === cell.kind && item.value === cell.value;
  };
  if (!parsed.complete || parsed.items.length !== cells.length || !parsed.items.every(same)) throw new Error(NOT_READ_BACK);
  return { cells: cells.length };
}

// What is at the destination now: null, or where and how to replace it.
function existingTarget(path, format, overwrite) {
  let entry;
  try { entry = lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!entry) {
    if (!existsSync(dirname(path))) throw new Error(`The folder ${dirname(path)} does not exist. Create it with make_directory first.`);
    return null;
  }
  if (!overwrite) throw new Error(`${path} already exists. Pass overwrite: true only if the user asked to replace it; otherwise choose another name.`);
  return replaceableFile(path, { protectionOf: describeProtection, isKind: (writePath) => FORMATS[extname(writePath).toLowerCase()] === format,
    extension: `.${format}`, refuse: (message) => { throw new Error(message); } });
}

// Everything about a call except writing it. Throws with a message for the model.
function plan(args = {}) {
  if (typeof args.path !== "string" || !args.path.trim()) throw new Error(`${TOOL} needs a path ending in .docx or .xlsx.`);
  const path = resolveAbsPath(args.path);
  const format = FORMATS[extname(path).toLowerCase()];
  if (!format) throw new Error("path must end in .docx (Word) or .xlsx (Excel); the extension chooses the format.");
  if (format === "docx" && args.sheets !== undefined) throw new Error("A .docx takes markdown, not sheets.");
  if (format === "xlsx" && args.markdown !== undefined) throw new Error("An .xlsx takes sheets, not markdown.");
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") throw new Error("overwrite must be true or false.");
  const protection = describeProtection(path);
  if (protection) throw new Error(protection);
  const existing = existingTarget(path, format, args.overwrite === true);
  return { path, format, existing, ...contentOf(format, args) };
}

// The built document of the last call. preflight, the approval prompt and
// the handler each plan the same call; the destination is checked again each
// time, but the document is built (and deflated) once.
let lastContent = null;
function contentOf(format, args) {
  let key = null;
  try { key = JSON.stringify([format, args.markdown, args.sheets]); } catch { /* not cached */ }
  if (key !== null && lastContent?.key === key) return lastContent.content;
  const content = format === "docx" ? docxContent(args.markdown) : xlsxContent(args.sheets);
  lastContent = key === null ? null : { key, content };
  return content;
}
const forgetContent = () => { lastContent = null; };

// A call that would be refused is refused before anyone is asked.
function preflight(args = {}) {
  try { plan(args); return null; }
  catch (error) { return { blocked: true, message: `Not executed: ${error.message}`, errors: [], diagnostic: "write_document_refused" }; }
}

const destination = ({ path, existing }) => existing ?? { writePath: path, previous: null };

function approvalDetail(args = {}) {
  rememberDestination(args, null);
  const { path, format, existing, outline } = plan(args);
  rememberDestination(args, destination({ path, existing }));
  return { approval_text: `Save ${FORMAT_NAMES[format]} to ${path}${existing ? " (replaces the existing file)" : ""}.\n\n${outline}`,
    effect: saveEffect(path, format, existing) };
}

// The approval's plain words: which file is created or replaced, and where.
function saveEffect(path, format, existing) {
  const name = `"${basename(path)}"`;
  return existing
    ? { kind: "save_document", what: `Replace ${name} with ${FORMAT_NAMES[format]}`, where: dirname(path),
      undo: "Not by Orion: the file's previous content is replaced", undoable: "no" }
    : { kind: "save_document", what: `Create ${FORMAT_NAMES[format]}, ${name}`, where: dirname(path), undo: "Can be undone: delete the file", undoable: "yes" };
}

function writeFailure(error, path, replacing) {
  return writeFailureMessage(error, { path, replacing,
    busy: `Could not replace ${path}: it may be open in Word or Excel. Ask the user to close it, then try again.` });
}

async function writeDocument(args = {}, context = {}) {
  let planned;
  try { planned = plan(args); } catch (error) { return { path: args.path, error: error.message }; }
  // The call is being carried out: its document is not kept after it.
  forgetContent();
  const { path, format, existing, bytes } = planned;
  const refusal = destinationRefusal(args, destination(planned));
  if (refusal) return { path, error: refusal, not_executed: true };
  const deadline = Date.now() + READ_BACK_MS;
  const check = () => {
    if (context.signal?.aborted) throw new Error("Cancelled before the document was saved.");
    if (Date.now() > deadline) throw new Error("Reading the document back took too long; nothing was saved.");
  };
  let readBack;
  try { readBack = planned.readBack(check); check(); } catch (error) { return { path, error: error.message, not_executed: true }; }
  const target = existing?.writePath ?? path;
  try { await writeDocumentBytes(target, bytes, existing?.previous ?? null, context.signal); }
  catch (error) {
    if (context.signal?.aborted) throw error;
    return { path, error: writeFailure(error, path, Boolean(existing)) };
  }
  const sha256 = fileRevision(bytes);
  let onDisk = "";
  try { onDisk = fileRevision(readFileSync(target)); } catch { /* reported below */ }
  if (onDisk !== sha256) {
    return { path, error: "The document was written, but the file on disk is not what was written. Check it with extract_document.", outcome_unknown: true };
  }
  // A workbook opens beside the chat, in the desktop app's Artifacts panel.
  const offered = offerArtifact(context.featureStates, { path: target, bytes: bytes.length });
  const { note, ...preview } = offered ? await previewResult(offered.preview, offered, context) : {};
  return { action: existing ? "document_replaced" : "document_created", path, format, bytes_written: bytes.length, sha256,
    read_back: { ...readBack, same_text: true }, ...preview,
    note: "Orion's own reader read the file back with the same text. Formatting was not checked in Word or Excel." + (note ? ` ${note}` : "") };
}

const definition = {
  type: "function",
  function: {
    name: TOOL,
    description: "Save a Word (.docx) or Excel (.xlsx) file; the path's extension picks the format. .docx: pass markdown " +
      "(# headings, paragraphs, **bold**, *italic*, `code`, [links](https://...), - and 1. lists nested by indenting, " +
      "| pipe | tables |, > quotes, ``` code blocks, ---); a single newline is a line break. .xlsx: pass sheets; " +
      "numbers and booleans stay numbers and booleans, strings stay text (IDs such as 00123 keep their zeros), null is " +
      "an empty cell; no formulas. Never replaces a file unless overwrite is true. The file is read back with " +
      "extract_document's reader before it is saved.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Destination ending in .docx or .xlsx." },
        markdown: { type: "string", description: ".docx only: the document in Markdown." },
        // Cells mix types, which the host's schema subset cannot say; the
        // writer checks every sheet, row and cell itself.
        sheets: {
          type: "array", minItems: 1, maxItems: 32,
          description: ".xlsx only: the workbook's sheets in order, each {name, rows, header}. name: at most 31 characters. " +
            "rows: an array of rows, each an array of cells (string, number, boolean or null). header: true bolds and freezes the first row.",
          items: { type: "object" },
        },
        overwrite: { type: "boolean", description: "Replace an existing file. Only when the user asked to replace it." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  approvalDetail,
};

// Turns that name a Word or Excel file load the tool with the turn.
const OFFICE_FILE_CUE = /\b(?:docx|xlsx|word (?:document|doc|file)s?|excel|spreadsheets?|workbooks?)\b/i;

export default {
  name: "documents",
  group: {
    id: "documents",
    title: "Office files",
    summary: "Load to save a .docx or .xlsx.",
  },
  definitions: [definition],
  handlers: { [TOOL]: writeDocument },
  // How its steps read (src/tool-presentation.js).
  present: { [TOOL]: { label: "Saving document" } },
  preflight: { [TOOL]: preflight },
  requiredGroups: (_state, turn) => (OFFICE_FILE_CUE.test(turn?.userText ?? "") ? ["documents"] : []),
};
