// Learned skills on disk: ~/.edith/skills/<name>.md (the active version),
// ~/.edith/skills/.history/<name>/<version>.md (every earlier version) and
// ~/.edith/skills/.archive/<name>.md (retired by the curator or the user;
// <name>.<number>.md when that name was archived before).
// Nothing here deletes a skill's content: undo and archive move files.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { jsonObjectParser, writeWholeFile } from "../core/store.js";
import { fileRevision } from "../file-writes.js";
import { libraryStore } from "./library-store.js";
import { SKILLS_DIR, CONFIG_DIR } from "../constants.js";
import { botKnowledge, knowledgeDirectory, knowledgeFile } from "../bot-knowledge.js";
import { parseLearnedSkill, formatLearnedSkill, renderSkillBody, lineDiff } from "./skill-file.js";
import { holdsControlCharacters } from "../plain-text.js";

// Original Orion paths for callers inspecting the main bot on disk.
export const HISTORY_DIR = join(SKILLS_DIR, ".history");
export const ARCHIVE_DIR = join(SKILLS_DIR, ".archive");
export const LEARNING_DIR = join(CONFIG_DIR, "learning");
export const SKILL_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkName(name) {
  if (typeof name !== "string" || !SKILL_FILE_NAME.test(name)) throw new Error("Invalid skill name.");
  return name;
}

export function skillPath(name) { return join(botKnowledge().skills, `${checkName(name)}.md`); }
const historyDir = (name) => join(botKnowledge().skills, ".history", checkName(name));
const historyPath = (name, version) => knowledgeFile(join(historyDir(name), `${version}.md`));

// A file written whole: a version kept in history, and the session indexes
// (src/learning/session-index-store.js, src/session-listing-store.js), caches
// rebuilt from the sessions whenever they are missing or stale. Files that
// are read, changed and written back are stores (src/core/store.js).
export function atomicWrite(path, text) {
  writeWholeFile(path, text);
}

// An active skill file on the store layer (src/core/store.js): every save
// also keeps <name>.md.bak, and a damaged file (empty, or holding control
// characters: garbage) is set aside as <name>.md.unreadable-<time> with the
// .bak put back. The skill list reads only *.md and *.txt, here and in 6.4,
// so neither copy shows up as a skill. History and undo are unchanged: they
// keep every version under .history/. A skill's text without front matter,
// or with front matter of its own, is the user's and never damage. The same
// check runs on the text being written (format), so a save never leaves a
// file the next read sets aside (#989).
function checkSkillText(text) {
  if (holdsControlCharacters(text)) throw new Error("The skill file holds control characters.");
  return text;
}
const skillFile = (path) => libraryStore({ name: "skill", path, parse: checkSkillText, format: checkSkillText, empty: () => null });

// The text of a skill file, through the store layer, or null when there is
// none (or it was damaged and set aside with no good copy to put back).
export function readSkillText(path) {
  return skillFile(path).read();
}

// Removes an active skill file and the copies the store layer kept of it.
function removeSkillFile(path) {
  skillFile(path).remove();
}

// A skill's Markdown file owns the lock for both extensions and its history.
// Decide the change from the active text under that lock, including the
// version it replaces. A move or removal returns no text to write.
function changeSkill(name, change) {
  const path = skillPath(name);
  let result, converted;
  skillFile(path).update((raw) => {
    const current = raw === null ? readSkillFile(name) : { name, path, raw, ...parseLearnedSkill(raw) };
    const { text, ...summary } = change(current);
    result = summary;
    if (text !== undefined && current && current.path !== path) converted = current;
    return text;
  });
  // Only retire a .txt original once the replacement is safely on disk.
  if (converted && readSkillText(converted.path) === converted.raw) removeSkillFile(converted.path);
  return result;
}

// The active file of a personal skill (.md, or .txt for hand-written ones).
function activeFile(name) {
  checkName(name);
  for (const extension of [".md", ".txt"]) {
    const path = join(botKnowledge().skills, `${name}${extension}`);
    if (existsSync(knowledgeFile(path))) return path;
  }
  return null;
}

export function readSkillFile(name) {
  const path = activeFile(name);
  if (!path) return null;
  const raw = readSkillText(path);
  if (raw === null) return null;
  return { name, path, raw, ...parseLearnedSkill(raw) };
}

// A skill the user had Orion learn from a source (/learn) follows that
// source: the learning loop and the curator never merge or archive it. Read
// from the file as it is now, since /learn may have given it a source after
// a merge or an archive was proposed.
export function skillHasSource(name) {
  return Boolean(readSkillFile(name)?.meta?.source);
}

const now = () => new Date().toISOString();

