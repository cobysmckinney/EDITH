// Safe change records (src/changes.js) on disk, and everything that only
// reads them: the before/after diff, change_log and the desktop Changes page
// (src/desktop/changes-data.js). Nothing in this module runs PowerShell or
// loads the modules that do (elevation, remoting, the script checks).
//
//   ~/.edith/changes/CHG-YYYYMMDD-NNN/
//     change.json          title, reason, host, targets, status, history
//     scripts/             apply.ps1, verify.ps1, rollback.ps1 (optional),
//                          run-*.ps1 (what actually ran) and restore.ps1
//     before/ after/ restored/   per-target state JSON + raw artifacts
//                          (.reg export, file copy, task XML, secedit .inf...)
//     logs/                full output of every script run
//     diff.json            before -> after differences
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { defineStore } from "./core/store.js";
import { PROCESS_STARTED_AT, processAlive } from "./process-owner.js";
import { isRecord } from "./is-record.js";
import { isLocalHostName } from "./hosts.js";
import { stateName, targetType } from "./change-targets.js";

export const STATUSES = Object.freeze(["planned", "applying", "applied", "verify_failed", "failed", "rolling_back", "rolled_back", "rollback_failed"]);
export const ROLLBACKABLE = new Set(["applied", "verify_failed", "failed", "applying", "rolling_back", "rollback_failed"]);
const ID_PATTERN = /^CHG-\d{8}-\d{3,}$/;
const MAX_LISTED = 1000;

export function changesDir() { return join(CONFIG_DIR, "changes"); }
export function isChangeId(id) { return typeof id === "string" && ID_PATTERN.test(id); }
export const recordDir = (id) => join(changesDir(), id);
export const nowIso = () => new Date().toISOString();
export const text = (value) => typeof value === "string" ? value.trim() : "";

// "localhost" for any name of this machine, else the name as given.
const changeHostName = (name) => isLocalHostName(name) ? "localhost" : name;

