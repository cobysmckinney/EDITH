// Unresolved steps (#794). Before the model answers, the turn context lists
// what the task has left unresolved: calls that failed, were denied or did
// not run, whose effect is unknown, and file changes not read back yet. The
// list comes from Wingman's own record of the task's changes
// (src/task-evidence.js, openActions), never from what the model said, so a
// reply cannot write "Done" over a step the host never saw finish. It is
// frame policy: the conversation lists its task's (subagents' changes
// included) and a subagent its own. A clean task lists nothing, so its
// requests stay as they were; the list is bounded.
import { describeAction, openActions } from "../task-evidence.js";

export const UNRESOLVED_TITLE = "UNRESOLVED IN THIS TASK";
const MAX_LISTED = 5;
const MAX_LABEL_CHARS = 80;

const STATE_ENDINGS = { failed: "failed", not_executed: "did not run", outcome_unknown: "effect unknown",
  submitted: "changed, not read back yet" };

// The tool and its target, by name only (never the call's arguments).
function actionLabel(action) {
  const label = action.name === "run_shell" ? "run_shell" : describeAction(action);
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…` : label;
}

function ending(action, note) {
  if (action.state === "submitted" || !note?.ending) return STATE_ENDINGS[action.state] ?? action.state;
  return action.inspectedAt ? `${note.ending}; its target was looked at since` : note.ending;
}

// One line per open action. mode: the frame's tool mode; a call id is named
// only in native mode, where the model's own calls carry it, and only for
// the frame's own calls (a subagent's are its own).
function actionLine(evidence, action, mode) {
  const note = evidence.callNote(action.id);
  const own = action.id.startsWith(`${evidence.taskId}:`);
  const call = mode === "native" && own && note?.callId ? `${note.callId} ` : "";
  return `- ${call}${actionLabel(action)}${own ? "" : " (by a subagent)"}: ${ending(action, note)}`;
}

// The turn context's notes for a frame: [] when nothing is unresolved, else
// one note. plan: the frame's plan, whose open steps are counted with it.
export function unresolvedStepNotes(evidence, { mode = "native", plan = [] } = {}) {
  const open = evidence ? openActions(evidence) : [];
  if (!open.length) return [];
  const listed = open.slice(0, MAX_LISTED).map((action) => actionLine(evidence, action, mode));
  const more = open.length - listed.length;
  const steps = plan.filter((item) => item.status !== "done").length;
  return [`\n${UNRESOLVED_TITLE} (Wingman's record, not your summary)\n` +
    "Do not report these as done. Resolve them, or say in your answer what is still open and why.\n" +
    listed.join("\n") +
    (more > 0 ? `\n- and ${more} more` : "") +
    (steps ? `\nPlan steps not marked done: ${steps}.` : "")];
}