// Writes a new version of a skill. The current file (if any) is kept in
// history first. mode "create" refuses to replace an existing skill.
// text is the Markdown body when the skill was written as text (an edit in
// the app, update_skill) instead of as the learner's fields; skill then only
// needs name and description.
// Returns { action: "created"|"updated", name, version, previousVersion }.
export function saveLearnedSkill({ skill, sessionId = "", mode = "create", text = null, expected = null }) {
  return saveSkillText({ name: skill.name, description: skill.description, body: text ?? renderSkillBody(skill), sessionId, mode, expected });
}

// A hand edit can leave the version number alone. Usage counters may
// advance while an editor is open and do not change the procedure.
export function skillRevision({ meta, body }) {
  return fileRevision(JSON.stringify([meta?.version ?? 1, body.replace(/\r\n?/g, "\n"),
    meta?.description ?? "", meta?.source ?? ""]));
}

export function skillSnapshot(file) {
  return { version: file.meta?.version ?? 1, revision: skillRevision(file) };
}

// The procedure a writer read, checked under the active file's lock.
export function skillMatches(current, expected) {
  return Boolean(current && (current.meta?.version ?? 1) === expected.version &&
    (expected.revision === undefined || skillRevision(current) === expected.revision) &&
    (expected.body === undefined || current.body.replace(/\r\n?/g, "\n") === expected.body.replace(/\r\n?/g, "\n")) &&
    (expected.source === undefined || (current.meta?.source ?? "") === expected.source));
}

// The same, for a skill whose Markdown is already written (/learn). source:
// what it was learned from; an update without one keeps the skill's source.
export function saveSkillText(options) {
  const name = checkName(options.name);
  // Refused before anything is written, history included.
  if (holdsControlCharacters(options.body)) throw new Error("the skill holds control characters (such as terminal color codes); remove them and save again.");
  return changeSkill(name, (existing) => nextSkill(existing, options));
}

function nextSkill(existing, { name, description, body, source = "", sessionId = "", mode = "create", expected = null }) {
  if (expected && !skillMatches(existing, expected)) {
    throw Object.assign(new Error(`${name} changed since it was read. Read it again and repeat the correction.`), { code: "ESTALESKILL" });
  }
  if (mode === "create" && existing) throw new Error(`A skill named ${name} already exists.`);
  if (mode === "update" && !existing) throw new Error(`No skill named ${name} to update.`);
  const timestamp = now();
  let meta;
  if (existing) {
    const previousVersion = keepInHistory(name, existing.meta?.version ?? 1, existing.raw);
    meta = { ...(existing.meta ?? { origin: "personal", created: timestamp, uses: 0, successes: 0, failures: 0, last_used: "" }),
      description, updated: timestamp, version: nextVersion(name), previous: previousVersion,
      learned_from: sessionId || existing.meta?.learned_from || "", ...(source ? { source } : {}) };
    return { action: "updated", name, version: meta.version, previousVersion, text: formatLearnedSkill(meta, body) };
  }
  // A name that was used before (a skill undone back to nothing) continues its
  // numbering, so the earlier skill's history is not taken over.
  meta = { origin: "learned", description, learned_from: sessionId, created: timestamp, updated: timestamp,
    version: nextVersion(name), previous: 0, uses: 0, successes: 0, failures: 0, last_used: "", ...(source ? { source } : {}) };
  return { action: "created", name, version: meta.version, previousVersion: null, text: formatLearnedSkill(meta, body) };
}

const sameText = (a, b) => a.body === b.body && (a.meta?.description ?? "") === (b.meta?.description ?? "");

// Keeps a version's text in history and returns the number it is kept under.
// A history file is never written over: when the number already holds another
// text (the file was edited by hand, or comes from before numbers stopped
// being reused), the text goes under the next free number instead.
function keepInHistory(name, version, raw) {
  const path = historyPath(name, version);
  if (!existsSync(path)) { atomicWrite(path, raw); return version; }
  if (sameText(parseLearnedSkill(readFileSync(path, "utf8")), parseLearnedSkill(raw))) return version;
  const free = nextVersion(name);
  atomicWrite(historyPath(name, free), raw);
  return free;
}

// The number of a new version: above every version in history. The caller
// keeps the active version in history first, so that one counts too.
const nextVersion = (name) => Math.max(0, ...historyVersions(name)) + 1;

// The version an active skill replaced: recorded in its front matter, or the
// number below for files written before that was recorded. 0 means none.
const replacedVersion = (meta, version) => meta?.previous ?? version - 1;

// Reverts the change that produced `version`: restores the version it
// replaced, or (for a skill learned from scratch) moves it out of the skill
// list into history. Refuses when the skill changed since that notice.
export function undoSkillChange(name, version) {
  return changeSkill(name, (current) => undoVersion(name, version, current));
}

