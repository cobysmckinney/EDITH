// Persistent, metadata-only event log in the data folder. One JSON object per
// line, one file per day. Entries arrive already sanitized by
// diagnostics.js; nothing here ever sees conversation or page content.
import { readEnv } from "./env-names.js";
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, chmodSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { LOG_DIR } from "./constants.js";
import { retryWhileBusy } from "./store-file.js";

const RETENTION_DAYS = 30;
const MAX_TOTAL_BYTES = 50_000_000;
const MAX_LINE_CHARS = 4_000;
const FILE_PATTERN = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;

// Long-lived processes (desktop, scheduler daemon) prune again when the day
// changes and every PRUNE_EVERY_APPENDS lines, not only once at startup.
const PRUNE_EVERY_APPENDS = 1_000;
let preparedDay = null;
let appendsSincePrune = 0;
let dayBytes = 0;
let capped = false;

// A failed write never turns the log off (antivirus or the indexer can hold
// the file for a moment, for days on end in a long-running desktop). The
// lines wait, at most MAX_WAITING_LINES of them (the oldest are dropped
// first), and the write is tried again after RETRY_FIRST_MS, then after
// twice as long each time, up to RETRY_LONGEST_MS. Debug packs show the
// counts (eventLogHealth).
const RETRY_FIRST_MS = 30_000;
const RETRY_LONGEST_MS = 300_000;
const MAX_WAITING_LINES = 1_000;
let writeFailures = 0;
let droppedLines = 0;
let failing = false;
let retryDelay = 0;
let retryAt = 0;

// The test runner sets NODE_TEST_CONTEXT; tests opt in with ORION_LOG=1 (or
// EDITH_LOG=1) so a
// test run never writes into the developer's own data folder.
export function eventLogEnabled(env = process.env) {
  const chosen = readEnv(env, "LOG");
  if (chosen === "0") return false;
  if (chosen === "1") return true;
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
function pruneEventLogs(activeDay, incoming) {
  const files = logFiles().map((name) => {
    const path = join(LOG_DIR, name);
    let size = 0;
    try { size = statSync(path).size; } catch {}
    return { path, size, day: FILE_PATTERN.exec(name)[1] };
  });
  let total = files.reduce((sum, file) => sum + file.size, incoming);
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
  for (const file of files) {
    if (file.day === activeDay) continue;
    if (Date.parse(file.day) >= cutoff && total <= MAX_TOTAL_BYTES) break;
    try { unlinkSync(file.path); }
    catch (error) {
      // Another process pruning the same file also made room. A busy file
      // can wait for the next pass rather than costing a newer day's log.
      if (error.code !== "ENOENT") break;
    }
    total -= file.size;
  }
  return files.find(file => file.day === activeDay)?.size ?? 0;
}

function prepare(day, incoming = 0) {
  mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(LOG_DIR, 0o700);
  dayBytes = pruneEventLogs(day, incoming);
  capped = dayBytes >= MAX_TOTAL_BYTES;
  preparedDay = day;
  appendsSincePrune = 0;
}

// Logging must never break the agent: a failure is counted and retried.
// True while this process's diagnostic events also reach the file log.
export function eventLogWriting() {
  return !failing && !capped && eventLogEnabled();
}

// Counts only: how often writing failed since this process started, how
// many lines were dropped while it failed, and whether it fails now.
export function eventLogHealth() {
  return { write_failures: writeFailures, dropped_lines: droppedLines, waiting_lines: buffered.length, failing, capped };
}

// Lines wait here briefly and are written together: one file append for the
// handful of events a tool round records, instead of one each (an append
// costs most of a millisecond on Windows, on the thread that runs the app).
// They are written after FLUSH_MS, when MAX_BUFFERED_LINES wait, before the
// log is read (debug and incident packs), and when the process exits.
const FLUSH_MS = 200;
const MAX_BUFFERED_LINES = 200;
let buffered = [];
let bufferedAt = null;
let flushTimer = null;
let exitHooked = false;

const dayOf = (date) => date.toISOString().slice(0, 10);

// While writing fails, the waiting lines are written only once the retry is
// due; retry: true (the process is exiting) tries at once.
export function flushEventLog({ retry = false } = {}) {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!buffered.length) return;
  if (failing && !retry && Date.now() < retryAt) { scheduleTimer(retryAt - Date.now()); return; }
  // Lines that waited through a failure go to the file of the first one's day.
  const day = dayOf(bufferedAt);
  try {
    const text = buffered.join("");
    const bytes = Buffer.byteLength(text);
    if (day !== preparedDay || appendsSincePrune >= PRUNE_EVERY_APPENDS) prepare(day, bytes);
    // A single very busy day can fill the whole allowance. Keep that day's
    // log intact and include this process's recent events in debug packs.
    if (capped || dayBytes + bytes > MAX_TOTAL_BYTES) {
      capped = true;
      droppedLines += buffered.length;
    } else {
      retryWhileBusy(() => appendFileSync(eventLogPath(bufferedAt), text, { mode: 0o600 }));
      dayBytes += bytes;
    }
  } catch {
    writeFailed();
    return;
  }
  appendsSincePrune += buffered.length;
  buffered = [];
  failing = false;
  retryDelay = 0;
  try { if (appendsSincePrune >= PRUNE_EVERY_APPENDS) prepare(day); } catch { /* pruned with the next write */ }
}

