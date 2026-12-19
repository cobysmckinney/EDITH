import { readFileSync } from "node:fs";
import { firstProseParagraph } from "./plain-text.js";

// Each description starts with when to use the workflow: the model chooses
// one from the skill index by it (#792).
const workflows = [
  ["ticket-triage", "Use to triage, prioritize or route a queue of helpdesk or issue tickets: set category, priority and owner with evidence and verified writes.", "Triage the unassigned support queue using our priority rubric."],
  ["browser-research", "Use for research, comparisons, prices, policies or current facts: answer from fetched, cross-checked sources with dated links.", "Compare three options using official sources and save a short brief."],
  ["inbox-triage", "Use to go through email or chat threads: sort them into urgent, reply, action and waiting; extract deadlines; draft replies in the user's voice. Sends only when approved.", "Review unread messages and list urgent actions; draft replies only."],
  ["data-entry", "Use to enter, import or copy records from a CSV, sheet or app into forms or another app, with mapping, duplicate checks and read-back.", "Enter the rows from this CSV into the application; report exceptions."],
  ["weekly-review", "Use for a weekly review or to plan the week: review the past week's calendar, tasks and commitments, flag what slipped or stalled, and plan within real calendar capacity.", "Run my weekly review and plan next week; propose changes only."],
  ["troubleshooting", "Use when something is broken, failing, crashing or slow (an app, browser, system or code): find the root cause with a reproduction and ranked hypotheses, then make the smallest verified fix.", "Investigate this error, preserve evidence, and propose the smallest fix."],
];

// What the Skills page shows for each (#753): a title and one plain line a
// person can read. The description above is the model's and stays as it is.
const DISPLAY = {
  "ticket-triage": { title: "Ticket triage", summary: "Goes through a queue of support tickets and gives each a category, a priority and an owner, saying why." },
  "browser-research": { title: "Web research", summary: "Answers a question from sources it reads and checks, with dated links you can follow." },
  "inbox-triage": { title: "Inbox triage", summary: "Goes through your email or chats, lists what needs you and drafts replies. Nothing is sent without your OK." },
  "data-entry": { title: "Data entry", summary: "Copies rows from a spreadsheet or file into a form or another app, checking for duplicates and reading each one back." },
  "weekly-review": { title: "Weekly review", summary: "Looks back at your week's calendar and tasks, flags what slipped, and plans next week around the time you have." },
  "troubleshooting": { title: "Troubleshooting", summary: "Finds out why something is not working, tests the likely causes, and makes the smallest fix that works." },
};

const skills = workflows.map(([name, description, example]) => ({
  name, description, example, display: DISPLAY[name],
  // A Windows checkout or a release built from one (git archive with
  // core.autocrlf) has CRLF here; the skill budget counts characters.
  content: readFileSync(new URL(`./skills/${name}.md`, import.meta.url), "utf8").replace(/\r\n?/g, "\n"),
})).map((skill) => ({ ...skill, builtIn: true, filename: "<built-in>", path: "<built-in>" }));

export function readBuiltInSkills() {
  return skills.map((skill) => ({ ...skill }));
}

// Workflows are chosen by the model from the skill index (use_skill, #792).
// The host selects one itself only when the user names it ("use the
// data-entry skill", /skills run), and carries that choice across an
// unmistakable continuation. Keyword triggers are gone: they chose wrongly
// both ways (#785).
const CONTINUATION = /^(?:(?:please|now)\s+)*(?:continue\b|keep going\b|next\s+(?:batch|ticket|thread|message|row|record|item)s?\b|do the next\b|same (?:workflow|task|process)\b|proceed with (?:those|the next)\b)/i;

// A personal skill's file name is free text ("c++ tips"), never a pattern.
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whether the request names the skill: its name as written, or its words in
// order with spaces, dashes or underscores between them ("data entry").
export function mentionsSkill(request, name) {
  const words = String(name).toLowerCase().split(/[-_\s]+/).filter(Boolean);
  if (!words.length) return false;
  const phrase = words.map(escapeRegExp).join("[-_\\s]+");
  return new RegExp(`(^|[^a-z0-9])${phrase}([^a-z0-9]|$)`, "i").test(String(request ?? ""));
}

// Whether a request only continues the previous one ("continue", "next batch").
export function isContinuation(request) {
  return CONTINUATION.test(String(request ?? "").trim());
}

export function skillSummary(skill) {
  return (skill.description || firstProseParagraph(skill.content, 180) || "Personal workflow.").slice(0, 180);
}

// The skills a request names, in skill order.
export function namedSkills(skills, request) {
  return skills.filter((skill) => mentionsSkill(request, skill.name)).map((skill) => skill.name);
}

// A pstack procedure can only enter the request through the user's words.
// Use the saved source, so an unrelated skill with the same name still works.
export function allowsAutomaticUse(skill) {
  const source = skill.learned?.source;
  return typeof source !== "string" || !source.startsWith("https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/");
}

// The stable skill catalog for the cached context block: every skill as a
// summary that says when to use it, whatever the task selects, so selection
// never changes it.
export function skillIndex(skills) {
  return skills.filter(allowsAutomaticUse)
    .map((skill) => ({ ...skill, selected: false, content: skillSummary(skill) }));
}
