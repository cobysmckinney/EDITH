// Creates an artifact's file: checks the request, decides where the file
// goes, builds its bytes and writes them. The request is checked completely
// before anything is written; a refused request changed nothing.
//
// create_artifact makes pages, PDFs and presentations. Word and Excel files
// are write_document's (src/features/documents.js); a workbook it saves is
// shown as an artifact too.
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";
import { ARTIFACTS_DIR } from "../constants.js";
import { canonicalPath, describeProtection, isPrivateConfigFile, resolveAbsPath } from "../paths.js";
import { destinationRefusal, replaceableFile, writeDocumentBytes, writeFailureMessage } from "../file-destination.js";
import { hasChosenDirectory, workspaceDirectory } from "../workspace.js";
import { ARTIFACT_KINDS, ARTIFACT_TYPES, CREATABLE_TYPES, MAX_VIEW_BYTES, artifactKindOf } from "./kinds.js";
import { cleanTitle } from "./store.js";
import { pdfPageOptions, pdfPageCount, printPdf } from "./host.js";
import { validateDeckSpec, writeDeck, PPTX_LIMITS } from "./pptx-writer.js";
import { imageInfo } from "./package.js";

const MAX_HTML_CHARS = 3_000_000;
const FIELDS = { html: ["html"], pdf: ["html", "page"], pptx: ["slides", "theme"] };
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

// The request, checked: { type, title, path, overwrite } plus the content of
// its type (html and page, or deck). Throws ArtifactRefusal.
export function checkCreateRequest(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) refuse("create_artifact needs an object of arguments.");
  if (args.type === "xlsx" || args.type === "docx") refuse(`create_artifact does not write .${args.type} files; use write_document for Word and Excel files.`);
  if (!CREATABLE_TYPES.includes(args.type)) refuse(`type must be one of ${CREATABLE_TYPES.join(", ")}.`);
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
    // A dangling link still occupies the name for an exclusive save.
    if (!linkStatOrNull(candidate)) return candidate;
  }
  return join(folder, `${stem} ${randomBytes(4).toString("hex")}${extension}`);
}