function writeFailed() {
  writeFailures++;
  failing = true;
  retryDelay = Math.min(retryDelay ? retryDelay * 2 : RETRY_FIRST_MS, RETRY_LONGEST_MS);
  retryAt = Date.now() + retryDelay;
  scheduleTimer(retryDelay);
}

function scheduleTimer(delay) {
  if (!exitHooked) {
    exitHooked = true;
    // At exit the waiting lines are written even when logs/ does not exist
    // yet (a short-lived host on a data folder that was just moved, #1017),
    // but a data folder removed meanwhile (a test's fixture home) is not
    // created again.
    process.once("exit", () => { if (existsSync(dirname(LOG_DIR))) flushEventLog({ retry: true }); });
  }
  if (flushTimer) return;
  flushTimer = setTimeout(flushEventLog, delay);
  flushTimer.unref?.();
}

export function appendEventLine(entry) {
  if (!eventLogEnabled()) return;
  let line;
  try { line = JSON.stringify(entry); } catch { droppedLines++; return; }
  if (!line || line.length > MAX_LINE_CHARS) { droppedLines++; return; }
  const now = new Date();
  // One file per day: lines from before midnight go to their own day's file.
  if (buffered.length && !failing && dayOf(now) !== dayOf(bufferedAt)) flushEventLog();
  if (buffered.length >= MAX_WAITING_LINES) { buffered.shift(); droppedLines++; }
  if (!buffered.length) bufferedAt = now;
  buffered.push(`${line}\n`);
  if (buffered.length >= MAX_BUFFERED_LINES && !failing) flushEventLog();
  else scheduleTimer(FLUSH_MS);
}

// Lines from the end of one file, reading at most maxBytes. A line cut by the
// read window is dropped.
function tailLines(path, maxBytes) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    let bytes = 0;
    while (bytes < length) {
      const read = readSync(fd, buffer, bytes, length - bytes, size - length + bytes);
      if (!read) break;
      bytes += read;
    }
    const lines = buffer.toString("utf8", 0, bytes).split("\n");
    if (length < size) lines.shift();
    return { lines, bytes };
  } finally { closeSync(fd); }
}

// The newest `limit` events across the most recent log files. Reads only the
// tail of each file, newest first, so a heavy day cannot exhaust memory.
export function readRecentEvents(limit = 400, { run } = {}) {
  flushEventLog();
  const events = [];
  // An unclean exit needs only ten names, but other processes can have
  // logged hundreds of events since. Search the normal pack's byte window.
  let budget = (run ? Math.max(limit, 400) : limit) * (MAX_LINE_CHARS + 1);
  for (const name of logFiles().reverse()) {
    if (events.length >= limit || budget <= 0) break;
    let tail;
    try { tail = tailLines(join(LOG_DIR, name), budget); } catch { continue; }
    budget -= tail.bytes;
    for (let i = tail.lines.length - 1; i >= 0 && events.length < limit; i--) {
      const line = tail.lines[i];
      if (!line || line.length > MAX_LINE_CHARS) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry?.event === "string" && (!run || entry.run === run)) events.push(entry);
      } catch { /* an interrupted append does not count towards the limit */ }
    }
  }
  return events.reverse();
}

export function eventLogSummary() {
  flushEventLog();
  const files = logFiles();
  let bytes = 0;
  for (const name of files) {
    try { bytes += statSync(join(LOG_DIR, name)).size; } catch {}
  }
  return { files: files.length, bytes, oldest: files[0]?.slice(7, 17) ?? null, newest: files.at(-1)?.slice(7, 17) ?? null };
}
