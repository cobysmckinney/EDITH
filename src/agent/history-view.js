// What a resumed conversation shows. The saved history holds everything the
// model needs (host results, client notes, bridge requests); the reader gets
// what they said, what Wingman answered, and one short line about the resume.
import { isRealUserMessage, SUMMARY_PREFIX, startsWithMarker } from "../context.js";
import { createResponseView } from "../ui-helpers.js";
import { postedLabel } from "./host-posts.js";

const SUMMARY_NOTE = "Earlier messages in this conversation were summarized to save space.";

// The part of a saved reply the user saw: in bridge mode, its prose without
// the host requests it ended with.
export function replyProse(content, bridge) {
  if (typeof content !== "string") return "";
  if (!bridge) return content.trim();
  let shown = "";
  const view = createResponseView({ message: () => ({}), append: (_entry, text) => { shown += text; } }, true);
  // The view judges a line once it ends, so the last one is ended too.
  view.write(`${content}\n`);
  view.finish(content, false);
  return shown.trim();
}

const isSummary = (message) => message.role === "user" && typeof message.content === "string" &&
  startsWithMarker(message.content.trimStart(), SUMMARY_PREFIX);

// The message a host post placed after `note` (src/agent/host-posts.js), or null.
const postedAfter = (note, next) => (postedLabel(note) && next?.role === "assistant" && !next.tool_calls ? next : null);

// The entries to show for a restored history, oldest first: { role, text }.
// HISTORY is the user's own message and Wingman a reply; TOOL HISTORY (results,
// client notes, the compaction summary) is diagnostic detail. A message the
// host placed appears under its label, without its note.
export function historyEntries(conversation, { bridge = false } = {}) {
  const entries = [];
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index];
    const content = typeof message.content === "string" ? message.content : "";
    const posted = postedAfter(message, conversation[index + 1]);
    if (posted) {
      entries.push({ role: postedLabel(message), text: posted.content || "" });
      index++;
    } else if (isSummary(message)) {
      entries.push({ role: "SYSTEM", text: SUMMARY_NOTE }, { role: "TOOL HISTORY", text: content });
    } else if (isRealUserMessage(message)) {
      if (content.trim()) entries.push({ role: "HISTORY", text: content });
    } else if (message.role === "assistant") {
      const text = replyProse(content, bridge);
      if (text) entries.push({ role: "EDITH", text });
    } else if (content.trim()) {
      entries.push({ role: "TOOL HISTORY", text: content });
    }
  }
  return entries;
}

// The one notice a resume leaves in the conversation. Lines after the first
// appear only when they tell the user something they need to know.
export function resumeSummary({ savedModel, currentModel, savedWorkspace, foreignWorkspace, toolMode, previousToolMode }) {
  const lines = ["Conversation resumed. Nothing from it was run again."];
  if (savedModel && savedModel !== currentModel) lines.push(`It was saved with ${savedModel}; this chat keeps using ${currentModel}.`);
  if (foreignWorkspace) lines.push(`It was saved in ${savedWorkspace || "an unknown folder"}, so its file paths and results may not apply here.`);
  if (toolMode !== previousToolMode) lines.push(`Tool mode for this conversation: ${toolMode}.`);
  return lines.join("\n");
}
