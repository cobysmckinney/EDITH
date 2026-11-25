// Documents web_fetch cannot show as text (PDF, Office files, CSV) are saved
// under ~/.edith/downloads so extract_document can read them. The folder is
// bounded: the oldest files are removed past a file count or total size.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { extname, join } from "node:path";
import { DOWNLOADS_DIR } from "./constants.js";

// Matches document-extraction.js's per-file limit.
export const MAX_DOCUMENT_BYTES = 25_000_000;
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

function pruneDownloads(dir, keep) {
  const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => { const path = join(dir, entry.name); const stats = statSync(path); return { path, size: stats.size, mtime: stats.mtimeMs }; })
    .sort((a, b) => b.mtime - a.mtime);
  let total = 0;
  files.forEach((file, index) => {
    total += file.size;
    if (file.path !== keep && (index >= MAX_DOWNLOAD_FILES || total > MAX_DOWNLOADS_TOTAL_BYTES)) {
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
  const path = join(dir, `${digest}-${name}`);
  if (existsSync(path)) { const now = new Date(); utimesSync(path, now, now); }
  else writeFileSync(path, bytes, { mode: 0o600 });
  pruneDownloads(dir, path);
  return path;
}
