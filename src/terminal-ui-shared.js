// What the two terminal interfaces (the Ink TUI in src/tui/controller.js and
// the readline REPL in src/repl.js) say and decide the same way: the
// approval wait and wording, the lines a finished tool or run leaves, the
// commands that act while a task runs and answers to ask_user.
import { APPROVALS_PATH } from "./constants.js";
import { terminalText } from "./ui-helpers.js";
import { compactLine, describeTool, elapsedLabel } from "./repl-style.js";
import { toolStepSummary } from "./tool-presentation.js";
import { isToolFailure } from "./tool-results.js";
import { effectLines, effectView } from "./approval-wording.js";
// The status both terminals show while an approval or a question waits: the
// desktop's words (src/approval-wording.js), set by the agent through setState.
export { WAITING_FOR_ANSWER } from "./approval-wording.js";

// How long a new approval refuses y, a and Enter, so a key already on its way
// down cannot approve what has not been read. The desktop app waits as long
// (ARM_DELAY_MS in src/desktop/renderer/focus-policy.js).
export const APPROVAL_ARM_DELAY_MS = 600;

export const TOO_SOON_TEXT = "That came too soon after the request appeared to count. Answer again.";

// Activity lines that show even with the activity log off.
const WARNING_ACTIVITY = /^(?:Configuration warning|Context window unknown|Recovery .*failed|Retry |Bridge protocol error|MAX_TOOL_ROUNDS ignored)/i;

export function isWarningActivity(text) {
  return WARNING_ACTIVITY.test(String(text ?? ""));
}

// What a line typed while a task runs does at once instead of waiting for
// the next prompt: "stop", "steer" (/update, /task, /btw, passed to the
// agent), "activity", "thinking" or "status"; null for anything else.
export function busyCommand(line) {
  const command = String(line ?? "").trim();
  if (command === "/stop") return "stop";
  if (/^\/(?:update|task|btw)(?:\s|$)/i.test(command)) return "steer";
  if (command === "/activity") return "activity";
  if (command === "/thinking") return "thinking";
  if (command === "/status") return "status";
  return null;
}

// Runs a view command ("activity", "thinking" or "status") on the UI.
export function runViewCommand(ui, kind) {
  if (kind === "activity") ui.toggleActivity();
  else if (kind === "thinking") ui.toggleCollapsed();
  else ui.showStatus();
}

const count = (value, word) => `${value} ${value === 1 ? word : `${word}s`}`;

// The details after a run's outcome word: time, actions, tool errors, usage.
export function runDetails(run, elapsedMs, usageText = "") {
  const details = [elapsedLabel(elapsedMs), count(run.steps, "action")];
  if (run.errors) details.push(count(run.errors, "tool error"));
  if (usageText) details.push(usageText);
  return details.join(" · ");
}

// The two lines /status shows.
export function statusText({ phase, run, elapsedMs, toolMode }) {
  const progress = run ? ` · ${elapsedLabel(elapsedMs)} · ${run.steps} actions` : "";
  return `  ${phase}${progress}\n  ${process.env.MODEL || "No model"} · ${toolMode} tools`;
}

// What a finished tool leaves in the conversation. error: the text of an
// ERROR message when it failed; lines: { tone: "dim" | "yellow", text } to
// print. nested: { agent } for a subagent's call, indented under it.
export function toolFinishedOutput(tool, result, nested, { activityVisible = false } = {}) {
  const failed = isToolFailure(result);
  const label = nested ? `${nested.agent} › ${describeTool(tool)}` : describeTool(tool);
  const indent = nested ? "      " : "  ";
  const lines = [];
  let error = null;
  if (failed) error = `${label}\n${result.error || `Exit ${result.exit_code}: ${result.stderr || "command failed"}`}`;
  else if (result?.action === "agent_report") lines.push({ tone: "dim", text: `${indent}${result.status === "complete" ? "✓" : "•"} ${label} · ${result.status}` });
  else if (activityVisible) lines.push({ tone: "dim", text: `${indent}✓ ${label} · ${compactLine(toolStepSummary(tool, result), 80)}` });
  for (const warning of result?.warnings || []) lines.push({ tone: "yellow", text: `  ${compactLine(warning, 200)}` });
  return { failed, error, lines };
}

export function showToolOutput({ error, lines }, { run, ui, out, color }) {
  if (run) run.steps++;
  if (error) {
    if (run) run.errors++;
    ui.message("ERROR", error);
  }
  for (const { text, tone } of lines) out(color[tone](text));
}

// The wording of a tool approval. always: whether "always" is offered;
// alwaysText: what it saves ("skips this prompt ..."); unavailableText: why
// it is not offered. With an effect (src/approval-wording.js) the heading is
// its title, and effect holds the What, Where, Undo and Why lines as the
// desktop card shows them; without one, the request's own text says it all.
export function approvalText(tool, { allowAlways = false, alwaysScope, alwaysUnavailable, elevated: admin } = {}) {
  const risky = Boolean(tool?.risk?.findings?.length);
  const elevated = admin === true || tool?.elevated === true;
  const view = effectView(tool?.effect);
  const heading = view ? `${elevated ? "[ADMIN] " : ""}${view.title}${elevated ? " as Administrator" : ""}${risky ? " (RISKY)" : ""}`
    : elevated ? `[ADMIN] Approve ${risky ? "RISKY " : ""}command as Administrator?`
      : risky ? "Approve RISKY local operation?" : "Approve local operation?";
  const always = !elevated && tool?.reviewRequired !== true && allowAlways === true && typeof alwaysScope === "string" && Boolean(alwaysScope.trim());
  return {
    risky, elevated, heading, always, effect: effectText(tool?.effect, tool?.reason),
    privileges: elevated ? "Runs as Administrator (elevated, UAC); not a sandbox." : "Runs with your privileges; not a sandbox.",
    alwaysText: always ? `skips this prompt from now on for ${alwaysScope}. Remove it in ${APPROVALS_PATH}.` : "",
    unavailableText: !always && typeof alwaysUnavailable === "string" && alwaysUnavailable ? `Always allow is not offered: ${alwaysUnavailable}` : "",
  };
}