function undoVersion(name, version, current) {
  if (!current) throw new Error(`No skill named ${name}.`);
  if (!current.meta) throw new Error(`Orion has not changed ${name}. There is nothing to undo.`);
  const currentVersion = current.meta.version;
  if (Number.isInteger(version) && version !== currentVersion) throw new Error(`${name} changed since then (now version ${currentVersion}). Use its history instead.`);
  const previousVersion = replacedVersion(current.meta, currentVersion);
  if (previousVersion >= 1 && !existsSync(historyPath(name, previousVersion))) {
    throw new Error(`Version ${previousVersion} of ${name} is not in history. The current skill was kept.`);
  }
  keepInHistory(name, currentVersion, current.raw);
  if (previousVersion >= 1) {
    const previous = parseLearnedSkill(readFileSync(historyPath(name, previousVersion), "utf8"));
    // Usage statistics are facts about the skill's use, not about its text.
    const text = previous.meta ? formatLearnedSkill({ ...previous.meta, ...statsOf(current.meta) }, previous.body) : previous.body;
    return { action: "restored", name, version: previousVersion, text };
  }
  removeSkillFile(current.path);
  return { action: "removed", name, version: currentVersion };
}

const statsOf = (meta) => (meta ? { uses: meta.uses, successes: meta.successes, failures: meta.failures, last_used: meta.last_used } : {});

// Restores an earlier version's text as a new version.
export function restoreSkillVersion(name, version) {
  if (!Number.isInteger(version) || version < 1) throw new Error("Invalid version.");
  return changeSkill(name, (current) => restoreVersion(name, version, current));
}

function restoreVersion(name, version, current) {
  const path = historyPath(name, version);
  if (!existsSync(path)) throw new Error(`Version ${version} of ${name} is not in history.`);
  const old = parseLearnedSkill(readFileSync(path, "utf8"));
  const previous = current ? keepInHistory(name, current.meta?.version ?? 1, current.raw) : 0;
  const meta = { ...(old.meta ?? { origin: "personal", created: now(), learned_from: "" }), ...statsOf(current?.meta),
    description: old.meta?.description ?? current?.meta?.description ?? "", updated: now(), version: nextVersion(name), previous };
  for (const key of ["uses", "successes", "failures"]) meta[key] ??= 0;
  meta.last_used ??= "";
  return { action: "restored", name, version: meta.version, from: version, text: formatLearnedSkill(meta, old.body) };
}

export function historyVersions(name) {
  try {
    return readdirSync(knowledgeDirectory(historyDir(name))).map((file) => /^(\d+)\.md$/.exec(file)?.[1]).filter(Boolean).map(Number).sort((a, b) => b - a);
  } catch { return []; }
}

// The text a version is compared with: the version it replaced when that is
// recorded and still in history, otherwise the next lower one.
function textBefore(entries, index) {
  const { previous } = entries[index];
  if (previous === 0) return "";
  return entries.find((entry) => entry.version === previous)?.text ?? entries[index + 1]?.text ?? "";
}

// Every version, newest first, each with a diff against the one it replaced.
export function skillHistory(name) {
  const current = readSkillFile(name);
  const entries = [];
  const entry = (version, parsed, isCurrent) => ({ version, current: isCurrent, updated: parsed.meta?.updated ?? "", text: parsed.body, previous: parsed.meta?.previous ?? null });
  if (current) entries.push(entry(current.meta?.version ?? 1, current, true));
  for (const version of historyVersions(name)) {
    if (entries.some((item) => item.version === version)) continue;
    entries.push(entry(version, parseLearnedSkill(readFileSync(historyPath(name, version), "utf8")), false));
  }
  entries.sort((a, b) => b.version - a.version);
  return entries.map((item, index) => ({ ...item, diff: lineDiff(textBefore(entries, index), item.text) }));
}

// An archived copy is addressed by its file name without ".md": the skill's
// name, or "<name>.<number>" when a skill of that name was already archived
// (numbers from 2; copies made by earlier versions carry a timestamp there).
export const ARCHIVED_SKILL_ID = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\.(\d{1,16}))?$/;
const archiveDir = () => join(botKnowledge().skills, ".archive");
const archivePath = (id) => knowledgeFile(join(archiveDir(), `${id}.md`));

function freeArchiveId(name) {
  if (!existsSync(archivePath(name))) return name;
  for (let copy = 2; ; copy++) if (!existsSync(archivePath(`${name}.${copy}`))) return `${name}.${copy}`;
}

