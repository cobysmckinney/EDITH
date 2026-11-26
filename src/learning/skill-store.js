// Learned skills on disk: ~/.edith/skills/<name>.md (the active version),
// ~/.edith/skills/.history/<name>/<version>.md (every earlier version) and
// ~/.edith/skills/.archive/<name>.md (retired by the curator or the user).
// Nothing here deletes a skill's content: undo and archive move files.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SKILLS_DIR, CONFIG_DIR } from "../constants.js";
import { parseLearnedSkill, formatLearnedSkill, renderSkillBody, lineDiff } from "./skill-file.js";

export const HISTORY_DIR = join(SKILLS_DIR, ".history");
export const ARCHIVE_DIR = join(SKILLS_DIR, ".archive");
export const LEARNING_DIR = join(CONFIG_DIR, "learning");
const STATS_PATH = join(LEARNING_DIR, "skill-stats.json");
export const SKILL_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkName(name) {
  if (typeof name !== "string" || !SKILL_FILE_NAME.test(name)) throw new Error("Invalid skill name.");
  return name;
}

export function skillPath(name) { return join(SKILLS_DIR, `${checkName(name)}.md`); }
const historyDir = (name) => join(HISTORY_DIR, checkName(name));
const historyPath = (name, version) => join(historyDir(name), `${version}.md`);

export function atomicWrite(path, text) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

// The active file of a personal skill (.md, or .txt for hand-written ones).
function activeFile(name) {
  checkName(name);
  for (const extension of [".md", ".txt"]) {
    const path = join(SKILLS_DIR, `${name}${extension}`);
    if (existsSync(path)) return path;
  }
  return null;
}

export function readSkillFile(name) {
  const path = activeFile(name);
  if (!path) return null;
  const raw = readFileSync(path, "utf8");
  return { name, path, raw, ...parseLearnedSkill(raw) };
}

const now = () => new Date().toISOString();

// Writes a new version of a skill. The current file (if any) is kept in
// history first. mode "create" refuses to replace an existing skill.
// Returns { action: "created"|"updated", name, version, previousVersion }.
export function saveLearnedSkill({ skill, sessionId = "", mode = "create" }) {
  return saveSkillText({ name: skill.name, description: skill.description, body: renderSkillBody(skill), sessionId, mode });
}

// The same, for a skill whose Markdown is already written (/learn). source:
// what it was learned from; an update without one keeps the skill's source.
export function saveSkillText({ name, description, body, source = "", sessionId = "", mode = "create" }) {
  checkName(name);
  const existing = readSkillFile(name);
  if (mode === "create" && existing) throw new Error(`A skill named ${name} already exists.`);
  if (mode === "update" && !existing) throw new Error(`No skill named ${name} to update.`);
  const timestamp = now();
  let meta;
  if (existing) {
    const previousVersion = existing.meta?.version ?? 1;
    atomicWrite(historyPath(name, previousVersion), existing.raw);
    meta = { ...(existing.meta ?? { origin: "personal", created: timestamp, uses: 0, successes: 0, failures: 0, last_used: "" }),
      description, updated: timestamp, version: previousVersion + 1,
      learned_from: sessionId || existing.meta?.learned_from || "", ...(source ? { source } : {}) };
    // A hand-written .txt skill becomes Markdown; its original stays in history.
    if (!existing.path.endsWith(".md")) rmSync(existing.path, { force: true });
    atomicWrite(skillPath(name), formatLearnedSkill(meta, body));
    return { action: "updated", name, version: meta.version, previousVersion };
  }
  meta = { origin: "learned", description, learned_from: sessionId, created: timestamp, updated: timestamp,
    version: 1, uses: 0, successes: 0, failures: 0, last_used: "", ...(source ? { source } : {}) };
  atomicWrite(skillPath(name), formatLearnedSkill(meta, body));
  return { action: "created", name, version: 1, previousVersion: null };
}

// Reverts the change that produced `version`: restores the previous version,
// or (for a skill learned from scratch) moves it out of the skill list into
// history. Refuses when the skill changed since that notice.
export function undoSkillChange(name, version) {
  const current = readSkillFile(name);
  if (!current) throw new Error(`No skill named ${name}.`);
  const currentVersion = current.meta?.version ?? 1;
  if (Number.isInteger(version) && version !== currentVersion) throw new Error(`${name} changed since then (now version ${currentVersion}). Use its history instead.`);
  atomicWrite(historyPath(name, currentVersion), current.raw);
  const previousPath = historyPath(name, currentVersion - 1);
  if (currentVersion > 1 && existsSync(previousPath)) {
    const previous = parseLearnedSkill(readFileSync(previousPath, "utf8"));
    // Usage statistics are facts about the skill's use, not about its text.
    const text = previous.meta ? formatLearnedSkill({ ...previous.meta, ...statsOf(current.meta) }, previous.body) : previous.body;
    rmSync(current.path, { force: true });
    atomicWrite(skillPath(name), text);
    return { action: "restored", name, version: currentVersion - 1 };
  }
  rmSync(current.path, { force: true });
  return { action: "removed", name, version: currentVersion };
}

const statsOf = (meta) => (meta ? { uses: meta.uses, successes: meta.successes, failures: meta.failures, last_used: meta.last_used } : {});

