// Persistent, metadata-only event log in ~/.edith/logs. One JSON object per
// line, one file per day. Entries arrive already sanitized by
// diagnostics.js; nothing here ever sees conversation or page content.
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync, chmodSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { join } from "node:path";
import { LOG_DIR } from "./constants.js";

const RETENTION_DAYS = 30;
const MAX_TOTAL_BYTES = 50_000_000;
const MAX_LINE_CHARS = 4_000;
const FILE_PATTERN = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;

// Long-lived processes (desktop, scheduler daemon) prune again when the day
// changes and every PRUNE_EVERY_APPENDS lines, not only once at startup.
const PRUNE_EVERY_APPENDS = 1_000;
let preparedDay = null;
let appendsSincePrune = 0;
let failed = false;

// The test runner sets NODE_TEST_CONTEXT; tests opt in with EDITH_LOG=1 so a
// test run never writes into the developer's real ~/.edith.
export function eventLogEnabled(env = process.env) {
  if (env.EDITH_LOG === "0") return false;
  if (env.EDITH_LOG === "1") return true;
  return !env.NODE_TEST_CONTEXT;
}

export function eventLogPath(date = new Date()) {
  return join(LOG_DIR, `events-${date.toISOString().slice(0, 10)}.jsonl`);
}

function logFiles() {
  try {
    return readdirSync(LOG_DIR).filter((name) => FILE_PATTERN.test(name)).sort();
  } catch {
    return [];
  }
}

// Oldest files go first: anything past the retention window, then more until
// the directory is back under its size cap.
export function pruneEventLogs(now = Date.now()) {
  const files = logFiles().map((name) => {
    const path = join(LOG_DIR, name);
    let size = 0;
    try { size = statSync(path).size; } catch {}
    return { name, path, size, day: Date.parse(FILE_PATTERN.exec(name)[1]) };
  });
  let total = files.reduce((sum, file) => sum + file.size, 0);
  const cutoff = now - RETENTION_DAYS * 86_400_000;
  for (const file of files) {
    if (file.day >= cutoff && total <= MAX_TOTAL_BYTES) break;
    try { unlinkSync(file.path); total -= file.size; } catch {}
  }
}

function prepare(day) {
  mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(LOG_DIR, 0o700);
  pruneEventLogs();
  preparedDay = day;
  appendsSincePrune = 0;
}

// Logging must never break the agent: one failure disables it for the process.
// True while this process's diagnostic events also reach the file log.
export function eventLogWriting() {
  return !failed && eventLogEnabled();
}

export function appendEventLine(entry) {
  if (failed || !eventLogEnabled()) return;
  try {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    if (day !== preparedDay || appendsSincePrune >= PRUNE_EVERY_APPENDS) prepare(day);
    const line = JSON.stringify(entry);
    if (line.length > MAX_LINE_CHARS) return;
    appendFileSync(eventLogPath(now), `${line}\n`, { mode: 0o600 });
    appendsSincePrune++;
  } catch {
    failed = true;
  }
}

// Lines from the end of one file, reading at most maxBytes. A line cut by the
// read window is dropped.
function tailLines(path, maxBytes) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (length < size) lines.shift();
    return lines.filter(Boolean);
  } finally { closeSync(fd); }
}

// The newest `limit` events across the most recent log files. Reads only the
// tail of each file, newest first, so a heavy day cannot exhaust memory.
export function readRecentEvents(limit = 400) {
  const perFile = [];
  let count = 0;
  let budget = limit * (MAX_LINE_CHARS + 1);
  for (const name of logFiles().reverse()) {
    if (count >= limit || budget <= 0) break;
    let lines;
    try { lines = tailLines(join(LOG_DIR, name), budget); } catch { continue; }
    budget -= lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    perFile.push(lines.slice(-(limit - count)));
    count += perFile.at(-1).length;
  }
  const newestLast = perFile.reverse().flat();
  return newestLast.flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export function eventLogSummary() {
  const files = logFiles();
  let bytes = 0;
  for (const name of files) {
    try { bytes += statSync(join(LOG_DIR, name)).size; } catch {}
  }
  return { files: files.length, bytes, oldest: files[0]?.slice(7, 17) ?? null, newest: files.at(-1)?.slice(7, 17) ?? null };
}
