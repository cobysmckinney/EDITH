// Creates an artifact's file: checks the request, decides where the file
// goes, builds its bytes and writes them. The request is checked completely
// before anything is written; a refused request changed nothing.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";
import { ARTIFACTS_DIR } from "../constants.js";
import { canonicalPath, describeProtection, isPrivateConfigFile, resolveAbsPath } from "../paths.js";
import { hasChosenDirectory, workspaceDirectory } from "../workspace.js";
import { ARTIFACT_KINDS, ARTIFACT_TYPES, MAX_VIEW_BYTES, artifactKindOf, isArtifactType } from "./kinds.js";
import { cleanTitle } from "./store.js";
import { pdfPageOptions, pdfPageCount, printPdf } from "./host.js";
import { validateDeckSpec, writeDeck, PPTX_LIMITS } from "./pptx-writer.js";
import { validateWorkbookSpec, writeWorkbook, XLSX_LIMITS } from "./xlsx-writer.js";
import { imageInfo } from "./package.js";
import { readCsvRows, MAX_CSV_BYTES } from "./csv.js";

export const MAX_HTML_CHARS = 3_000_000;
const FIELDS = { html: ["html"], pdf: ["html", "page"], pptx: ["slides", "theme"], xlsx: ["sheets"] };
const COMMON_FIELDS = ["type", "title", "path", "overwrite"];

// An error whose message tells the model what to change; nothing was done.
export class ArtifactRefusal extends Error {}
const refuse = (message) => { throw new ArtifactRefusal(message); };

// --- The request ----------------------------------------------------------------

function htmlOf(value, type) {
  if (typeof value !== "string" || !value.trim()) refuse(`A ${type === "pdf" ? "PDF" : "page"} needs html: the complete document as text.`);
  if (value.length > MAX_HTML_CHARS) refuse(`html is at most ${MAX_HTML_CHARS.toLocaleString("en-US")} characters (it has ${value.length.toLocaleString("en-US")}).`);
  return value;
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const fromCsv = (sheet) => isRecord(sheet) && sheet.csv !== undefined && sheet.csv !== null;

// The sheets of a workbook request. A sheet may name a CSV file instead of
// giving rows; the file is read when the workbook is built, everything else
// is checked now.
function sheetsOf(sheets) {
  if (!Array.isArray(sheets) || !sheets.length) refuse("An Excel workbook needs sheets: [{ name, columns, rows }].");
  for (const sheet of sheets.filter(fromCsv)) {
    if (typeof sheet.csv !== "string" || !sheet.csv.trim()) refuse("csv must be the path of a CSV file.");
    if (Array.isArray(sheet.rows) && sheet.rows.length) refuse("A sheet takes rows or csv, not both.");
  }
  validateWorkbookSpec({ sheets: sheets.map((sheet) => (fromCsv(sheet) ? { ...sheet, rows: [] } : sheet)) });
  return sheets;
}

// The request, checked: { type, title, path, overwrite } plus the content of
// its type (html and page, deck, or workbook). Throws ArtifactRefusal.
export function checkCreateRequest(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) refuse("create_artifact needs an object of arguments.");
  if (!isArtifactType(args.type)) refuse(`type must be one of ${ARTIFACT_TYPES.join(", ")}.`);
  const allowed = [...COMMON_FIELDS, ...FIELDS[args.type]];
  const extra = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== undefined && args[key] !== null);
  if (extra.length) refuse(`${extra.join(", ")} ${extra.length === 1 ? "does" : "do"} not apply to type ${args.type}. It takes ${FIELDS[args.type].join(" and ")}.`);
  if (typeof args.title !== "string" || !args.title.trim()) refuse("title is required: a short name for the document.");
  if (args.path !== undefined && args.path !== null && (typeof args.path !== "string" || !args.path.trim() || args.path.length > 4096)) refuse("path must be a file path.");
  if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") refuse("overwrite must be true or false.");
  const request = { type: args.type, title: cleanTitle(args.title), path: args.path?.trim() || null, overwrite: args.overwrite === true };
  try {
    if (args.type === "html") request.html = htmlOf(args.html, "html");
    if (args.type === "pdf") { request.html = htmlOf(args.html, "pdf"); request.page = pdfPageOptions(args.page); }
    if (args.type === "pptx") request.deck = validateDeckSpec({ slides: args.slides, theme: args.theme ?? undefined });
    if (args.type === "xlsx") request.sheets = sheetsOf(args.sheets);
  } catch (error) {
    if (error instanceof ArtifactRefusal) throw error;
    refuse(error.message);
  }
  return request;
}

