// Feature module: Orion's learning loop (src/learning/). Adds the read-only
// session_search tool, a per-chat learner that reflects on finished tasks in
// the background, and an occasional memory note in the turn context.
import { allowsAutomaticUse, mentionsSkill } from "../built-in-skills.js";
import { createLearner } from "../learning/learner.js";
import { searchSessions, readSessionExcerpt } from "../learning/session-index.js";
import { listMemories, rankMemories, scopeLabel } from "../memory.js";
import { tokenize, rankDocuments } from "../search-terms.js";
import { toolDefinition, param } from "./tool-definition.js";

// Auto-recall: the few memories most relevant to the current message, with
// their text, in the per-turn notes (never the cached request prefix).
const RECALL_COUNT = 3;
const RECALL_CHARS = 1_500;
const RECALL_ITEM_CHARS = 600;

export function recalledMemoriesNote(userText) {
  const terms = new Set(tokenize(userText));
  if (!terms.size) return "";
  let memories;
  try { memories = listMemories().filter((memory) => memory.status === "active"); } catch { return ""; }
  // One matching word is enough for a one-word message; otherwise two.
  const needed = Math.min(2, terms.size);
  const lines = [];
  let used = 0;
  for (const { memory } of rankMemories(userText, memories).filter((entry) => entry.matched >= needed).slice(0, RECALL_COUNT)) {
    const scope = scopeLabel(memory);
    const body = memory.content.replace(/\s+/g, " ").trim();
    const text = body.length > RECALL_ITEM_CHARS ? `${body.slice(0, RECALL_ITEM_CHARS)}… (memory_search name for the rest)` : body;
    const line = `- ${memory.name}${scope ? ` [${scope}]` : ""}: ${text}`;
    if (used + line.length > RECALL_CHARS) break;
    used += line.length + 1;
    lines.push(line);
  }
  return lines.length ? `Saved memories that may bear on this message (current instructions win):\n${lines.join("\n")}` : "";
}

// Skill hints: personal skills are sent in full only when the message names
// them, so point out the ones whose description or "When to use" section
// matches the message, with a learned skill's track record.
const HINT_COUNT = 3;

function whenToUse(content) {
  const text = String(content ?? "");
  const heading = /^## When to use[ \t]*(?:\r?\n|$)/im.exec(text);
  if (!heading) return text.slice(0, 600);
  const start = heading.index + heading[0].length;
  // /learn ends this section with exclusions. These are not search terms
  // for suggesting the skill.
  const body = text.slice(start, start + 1_500);
  return body.split(/^(?:##[ \t]|[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(?:don['’]t|do not) use for\b)/im, 1)[0];
}

function reliability(learned) {
  if (!learned) return "";
  const uses = Number(learned.uses) || 0;
  if (!uses) return " (learned, not used yet)";
  return ` (learned; ${uses} use${uses === 1 ? "" : "s"}: ${Number(learned.successes) || 0} succeeded, ${Number(learned.failures) || 0} failed)`;
}

export function skillHintsNote(userText, skills = []) {
  const terms = new Set(tokenize(userText));
  if (!terms.size) return "";
  const candidates = skills.filter((skill) => !skill.builtIn && skill.name && allowsAutomaticUse(skill) && !mentionsSkill(userText, skill.name));
  const documents = candidates.map((skill) => ({ item: skill,
    head: new Set(tokenize(`${skill.name.replace(/[-_]/g, " ")} ${skill.description ?? ""}`)), body: tokenize(whenToUse(skill.content)) }));
  const needed = Math.min(2, terms.size);
  const likely = rankDocuments(userText, documents).filter((entry) => entry.matched >= needed).slice(0, HINT_COUNT);
  if (!likely.length) return "";
  return "Likely relevant personal skills (load one with use_skill if it fits the task): " +
    likely.map(({ item }) => `${item.name}${reliability(item.learned)}`).join(", ");
}

function turnNotes(state, turn = {}) {
  const notes = { ...(state?.turnNotes?.() ?? {}) };
  const recalled = recalledMemoriesNote(turn.userText);
  if (recalled) notes["Recalled memories"] = recalled;
  const hints = skillHintsNote(turn.userText, turn.skills);
  if (hints) notes["Skill hints"] = hints;
  return notes;
}

const definitions = [toolDefinition("session_search",
  "Search this bot's saved conversations and scheduled work by keywords to recall how something was done before, " +
    "what was decided, or earlier results. Returns matching sessions (id, title, date) with short snippets. Read-only.",
  {
    query: param.string("Keywords, e.g. 'exchange mailbox permissions' or 'printer spooler fix'."),
    limit: param.integer("How many sessions to return (default 5).", { minimum: 1, maximum: 10 }),
  }, ["query"]), toolDefinition("session_read",
  "Read a session_search result's messages (redacted, tool results shortened). Read-only.",
  {
    session_id: { type: "string" },
    query: param.string("Start near the first match."),
    offset: param.integer("Message index; next_offset pages on.", { minimum: 0 }),
  }, ["session_id"])];

function sessionRead(args = {}) {
  try { return readSessionExcerpt(args.session_id, { query: args.query, offset: args.offset }); }
  catch (error) { return { error: error.message }; }
}

function sessionSearch(args = {}) {
  try { return searchSessions(args.query, args.limit ?? 5); }
  catch (error) { return { error: error.message }; }
}

export default {
  name: "learning",
  present: {
    session_search: { label: "Searching past conversations" }, session_read: { label: "Reading past conversation" },
  },
  definitions,
  readOnly: ["session_search", "session_read"],
  handlers: { session_search: sessionSearch, session_read: sessionRead },
  guidance: "Use session_search (then session_read) to recall how a task was done in an earlier conversation before working it out again.",
  createState: () => createLearner(),
  disposeState: (state) => state?.close?.(),
  // The review in flight (and a curator pass after it), for unattended runs.
  settle: (state) => state?.idle?.(),
  onRequestFinished: (event, { state }) => state?.onRequestFinished?.(event),
  turnNotes,
  actions: {
    // The curator on demand (/skills curate): a function that runs one pass
    // (event) => Promise<{ text }>, or null when this chat has no learner.
    skillCurator: (state) => (typeof state?.curateNow === "function" ? (event) => state.curateNow(event) : null),
  },
};
