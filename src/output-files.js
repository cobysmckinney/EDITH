// Full tool output saved to files so nothing is lost to result truncation.
// Files live under ~/.edith/outputs/<YYYY-MM-DD>/ and the model reads or
// searches them with read_file / search_files. Old days are pruned.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
      if (statSync(join(root, entry)).mtimeMs < cutoff) rmSync(join(root, entry), { recursive: true, force: true });
    } catch { /* best effort */ }
  }
}

// Writes text and returns { path, bytes, truncated }. Text over 64 MB keeps
// its first 64 MB and says so in the file.
export function writeOutputFile({ kind = "output", text = "", extension = "txt", root = OUTPUT_DIR, now = new Date() } = {}) {
  pruneOutputFiles({ root, now });
  const directory = join(root, localDate(now));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const path = join(directory, `${stamp}-${safeKind(kind)}-${randomBytes(3).toString("hex")}.${extension.replace(/[^a-z0-9]/gi, "") || "txt"}`);
  let body = Buffer.from(String(text), "utf8");
  const truncated = body.length > MAX_OUTPUT_FILE_BYTES;
  if (truncated) body = Buffer.concat([body.subarray(0, MAX_OUTPUT_FILE_BYTES), Buffer.from("\n[EDITH: output file truncated at 64 MB]\n")]);
  writeFileSync(path, body, { mode: 0o600, flag: "wx" });
  return { path, bytes: body.length, truncated };
}
