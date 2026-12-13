// mark_done: the model's signal that the user's request is finished, so the
// desktop may move the chat to Done once the user has seen the reply and
// left the chat (src/desktop/chats/model-done.js decides; #748). It is a tool
// of the one engine, never a second loop, and it changes nothing: read-only,
// no approval, `evidence: false` keeps it out of the task's record.
//
// Who gets it:
//   a desktop chat        when the host offers it (dependencies.chatDone,
//                         src/desktop/chats.js): not a bot's chat, and not
//                         while Settings has "Wingman may mark finished chats
//                         Done" off
//   a subagent            never (subagents: false)
//   an unattended run     never (scheduled task, bot run, headless host)
//   the terminal          never: it has no Done list, so it offers none
//
// The signal belongs to the request (current.doneSignal). A prompt that waits
// on the user after it (an approval, ask_user, a browser hand-off) drops it,
// and the request reports it only when it ends as a success (request.js).
//
// A reply whose only calls are mark_done and that has text of its own ends
// the turn in that round (the root frame's onCalls): the call is taken off
// the stored reply, so the signal costs no extra model round and the history
// reads as an ordinary final reply. In bridge mode that holds only when each
// request is a whole "wingman: mark_done({})" line; otherwise the call runs
// as a tool and the model writes its reply after it.
import { isHostRequestStart, unwrapInlineCode } from "../host-requests.js";

export const MARK_DONE_NAME = "mark_done";

export const MARK_DONE_DEFINITION = {
  type: "function",
  // Not task evidence: a signal about the chat, not an effect of the task.
  evidence: false,
  // A subagent's work is not the chat's (src/agent/subagents.js).
  subagents: false,
  function: {
    name: MARK_DONE_NAME,
    description: "With your final reply, when the user's request is complete and nothing is pending; never to end a conversation early.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
};

// Whether this agent offers mark_done now: the host offers it and the run is
// attended. dependencies.chatDone.offered() is read every turn.
export function markDoneOffered(dependencies = {}, headless = false) {
  if (headless) return false;
  try { return dependencies.chatDone?.offered?.() === true; } catch { return false; }
}

// A bridge line that is a whole mark_done request, with no arguments.
const BRIDGE_DONE_LINE = /^(?:wingman|edith|tool):\s*mark_done\s*\(\s*(?:\{\s*\})?\s*\)$/i;
const isDoneLine = (line) => BRIDGE_DONE_LINE.test(unwrapInlineCode(line.trim()));

// A bridge reply's text without its mark_done lines (and a code fence left
// empty by them): the reply as the user read it.
export function withoutDoneText(text) {
  return String(text ?? "").split(/\r?\n/).filter((line) => !isDoneLine(line)).join("\n")
    .replace(/\n?```[A-Za-z0-9_+-]*\s*\n```\s*$/, "").trimEnd();
}

// The calls of a reply that are all mark_done, with text of their own: the
// round can end the turn at once. Native calls are a field apart from the
// text; a bridge reply carries them in it, as whole lines.
export function endsTurnWithDone(tools, reply, mode) {
  if (!tools.length || !tools.every((tool) => tool.name === MARK_DONE_NAME) || typeof reply?.text !== "string") return false;
  if (mode === "native") return reply.text.trim().length > 0;
  if (mode !== "bridge") return false;
  const requests = reply.text.split(/\r?\n/).filter(isHostRequestStart);
  return requests.length > 0 && requests.every(isDoneLine) && withoutDoneText(reply.text).trim().length > 0;
}

// The stored assistant message without its mark_done calls: what an
// ordinary final reply looks like.
export function withoutDoneCalls(message, mode = "native") {
  if (!message) return message;
  if (mode === "bridge") return typeof message.content === "string" ? { ...message, content: withoutDoneText(message.content) } : message;
  if (!Array.isArray(message.tool_calls)) return message;
  const calls = message.tool_calls.filter((call) => call?.function?.name !== MARK_DONE_NAME);
  const { tool_calls: _dropped, ...rest } = message;
  return calls.length ? { ...rest, tool_calls: calls } : rest;
}

export function installMarkDone(ctx) {
  // Records the signal on the request in flight. Outside a request (a /tools
  // test) there is nothing to mark.
  function signalDone() {
    if (!ctx.operation) return false;
    ctx.operation.doneSignal = true;
    return true;
  }

  // Something now waits on the user: a signal given before it no longer holds.
  function dropDoneSignal() {
    if (ctx.operation) ctx.operation.doneSignal = false;
  }

  function markDone() {
    signalDone();
    return { action: "noted", note: "Noted. End with your final reply now." };
  }

  return { signalDone, dropDoneSignal, markDone };
}
