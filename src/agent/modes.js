// Approval modes for one chat.
//   ask   every call that can change something waits for the user's approval;
//   auto  such calls run without asking;
//   plan  read-only: the host refuses changes, the model investigates and
//         presents a plan with propose_plan; once the user approves it the
//         chat switches to auto and the same turn carries the plan out.
// In every mode, risky shell commands, Administrator actions, forced remote
// approvals and tools that always ask still ask (approvals.js decides those
// before the mode is consulted). Unattended runs never ask anyone.
//
// A chat without an explicit mode follows CONFIRM_TOOLS (ask when set, else
// auto). The mode is saved with the conversation.
import { isReadOnlyTool } from "../tool-definitions.js";
import { normalizePlan } from "../agent-tools.js";
import { readTunables } from "../config.js";
import { modeName, WAITING_FOR_ANSWER } from "../approval-wording.js";

export const APPROVAL_MODES = ["ask", "auto", "plan"];
export const PROPOSE_PLAN_NAME = "propose_plan";
const MAX_PLAN_CHARS = 20_000;

export const PROPOSE_PLAN_DEFINITION = {
  type: "function",
  effect: "read-only",
  subagents: false,
  // Presenting a plan changes nothing; once approved the chat leaves plan
  // mode, so it is never an action in the task record.
  evidence: false,
  // Offered in one approval mode only: a sign-in runtime gets it in the
  // turn context, so switching modes leaves its cached system prompt as it
  // was (#789; src/protocol.js).
  modeTool: true,
  function: {
    name: PROPOSE_PLAN_NAME,
    description:
      "Plan mode only: present your plan to the user for approval before changing anything. Call it once your read-only " +
      "investigation is done, alone in its reply. If the user approves, the chat switches to auto mode and you carry out " +
      "the plan immediately in this same turn. If not, stop and wait for their feedback.",
    parameters: {
      type: "object",
      properties: {
        plan: { type: "string", description: "The plan in Markdown: what you found, what you will change and how, risks, and how you will verify it." },
        steps: {
          type: "array", maxItems: 30, description: "The checklist you will follow (becomes the visible plan).",
          items: { type: "string" },
        },
      },
      required: ["plan"],
      additionalProperties: false,
    },
  },
};

const MODE_NOTES = {
  plan: "PLAN MODE (read-only). Investigate with read-only tools only; the host refuses anything that would change state, " +
    "including subagents that can make changes. Then call propose_plan with a concrete plan. Do not ask the user to " +
    "approve in prose: propose_plan shows the plan with Approve. If they approve, you are switched to auto mode and must " +
    "carry the plan out in the same turn, keeping update_plan current and verifying each change.",
  auto: "AUTO MODE. Changes run without the user's approval (risky commands and Administrator actions still ask). Act directly; " +
    "verify results before reporting completion.",
  ask: "ASK MODE. Every call that can change something waits for the user's approval; a denial means it did not run.",
};

