// Import this module dynamically after agentFixture(). The real provider's
// finishReply validates every scripted reply under the test's configuration.
import { finishReply } from "../../src/api.js";

export function final(text = "done") {
  return finishReply({ role: "assistant", content: text }, "stop");
}

export function callsWith(name, args) {
  const call = { id: "id-0", type: "function", function: { name, arguments: JSON.stringify(args) } };
  return finishReply({ role: "assistant", content: null, tool_calls: [call] }, "tool_calls");
}

const replyAt = (replies, index) => replies[Math.min(index, replies.length - 1)];

export function scripted(...replies) {
  let count = 0;
  return async () => replyAt(replies, count++);
}

export function recordingProvider(...replies) {
  const sent = [];
  const api = async (messages, _onText, _signal, options) => {
    sent.push({ messages, options });
    return replyAt(replies, sent.length - 1);
  };
  return { api, sent };
}
