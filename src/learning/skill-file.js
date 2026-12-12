// The on-disk format of a learned skill: a small front matter block with
// provenance, version and usage statistics, then the Markdown procedure.
// Pure functions; extensions.js uses parseLearnedSkill so the statistics
// never reach the model, only the procedure does.
//
//   ---
//   origin: learned
//   description: One line shown in the skill index.
//   learned_from: <conversation id>
//   created: 2026-01-01T00:00:00.000Z
//   updated: 2026-01-01T00:00:00.000Z
//   version: 1
//   previous: 0
//   uses: 0
//   successes: 0
//   failures: 0
//   last_used:
//   source: C:\SOPs\onboarding.docx     (only on skills learned with /learn)
//   title: Onboarding checklist           (optional, for people: the Skills page)
//   summary: One plain line for people.   (optional, for people: the Skills page)
//   ---
//   # Title
//   ...
//
// previous is the version this one replaced (0: none, the skill was new).
// Version numbers are never reused, so after an undo the version below is not
// always the one before; files written before the field existed leave it empty.
import { oneLine, firstProseParagraph } from "../plain-text.js";
import { LEADING_SKILL_METADATA } from "../skill-metadata.js";

const ORIGINS = ["learned", "personal"];

// The limits that define a valid skill, in characters. One definition for the
// learner (reflection replies, the safety check, curator merges) and for
// corrections made in the app or with update_skill.
export const SKILL_FIELD_LIMITS = Object.freeze({ name: 64, description: 240, when_to_use: 1_500, steps: 8_000, pitfalls: 3_000, verification: 1_500 });
export const REQUIRED_SKILL_FIELDS = Object.freeze(["name", "description", "steps"]);
// The whole Markdown body.
export const MAX_SKILL_CHARS = 12_000;
const FIELDS = ["origin", "description", "learned_from", "created", "updated", "version", "previous", "uses", "successes", "failures", "last_used", "source", "title", "summary"];
// Written only when set, so skills learned from Wingman's own work keep their format.
// title and summary are the user's (#753): Wingman never writes them, but
// keeps them when it rewrites the file. 6.4 reads such a file and ignores them.
const OPTIONAL_FIELDS = ["source", "title", "summary"];
export const MAX_SOURCE_CHARS = 240;
// A skill's title and summary for people (the Skills page), in characters.
export const SKILL_DISPLAY_LIMITS = Object.freeze({ title: 80, summary: 240 });
const COUNTERS = ["version", "uses", "successes", "failures"];
const BLOCK = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

// Returns { meta, body } when the file carries learning front matter (an
// origin field), otherwise { meta: null, body: text } unchanged.
export function parseLearnedSkill(text) {
  const source = String(text ?? "");
  const match = BLOCK.exec(source);
  if (!match) return { meta: null, body: source };
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([a-z_]+):\s?(.*)$/.exec(line);
    if (field && FIELDS.includes(field[1])) fields[field[1]] = field[2].trim();
  }
  if (!ORIGINS.includes(fields.origin)) return { meta: null, body: source };
  const meta = { origin: fields.origin, description: oneLine(fields.description, SKILL_FIELD_LIMITS.description),
    learned_from: oneLine(fields.learned_from, 160), created: oneLine(fields.created, 40), updated: oneLine(fields.updated, 40),
    last_used: oneLine(fields.last_used, 40) };
  for (const key of COUNTERS) {
    const number = Number(fields[key]);
    meta[key] = Number.isSafeInteger(number) && number >= 0 ? number : key === "version" ? 1 : 0;
  }
  if (meta.version < 1) meta.version = 1;
  const previous = fields.previous ? Number(fields.previous) : NaN;
  meta.previous = Number.isSafeInteger(previous) && previous >= 0 ? previous : null;
  // The document, page or description a /learn skill was written from.
  if (fields.source) meta.source = oneLine(fields.source, MAX_SOURCE_CHARS);
  for (const key of ["title", "summary"]) if (fields[key]) meta[key] = oneLine(fields[key], SKILL_DISPLAY_LIMITS[key]);
  return { meta, body: source.slice(match[0].length) };
}

// The optional title and summary a skill file gives for people (#753), from
// the front matter block at its start: a learned skill's, or a block of a
// hand-written skill's own with title: and summary: lines. { title,
// summary }, '' for what it does not give. Only the Skills page shows them;
// what the model reads is unchanged.
export function skillDisplayFields(text) {
  const match = BLOCK.exec(String(text ?? ""));
  const shown = { title: "", summary: "" };
  if (!match) return shown;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(title|summary):\s?(.*)$/.exec(line);
    if (field) shown[field[1]] = oneLine(field[2], SKILL_DISPLAY_LIMITS[field[1]]);
  }
  return shown;
}

const ONE_LINE_LIMITS = { description: SKILL_FIELD_LIMITS.description, source: MAX_SOURCE_CHARS, ...SKILL_DISPLAY_LIMITS };

export function formatLearnedSkill(meta, body) {
  const lines = FIELDS.filter((key) => !OPTIONAL_FIELDS.includes(key) || meta[key])
    .map((key) => `${key}: ${ONE_LINE_LIMITS[key] ? oneLine(meta[key], ONE_LINE_LIMITS[key]) : String(meta[key] ?? "")}`);
  return `---\n${lines.join("\n")}\n---\n${String(body ?? "").replace(/^\s+/, "")}${String(body ?? "").endsWith("\n") ? "" : "\n"}`;
}

const titleCase = (name) => name.split(/[-_]+/).filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");

// The Markdown body of a proposed skill, in the shape of the built-in
// workflows: title, summary paragraph, When to use, Procedure, Pitfalls,
// Verification.
export function renderSkillBody(skill) {
  const sections = [`# ${titleCase(skill.name)}`, "", skill.description.trim()];
  if (skill.when_to_use?.trim()) sections.push("", "## When to use", "", skill.when_to_use.trim());
  sections.push("", "## Procedure", "", skill.steps.trim());
  if (skill.pitfalls?.trim()) sections.push("", "## Pitfalls", "", skill.pitfalls.trim());
  if (skill.verification?.trim()) sections.push("", "## Verification", "", skill.verification.trim());
  return `${sections.join("\n")}\n`;
}

// A lineDiff reduced to its changed lines and `context` unchanged lines around
// each; "…" stands for the unchanged lines left out between them.
export function changedLines(diff, context = 2) {
  const lines = String(diff ?? "").split("\n");
  const keep = new Set();
  lines.forEach((line, index) => {
    if (!/^[-+] /.test(line)) return;
    for (let near = Math.max(0, index - context); near <= Math.min(lines.length - 1, index + context); near++) keep.add(near);
  });
  const out = [];
  let last = -1;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (index !== last + 1) out.push("…");
    out.push(lines[index]);
    last = index;
  }
  if (out.length && last !== lines.length - 1) out.push("…");
  return out.join("\n");
}

// The one-line description of a skill written as Markdown: its first
// paragraph that is not a heading, which is where renderSkillBody puts it.
export function bodyDescription(body) {
  const text = String(body ?? "").replace(LEADING_SKILL_METADATA, "");
  return firstProseParagraph(text, SKILL_FIELD_LIMITS.description);
}

// A plain line diff ("  " same, "- " removed, "+ " added) by longest common
// subsequence. Bounded: very long inputs are compared on their first lines.
export function lineDiff(before, after, maxLines = 600) {
  const a = String(before ?? "").split(/\r?\n/).slice(0, maxLines);
  const b = String(after ?? "").split(/\r?\n/).slice(0, maxLines);
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push(`  ${a[i]}`); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);
  return out.join("\n");
}
