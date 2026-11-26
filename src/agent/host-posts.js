// Messages the host places in a conversation: something the user should read
// in this chat that no turn of it produced, such as the report of a bot's
// unattended run in the chat with that bot.
//
// A post is two history messages, so roles keep alternating for gateways
// whose chat templates require it: a client note that says what follows, then
// the text as the assistant's message. It is part of the conversation from
// then on: saved, resumed and sent to the model like any other message.
import { CLIENT_NOTE_PREFIX } from "../context.js";
import { readTunables } from "../config.js";

const POST_MARK = "MESSAGE PLACED BY EDITH, SHOWN AS: ";
const LABEL_PATTERN = /^[A-Z][A-Z ]{0,30}[A-Z]$/;

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// The note that precedes a posted message in history.
export function postNote(label, note) {
  return `${CLIENT_NOTE_PREFIX}\n${POST_MARK}${label}\n${oneLine(note)}`;
}

// The label a posted message is shown under, when `message` is the note that
// precedes one; otherwise null.
export function postedLabel(message) {
  if (message?.role !== "user" || typeof message.content !== "string") return null;
  const lines = message.content.split("\n");
  if (lines[0] !== CLIENT_NOTE_PREFIX || !lines[1]?.startsWith(POST_MARK)) return null;
  const label = lines[1].slice(POST_MARK.length);
  return LABEL_PATTERN.test(label) ? label : null;
}

// How a saved conversation is shown again: [{ role, text }]. A posted message
// appears under its label, without its note.
export function historyEntries(messages) {
  const entries = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const label = postedLabel(message);
    if (label && messages[index + 1]?.role === "assistant" && !messages[index + 1].tool_calls) {
      entries.push({ role: label, text: messages[++index].content || "" });
      continue;
    }
    entries.push({ role: message.role === "user" ? "HISTORY" : message.role === "tool" ? "TOOL HISTORY" : "EDITH",
      text: message.content || (message.tool_calls ? "[Historical native tool requests; not executed]" : "") });
  }
  return entries;
}

export function installHostPosts(ctx) {
  const { ui } = ctx;

  // Places a message in the idle conversation and shows it. label: the role it
  // is shown under (capitals, e.g. "RUN REPORT"); note: one line telling the
  // model what the message is; text: the message. Returns false, changing
  // nothing, while a request runs or the conversation waits on tool results:
  // post it once the chat is idle.
  function postMessage({ label, note, text } = {}) {
    if (typeof label !== "string" || !LABEL_PATTERN.test(label)) throw new Error("Invalid post label.");
    if (typeof text !== "string" || !text.trim()) throw new Error("A post needs text.");
    if (!ctx.ready || ctx.closed || ctx.operation || ctx.conversation.at(-1)?.tool_calls?.length) return false;
    ctx.conversation.push({ role: "user", content: postNote(label, note) }, { role: "assistant", content: text });
    if (ui.viewMode === "splash") ui.enterConversation();
    ui.message(label, text);
    ctx.checkpoint(readTunables().tunables);
    return true;
  }

  Object.assign(ctx, { postMessage });
}