// What an approval prompt shows for a request: its content in a line or two.
export function describeCreateRequest(request, target = null) {
  const kind = ARTIFACT_KINDS[request.type].label;
  const content = request.type === "pptx" ? `${request.deck.slides.length} slide${request.deck.slides.length === 1 ? "" : "s"}`
    : request.type === "xlsx" ? `${request.sheets.length} sheet${request.sheets.length === 1 ? "" : "s"} (${request.sheets.map((sheet, index) => sheet.name ?? `Sheet${index + 1}`).join(", ").slice(0, 200)})`
    : `${request.html.length.toLocaleString("en-US")} characters of HTML`;
  const where = target ? `\nFile: ${target.path}${target.replaces ? " (replaces the existing file)" : ""}` : "";
  return `Create ${kind}: ${request.title}\n${content}${where}`;
}

// --- Where the file goes --------------------------------------------------------

// A file name from a title: letters, digits, spaces, dashes and underscores.
export function fileNameFor(title, extension) {
  const stem = title.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} _-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80).replace(/[. ]+$/, "");
  const safe = /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? `${stem} file` : stem;
  return `${safe || "artifact"}${extension}`;
}

function uniqueIn(folder, name) {
  const extension = extname(name), stem = name.slice(0, name.length - extension.length);
  for (let count = 1; count < 1_000; count++) {
    const candidate = join(folder, count === 1 ? name : `${stem} ${count}${extension}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(folder, `${stem} ${randomBytes(4).toString("hex")}${extension}`);
}

const inside = (folder, path) => { const rest = relative(canonicalPath(folder), canonicalPath(path)); return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest); };
const statOrNull = (path) => { try { return statSync(path); } catch { return null; } };

// EDITH's own artifacts folder is where files go by default; elsewhere the
// usual protection of EDITH's configuration applies.
function protectionOf(path) {
  return inside(ARTIFACTS_DIR, path) ? "" : describeProtection(path);
}

// { path, replaces } for a request, or throws ArtifactRefusal. A chat that
// works in a chosen folder gets its files there; otherwise they go to
// ~/.edith/artifacts. A given path is used as it is.
export function resolveTarget(request) {
  const extension = ARTIFACT_KINDS[request.type].extension;
  if (!request.path) {
    const folder = hasChosenDirectory() ? workspaceDirectory() : ARTIFACTS_DIR;
    const path = uniqueIn(folder, fileNameFor(request.title, extension));
    const protection = protectionOf(path);
    if (protection) refuse(`${protection} Pass a path outside EDITH's own folders.`);
    return { path, replaces: false };
  }
  let path = resolveAbsPath(request.path);
  if (statOrNull(path)?.isDirectory()) path = uniqueIn(path, fileNameFor(request.title, extension));
  else if (!extname(path)) path += extension;
  else if (artifactKindOf(path) !== request.type) refuse(`A ${request.type} artifact is saved as ${extension}; the path ends in ${extname(path)}.`);
  const protection = protectionOf(path);
  if (protection) refuse(protection);
  const existing = statOrNull(path);
  if (existing && !existing.isFile()) refuse("The path is not a regular file.");
  if (existing && !request.overwrite) refuse(`${path} already exists. Pass overwrite: true to replace it, or choose another path.`);
  return { path, replaces: Boolean(existing) };
}

function writeBytes(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.edith-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    if (["EPERM", "EBUSY", "EACCES"].includes(error.code) && existsSync(path)) {
      throw new Error(`${path} could not be replaced. It may be open in another program; close it there and try again.`, { cause: error });
    }
    throw error;
  } finally { try { unlinkSync(temporary); } catch { /* renamed into place */ } }
}

// --- The content ----------------------------------------------------------------