// An approval's plain lines as text, the labels in one column:
//   What   Delete "old" and everything in it
//   Where  C:\Users\alex
//   Undo   Cannot be undone: deleted files skip the Recycle Bin
//   Why    "You asked to clear it out." (Orion's own explanation)
// "" without an effect.
export function effectText(effect, reason) {
  const lines = effectLines(effect, reason);
  const width = Math.max(0, ...lines.map((line) => line.label.length));
  return lines.map((line) => `${line.label.padEnd(width)}  ${line.text}${line.note ? ` (${line.note})` : ""}`).join("\n");
}

// ask_user's answer from what was typed: a number picks that choice, other
// text is the answer, and nothing typed gives `empty`.
export function optionAnswer(text, options = [], empty = null) {
  const value = String(text ?? "").trim();
  if (!value) return empty;
  const index = /^\d+$/.test(value) ? Number(value) - 1 : -1;
  return options[index] ?? value;
}

// The texts below clean what they show with `clean`: terminalText by
// default, or a stricter one that strips every escape (the TUI's).

// The line a background learning notice leaves.
export function learnedText(notice = {}, clean = terminalText) {
  const undo = notice.kind === "skill" && notice.status === "applied" && notice.name ? ` (undo: /skills undo ${notice.name})` : "";
  return `${compactLine(clean(notice.text ?? ""), 200)}${undo}`;
}

// What a failed chat turn adds in the terminal: the desktop's Try again and
// Troubleshooting are these two commands (src/agent/request.js sets retry).
export const RETRY_HINT = "/continue tries again. /docs troubleshooting says what to check.";
export function problemText(text, options) {
  return options?.retry === true ? `${text}
${RETRY_HINT}` : text;
}

// The line that says the next message continues an unfinished task, or null.
export function continuationText(value, clean = terminalText) {
  if (!value?.objective) return null;
  return `Your next message continues "${compactLine(clean(value.objective), 60)}" (${clean(value.outcome)}). /task new starts a new task instead.`;
}

// The heading and note of a remote host's credential prompt.
export function credentialPrompt({ host, address } = {}, clean = terminalText) {
  return {
    title: `Credential for ${clean(host ?? "")}${address ? ` (${clean(address)})` : ""}`,
    note: "Stored encrypted for your Windows account (DPAPI); the model only sees the credential name. An empty user name cancels.",
  };
}

// Only the visible question owns the editor. A queued prompt that is
// cancelled never opens, discards a draft or changes how input is echoed.
// Keyboard input typed ahead stays queued during approvals and hidden
// prompts. Piped input is always consumed in order, including after EOF.
export function terminalLines({ typed = true, closed, show, finish, replay }) {
  const lines = [];
  const waiters = [];

  function deliver(waiter, value) {
    const index = waiters.indexOf(waiter);
    if (index < 0) return;
    waiters.splice(index, 1);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    if (index === 0) {
      finish(waiter, value);
      if (waiters.length) show(waiters[0]);
    }
    waiter.resolve(value);
  }

  function readLine(prompt, { signal, secret = false, commands = prompt === undefined, fresh = false } = {}) {
    if (signal?.aborted) return Promise.resolve(null);
    fresh = fresh || secret;
    if ((!fresh || !typed) && lines.length) {
      const line = lines.shift();
      replay?.(line);
      return Promise.resolve(line);
    }
    if (closed()) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { prompt, secret, commands: commands && !secret, fresh, signal, resolve };
      waiter.abort = () => deliver(waiter, null);
      signal?.addEventListener("abort", waiter.abort, { once: true });
      waiters.push(waiter);
      if (waiters.length === 1) show(waiter);
    });
  }

  return {
    lines, readLine,
    get current() { return waiters[0]; },
    answer(value) { if (waiters.length) deliver(waiters[0], value); },
    cancelAll() { while (waiters.length) waiters.at(-1).abort(); },
  };
}

// A password never appears in a default label.
export function terminalPrompts({ read, announce, clean = terminalText }) {
  return {
    async ask(label, secret = false, { initial, cancelMessage } = {}) {
      const hint = !secret && typeof initial === "string" && initial ? ` [default: ${initial}]` : "";
      const answer = await read(clean(label) + clean(hint), { secret, fresh: secret });
      if (answer === null) throw new Error(cancelMessage || "Cancelled.");
      return answer || (secret ? initial || "" : "");
    },

    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      announce(credentialPrompt({ host, address }, clean));
      const username = await read("User name (DOMAIN\\user)", { signal, fresh: true, commands: false });
      if (!username?.trim() || signal?.aborted) return null;
      const password = await read("Password", { signal, fresh: true, secret: true });
      return password && !signal?.aborted ? { username: username.trim(), password } : null;
    },
  };
}