export function installModes(ctx) {
  const { ui } = ctx;
  ctx.approvalMode = ctx.approvalMode ?? null;

  // The chat's mode: its own, or the configured default.
  function currentMode(tunables = ctx.operation?.tunables) {
    if (ctx.approvalMode) return ctx.approvalMode;
    return (tunables ?? readTunables().tunables).confirmTools ? "ask" : "auto";
  }

  // CONFIRM_TOOLS as the mode decides it, for approvals and the prompt.
  function confirmTools(tunables) {
    return currentMode(tunables) === "ask";
  }

  // The chat's meta for the UI, with its mode. Every meta update goes here.
  function publishMeta(extra = {}) {
    const tunables = ctx.operation?.tunables ?? readTunables().tunables;
    ui.setMeta?.({ guidanceEnabled: ctx.guidanceEnabled, toolMode: ctx.toolMode, model: ctx.currentModel(), approvalMode: currentMode(tunables),
      directory: ctx.workspace.directory, ...extra });
  }

  // Returns an error message, or "" when the mode was set.
  function setApprovalMode(mode) {
    const wanted = String(mode ?? "").trim().toLowerCase();
    if (!APPROVAL_MODES.includes(wanted)) return `Unknown mode ${JSON.stringify(mode)}. Use ask, auto or plan.`;
    ctx.approvalMode = wanted;
    // A task turn saves its mode at the next checkpoint. An idle chat or
    // a maintenance command can close without another recovery write.
    if (!ctx.operation?.turn && ctx.conversation.length) ctx.checkpoint(readTunables().tunables);
    publishMeta();
    ui.activity(`Approval mode: ${modeName(wanted)} (${wanted})`);
    return "";
  }

  // Plan mode refuses changes before anyone is asked. Applies to the
  // conversation's own calls; a subagent that can make changes is a change.
  function admitInMode(tool, turn) {
    if (currentMode(turn.tunables) !== "plan") return null;
    if (isReadOnlyTool(tool.name, turn.toolset.definitions, tool.args)) return null;
    return { error: `Not executed: plan mode is read-only. Finish investigating, then present your plan with ${PROPOSE_PLAN_NAME}; ` +
      "changes run once the user approves it.", not_executed: true, denied: true };
  }

  // propose_plan: the user approves the plan (the chat switches to auto and
  // the turn continues) or not (the model stops and waits for feedback).
  async function proposePlan(args = {}, context = {}) {
    if (currentMode() !== "plan") return { error: `${PROPOSE_PLAN_NAME} is only for plan mode. Carry on with the task.`, not_executed: true };
    const plan = typeof args.plan === "string" ? args.plan.trim().slice(0, MAX_PLAN_CHARS) : "";
    if (!plan) return { error: "propose_plan needs the plan text." };
    let steps = [];
    try { steps = normalizePlan((Array.isArray(args.steps) ? args.steps : []).map((text) => ({ text: String(text), status: "pending" }))); }
    catch (error) { return { error: error.message }; }
    if (ctx.isHeadless() || typeof ui.confirmTool !== "function") {
      return { action: "plan_not_approved", note: "Nobody can approve a plan in this run. Report the plan as your answer." };
    }
    if (steps.length) ctx.agentToolHandlers.update_plan({ items: steps });
    ui.setState(WAITING_FOR_ANSWER, true);
    const current = ctx.operation, revision = current?.steeringRevision;
    const answer = await ctx.confirmSerially({ name: PROPOSE_PLAN_NAME, args: { steps: steps.length }, approval_text: plan, plan: true },
      { signal: context.signal, allowAlways: false, plan: true });
    context.signal?.throwIfAborted();
    const approved = answer === true || answer === "always";
    const superseded = ctx.operation !== current || current?.pendingUpdate || current?.steeringRevision !== revision;
    if (superseded || (approved && currentMode() !== "plan")) {
      return { action: "plan_not_approved", note: "The task or approval mode changed during review. Follow the current instructions and approval mode." };
    }
    if (!approved) {
      const modeNote = currentMode() === "plan" ? " Stay in plan mode." : "";
      return { action: "plan_not_approved", note: `The user did not approve the plan. Stop here and wait for their feedback.${modeNote}` };
    }
    setApprovalMode("auto");
    ui.message("SYSTEM", "Plan approved. This chat now works on its own (other chats are not affected); Wingman is carrying it out.");
    return { action: "plan_approved", mode: "auto",
      note: "The user approved the plan and the chat is now in auto mode. Carry it out now, step by step, keeping update_plan current." };
  }

  // The definitions the conversation offers: propose_plan only in plan mode.
  // Cached per definitions array so request tools stay stable.
  const withPlan = new WeakMap();
  function modeDefinitions(definitions) {
    if (currentMode() !== "plan") return definitions;
    if (!withPlan.has(definitions)) withPlan.set(definitions, [...definitions, PROPOSE_PLAN_DEFINITION]);
    return withPlan.get(definitions);
  }

  return { currentMode, confirmTools, setApprovalMode, admitInMode, proposePlan, modeDefinitions, publishMeta,
    modeNote: (tunables) => MODE_NOTES[currentMode(tunables)] };
}