const inside = (folder, path) => { const rest = relative(canonicalPath(folder), canonicalPath(path)); return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest); };
const statOrNull = (path) => { try { return statSync(path); } catch { return null; } };
const linkStatOrNull = (path) => { try { return lstatSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };

// Orion's own artifacts folder is where files go by default; elsewhere the
// usual protection of Orion's configuration applies.
function protectionOf(path) {
  return inside(ARTIFACTS_DIR, path) ? "" : describeProtection(path);
}

// What is at the destination now, as edit_file and write_document treat it:
// the file a link leads to is the one replaced, a protected or hard-linked
// file never is. Returns { writePath, previous }.
function existingFile(path, type) {
  return replaceableFile(path, { protectionOf, isKind: (writePath) => artifactKindOf(writePath) === type, extension: ARTIFACT_KINDS[type].extension, refuse });
}

// { path, replaces, writePath, previous } for a request, or throws
// ArtifactRefusal. A chat that works in a chosen folder gets its files
// there; otherwise they go to ~/.edith/artifacts. A given path is used as
// it is; its folder must exist.
export function resolveTarget(request) {
  const extension = ARTIFACT_KINDS[request.type].extension;
  if (!request.path) {
    const folder = hasChosenDirectory() ? workspaceDirectory() : ARTIFACTS_DIR;
    const named = { folder, name: fileNameFor(request.title, extension) };
    const path = uniqueIn(named.folder, named.name);
    const protection = protectionOf(path);
    if (protection) refuse(`${protection} Pass a path outside Orion's own folders.`);
    return { path, replaces: false, writePath: path, previous: null, named };
  }
  let path = resolveAbsPath(request.path);
  let named = null;
  if (statOrNull(path)?.isDirectory()) {
    named = { folder: path, name: fileNameFor(request.title, extension) };
    path = uniqueIn(named.folder, named.name);
  } else if (!extname(path)) path += extension;
  else if (artifactKindOf(path) !== request.type) refuse(`A ${request.type} artifact is saved as ${extension}; the path ends in ${extname(path)}.`);
  const protection = protectionOf(path);
  if (protection) refuse(protection);
  if (!linkStatOrNull(path)) {
    if (!existsSync(dirname(path)) && !inside(ARTIFACTS_DIR, path)) refuse(`The folder ${dirname(path)} does not exist. Create it with make_directory first.`);
    return { path, replaces: false, writePath: path, previous: null, ...(named ? { named } : {}) };
  }
  if (!request.overwrite) refuse(`${path} already exists. Pass overwrite: true to replace it, or choose another path.`);
  return { path, replaces: true, ...existingFile(path, request.type) };
}

function writeFailure(error, target) {
  return writeFailureMessage(error, { path: target.path, replacing: target.replaces,
    busy: `${target.path} could not be replaced. It may be open in another program; close it there and try again.` });
}

async function writeBytes(target, bytes, signal) {
  // Orion's own folder is made on first use; any other folder must exist.
  if (inside(ARTIFACTS_DIR, target.writePath)) mkdirSync(dirname(target.writePath), { recursive: true, mode: 0o700 });
  try { await writeDocumentBytes(target.writePath, bytes, target.previous, signal); }
  catch (error) { throw new Error(writeFailure(error, target), { cause: error }); }
}

// Writes the bytes and returns the target written. A name Orion chose from
// the title (no file path given) may be taken while the file was built, by
// another create_artifact with the same title: the next free name is taken
// then. A path the caller named is never changed.
const NAME_RETRIES = 5;
async function writeNewFile(target, bytes, signal) {
  for (let attempt = 0; ; attempt++) {
    try { await writeBytes(target, bytes, signal); return target; }
    catch (error) {
      if (!target.named || error.cause?.code !== "EEXIST" || attempt >= NAME_RETRIES) throw error;
      const path = uniqueIn(target.named.folder, target.named.name);
      target = { ...target, path, writePath: path };
    }
  }
}

// --- The content ----------------------------------------------------------------

// Addresses a page would fetch. The artifact view is offline, so they would
// not load; the result names them so the page can be made self-contained.
// Read each tag once. Quoted values can include ">" or text that looks
// like another attribute. An unclosed quote consumes the rest of the page.
const SOURCE_TAGS = new Set(["script", "img", "iframe", "video", "audio", "source", "embed", "input", "track"]);
const ADDRESS = /^\s*((?:https?:)?\/\/[^"'\s>]+)/i;
const STYLE_REFERENCES = [/url\(\s*(?:["']\s*)?((?:https?:)?\/\/[^"')\s]+)/gi, /@import\s+["']\s*((?:https?:)?\/\/[^"'\s]+)/gi];
const MAX_REFERENCES = 50;

function addReference(found, value) {
  const address = ADDRESS.exec(value)?.[1];
  if (address && found.size < MAX_REFERENCES) found.add(address.slice(0, 200));
}

// A candidate URL can itself contain commas (notably a data: image). A
// trailing comma ends a bare URL, otherwise skip the density/width descriptor.
function addImageSet(found, value) {
  const urls = /[^,\s]\S*/g;
  let match;
  while (found.size < MAX_REFERENCES && (match = urls.exec(value))) {
    let end = urls.lastIndex;
    while (value[end - 1] === ",") end--;
    addReference(found, value.slice(match.index, end));
    if (end !== urls.lastIndex) continue;
    const comma = value.indexOf(",", end);
    if (comma < 0) break;
    urls.lastIndex = comma + 1;
  }
}

export function externalReferences(html) {
  const found = new Set(), links = new Set();
  const tags = /<([a-z][^\s/>]*)/gi;
  const attributes = />|([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*)))?/g;
  let start;
  while (found.size < MAX_REFERENCES && (start = tags.exec(html))) {
    const tag = start[1].toLowerCase();
    const source = SOURCE_TAGS.has(tag) ? "src" : tag === "link" ? "href" : null;
    const responsive = tag === "img" || tag === "source" ? "srcset" : tag === "link" ? "imagesrcset" : null;
    const targets = tag === "link" ? links : found;
    let attribute, seenSource = false, seenSet = false;
    attributes.lastIndex = tags.lastIndex;
    while ((attribute = attributes.exec(html)) && attribute[0] !== ">") {
      const name = attribute[1].toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? attribute[4] ?? "";
      if (!seenSource && name === source) { seenSource = true; addReference(targets, value); }
      if (!seenSet && name === responsive) { seenSet = true; addImageSet(targets, value); }
    }
    if (!attribute) break;
    tags.lastIndex = attributes.lastIndex;
  }
  for (const link of links) if (found.size < MAX_REFERENCES) found.add(link);
  for (const pattern of STYLE_REFERENCES) for (const match of html.matchAll(pattern)) {
    if (found.size >= MAX_REFERENCES) break;
    addReference(found, match[1]);
  }
  return [...found];
}

function loadDeckImages(deck) {
  const images = new Map();
  let total = 0;
  for (const given of deck.imagePaths) {
    const path = resolveAbsPath(given);
    if (isPrivateConfigFile(path)) refuse(`${given}: Orion private configuration is not exposed.`);
    const stats = statOrNull(path);
    if (!stats?.isFile()) refuse(`Image not found: ${given}. Give the path of an existing PNG, JPEG or GIF file.`);
    if (stats.size > PPTX_LIMITS.imageBytes) refuse(`${given} is larger than ${Math.round(PPTX_LIMITS.imageBytes / 1024 / 1024)} MB. Use a smaller image.`);
    total += stats.size;
    if (total > PPTX_LIMITS.imagesTotalBytes) {
      refuse(`The deck's images come to more than ${Math.round(PPTX_LIMITS.imagesTotalBytes / 1024 / 1024)} MB together. Use fewer or smaller images.`);
    }
    const bytes = readFileSync(path);
    const info = imageInfo(bytes);
    if (!info) refuse(`${given} is not a PNG, JPEG or GIF image.`);
    images.set(given, { bytes, ...info });
  }
  return images;
}

async function build(request, { signal }) {
  if (request.type === "html") return { bytes: Buffer.from(request.html, "utf8"), facts: {}, external: externalReferences(request.html) };
  if (request.type === "pdf") {
    const bytes = await printPdf(request.html, request.page, { signal });
    const pages = pdfPageCount(bytes);
    return { bytes, facts: pages ? { pages } : {}, external: externalReferences(request.html) };
  }
  const result = await writeDeck(request.deck, { title: request.title, images: loadDeckImages(request.deck) });
  return { bytes: result.bytes, external: [], facts: { slides: result.slides, ...(result.charts ? { charts: result.charts } : {}),
    ...(result.tables ? { tables: result.tables } : {}), ...(result.images ? { images: result.images } : {}) } };
}

// Builds and writes the file. Resolves { path, bytes, replaced, facts,
// external }; throws ArtifactRefusal when the request cannot be carried out
// (nothing was written).
export async function createArtifactFile(request, { signal, reviewArgs } = {}) {
  let target = resolveTarget(request);
  const refusal = destinationRefusal(reviewArgs, target);
  if (refusal) refuse(refusal);
  const built = await build(request, { signal });
  signal?.throwIfAborted();
  target = await writeNewFile(target, built.bytes, signal);
  return { path: target.path, bytes: built.bytes.length, replaced: target.replaces, facts: built.facts, external: built.external };
}

// An existing file to show: { path, kind, bytes, title }, or throws ArtifactRefusal.
export function checkShowRequest(args = {}) {
  if (typeof args?.path !== "string" || !args.path.trim()) refuse("show_artifact needs the path of a file.");
  const path = resolveAbsPath(args.path.trim());
  const kind = artifactKindOf(path);
  if (!kind) refuse(`Orion shows ${ARTIFACT_TYPES.map((type) => ARTIFACT_KINDS[type].extension).join(", ")} files in its Files panel; ${basename(path)} is not one of them.`);
  if (isPrivateConfigFile(path)) refuse("Orion private configuration is not shown.");
  const stats = statOrNull(path);
  if (!stats?.isFile()) refuse(`File not found: ${path}`);
  if (stats.size > MAX_VIEW_BYTES) refuse(`${basename(path)} is larger than ${Math.round(MAX_VIEW_BYTES / 1024 / 1024)} MB, too large to show.`);
  if (args.title !== undefined && args.title !== null && typeof args.title !== "string") refuse("title must be text.");
  // Without a title, an artifact already listed keeps its own.
  return { path, kind, bytes: stats.size, title: typeof args.title === "string" && args.title.trim() ? cleanTitle(args.title) : null };
}