// Addresses a page would fetch. The artifact view is offline, so they would
// not load; the result names them so the page can be made self-contained.
export function externalReferences(html) {
  const found = new Set();
  const patterns = [
    /<(?:script|img|iframe|video|audio|source|embed|input|track)\b[^>]*?\bsrc\s*=\s*["']?\s*((?:https?:)?\/\/[^"'\s>]+)/gi,
    /<link\b[^>]*?\bhref\s*=\s*["']?\s*((?:https?:)?\/\/[^"'\s>]+)/gi,
    /url\(\s*["']?\s*((?:https?:)?\/\/[^"')\s]+)/gi,
    /@import\s+["']\s*((?:https?:)?\/\/[^"'\s]+)/gi,
  ];
  for (const pattern of patterns) for (const match of html.matchAll(pattern)) { if (found.size < 50) found.add(match[1].slice(0, 200)); }
  return [...found];
}

function loadDeckImages(deck) {
  const images = new Map();
  for (const given of deck.imagePaths) {
    const path = resolveAbsPath(given);
    if (isPrivateConfigFile(path)) refuse(`${given}: EDITH private configuration is not exposed.`);
    const stats = statOrNull(path);
    if (!stats?.isFile()) refuse(`Image not found: ${given}. Give the path of an existing PNG, JPEG or GIF file.`);
    if (stats.size > PPTX_LIMITS.imageBytes) refuse(`${given} is larger than ${Math.round(PPTX_LIMITS.imageBytes / 1024 / 1024)} MB. Use a smaller image.`);
    const bytes = readFileSync(path);
    const info = imageInfo(bytes);
    if (!info) refuse(`${given} is not a PNG, JPEG or GIF image.`);
    images.set(given, { bytes, ...info });
  }
  return images;
}

// A sheet whose rows come from a CSV file: its first row names the columns
// (unless the sheet gives its own columns, for their formats).
function sheetFromCsv(sheet) {
  const path = resolveAbsPath(sheet.csv.trim());
  if (isPrivateConfigFile(path)) refuse(`${sheet.csv}: EDITH private configuration is not exposed.`);
  const stats = statOrNull(path);
  if (!stats?.isFile()) refuse(`CSV file not found: ${sheet.csv}`);
  if (stats.size > MAX_CSV_BYTES) refuse(`${sheet.csv} is larger than ${Math.round(MAX_CSV_BYTES / 1024 / 1024)} MB.`);
  let table;
  try { table = readCsvRows(readFileSync(path), { maxRows: XLSX_LIMITS.rows, maxColumns: XLSX_LIMITS.columns, maxCells: XLSX_LIMITS.cells }); }
  catch (error) { refuse(`${sheet.csv}: ${error.message}`); }
  const { csv: _csv, ...rest } = sheet;
  return { ...rest, columns: sheet.columns ?? table.header, rows: table.rows };
}

function workbookOf(request) {
  try { return validateWorkbookSpec({ sheets: request.sheets.map((sheet) => (fromCsv(sheet) ? sheetFromCsv(sheet) : sheet)) }); }
  catch (error) { if (error instanceof ArtifactRefusal) throw error; return refuse(error.message); }
}

async function build(request, { signal }) {
  if (request.type === "html") {
    const external = externalReferences(request.html);
    return { bytes: Buffer.from(request.html, "utf8"), facts: {}, external };
  }
  if (request.type === "pdf") {
    const external = externalReferences(request.html);
    const bytes = await printPdf(request.html, request.page, { signal });
    const pages = pdfPageCount(bytes);
    return { bytes, facts: pages ? { pages } : {}, external };
  }
  if (request.type === "pptx") {
    const result = await writeDeck(request.deck, { title: request.title, images: loadDeckImages(request.deck) });
    return { bytes: result.bytes, facts: { slides: result.slides, ...(result.charts ? { charts: result.charts } : {}), ...(result.tables ? { tables: result.tables } : {}), ...(result.images ? { images: result.images } : {}) } };
  }
  const result = await writeWorkbook(workbookOf(request), { title: request.title });
  return { bytes: result.bytes, facts: { sheets: result.sheets, ...(result.formulas ? { formulas: result.formulas } : {}),
    ...(result.uncalculated ? { formulas_without_cached_result: result.uncalculated } : {}) } };
}

// Builds and writes the file. Resolves { path, bytes, replaced, facts,
// external }; throws ArtifactRefusal when the request cannot be carried out
// (nothing was written).
export async function createArtifactFile(request, { signal } = {}) {
  const target = resolveTarget(request);
  const built = await build(request, { signal });
  signal?.throwIfAborted();
  writeBytes(target.path, built.bytes);
  return { path: target.path, bytes: built.bytes.length, replaced: target.replaces, facts: built.facts, external: built.external ?? [] };
}

// An existing file to show: { path, kind, bytes }, or throws ArtifactRefusal.
export function checkShowRequest(args = {}) {
  if (typeof args?.path !== "string" || !args.path.trim()) refuse("show_artifact needs the path of a file.");
  const path = resolveAbsPath(args.path.trim());
  const kind = artifactKindOf(path);
  if (!kind) refuse(`EDITH shows ${ARTIFACT_TYPES.map((type) => ARTIFACT_KINDS[type].extension).join(", ")} files in its artifact panel; ${basename(path)} is not one of them.`);
  if (isPrivateConfigFile(path)) refuse("EDITH private configuration is not shown.");
  const stats = statOrNull(path);
  if (!stats?.isFile()) refuse(`File not found: ${path}`);
  if (stats.size > MAX_VIEW_BYTES) refuse(`${basename(path)} is larger than ${Math.round(MAX_VIEW_BYTES / 1024 / 1024)} MB, too large to show.`);
  if (args.title !== undefined && args.title !== null && typeof args.title !== "string") refuse("title must be text.");
  // Without a title, an artifact already listed keeps its own.
  return { path, kind, bytes: stats.size, title: typeof args.title === "string" && args.title.trim() ? cleanTitle(args.title) : null };
}
