// The agent's UI contract with nobody watching, for scheduled runs. It keeps
// the transcript, answers nothing interactively, and denies anything that
// would need a person: approvals, setup questions, pickers.
import { isReplyRole } from "./ui-roles.js";

export function createHeadlessUI({ onActivity = () => {} } = {}) {
  const transcript = [];
  let closed = false;
  let viewMode = "splash";
  let outcome = null;
  // Steps the approval checks refused (nobody was there to ask), for the run record.
  let refusedSteps = 0;
  const ui = {
    transcript,
    // No person is watching: risky shell commands are refused, not prompted.
    headless: true,
    get closed() { return closed; },
    get viewMode() { return viewMode; },
    get outcome() { return outcome; },
    get prompting() { return false; },
    get refusedSteps() { return refusedSteps; },
    // The last reply from Wingman in the most recent run.
    get finalReply() {
      const last = [...transcript].reverse().find((entry) => isReplyRole(entry.role) && entry.text.trim());
      return last?.text.trim() ?? "";
    },
    get errors() { return transcript.filter((entry) => /ERROR/.test(entry.role)).map((entry) => entry.text); },
    message(role, text) {
      const entry = { role: String(role), text: String(text) };
      transcript.push(entry);
      return entry;
    },
    append(entry, text) { entry.text += text; },
    activity(text, level) { onActivity(String(text), level); },
    notice(title, text) { ui.message(title, text); return Promise.resolve(false); },
    async ask() { throw new Error("A scheduled run cannot ask questions."); },
    async requestCredential() { return null; },
    async confirmTool() { return false; },
    async pickModel() { return null; },
    async pickSetting() { return null; },
    async editGuidance() { return null; },
    beginRun() { outcome = null; },
    endRun(result) { outcome = result; },
    enterConversation() { viewMode = "conversation"; },
    showSplash() { viewMode = "splash"; },
    reset() { viewMode = "splash"; },
    close() { closed = true; },
  };
  for (const name of ["setMeta", "setState", "setPlan", "setUsage", "toolStarted", "toolProgress", "follow", "focusInput",
    "restoreInput", "cancelModal", "toggleActivity", "toggleCollapsed", "showStatus"]) {
    ui[name] = () => {};
  }
  ui.toolFinished = (tool, result) => { if (result?.denied === true) refusedSteps += 1; };
  return ui;
}
