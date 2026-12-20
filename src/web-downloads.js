// Documents web_fetch cannot show as text (PDF, Office files, CSV) are saved
// in the downloads folder so extract_document can read them. The folder is
// bounded: the oldest files are removed past a file count or total size.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync } from "node:fs";
import { extname, join } from "node:path";
import { DOWNLOADS_DIR } from "./constants.js";
import { writeAll, writeExclusiveFile } from "./file-writes.js";

const MAX_DOWNLOAD_FILES = 40;
const MAX_DOWNLOADS_TOTAL_BYTES = 250_000_000;
const MAX_NAME_CHARS = 80;

const DOCUMENT_TYPES = new Map([
  ["application/pdf", ".pdf"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
  ["text/csv", ".csv"], ["application/csv", ".csv"], ["text/tab-separated-values", ".tsv"],
]);
const DOCUMENT_EXTENSIONS = new Set(DOCUMENT_TYPES.values());
// Servers often label documents with a generic type; then the name decides.
const GENERIC_TYPES = new Set(["", "unknown", "application/octet-stream", "binary/octet-stream", "application/zip",
  "application/x-zip-compressed", "application/download", "application/x-download", "application/force-download"]);

export function dispositionFilename(disposition = "") {
  const encoded = /filename\*\s*=\s*[\w-]+'[^']*'([^;]+)/i.exec(disposition)?.[1];
  if (encoded) { try { return decodeURIComponent(encoded.trim()); } catch {} }
  return /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition)?.slice(1).find(Boolean)?.trim() ?? "";
}

function urlFilename(url) {
  const segment = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
  try { return decodeURIComponent(segment); } catch { return segment; }
}

// The saved-file extension for a document response, or "" when it is not one.
export function documentExtension(type, url, disposition = "") {
  if (DOCUMENT_TYPES.has(type)) return DOCUMENT_TYPES.get(type);
  if (!GENERIC_TYPES.has(type)) return "";
  for (const name of [dispositionFilename(disposition), urlFilename(url)]) {
    const extension = extname(name).toLowerCase();
    if (DOCUMENT_EXTENSIONS.has(extension)) return extension;
  }
  return "";
}

// A plain, portable file name from the last path component: no path
// separators, control or reserved characters, no leading dots, bounded length.
export function sanitizeFilename(name, extension) {
  const stem = String(name ?? "").split(/[\\/]/).pop().replace(/\.[A-Za-z0-9]{1,8}$/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_").replace(/_+/g, "_").replace(/^[._]+|[._]+$/g, "")
    .slice(0, MAX_NAME_CHARS);
  return `${stem || "download"}${extension}`;
}

function pruneDownloads(dir, keep, total) {
  // Count the new download first, even if the clock went back or several
  // downloads have the same timestamp.
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (path === keep || !entry.isFile()) continue;
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats?.isFile()) files.push({ path, size: stats.size, mtime: stats.mtimeMs });
  }
  files.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  files.forEach((file, index) => {
    total += file.size;
    if (index + 1 >= MAX_DOWNLOAD_FILES || total > MAX_DOWNLOADS_TOTAL_BYTES) {
      try { unlinkSync(file.path); } catch {}
    }
  });
}

// Saves the bytes and returns the path. The same content from the same name
// reuses its file, so fetching a document twice does not fill the folder.
export function saveDocument(bytes, { url, disposition = "", extension, dir = DOWNLOADS_DIR }) {
  mkdirSync(dir, { recursive: true });
  const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const name = sanitizeFilename(dispositionFilename(disposition) || urlFilename(url), extension);
  for (let copy = 0; ; copy++) {
    const path = join(dir, copy ? `${digest}-${copy}-${name}` : `${digest}-${name}`);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats) {
      // A previous download may have been edited or interrupted. Preserve
      // it and use another name unless the bytes actually match.
      if (!stats.isFile() || stats.size !== bytes.length || !readFileSync(path).equals(bytes)) continue;
      const now = new Date();
      utimesSync(path, now, now);
    } else {
      try { writeExclusiveFile(path, fd => writeAll(fd, bytes)); }
      catch (error) { if (error.code === "EEXIST") continue; throw error; }
    }
    pruneDownloads(dir, path, bytes.length);
    return path;
  }
}
