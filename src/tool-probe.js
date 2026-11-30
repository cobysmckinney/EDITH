// The tool-call probe: does an endpoint return a requested tool call, and
// does it take the tool's result back and answer in text? Two small model
// requests. Used by /tools test (which runs the listing on this computer) and
// by the connection check of a provider being added (which answers with a
// fixed listing and runs nothing). The caller sends the requests through the
// one model client (executeLlmCall), so retries and cancellation are its own.
import { TOOL_DEFINITIONS, providerToolDefinitions } from "./tool-definitions.js";
import { prepareToolCalls, toolResultMessage } from "./protocol.js";

export const PROBE_TOOL = "list_files";
export const PROBE_PROMPT = "Check the Wingman tool connection: request list_files with path '.' exactly once. This is a read-only integration test. Do not request any other function or path.";
const BRIDGE_FOLLOW_UP = "The Wingman host bridge test is complete. Briefly acknowledge the result; request no further host operations.";

export const probeDefinitions = () => TOOL_DEFINITIONS.filter((tool) => tool.function.name === PROBE_TOOL);

// The extra request options of each step: the first forces the call (native),
// the second forbids another one.
export function probeRequestOptions(mode, step) {
  if (mode !== "native") return {};
  if (step === "call") return { tools: providerToolDefinitions(probeDefinitions()), toolChoice: { type: "function", function: { name: PROBE_TOOL } } };
  return { tools: providerToolDefinitions(probeDefinitions()), toolChoice: "none" };
}

// Runs the probe.
//   send(history, step): the reply to the conversation so far; step is
//     "call" or "result" (see probeRequestOptions).
//   execute(call): the tool's result ({ error } when it failed).
//   onCalled(): the call came back as requested (for a progress note).
// Returns { ok: true, reply, answer, result } or { ok: false, step, reply?,
// answer?, error? } where step names what failed: "call" (no requested call
// came back), "execute" (the local tool failed) or "result" (the round trip
// gave no final text).
export async function probeToolCalls({ mode, send, execute, onCalled = () => {} }) {
  const history = [{ role: "user", content: PROBE_PROMPT }];
  const reply = await send(history, "call");
  const calls = prepareToolCalls(reply, mode);
  if (calls.length !== 1 || calls[0].name !== PROBE_TOOL || calls[0].args.path !== ".") return { ok: false, step: "call", reply };
  onCalled();
  const result = await execute(calls[0]);
  if (result?.error) return { ok: false, step: "execute", reply, error: result.error };
  history.push(reply.message, toolResultMessage(calls[0], result, mode));
  if (mode === "bridge") history.push({ role: "user", content: BRIDGE_FOLLOW_UP });
  const answer = await send(history, "result");
  if (prepareToolCalls(answer, mode).length || !answer.text.trim()) return { ok: false, step: "result", reply, answer, result };
  return { ok: true, reply, answer, result };
}
