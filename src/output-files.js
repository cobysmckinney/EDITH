// Full tool output saved to files so nothing is lost to result truncation.
// Files live under ~/.edith/outputs/<YYYY-MM-DD>/ and the model reads or
// searches them with read_file / search_files. Old days are pruned.
import { closeSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { copyFileInto, writeAll, writeExclusiveFile } from "./file-writes.js";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";

export const OUTPUT_DIR = join(CONFIG_DIR, "outputs");
export const OUTPUT_RETENTION_DAYS = 14;
const MAX_OUTPUT_FILE_BYTES = 64 * 1024 * 1024;
let prunedOn = "";

function localDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function safeKind(kind) {
  return String(kind || "output").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || "output";
}

// Removes day folders older than the retention window, at most once a day.
export function pruneOutputFiles({ root = OUTPUT_DIR, now = new Date(), days = OUTPUT_RETENTION_DAYS } = {}) {
  const today = localDate(now);
  if (prunedOn === today && root === OUTPUT_DIR) return;
  if (root === OUTPUT_DIR) prunedOn = today;
  const cutoff = now.getTime() - days * 86_400_000;
  let entries = [];
  try { entries = readdirSync(root); } catch { return; }
  for (const entry of entries) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry)) continue;
    try {
      if (statSync(join(root, entry)).mtimeMs < cutoff) removeTreeSync(join(root, entry));
    } catch { /* best effort */ }
  }
}

// A time as text for a file name: 20261201T093000 (UTC).
export const fileStamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, "").replace(/\..*/, "");

// A new, unused base path (without extension) in today's output folder.
function outputBase({ kind, root, now }) {
  pruneOutputFiles({ root, now });
  const directory = join(root, localDate(now));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, `${fileStamp(now)}-${safeKind(kind)}-${randomBytes(3).toString("hex")}`);
}

// Writes text and returns { path, bytes, truncated }. Text over 64 MB keeps
// its first 64 MB and says so in the file.
export function writeOutputFile({ kind = "output", text = "", extension = "txt", root = OUTPUT_DIR, now = new Date() } = {}) {
  const path = `${outputBase({ kind, root, now })}.${extension.replace(/[^a-z0-9]/gi, "") || "txt"}`;
  let body = Buffer.from(String(text), "utf8");
  const truncated = body.length > MAX_OUTPUT_FILE_BYTES;
  if (truncated) body = Buffer.concat([utf8Prefix(body, MAX_OUTPUT_FILE_BYTES), Buffer.from("\n[Orion: output file truncated at 64 MB]\n")]);
  writeExclusiveFile(path, fd => writeAll(fd, body));
  return { path, bytes: body.length, truncated };
}

// The longest prefix of `bytes` (UTF-8) of at most `limit` bytes that does
// not end inside a character.
function utf8Prefix(bytes, limit) {
  if (bytes.length <= limit) return bytes;
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

// Streaming variant of writeOutputFile for output that arrives in chunks
// (command stdout/stderr). Small outputs stay in memory and are never
// written; once any stream passes `threshold` characters, everything so far
// and everything after goes to per-stream part files on disk, so memory stays
// bounded however long the command runs. finish() joins the parts into one
// file with a labeled section per stream and returns { path, bytes,
// truncated }, or null when nothing spilled. Total bytes are capped at 64 MB.
// An error from the disk is thrown once; the spool is then closed, its part
// files and any half-written output file are removed, and each descriptor is
// closed exactly once.
export function createOutputSpool({
  kind = "output", streams = ["stdout", "stderr"], threshold = 24_000, root = OUTPUT_DIR, now = new Date(),
  maxBytes = MAX_OUTPUT_FILE_BYTES,
} = {}) {
  const pending = Object.fromEntries(streams.map((name) => [name, { chunks: [], chars: 0 }]));
  let parts = null;
  let base = "";
  let writtenBytes = 0;
  let truncated = false;
  let closed = false;

  function writePart(name, text) {
    if (!text || truncated) return;
    const room = maxBytes - writtenBytes;
    if (room <= 0) { truncated = true; return; }
    let bytes = Buffer.from(text, "utf8");
    if (bytes.length > room) { bytes = utf8Prefix(bytes, room); truncated = true; }
    if (!bytes.length) return;
    writeAll(parts[name].fd, bytes);
    parts[name].bytes += bytes.length;
    writtenBytes += bytes.length;
  }

  function spill() {
    base = outputBase({ kind, root, now });
    parts = {};
    for (const name of streams) {
      const path = `${base}.${name}.part`;
      parts[name] = { path, fd: openSync(path, "wx", 0o600), bytes: 0 };
    }
    for (const name of streams) {
      writePart(name, pending[name].chunks.join(""));
      pending[name].chunks = [];
    }
  }

  // Forget the descriptor before closing it. Its number may be reused
  // even if close reports an error.
  function closePart(part) {
    const fd = part.fd;
    part.fd = null;
    if (fd !== null) closeSync(fd);
  }

  function closeParts() {
    if (closed) return;
    closed = true;
    for (const name of streams) pending[name].chunks = [];
    if (!parts) return;
    for (const part of Object.values(parts)) {
      try { closePart(part); } catch { /* best effort */ }
      try { unlinkSync(part.path); } catch { /* best effort */ }
    }
  }

  // Runs a step that writes; on any error the spool is closed and cleaned up
  // before the error is rethrown.
  function guarded(step) {
    try { return step(); } catch (error) { closeParts(); throw error; }
  }

  function joinParts(header) {
    for (const part of Object.values(parts)) closePart(part);
    const path = `${base}.txt`;
    return writeExclusiveFile(path, fd => {
      let bytes = 0;
      const write = (text) => { bytes += writeAll(fd, Buffer.from(text, "utf8")); };
      if (header) write(`${header.trimEnd()}\n\n`);
      for (const name of streams) {
        write(`===== ${name} (${parts[name].bytes.toLocaleString("en-US")} bytes) =====\n`);
        bytes += copyFileInto(fd, parts[name].path);
        write(`\n===== end of ${name} =====\n\n`);
      }
      if (truncated) write(`[Orion: output file truncated at ${Math.round(maxBytes / 1024 / 1024)} MB]\n`);
      return { path, bytes, truncated };
    });
  }

  return {
    append(name, text) {
      if (!text || closed || !pending[name]) return;
      if (parts) return guarded(() => writePart(name, text));
      pending[name].chunks.push(text);
      pending[name].chars += text.length;
      if (pending[name].chars > threshold) guarded(spill);
    },
    // `header` is written first; it must not contain secrets.
    finish({ header = "" } = {}) {
      if (!parts || closed) return null;
      try { return joinParts(header); } finally { closeParts(); }
    },
    discard() { closeParts(); },
  };
}
