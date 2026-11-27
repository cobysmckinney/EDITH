// The manual as topics, for the desktop's Help page and the terminal's /docs.
// The program's own README (a man page) is split on its section headings
// (all-capital lines at the left margin); each section is one topic, and the
// terms inside it (a short line followed by indented text) are its headings.
// The commands topic comes from the command catalog. Only the program's own
// README is read: a topic is asked for by an id from this list, never a path.
import { readFileSync, statSync } from "node:fs";
import { README_PATH } from "./constants.js";
import { COMMANDS } from "./agent/command-catalog.js";

export const TOPIC_ID = /^[a-z0-9-]{1,64}$/;
export const MAX_HELP_QUERY_CHARS = 100;
const SECTION_HEADING = /^[A-Z][A-Z0-9 ,/&()'.:+-]*[A-Z0-9)]$/;
// The man page's sections that say nothing a user looks up.
const SKIPPED_SECTIONS = new Set(["NAME", "SEE ALSO"]);
const TITLE_WORDS = { "agents.md": "AGENTS.md", "(graph)": "(Graph)", microsoft: "Microsoft", edith: "EDITH" };

const indentOf = (line) => line.length - line.trimStart().length;
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "topic";

// "DESKTOP EXPERIENCE" -> "Desktop experience".
export function topicTitle(heading) {
  const words = heading.toLowerCase().split(" ").map((word) => TITLE_WORDS[word] ?? word);
  const title = words.join(" ");
  return title.charAt(0).toUpperCase() + title.slice(1);
}

// Text wrapped by hand at about 80 columns reads as one paragraph: a line
// joins the one before it when that one ran long and this one is not a list
// item. Short lines (a table of keys, an address) keep their own line.
const WRAPPED_LINE = 55;
const LIST_ITEM = /^(?:[-*+]|\d{1,3}\.)\s/;
// Text laid out in columns ("Ctrl+N     New chat").
const COLUMNS = /\S {3,}\S/;
export function joinWrapped(lines) {
  const out = [];
  let joinable = false, code = false;
  for (const line of lines) {
    if (line.trimStart().startsWith("```")) { code = !code; out.push(line); joinable = false; continue; }
    if (code) { out.push(line); continue; }
    const text = line.trim();
    if (joinable && text && !LIST_ITEM.test(text) && !COLUMNS.test(text) && out.at(-1).length >= WRAPPED_LINE) out[out.length - 1] += ` ${text}`;
    else out.push(text);
    joinable = Boolean(text) && !text.startsWith("#") && !COLUMNS.test(text);
  }
  return out;
}

// One section's man-page text as Markdown: terms become "### term" headings,
// text under them paragraphs, and deeper-indented lines code blocks.
export function sectionMarkdown(lines) {
  const out = [];
  const blocks = [];
  let block = [];
  for (const line of lines) {
    if (line.trim()) block.push(line);
    else if (block.length) { blocks.push(block); block = []; }
  }
  if (block.length) blocks.push(block);
  const base = Math.min(...lines.filter((line) => line.trim()).map(indentOf));
  for (const lines of blocks) {
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const indent = indentOf(line) - base;
      const next = lines[index + 1];
      if (index === 0 && indent === 0 && next && indentOf(next) - base >= 4 && line.trim().length <= 100) {
        out.push(`### ${line.trim()}`);
        continue;
      }
      if (indent >= 6) {
        const code = [];
        while (index < lines.length && indentOf(lines[index]) - base >= 6) code.push(lines[index++]);
        index--;
        const strip = Math.min(...code.map(indentOf));
        out.push("```", ...code.map((item) => item.slice(strip)), "```");
        continue;
      }
      out.push(line.trim());
    }
    out.push("");
  }
  return joinWrapped(out).join("\n").trim();
}

