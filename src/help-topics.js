// The manual as topics, for the desktop's Help page and the terminal's /docs.
// The manual is the program's own docs/ folder: each docs/<id>.md file is one
// topic, titled by its "# " heading, and its "## " headings are the topic's
// headings. The topics follow the order of the documentation index in
// README.md. The commands topic comes from the command catalog (docs/commands.md
// is generated from the same catalog). Only the program's own docs folder is
// read: a topic is asked for by an id from this list, never a path.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DOCS_DIR } from "./constants.js";
import { COMMANDS } from "./agent/command-catalog.js";

export const TOPIC_ID = /^[a-z0-9-]{1,64}$/;
export const MAX_HELP_QUERY_CHARS = 100;
const DOC_FILE = /^([a-z0-9-]{1,64})\.md$/;
// docs/commands.md repeats the catalog, which the commands topic shows.
const GENERATED_TOPICS = new Set(["commands"]);

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "topic";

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

const COMMENT = /<!--[\s\S]*?-->[ \t]*\n?/g;
// A link to another page of the manual reads as its text: Help shows topics,
// not files, and only web links open.
const LOCAL_LINK = /\[([^\]\n]+)\]\((?![a-z][a-z0-9+.-]*:)[^()\s]*\)/gi;

// One docs file as a topic: { id, title, markdown, raw }. markdown is what
// Help shows: the title line removed and every heading one level down, so the
// file's "## " sections are the topic's "### " headings. raw is the file as
// the terminal shows it, without comments.
export function parseDoc(id, text) {
  const raw = String(text).replace(/\r\n?/g, "\n").replace(COMMENT, "").trim();
  const lines = raw.split("\n");
  const titleAt = lines.findIndex((line) => /^# \S/.test(line));
  const title = titleAt >= 0 ? lines[titleAt].slice(2).trim() : id;
  let code = false;
  const body = lines.filter((_, index) => index !== titleAt).map((line) => {
    if (line.trimStart().startsWith("```")) code = !code;
    else if (!code && /^#{2,5} /.test(line)) return `#${line}`;
    return code ? line : line.replace(LOCAL_LINK, "$1");
  });
  return { id, title, markdown: body.join("\n").trim(), raw };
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

// The topic ids in the order of README.md's "## Documentation" index (links
// to docs/<id>.md), then any other docs file alphabetically.
function orderedIds(dir, ids) {
  let index = "";
  try { index = readFileSync(join(dir, "..", "README.md"), "utf8"); } catch { /* no index: alphabetical */ }
  index = index.slice(Math.max(0, index.search(/^## Documentation\s*$/m)));
  const listed = [...index.matchAll(/\]\(docs\/([a-z0-9-]{1,64})\.md[)#]/g)].map((match) => match[1]);
  const known = new Set(ids);
  const order = [...new Set(listed)].filter((id) => known.has(id));
  return [...order, ...ids.filter((id) => !order.includes(id)).sort()];
}

function stampOf(path) {
  try { return statSync(path).mtimeMs; } catch { return "missing"; }
}

let cache = null;
function manualTopics(dir) {
  let names = [];
  try { names = readdirSync(dir).filter((name) => DOC_FILE.test(name)); } catch { /* no manual: commands only */ }
  const stamp = [stampOf(join(dir, "..", "README.md")), ...names.map((name) => `${name}:${stampOf(join(dir, name))}`)].join("|");
  if (cache?.dir === dir && cache.stamp === stamp) return cache.topics;
  const ids = names.map((name) => DOC_FILE.exec(name)[1]).filter((id) => !GENERATED_TOPICS.has(id));
  const topics = [];
  for (const id of orderedIds(dir, ids)) {
    try { topics.push(parseDoc(id, readFileSync(join(dir, `${id}.md`), "utf8"))); } catch { /* unreadable: left out */ }
  }
  cache = { dir, stamp, topics };
  return topics;
}

// Every topic: the commands first, then the manual's files in index order.
export function allTopics({ dir = DOCS_DIR, desktop = true } = {}) {
  return [commandsTopic({ desktop }), ...manualTopics(dir)];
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
// start of one; failing those, the topic with a heading that starts with it
// (/docs keyboard finds the desktop topic's "Keyboard shortcuts"). null when
// none does.
export function findTopic(name, options = {}) {
  const wanted = String(name ?? "").trim().toLowerCase();
  if (!wanted) return null;
  const topics = allTopics(options);
  const wantedSlug = slug(wanted);
  return topics.find((topic) => topic.id === wantedSlug || topic.title.toLowerCase() === wanted)
    ?? topics.find((topic) => topic.id.startsWith(wantedSlug) || topic.title.toLowerCase().startsWith(wanted))
    ?? topics.find((topic) => subsections(topic.markdown).some((part) => part.heading.toLowerCase().startsWith(wanted))) ?? null;
}