// Moves a skill out of the active list. Never deletes it, and never replaces
// a skill archived earlier under the same name.
export function archiveSkill(name, { when } = {}) {
  return changeSkill(name, (current) => {
    if (when && !when(current)) return { action: "skipped", name };
    return moveToArchive(name, current);
  });
}

function moveToArchive(name, current) {
  if (!current) throw new Error(`No skill named ${name}.`);
  mkdirSync(knowledgeDirectory(archiveDir()), { recursive: true, mode: 0o700 });
  const archivedAs = freeArchiveId(name);
  // Reserve this version before moving the active file. An old Undo notice
  // must never match a new skill that reuses the same name.
  keepInHistory(name, current.meta?.version ?? 1, current.raw);
  renameSync(current.path, archivePath(archivedAs));
  // The copies kept of the active file go with it: the archive holds the skill.
  removeSkillFile(current.path);
  return { action: "archived", name, archivedAs };
}

// Every archived copy: id addresses it (see ARCHIVED_SKILL_ID), name is the
// skill it restores to.
export function listArchivedSkills() {
  try {
    return readdirSync(knowledgeDirectory(archiveDir())).filter((file) => file.endsWith(".md") && ARCHIVED_SKILL_ID.test(file.slice(0, -3))).map((file) => {
      const id = file.slice(0, -3);
      const parsed = parseLearnedSkill(readFileSync(archivePath(id), "utf8"));
      return { id, name: ARCHIVED_SKILL_ID.exec(id)[1], description: parsed.meta?.description ?? "", meta: parsed.meta };
    });
  } catch { return []; }
}

// Brings an archived copy back under its skill name.
export function restoreArchivedSkill(id) {
  const name = typeof id === "string" ? ARCHIVED_SKILL_ID.exec(id)?.[1] : null;
  if (!name) throw new Error("Invalid skill name.");
  return changeSkill(name, (current) => {
    if (!existsSync(archivePath(id))) throw new Error(`${id} is not archived.`);
    if (current) throw new Error(`A skill named ${name} is active; rename or archive it first.`);
    renameSync(archivePath(id), skillPath(name));
    return { action: "unarchived", name };
  });
}

// Usage counts of built-in and hand-written skills, on the store layer: a
// damaged file is set aside and its last good copy put back.
const parseStats = jsonObjectParser("Not a skill statistics file.");
const statsStore = () => libraryStore({ name: "skill-stats", path: join(botKnowledge().learning, "skill-stats.json"),
  parse: parseStats, format: (value) => JSON.stringify(value), empty: () => ({}) });

// One read serves the Skills page. Learned skills already carry counters
// in the metadata the page loaded alongside their text.
export function skillUseCounts() {
  try { return statsStore().read(); } catch { return {}; }
}

// Counts one use of a skill. Learned and learning-updated skills keep their
// counts in their own front matter; built-in and hand-written skills in
// ~/.edith/learning/skill-stats.json, so their files are never rewritten.
export function recordSkillUse(name, success) {
  const timestamp = now();
  const current = SKILL_FILE_NAME.test(String(name)) ? readSkillFile(name) : null;
  if (current?.meta) {
    // Counted under the file's lock: a chat and a scheduled run using the
    // skill at once both count, and neither writes over an edit made meanwhile.
    let meta = null;
    skillFile(current.path).update((raw) => {
      const skill = raw === null ? null : parseLearnedSkill(raw);
      if (!skill?.meta) return undefined;
      meta = { ...skill.meta, uses: skill.meta.uses + 1, last_used: timestamp };
      if (success === true) meta.successes++;
      if (success === false) meta.failures++;
      return formatLearnedSkill(meta, skill.body);
    });
    if (meta) return meta;
  }
  let entry;
  statsStore().update((stored) => {
    const stats = { ...stored };
    entry = Object.hasOwn(stats, name) && stats[name] && typeof stats[name] === "object" ? { ...stats[name] } : { uses: 0, successes: 0, failures: 0 };
    entry.uses = (entry.uses | 0) + 1;
    if (success === true) entry.successes = (entry.successes | 0) + 1;
    if (success === false) entry.failures = (entry.failures | 0) + 1;
    entry.last_used = timestamp;
    stats[name] = entry;
    const names = Object.keys(stats);
    if (names.length > 500) for (const old of names.slice(0, names.length - 500)) delete stats[old];
    return stats;
  });
  return entry;
}

// When a skill last changed or was used, for the curator's unused check.
export function lastActivity(meta, path) {
  const dates = [meta?.last_used, meta?.updated, meta?.created].map((value) => Date.parse(value ?? "")).filter(Number.isFinite);
  if (dates.length) return Math.max(...dates);
  try { return statSync(path).mtimeMs; } catch { return Date.now(); }
}