// [{ id, title, markdown, raw }] from the man page's text.
export function parseManual(text) {
  const sections = [];
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (SECTION_HEADING.test(line) && line === line.trimStart()) {
      current = { heading: line.trim(), lines: [] };
      sections.push(current);
    } else if (current && !/^EDITH \S+ {2,}.*EDITH\(1\)$/.test(line)) current.lines.push(line);
  }
  const used = new Set();
  return sections.filter((section) => !SKIPPED_SECTIONS.has(section.heading) && section.lines.some((line) => line.trim())).map((section) => {
    let id = slug(section.heading);
    for (let n = 2; used.has(id); n++) id = `${slug(section.heading).slice(0, 60)}-${n}`;
    used.add(id);
    return { id, title: topicTitle(section.heading), markdown: sectionMarkdown(section.lines),
      raw: `${section.heading}\n${section.lines.join("\n").replace(/\s+$/, "")}` };
  });
}

// The commands topic: each command (the terminal-only ones only when asked)
// with its /help text.
export function commandsTopic({ desktop = true } = {}) {
  const entries = COMMANDS.filter((entry) => !desktop || entry.desktop !== false);
  const markdown = entries.map((entry) => {
    const heading = entry.helpUsage ?? (entry.usage ? `${entry.name} ${entry.usage}` : entry.name);
    return `### ${heading}\n${joinWrapped(entry.help.split("\n")).join("\n")}`;
  }).join("\n\n");
  return { id: "commands", title: "Commands", markdown, raw: markdown };
}

// A topic's headings, each with the text under it, for searching.
function subsections(markdown) {
  const parts = [];
  for (const line of markdown.split("\n")) {
    const heading = /^### (.+)$/.exec(line);
    if (heading) parts.push({ heading: heading[1], text: "" });
    else if (parts.length) parts.at(-1).text += `${line}\n`;
  }
  return parts;
}

let cache = null;
function manualTopics(path) {
  let stamp = "missing";
  try { stamp = `${statSync(path).mtimeMs}`; } catch { /* no manual */ }
  if (cache?.path === path && cache.stamp === stamp) return cache.topics;
  let topics = [];
  try { topics = parseManual(readFileSync(path, "utf8")); } catch { /* no manual: commands only */ }
  cache = { path, stamp, topics };
  return topics;
}

// Every topic: the commands first, then the manual's sections in order.
export function allTopics({ path = README_PATH, desktop = true } = {}) {
  return [commandsTopic({ desktop }), ...manualTopics(path).filter((topic) => topic.id !== "commands")];
}

// The topic list: [{ id, title, headings }]. With a query, only the topics
// whose title, headings or text mention it, each with the headings that do
// (or whose text does).
export function helpTopics(query = "", options = {}) {
  const needle = String(query ?? "").trim().toLowerCase().slice(0, MAX_HELP_QUERY_CHARS);
  const list = [];
  for (const topic of allTopics(options)) {
    const parts = subsections(topic.markdown);
    if (!needle) { list.push({ id: topic.id, title: topic.title, headings: parts.map((part) => part.heading) }); continue; }
    const headings = parts.filter((part) => part.heading.toLowerCase().includes(needle) || part.text.toLowerCase().includes(needle)).map((part) => part.heading);
    if (headings.length || topic.title.toLowerCase().includes(needle) || topic.markdown.toLowerCase().includes(needle)) {
      list.push({ id: topic.id, title: topic.title, headings });
    }
  }
  return list;
}

// One topic by its id: { id, title, markdown }. Refuses any id not in the list.
export function helpTopic(id, options = {}) {
  if (typeof id !== "string" || !TOPIC_ID.test(id)) throw new Error("Unknown help topic.");
  const topic = allTopics(options).find((item) => item.id === id);
  if (!topic) throw new Error("Unknown help topic.");
  return { id: topic.id, title: topic.title, markdown: topic.markdown };
}

// The topic a typed name means (/docs schedule): an id, a title, or the
// start of one. null when none does.
export function findTopic(name, options = {}) {
  const wanted = String(name ?? "").trim().toLowerCase();
  if (!wanted) return null;
  const topics = allTopics(options);
  const wantedSlug = slug(wanted);
  return topics.find((topic) => topic.id === wantedSlug || topic.title.toLowerCase() === wanted)
    ?? topics.find((topic) => topic.id.startsWith(wantedSlug) || topic.title.toLowerCase().startsWith(wanted)) ?? null;
}
