import { readFileSync } from "node:fs";
import { firstProseParagraph } from "./plain-text.js";

const workflows = [
  ["ticket-triage", "Set category, priority and owner for helpdesk or issue tickets with evidence and verified writes. Use to triage, prioritize or route a queue.", "Triage the unassigned support queue using our priority rubric."],
  ["browser-research", "Answer questions from fetched, cross-checked sources with dated links. Use for research, comparisons, pricing, policies or current facts.", "Compare three options using official sources and save a short brief."],
  ["inbox-triage", "Sort email or chat threads into urgent, reply, action and waiting; extract deadlines; draft replies in the user's voice. Sends only when approved.", "Review unread messages and list urgent actions; draft replies only."],
  ["data-entry", "Copy records from a CSV, sheet or app into forms or another app with mapping, duplicate checks and read-back. Use for entering or importing rows.", "Enter the rows from this CSV into the application; report exceptions."],
  ["weekly-review", "Review the past week's calendar, tasks and commitments, flag what slipped or stalled, and plan next week within real calendar capacity.", "Run my weekly review and plan next week; propose changes only."],
  ["troubleshooting", "Find the root cause of an app, browser, system or code problem with a reproduction and ranked hypotheses, then make the smallest verified fix.", "Investigate this error, preserve evidence, and propose the smallest fix."],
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

const triggers = {
  "ticket-triage": /\b(?:triage|prioriti[sz]e|classify|route|sort)\b[\s\S]{0,100}\b(?:tickets?|cases?|helpdesk|support queue)\b|\b(?:tickets?|cases?|helpdesk|support queue)\b[\s\S]{0,100}\b(?:triage|prioriti[sz]e|classify|route|sort)\b/i,
  "browser-research": /\b(?:research|look up|(?:find|provide|cite)[\s\S]{0,40}(?:sources?|references?|documentation)|compare[\s\S]{0,70}(?:options|products|vendors|services)|evidence-backed brief)\b/i,
  "inbox-triage": /\b(?:inbox|mailbox|e-?mail|unread (?:messages|threads)|draft repl(?:y|ies)|message threads?)\b/i,
  "data-entry": /\b(?:enter|import|transfer|copy|upload|fill)\b[\s\S]{0,100}\b(?:rows?|records?|csv|spreadsheet|forms?|fields?)\b|\bdata entry\b/i,
  "weekly-review": /\bweekly (?:review|reset|planning)\b|\bplan (?:out )?(?:my|next|the) week\b|\breview (?:my|last|this|the past) week\b/i,
  // A symptom counts, not the word alone: "my laptop is slow", not "a slow-paced trip".
  "troubleshooting": /\b(?:troubleshoot|diagnos\w*|debug|fix|repair|crash(?:es|ed|ing)?|freez(?:es|ing)|frozen)\b|\bnot working\b|\b(?:is|are|was|runs?|running|gets?|getting|got|seems?|feels?|so|too|very|really)(?: [\w'’]+){0,3} slow(?:er)?\b(?!-)|\bslow(?:s|ed|ing)? (?:down|to (?:start|load|open|boot|respond))\b|\b(?:won['’]?t|will not) (?:start|open|load|boot|connect|work|launch|print|sync|install|turn on|run|respond|update|save|charge)\b/i,
};
const SOURCE_REQUEST = /\b(?:sources?|citations?|documentation|references?)\b/i;
const CONTINUATION = /^(?:(?:please|now)\s+)*(?:continue\b|keep going\b|next\s+(?:batch|ticket|thread|message|row|record|item)s?\b|do the next\b|same (?:workflow|task|process)\b|proceed with (?:those|the next)\b)/i;

// A personal skill's file name is free text ("c++ tips"), never a pattern.
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mentionsSkill(request, name) {
  if (new RegExp(`(^|[^a-z0-9])${escapeRegExp(name)}([^a-z0-9]|$)`, "i").test(request)) return true;
  const words = name.toLowerCase().split(/[-_\s]+/).filter(Boolean);
  return words.length > 1 && words.every((word) =>
    new RegExp(`(^|[^a-z0-9])${escapeRegExp(word)}([^a-z0-9]|$)`, "i").test(request));
}

export function skillSummary(skill) {
  return (skill.description || firstProseParagraph(skill.content, 180) || "Personal workflow.").slice(0, 180);
}

// Keep every workflow discoverable, but include full instructions only when
// the task selects it. This also prevents personal skills from crowding out a
// relevant workflow merely because their filenames sort first.
export function skillsForTask(skills, request, { activeNames = [] } = {}) {
  request = String(request || "");
  const problemTask = triggers.troubleshooting.test(request);
  const selectedNames = new Set(activeNames);
  return skills.map((skill) => {
    const named = mentionsSkill(request, skill.name);
    const triggered = skill.builtIn && triggers[skill.name]?.test(request) &&
      !(problemTask && ["browser-research", "inbox-triage"].includes(skill.name) &&
        !(skill.name === "browser-research" && SOURCE_REQUEST.test(request)));
    if (selectedNames.has(skill.name) || named || triggered) return { ...skill, selected: true };
    return { ...skill, selected: false,
      content: `${skillSummary(skill)}\nLoad with use_skill({"name":"${skill.name}"}) when the task matches.` };
  });
}

// Carry an active workflow only across an unmistakable continuation. A new
// task with its own workflow cues replaces the earlier selection immediately.
// activeNames are workflows the model loaded with use_skill for this task.
export function skillsForConversation(skills, userRequests, { activeNames = [] } = {}) {
  const current = userRequests.at(-1) || "";
  const selected = skillsForTask(skills, current, { activeNames });
  if (selected.some(skill => skill.selected) || !CONTINUATION.test(current)) return selected;
  for (let index = userRequests.length - 2; index >= 0; index--) {
    const previous = userRequests[index];
    const prior = skillsForTask(skills, previous);
    const names = prior.filter(skill => skill.selected).map(skill => skill.name);
    if (names.length) return skillsForTask(skills, current, { activeNames: [...names, ...activeNames] });
    if (!CONTINUATION.test(previous)) break;
  }
  return selected;
}

// The stable skill catalog for the cached context block: every skill as a
// summary, whether or not it is selected, so selection never changes it.
export function skillIndex(skills) {
  return skills.map((skill) => ({ ...skill, selected: false,
    content: `${skillSummary(skill)}\nLoad with use_skill({"name":"${skill.name}"}) when the task matches.` }));
}