function localDay(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

// Reserves the next CHG-YYYYMMDD-NNN by creating its directory (atomic, so
// two chats planning at once never share an id).
export function reserveId(now = new Date()) {
  const root = changesDir();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prefix = `CHG-${localDay(now)}-`;
  for (let attempt = 0; attempt < 100; attempt++) {
    const used = readdirSync(root).filter((name) => name.startsWith(prefix)).map((name) => Number(name.slice(prefix.length))).filter(Number.isInteger);
    const id = `${prefix}${String((used.length ? Math.max(...used) : 0) + 1 + attempt).padStart(3, "0")}`;
    try { mkdirSync(join(root, id), { mode: 0o700 }); return id; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw new Error("Could not reserve a change id.");
}

// A change's change.json through the store layer (src/core/store.js): what
// a rollback needs, so a damaged one is set aside and its last good copy
// restored. changes.js holds the change's own lock around every change.
function parseRecord(text) {
  const record = JSON.parse(text);
  if (!isRecord(record)) throw new Error("Not a change record.");
  return record;
}

const recordStore = (id) => defineStore({ name: "change-record", path: join(recordDir(id), "change.json"), parse: parseRecord, empty: () => null });

export function loadRecord(id) {
  if (!isChangeId(id)) throw new Error("id must be a change id like CHG-20260115-001.");
  const record = recordStore(id).read();
  if (!record) throw new Error(`No change record ${id}. List changes with change_log.`);
  return record;
}

export function saveRecord(record) {
  record.updated_at = nowIso();
  recordStore(record.id).replace(record);
}

// The store locks each write for milliseconds, but a snapshot or script
// runs between writes and can take minutes. Claim the change across
// processes before reading the state that decides whether it can run.
// Keep ownership separate from the record needed for recovery and rollback.
export async function withChangeOperation(id, work) {
  if (!isChangeId(id) || !existsSync(recordDir(id))) return { error: "No such change record. List changes with change_log.", not_executed: true };
  const store = defineStore({ name: "change-operation", path: join(recordDir(id), "operation.json") });
  const owner = { pid: process.pid, started: PROCESS_STARTED_AT, token: randomUUID() };
  const claimed = await store.updateAsync(current => {
    if (current.owner && processAlive(current.owner.pid, current.owner.started)) return;
    return { ...current, owner };
  });
  if (!claimed) {
    return { error: `${id} is in use by another Wingman process. Wait for it to finish, then check change_log.`, not_executed: true };
  }
  try {
    return await work(loadRecord(id));
  } finally {
    await store.updateAsync(current => {
      if (current.owner?.token !== owner.token) return;
      const { owner: _released, ...rest } = current;
      return rest;
    });
  }
}

export function addHistory(record, event, extra = {}) {
  record.history.push({ at: nowIso(), event, status: record.status, ...extra });
  if (record.history.length > 200) record.history.splice(0, record.history.length - 200);
}

export const readScript = (id, name) => {
  try { return readFileSync(join(recordDir(id), "scripts", `${name}.ps1`), "utf8"); } catch { return ""; }
};

export const scriptHash = (script) => createHash("sha256").update(String(script ?? ""), "utf8").digest("hex");

export const statePath = (id, phase, target) => join(recordDir(id), phase, stateName(target));

export function readState(id, phase, target) {
  try { return JSON.parse(readFileSync(statePath(id, phase, target), "utf8").replace(/^﻿/, "")); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Diff: each state is flattened into field -> text, then compared.

// Which PowerShell took a state (changes-powershell.js Save-State); not a
// setting of the target, so never a difference of its own.
const EDITION_FIELDS = ["ps_edition", "ps_version"];

// A note when two states were read by different PowerShell editions (for
// example Windows PowerShell 5.1 before, PowerShell 7 after): formatted
// output and some values can differ for that reason alone. States from an
// older Wingman record no edition and get no note.
export function editionNote(before, after) {
  const from = before?.ps_edition, to = after?.ps_edition;
  if (!from || !to || from === to) return null;
  const name = (state) => `${state.ps_edition === "Core" ? "PowerShell" : "Windows PowerShell"} ${state.ps_version ?? ""}`.trim();
  return `The two states were read by different PowerShell editions (${name(before)}, then ${name(after)}); a difference may come from that alone, especially in formatted output.`;
}

export function flattenState(type, state) {
  const out = new Map();
  if (!state) return out;
  if (state.available === false) { out.set("(snapshot)", "needs admin"); return out; }
  if (state.exists === false) { out.set("exists", "false"); return out; }
  const put = (field, value) => out.set(field, Array.isArray(value) ? value.join(", ") : value === null || value === undefined ? "" : String(value));
  switch (type) {
    case "registry":
      put("exists", true);
      for (const key of state.keys ?? []) {
        const keyName = key.key ? key.key : "(key)";
        put(`[${keyName}]`, key.error ? `unreadable: ${key.error}` : "present");
        for (const value of key.values ?? []) put(`[${keyName}] ${value.name || "(default)"}`, `${value.kind}: ${Array.isArray(value.data) ? JSON.stringify(value.data) : value.data}`);
      }
      break;
    case "local_policy":
      for (const [key, value] of Object.entries(state.policy ?? {})) put(`policy ${key}`, value);
      for (const [key, value] of Object.entries(state.audit ?? {})) put(`audit ${key}`, value);
      break;
    default: {
      const transient = targetType(type).transient ?? [];
      for (const [field, value] of Object.entries(state)) {
        if (["type", "copied", "truncated", "audit_error", ...EDITION_FIELDS].includes(field) || transient.includes(field)) continue;
        put(field, value);
      }
    }
  }
  return out;
}

export const clip = (value, limit = 200) => {
  const string = String(value ?? "");
  return string.length > limit ? `${string.slice(0, limit - 3)}...` : string;
};

function textChange(field, before, after) {
  const beforeLines = String(before ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const afterLines = String(after ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const beforeSet = new Set(beforeLines), afterSet = new Set(afterLines);
  return {
    field, before: `${beforeLines.length} lines`, after: `${afterLines.length} lines`,
    removed: beforeLines.filter((line) => !afterSet.has(line)).slice(0, 20).map((line) => clip(line)),
    added: afterLines.filter((line) => !beforeSet.has(line)).slice(0, 20).map((line) => clip(line)),
  };
}

// Service and firewall snapshots record more settings than they used to. A
// setting only one of two existing states has was not recorded in the other
// (an older snapshot), which is not a difference.
const notRecorded = (type, field, before, after) => targetType(type).newerFields === true
  && before.exists === true && after.exists === true && !(field in before && field in after);

export function diffStates(type, before, after) {
  if (!before || !after) return { comparable: false, changes: [] };
  const a = flattenState(type, before), b = flattenState(type, after);
  const textField = targetType(type).textField;
  const changes = [];
  for (const field of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(field), to = b.get(field);
    if (from === to || notRecorded(type, field, before, after)) continue;
    if (field === textField) changes.push(textChange(field, from, to));
    else changes.push({ field, before: from === undefined ? null : from, after: to === undefined ? null : to });
  }
  return { comparable: true, changes };
}

export function computeDiff(record, fromPhase, toPhase) {
  const targets = record.targets.map((target) => {
    const before = readState(record.id, fromPhase, target), after = readState(record.id, toPhase, target);
    const { comparable, changes } = diffStates(target.type, before, after);
    const note = editionNote(before, after);
    return { index: target.index, label: target.label, comparable, changes, ...(note ? { note } : {}) };
  });
  return { from: fromPhase, to: toPhase, at: nowIso(), count: targets.reduce((sum, target) => sum + target.changes.length, 0), targets };
}

export function writeDiff(record, diff) {
  writeFileSync(join(recordDir(record.id), "diff.json"), `${JSON.stringify(diff, null, 2)}\n`, { mode: 0o600 });
  record.diff = { file: "diff.json", count: diff.count, at: diff.at };
}

export function readDiff(id) {
  try { return JSON.parse(readFileSync(join(recordDir(id), "diff.json"), "utf8")); } catch { return null; }
}

// Diff for a tool result: values clipped, at most 30 changes per target (the
// desktop's Changes page asks for wider bounds).
export function boundedDiff(diff, { changes = 30, chars = 200 } = {}) {
  return {
    count: diff.count,
    targets: diff.targets.map((target) => ({
      label: target.label, comparable: target.comparable, changes: target.changes.length, ...(target.note ? { note: target.note } : {}),
      details: target.changes.slice(0, changes).map((change) => ({ ...change, before: change.before === null ? null : clip(change.before, chars), after: change.after === null ? null : clip(change.after, chars) })),
    })),
  };
}

// ---------------------------------------------------------------------------
// change_log

// A bound of change_log's time range, in the user's local time. A date
// without a time means that whole day: `since` starts at its first instant
// and `until` (endOfDay) ends at its last. Date.parse reads a bare date as
// UTC midnight, which would shift `since` by the UTC offset and make
// until: "2026-11-17" exclude the 17th.
export function parseWhen(value, name, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === "") return null;
  const when = String(value).trim();
  const time = dayBound(when, endOfDay) ?? Date.parse(when);
  if (!Number.isFinite(time)) throw new Error(`${name} must be an ISO date or date-time, like 2026-11-17 or 2026-11-17T09:00.`);
  return time;
}

// The first (or last) millisecond of a YYYY-MM-DD day in local time; NaN for
// a date that does not exist (2026-02-30), null when the text is not a bare date.
function dayBound(when, endOfDay) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(when);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const start = new Date(year, month - 1, day);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return NaN;
  return endOfDay ? new Date(year, month - 1, day + 1).getTime() - 1 : start.getTime();
}

function listRecords() {
  let names = [];
  try { names = readdirSync(changesDir()).filter(isChangeId); } catch { return []; }
  return names.flatMap((name) => { try { return [loadRecord(name)]; } catch { return []; } });
}

export function headLines(script, count) {
  const lines = script.split(/\r?\n/);
  return lines.length > count ? `${lines.slice(0, count).join("\n")}\n... (${lines.length - count} more lines)` : script;
}

function describeRecord(record) {
  const diff = readDiff(record.id);
  return {
    id: record.id, title: record.title, reason: record.reason, host: record.host, status: record.status,
    created_at: record.created_at, updated_at: record.updated_at,
    targets: record.targets.map((target) => target.label), requires_admin: record.requires_admin,
    scripts: {
      apply: headLines(readScript(record.id, "apply"), 60), verify: headLines(readScript(record.id, "verify"), 30),
      rollback: record.scripts.rollback ? headLines(readScript(record.id, "rollback"), 30) : "generated from the before snapshot",
    },
    snapshots: Object.fromEntries(Object.entries(record.snapshots ?? {}).map(([phase, snap]) => [phase, { at: snap.at, complete: snap.complete }])),
    ...(record.analysis ? { previewable: record.analysis.previewable } : {}),
    ...(record.preview ? { preview: record.preview } : {}), ...(record.apply ? { apply: record.apply } : {}),
    ...(record.verify ? { verify: record.verify } : {}), ...(record.rollback ? { rollback: record.rollback } : {}),
    ...(diff ? { diff: boundedDiff(diff) } : {}),
    history: record.history.slice(-30), record_path: recordDir(record.id),
  };
}

export async function changeLog(args = {}) {
  try {
    if (args.id) return { action: "change_log", change: describeRecord(loadRecord(text(args.id))) };
    const since = parseWhen(args.since, "since");
    const until = parseWhen(args.until, "until", { endOfDay: true });
    const status = text(args.status);
    const target = text(args.target).toLowerCase();
    const hostArg = text(args.host).toLowerCase();
    const host = hostArg ? changeHostName(hostArg) : "";
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 50;
    const inRange = (at) => { const time = Date.parse(at); return (since === null || time >= since) && (until === null || time <= until); };
    const matches = listRecords().filter((record) => (!status || record.status === status)
      && (!host || String(record.host ?? "localhost").toLowerCase() === host)
      && (!target || record.targets.some((entry) => entry.label.toLowerCase().includes(target)))
      && (since === null && until === null || [record.created_at, ...record.history.map((event) => event.at)].some(inRange)))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return {
      action: "change_log", total: matches.length, changes_dir: changesDir(),
      changes: matches.slice(0, limit).map((record) => ({
        id: record.id, title: record.title, status: record.status, host: record.host,
        created_at: record.created_at, updated_at: record.updated_at,
        targets: record.targets.map((entry) => entry.label),
        events: record.history.filter((event) => since === null && until === null || inRange(event.at)).slice(-8).map((event) => `${event.at} ${event.event}`),
      })),
    };
  } catch (error) { return { error: error.message }; }
}

// ---------------------------------------------------------------------------
// The desktop Changes page: read from the record folders only. Nothing here
// changes a record; verify and roll back stay change_verify / change_rollback
// calls the user approves in a chat.

// Every record, newest first: what changed, where, and its status.
export function changesListView() {
  const records = listRecords().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return {
    total: records.length, folder: changesDir(),
    changes: records.slice(0, MAX_LISTED).map((record) => ({
      id: record.id, title: String(record.title ?? ""), host: record.host || "localhost", status: record.status,
      created_at: record.created_at, updated_at: record.updated_at,
      targets: (record.targets ?? []).map((target) => target.label), requires_admin: Boolean(record.requires_admin),
    })),
  };
}

// One record in full for the page: its scripts as written, the before ->
// after diff with wider bounds than a tool result, its whole history, and
// which requests the page may offer.
export function changeDetailView(id) {
  const record = loadRecord(id);
  const diff = readDiff(record.id);
  return {
    ...describeRecord(record),
    host: record.host || "localhost",
    scripts: {
      apply: readScript(record.id, "apply"), verify: readScript(record.id, "verify"),
      rollback: record.scripts?.rollback ? readScript(record.id, "rollback") : null,
    },
    diff: diff ? { ...boundedDiff(diff, { changes: 200, chars: 2000 }), from: diff.from, to: diff.to, at: diff.at } : null,
    history: record.history.slice(),
    can_verify: record.status !== "planned",
    can_rollback: ROLLBACKABLE.has(record.status),
  };
}