// Restores an earlier version's text as a new version.
export function restoreSkillVersion(name, version) {
  if (!Number.isInteger(version) || version < 1) throw new Error("Invalid version.");
  const path = historyPath(name, version);
  if (!existsSync(path)) throw new Error(`Version ${version} of ${name} is not in history.`);
  const old = parseLearnedSkill(readFileSync(path, "utf8"));
  const current = readSkillFile(name);
  const nextVersion = Math.max(current?.meta?.version ?? 0, ...historyVersions(name)) + 1;
  if (current) atomicWrite(historyPath(name, current.meta?.version ?? 1), current.raw);
  const meta = { ...(old.meta ?? { origin: "personal", created: now(), learned_from: "" }), ...statsOf(current?.meta),
    description: old.meta?.description ?? current?.meta?.description ?? "", updated: now(), version: nextVersion };
  for (const key of ["uses", "successes", "failures"]) meta[key] ??= 0;
  meta.last_used ??= "";
  if (current && !current.path.endsWith(".md")) rmSync(current.path, { force: true });
  atomicWrite(skillPath(name), formatLearnedSkill(meta, old.body));
  return { action: "restored", name, version: nextVersion, from: version };
}

export function historyVersions(name) {
  try {
    return readdirSync(historyDir(name)).map((file) => /^(\d+)\.md$/.exec(file)?.[1]).filter(Boolean).map(Number).sort((a, b) => b - a);
  } catch { return []; }
}

// Every version, newest first, each with a diff against the one before it.
export function skillHistory(name) {
  const current = readSkillFile(name);
  const entries = [];
  if (current) entries.push({ version: current.meta?.version ?? 1, current: true, updated: current.meta?.updated ?? "", text: current.body });
  for (const version of historyVersions(name)) {
    if (entries.some((entry) => entry.version === version)) continue;
    const parsed = parseLearnedSkill(readFileSync(historyPath(name, version), "utf8"));
    entries.push({ version, current: false, updated: parsed.meta?.updated ?? "", text: parsed.body });
  }
  entries.sort((a, b) => b.version - a.version);
  return entries.map((entry, index) => ({ ...entry, diff: lineDiff(entries[index + 1]?.text ?? "", entry.text) }));
}

// Moves a skill out of the active list. Never deletes it.
export function archiveSkill(name) {
  const current = readSkillFile(name);
  if (!current) throw new Error(`No skill named ${name}.`);
  mkdirSync(ARCHIVE_DIR, { recursive: true, mode: 0o700 });
  let target = join(ARCHIVE_DIR, `${name}.md`);
  if (existsSync(target)) target = join(ARCHIVE_DIR, `${name}.${Date.now()}.md`);
  renameSync(current.path, target);
  return { action: "archived", name };
}

export function listArchivedSkills() {
  try {
    return readdirSync(ARCHIVE_DIR).filter((file) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/.test(file)).map((file) => {
      const parsed = parseLearnedSkill(readFileSync(join(ARCHIVE_DIR, file), "utf8"));
      return { name: file.slice(0, -3), description: parsed.meta?.description ?? "", meta: parsed.meta };
    });
  } catch { return []; }
}

export function restoreArchivedSkill(name) {
  const source = join(ARCHIVE_DIR, `${checkName(name)}.md`);
  if (!existsSync(source)) throw new Error(`${name} is not archived.`);
  if (activeFile(name)) throw new Error(`A skill named ${name} is active; rename or archive it first.`);
  renameSync(source, skillPath(name));
  return { action: "unarchived", name };
}

function readStats() {
  try { const data = JSON.parse(readFileSync(STATS_PATH, "utf8")); return data && typeof data === "object" && !Array.isArray(data) ? data : {}; }
  catch { return {}; }
}

// Counts one use of a skill. Learned and learning-updated skills keep their
// counts in their own front matter; built-in and hand-written skills in
// ~/.edith/learning/skill-stats.json, so their files are never rewritten.
export function recordSkillUse(name, success) {
  const timestamp = now();
  const current = SKILL_FILE_NAME.test(String(name)) ? readSkillFile(name) : null;
  if (current?.meta) {
    const meta = { ...current.meta, uses: current.meta.uses + 1, last_used: timestamp };
    if (success === true) meta.successes++;
    if (success === false) meta.failures++;
    atomicWrite(current.path, formatLearnedSkill(meta, current.body));
    return meta;
  }
  const stats = readStats();
  const entry = stats[name] && typeof stats[name] === "object" ? stats[name] : { uses: 0, successes: 0, failures: 0 };
  entry.uses = (entry.uses | 0) + 1;
  if (success === true) entry.successes = (entry.successes | 0) + 1;
  if (success === false) entry.failures = (entry.failures | 0) + 1;
  entry.last_used = timestamp;
  stats[name] = entry;
  const names = Object.keys(stats);
  if (names.length > 500) for (const old of names.slice(0, names.length - 500)) delete stats[old];
  atomicWrite(STATS_PATH, JSON.stringify(stats));
  return entry;
}

export function skillStats(name) {
  const current = SKILL_FILE_NAME.test(String(name)) ? readSkillFile(name) : null;
  if (current?.meta) return statsOf(current.meta);
  return readStats()[name] ?? null;
}

// When a skill last changed or was used, for the curator's unused check.
export function lastActivity(meta, path) {
  const dates = [meta?.last_used, meta?.updated, meta?.created].map((value) => Date.parse(value ?? "")).filter(Number.isFinite);
  if (dates.length) return Math.max(...dates);
  try { return statSync(path).mtimeMs; } catch { return Date.now(); }
}
