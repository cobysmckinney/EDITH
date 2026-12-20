// Messages the host places in a conversation: something the user should read
// in this chat that no turn of it produced, such as the report of a bot's
// unattended run in the chat with that bot.
//
// A post is two history messages, so roles keep alternating for gateways
// whose chat templates require it: a client note that says what follows, then
// the text as the assistant's message. It is part of the conversation from
// then on: saved, resumed (shown under its label, src/agent/history-view.js)
// and sent to the model like any other message.
import { CLIENT_NOTE_PREFIX, isMarkerLine } from "../context.js";
import { oneLine } from "../plain-text.js";

const POST_MARK = "MESSAGE PLACED BY ORION, SHOWN AS: ";
// A saved note keeps the product name it was written with.
const PREVIOUS_POST_MARK = "MESSAGE PLACED BY WINGMAN, SHOWN AS: ";
const LEGACY_POST_MARK = "MESSAGE PLACED BY EDITH, SHOWN AS: ";
const LABEL_PATTERN = /^[A-Z][A-Z ]{0,30}[A-Z]$/;
export const validPostId = (id) => typeof id === "string" && /^[a-zA-Z0-9:._-]{1,128}$/.test(id);

// Posts nobody replied to pile up at the end of an idle conversation: a bot
// that runs every 15 minutes while its chat is only read adds two messages a
// run, and nothing compacts a conversation that has no turns. Only the newest
// of that unanswered run are kept; a post followed by a turn is never dropped.
export const MAX_UNANSWERED_POSTS = 20;

// The note that precedes a posted message in history.
export function postNote(label, note) {
  return `${CLIENT_NOTE_PREFIX}\n${POST_MARK}${label}\n${oneLine(note)}`;
}

// The label a posted message is shown under, when `message` is the note that
// precedes one; otherwise null.
export function postedLabel(message) {
  if (message?.role !== "user" || typeof message.content !== "string") return null;
  const lines = message.content.split("\n");
  const mark = [POST_MARK, PREVIOUS_POST_MARK, LEGACY_POST_MARK].find((prefix) => lines[1]?.startsWith(prefix));
  if (!isMarkerLine(lines[0], CLIENT_NOTE_PREFIX) || !mark) return null;
  const label = lines[1].slice(mark.length);
  return LABEL_PATTERN.test(label) ? label : null;
}

const isPost = (note, reply) => postedLabel(note) !== null && reply?.role === "assistant" && !reply.tool_calls?.length;

export const endsWithPost = history => isPost(history?.at(-2), history?.at(-1));

// Where the run of posts that ends the conversation begins (its length when
// the conversation does not end with a post).
function unansweredPostsStart(conversation) {
  let start = conversation.length;
  while (start >= 2 && isPost(conversation[start - 2], conversation[start - 1])) start -= 2;
  return start;
}

export function installHostPosts(ctx) {
  const { ui } = ctx;

  // Places a message in the idle conversation and shows it. label: the role it
  // is shown under (capitals, e.g. "RUN REPORT"); note: one line telling the
  // model what the message is; text: the message. Returns false, changing
  // nothing, while a request runs or the conversation waits on tool results
  // (post it once the chat is idle), and when the conversation with the post
  // in it could not be saved: the caller records a post as delivered, and one
  // that was only shown would be gone after a restart. Try again later.
  function postMessage({ label, note, text, id } = {}) {
    if (id != null && !validPostId(id)) throw new Error("Invalid post id.");
    if (typeof label !== "string" || !LABEL_PATTERN.test(label)) throw new Error("Invalid post label.");
    if (typeof text !== "string" || !text.trim()) throw new Error("A post needs text.");
    if (!ctx.ready || ctx.closed || ctx.operation || ctx.conversation.at(-1)?.tool_calls?.length) return false;
    const post = [{ role: "user", content: postNote(label, note) }, { role: "assistant", content: text }];
    // The oldest unanswered posts make room for this one.
    const from = unansweredPostsStart(ctx.conversation);
    const keepFrom = Math.max(from, ctx.conversation.length - 2 * (MAX_UNANSWERED_POSTS - 1));
    const next = [...ctx.conversation.slice(0, from), ...ctx.conversation.slice(keepFrom), ...post];
    // A reply to the post is a new task, not the continuation of an earlier one.
    // Save the last identified post with its messages. If the host stops
    // before it records delivery, it can recognize the post after /resume.
    // The id is never part of either message sent to the model.
    // Keep the unfinished task available to /continue. Its trailing report
    // tells continuation.js to require an explicit choice, even on resume.
    const { lastPostId } = ctx;
    if (id != null) ctx.lastPostId = id;
    let saved;
    try { saved = ctx.persistIdle(next); }
    finally {
      if (!saved) ctx.lastPostId = lastPostId;
    }
    if (!saved) return false;
    // A quota reset must not restart the earlier task behind the new report.
    // Until the post is saved, the promised automatic resume stands.
    const cancelledResume = ctx.cancelPendingResume();
    // In place: the conversation stays the same array for everything that holds it.
    ctx.conversation.splice(from, keepFrom - from);
    ctx.conversation.push(...post);
    ctx.publishContinuation();
    if (ui.viewMode === "splash") ui.enterConversation();
    ui.message(label, text);
    if (cancelledResume) ui.message("SYSTEM", "A new report arrived, so the paused task will not continue automatically. Use /continue to resume it.");
    return true;
  }

  return { postMessage };
}
