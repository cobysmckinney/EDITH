// The store layer: one way for every small file Orion keeps in ~/.edith to
// be read, changed and replaced, so a damaged file is handled the same
// everywhere and two processes changing one file never lose a change.
//
//   const store = defineStore({ name, path, kind, parse, format, empty });
//   store.read()               the value; a damaged file is dealt with below
//   store.check()              { value, intact, incident }: what was done about one
//   store.update(change)       lock, read, change(value), replace
//   store.updateAsync(change)  the same for the desktop's main process
//   store.replace(value)       write the whole value, under the lock
//   store.replaceAsync(value)  the same for the desktop's main process
//   store.remove()             delete the file and its copies
//
// A damaged file (empty, cut short, garbage, or not this store's shape: parse
// throws) is set aside, never overwritten or deleted, and reported as
// `store_unreadable` with the store's name only:
//   config   small files the user would miss (settings, rules, lists). Every
//            write also keeps a copy, <file>.bak, which a damaged file is
//            restored from. The damaged file is kept as
//            <file>.unreadable-<time>, the newest KEPT_UNREADABLE of them.
//   record   state that can be rebuilt (a summary, a window's place): set
//            aside the same way, then read as empty.
//   session  large files (conversations): moved to an `unreadable` folder
//            beside them, all kept, then read as empty.
// A missing file is never "damaged": it reads as empty, and a .bak is not
// brought back, since the user may have removed the file on purpose.
//
// Files stay readable by older Orion releases (a beta user who switches
// back to stable runs older code on newer data): the file keeps its name and
// format, and the copies' names (.bak, .unreadable-<time>, .lock) are ones
// no store lists or reads. Writers keep top-level fields they do not know.
import { copyFileSync, readdirSync, renameSync, rmSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { recordDiagnostic } from "../diagnostics.js";
import { isRecord } from "../is-record.js";
import { readJsonOr, replaceStoreFile, retryWhileBusy, withStoreLock, withStoreLockAsync } from "../store-file.js";

export { readJsonOr };

const KINDS = new Set(["config", "record", "session"]);
const STORE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
// Damaged copies of one config or record file that are kept.
export const KEPT_UNREADABLE = 3;
// How long a read waits for the lock before repairing a damaged file. Past
// that the process holding it (which will repair it) is left to it.
const REPAIR_WAIT_MS = 500;
const MAX_INCIDENTS = 50;
const BOM = "\uFEFF";

// What this process found damaged, newest last, for a notice in the UI.
const incidents = [];

// JSON text as a value. The default parse: a store whose value has a shape
// checks it in its own parse and throws when the file is not one.
export function parseJson(text) {
  return JSON.parse(text);
}

// Accept any JSON object, including fields from a newer version. A scalar,
// array or null is damage, so reject it before an update can overwrite it.
export function jsonObjectParser(message) {
  return text => {
    const value = JSON.parse(text);
    if (!isRecord(value)) throw new Error(message);
    return value;
  };
}

export function formatJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// The incidents this process has seen: { store, outcome, at, kept }, where
// outcome is "restored" (from the .bak), "set_aside" (read as empty or
// replaced with a safe fallback) or
// "unrepaired" (the file could not be moved; read from the .bak or as empty
// and left where it is), and kept is the set-aside file's name.
export function storeIncidents() {
  return incidents.map((incident) => ({ ...incident }));
}

// Records an incident; returns it.
function report(name, outcome, kept) {
  const incident = { store: name, outcome, at: new Date().toISOString(), ...(kept ? { kept } : {}) };
  incidents.push(incident);
  if (incidents.length > MAX_INCIDENTS) incidents.shift();
  recordDiagnostic("store_unreadable", { store: name, outcome });
  return { ...incident };
}

// The file's text, or null when there is none.
function readText(file) {
  try { return retryWhileBusy(() => readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

const timeStamp = () => new Date().toISOString().replace(/[-:.]/g, "");

function unusedName(path) {
  let candidate = path;
  for (let count = 2; existsSync(candidate); count++) candidate = `${path}-${count}`;
  return candidate;
}

// A set-aside copy's place in time: its timestamp, then its "-<n>" (the nth
// copy set aside in that millisecond; none is the first). Plain string order
// would put "-10" before "-2" (#1023).
function setAsideOrder(name) {
  const suffix = /-(\d+)$/.exec(name);
  return { stamp: suffix ? name.slice(0, -suffix[0].length) : name, count: suffix ? Number(suffix[1]) : 1 };
}
function oldestFirst(a, b) {
  const [x, y] = [setAsideOrder(a), setAsideOrder(b)];
  return x.stamp < y.stamp ? -1 : x.stamp > y.stamp ? 1 : x.count - y.count;
}

// The set-aside copies of a file, oldest first.
function setAsideNames(file) {
  const prefix = `${basename(file)}.unreadable-`;
  return readdirSync(dirname(file)).filter((name) => name.startsWith(prefix)).sort(oldestFirst);
}

// The name for a copy set aside now: after every copy already set aside in
// the same millisecond, never in the place of one pruned meanwhile, which
// would sort it before older ones and prune the newest (#1023).
function nextSetAsideName(path) {
  const stamp = basename(path);
  let last = 0;
  try {
    for (const name of readdirSync(dirname(path))) {
      if (name === stamp) last = Math.max(last, 1);
      else if (name.startsWith(`${stamp}-`) && /^\d+$/.test(name.slice(stamp.length + 1))) last = Math.max(last, Number(name.slice(stamp.length + 1)));
    }
  } catch { /* no folder yet */ }
  return last ? `${path}-${last + 1}` : path;
}

// Removes all but the newest KEPT_UNREADABLE set-aside copies of a file.
function pruneSetAside(file) {
  let names;
  try { names = setAsideNames(file); } catch { return; }
  for (const name of names.slice(0, Math.max(0, names.length - KEPT_UNREADABLE))) {
    try { rmSync(join(dirname(file), name), { force: true }); } catch { /* removed next time */ }
  }
}

// Moves a damaged file out of the way, or copies it when another file is
// about to replace it (so a failed replace leaves it where it was); returns
// where the damaged file is kept.
function setAside(file, kind, copy = false) {
  let target;
  if (kind === "session") {
    const folder = join(dirname(file), "unreadable");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    target = unusedName(join(folder, basename(file)));
  } else {
    target = nextSetAsideName(`${file}.unreadable-${timeStamp()}`);
  }
  retryWhileBusy(() => (copy ? copyFileSync(file, target) : renameSync(file, target)));
  if (kind !== "session") pruneSetAside(file);
  return target;
}

// "<file>.unreadable-20261211T101500123Z" (or "...-2") set aside at that time.
const KEPT_TIME = /\.unreadable-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z/;
function keptCopiesOf(file) {
  let names;
  try { names = setAsideNames(file); } catch { return []; }
  return names.map((name) => {
    const parts = KEPT_TIME.exec(name);
    const at = parts ? `${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6]}.${parts[7]}Z` : null;
    return { name, at };
  });
}

// allowEmpty: an empty file is this store's own empty state (one the user
// may empty on purpose), given to parse, rather than damage.
// onDamage: for stores where missing and damaged must mean different things.
// Without a good backup, install its safe value under the repair lock.
export function defineStore({ name, path, kind = "config", parse = parseJson, format = formatJson, empty = () => ({}),
  allowEmpty = false, onDamage, mode = 0o600, directoryMode = 0o700 } = {}) {
  if (!STORE_NAME.test(String(name))) throw new Error("A store needs a short name (lower-case letters, digits and -).");
  if (!KINDS.has(kind)) throw new Error(`Unknown store kind: ${kind}.`);
  if (typeof path !== "string" && typeof path !== "function") throw new Error(`Store ${name} needs a path.`);
  const pathOf = typeof path === "function" ? path : () => path;
  const modes = { mode, directoryMode };
  const backups = kind === "config";
  const backupOf = (file) => `${file}.bak`;

  // { ok, value } for a file's text, or { ok: false, problem } with the
  // parser's message. An empty file is damaged (no store writes one, and it
  // is what a crash or a full disk leaves) unless the store says otherwise.
  function attempt(text) {
    const body = text.startsWith(BOM) ? text.slice(1) : text;
    if (!body && !allowEmpty) return { ok: false, problem: "The file is empty." };
    try { return { ok: true, value: parse(body) }; } catch (error) { return { ok: false, problem: String(error?.message ?? error) }; }
  }

  function readBackup(file) {
    if (!backups) return null;
    let text;
    try { text = readText(backupOf(file)); } catch { return null; }
    if (text === null) return null;
    const parsed = attempt(text);
    return parsed.ok ? { text, value: parsed.value } : null;
  }

  // A file copied in from elsewhere can be older than its backup and still
  // have the same size. Compare the text, and refresh only if it is still
  // current under the writer's lock. A read never waits for that lock.
  function keepBackup(file, text) {
    try {
      const backup = backupOf(file);
      if (existsSync(backup) && readFileSync(backup, "utf8") === text) return;
      withStoreLock(file, () => {
        if (readFileSync(file, "utf8") === text) replaceStoreFile(backup, text, modes);
      }, { waitMs: 0 });
    } catch { /* tried again on the next read */ }
  }

  // Sets the damaged file aside and puts the .bak in its place. Runs under
  // the lock. { value, stuck, incident, problem }: stuck when the damaged
  // file is still in place, so nothing may be written over it.
  function repair(file) {
    const text = readText(file);
    if (text === null) return { value: empty() };
    const again = attempt(text);
    if (again.ok) return { value: again.value };
    const { problem } = again;
    const backup = readBackup(file);
    const value = backup ? backup.value : (onDamage ?? empty)();
    let kept;
    try {
      // Copy before replacing so another reader never sees a missing file.
      kept = setAside(file, kind, Boolean(backup || onDamage));
      if (backup) replaceStoreFile(file, backup.text, modes);
      else if (onDamage) write(file, value);
    } catch {
      // Kept where it was (and perhaps copied aside): the next read tries again.
      const incident = report(name, "unrepaired", kept && basename(kept));
      return { value, stuck: true, incident, problem };
    }
    const incident = report(name, backup ? "restored" : "set_aside", basename(kept));
    return { value, incident, problem };
  }

  // { value, stuck }. locked: this process holds the file's lock already.
  function load(file, locked) {
    const text = readText(file);
    if (text === null) return { value: empty() };
    const parsed = attempt(text);
    if (parsed.ok) {
      if (backups && !locked) keepBackup(file, text);
      return { value: parsed.value, intact: true };
    }
    if (locked) return repair(file);
    try { return withStoreLock(file, () => repair(file), { waitMs: REPAIR_WAIT_MS }); }
    catch (error) {
      if (error.code !== "ELOCKED") throw error;
      // Another process holds the lock and repairs the file when it reads it.
      return { value: readBackup(file)?.value ?? (onDamage ?? empty)(), stuck: true };
    }
  }

  function write(file, value) {
    const text = format(value);
    replaceStoreFile(file, text, modes);
    if (backups) {
      try { replaceStoreFile(backupOf(file), text, modes); } catch { /* the save itself succeeded */ }
    }
  }

  // The read-change-write, under the lock. `change` gets the current value
  // and returns the value to save, or undefined to leave the file as it is.
  // afterWrite, when supplied, records a successful change (for example in
  // a version history) before a second writer can get ahead of it. Like
  // change it is synchronous and must not lock this file again.
  function commit(file, change, afterWrite) {
    const current = load(file, true);
    if (current.stuck) {
      throw Object.assign(new Error(`${basename(file)} could not be read and could not be set aside, so it was not changed.`), { code: "ESTORE" });
    }
    const next = change(current.value);
    if (next === undefined) return undefined;
    write(file, next);
    afterWrite?.(next);
    return next;
  }

  return Object.freeze({
    name, kind,
    path: () => pathOf(),
    read: () => load(pathOf(), false).value,
    // intact is true only for a successful read of the file itself, never
    // a missing file, a repair or a fallback while another process repairs.
    // incident is as storeIncidents() lists it, or null when the
    // file was fine; problem is the parser's message, for the caller alone
    // (it may quote the file): never put it in diagnostics.
    check: () => {
      const { value, intact = false, incident = null, problem = null } = load(pathOf(), false);
      return { value, intact, incident, problem: incident ? problem : null };
    },
    // Returns what was saved, or undefined when change saved nothing.
    update: (change, { waitMs, afterWrite } = {}) => {
      const file = pathOf();
      return withStoreLock(file, () => commit(file, change, afterWrite), { waitMs });
    },
    updateAsync: async (change, { waitMs, afterWrite } = {}) => {
      const file = pathOf();
      return withStoreLockAsync(file, () => commit(file, change, afterWrite), { waitMs });
    },
    replace: (value, { waitMs } = {}) => {
      const file = pathOf();
      return withStoreLock(file, () => commit(file, () => value), { waitMs });
    },
    replaceAsync: async (value, { waitMs } = {}) => {
      const file = pathOf();
      return withStoreLockAsync(file, () => commit(file, () => value), { waitMs });
    },
    // The damaged copies of a config or record file that were set aside and
    // are still kept, oldest first: { name, at } with the time it was set
    // aside (from its name). For a notice that says where a copy went.
    keptCopies: () => keptCopiesOf(pathOf()),
    // Deletes the file, its .bak and its set-aside copies. True when the file was there.
    remove: () => {
      const file = pathOf();
      const existed = existsSync(file);
      rmSync(file, { force: true });
      rmSync(backupOf(file), { force: true });
      const prefix = `${basename(file)}.unreadable-`;
      try {
        for (const entry of readdirSync(dirname(file))) if (entry.startsWith(prefix)) rmSync(join(dirname(file), entry), { force: true });
      } catch { /* no folder, nothing set aside */ }
      return existed;
    },
  });
}

// Writes a file that is written whole and never read back to be changed (a
// script's text, an autostart entry, a process's own record), the same safe
// way stores are written. A file that is read, changed and written back is a
// store: define it with defineStore.
export function writeWholeFile(path, text, options) {
  replaceStoreFile(path, text, options);
}
