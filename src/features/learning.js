// Feature module: Wingman's learning loop (src/learning/). Adds the read-only
// session_search tool, a per-chat learner that reflects on finished tasks in
// the background, and an occasional memory note in the turn context.
import { createLearner } from "../learning/learner.js";
import { searchSessions, readSessionExcerpt } from "../learning/session-index.js";
import { listMemories, rankMemories, scopeLabel } from "../memory.js";
import { tokenize, rankDocuments } from "../search-terms.js";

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
  const section = /^## When to use\s*\n([\s\S]*?)(?=\n## |$)/m.exec(String(content ?? ""));
  return (section ? section[1] : String(content ?? "").slice(0, 600)).slice(0, 1_500);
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
  const text = String(userText).toLowerCase();
  const candidates = skills.filter((skill) => !skill.builtIn && skill.name && !text.includes(skill.name.toLowerCase()));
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

const definitions = [{
  type: "function",
  function: {
    name: "session_search",
    description: "Search the user's saved and recovered Wingman conversations by keywords, to recall how something was done before, " +
      "what was decided, or earlier results. Returns matching sessions (id, title, date) with short snippets. Read-only.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, e.g. 'exchange mailbox permissions' or 'printer spooler fix'." },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "How many sessions to return (default 5)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
}, {
  type: "function",
  function: {
    name: "session_read",
    description: "Read a session_search result's messages (redacted, tool results shortened). Read-only.",
    parameters: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        query: { type: "string", description: "Start near the first match." },
        offset: { type: "integer", minimum: 0, description: "Message index; next_offset pages on." },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
}];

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
