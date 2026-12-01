// One graphical desktop, many agents. Several agents can run in one process
// (desktop chats); Cua already serializes driver operations, and this lease
// serializes whole computer and clipboard tool calls across agents so one
// chat's click and another chat's screenshot never interleave inside a call.
//
// Cua asks for authorization through a single process-wide callback that the
// native driver invokes outside any agent's async context. While a lease is
// held, the lease holder is the only agent with a computer call in flight,
// so the request is routed to that agent's serial approval prompt. With no
// holder it goes to the only registered agent, or is denied when ambiguous.
import { AsyncLocalStorage } from "node:async_hooks";
import { setCuaAuthorizationPrompt } from "../computer/cua.js";
import { COMPUTER_TOOL_NAME } from "../computer.js";
import { READ_CLIPBOARD_TOOL_NAME, WRITE_CLIPBOARD_TOOL_NAME } from "../clipboard.js";

export const LEASED_TOOLS = new Set([COMPUTER_TOOL_NAME, READ_CLIPBOARD_TOOL_NAME, WRITE_CLIPBOARD_TOOL_NAME]);

const leaseContext = new AsyncLocalStorage();
const agents = new Set();
let tail = Promise.resolve();
let holder = null;
let installed = false;

function authorizationTarget() {
  const target = leaseContext.getStore() ?? holder?.ctx ?? (agents.size === 1 ? [...agents][0] : null);
  return target && !target.closed ? target : null;
}

export async function authorizeComputerRequest(summary, signal) {
  const ctx = authorizationTarget();
  if (!ctx || typeof ctx.ui.confirmTool !== "function") return false;
  const answer = await ctx.confirmSerially({ name: "Cua authorization", args: { summary } }, { signal, allowAlways: false });
  return answer === true || answer === "always";
}

// Returns a function that removes the agent again (on quit).
export function registerComputerUser(ctx) {
  if (!installed) { setCuaAuthorizationPrompt(authorizeComputerRequest); installed = true; }
  agents.add(ctx);
  return () => { agents.delete(ctx); if (holder?.ctx === ctx) holder = null; };
}

function abortReason(signal) {
  return signal.reason ?? new DOMException("Cancelled.", "AbortError");
}

// Waits for `previous` unless the signal aborts first.
function waitTurn(previous, signal) {
  if (!signal) return previous;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    previous.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
  });
}

// Runs `run` while holding the lease. The lease is released when the call
// settles or its request is cancelled, whichever comes first, so a call that
// ignores cancellation cannot block other chats for longer than Cua's own
// queue does.
export async function withComputerLease(ctx, signal, run) {
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const previous = tail;
  tail = previous.then(() => mine);
  try { await waitTurn(previous, signal); }
  catch (error) { release(); throw error; }
  const lease = { ctx };
  holder = lease;
  const done = () => { if (holder === lease) holder = null; release(); };
  signal?.addEventListener("abort", done, { once: true });
  try { return await leaseContext.run(ctx, run); }
  finally { signal?.removeEventListener("abort", done); done(); }
}

// Wraps the leased tools of a tool registry for one agent. The call names
// the agent as its computer owner, so Cua keeps that agent's window handles
// apart from other chats'.
export function leaseComputerTools(ctx, registry) {
  for (const name of LEASED_TOOLS) {
    const handler = registry[name];
    if (typeof handler !== "function") continue;
    registry[name] = (args, context) => withComputerLease(ctx, context?.signal, () => handler(args, { ...context, computerOwner: ctx }));
  }
  return registry;
}

// For tests and diagnostics: which agent holds the lease, if any.
export function computerLeaseHolder() {
  return holder?.ctx ?? null;
}
