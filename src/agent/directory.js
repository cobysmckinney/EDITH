// The chat's working folder: the folder its file tools, shell, approvals and
// AGENTS.md guidance use instead of the directory Orion was started from
// (src/workspace.js). null means that default. Only the user sets it; it is
// saved with the conversation and kept across /new.
import { checkDirectory, normalizeDirectory, isExistingDirectory, runInWorkspace } from "../workspace.js";
import { notifyWorkspaceChanged, runFeatureAction } from "../features/index.js";
import { withBotKnowledge } from "../bot-knowledge.js";
import { TASK_BUSY } from "../message-input.js";

function changeNote(directory, previous) {
  const before = previous ? ` It was ${JSON.stringify(previous)}.` : "";
  const now = directory
    ? `The user set this chat's working folder to ${JSON.stringify(directory)}.${before}`
    : `The user cleared this chat's working folder; the workspace is ${JSON.stringify(process.cwd())} again.${before}`;
  return `${now} Relative paths and run_shell start in the new location, and a shell session that was open has ended. ` +
    "Relative paths from earlier in this conversation referred to the previous location.";
}

export function installDirectory(ctx) {
  const { ui } = ctx;

  // Capture the owner once per operation. A scheduled task has its own
  // job id, but learns alongside the other tasks and chat of its bot.
  function inWorkspace(run) {
    const id = ctx.dependencies.scheduledBot ?? runFeatureAction(ctx.featureStates, "currentBotId") ?? null;
    return withBotKnowledge(id, () => runInWorkspace(ctx.workspace, run));
  }

  // Shells that started in the old folder end, so the next command starts in
  // the new one; guidance is re-read from the new folder.
  function applyDirectory(directory) {
    if (directory === ctx.workspace.directory) return false;
    ctx.workspace.directory = directory;
    notifyWorkspaceChanged(ctx.featureStates);
    if (!ctx.ready) return true;
    try { inWorkspace(() => ctx.refreshGuidance()); }
    catch (err) { ui.activity(`Guidance not refreshed: ${err.message}`, "warning"); ctx.publishMeta(); }
    return true;
  }

  // value: an existing folder's full path, or null for the default workspace.
  // Returns the folder now in use (null for the default); throws when the
  // folder cannot be used or the chat is working.
  function setDirectory(value) {
    if (ctx.operation) throw new Error(TASK_BUSY);
    const directory = value === null ? null : checkDirectory(value);
    const previous = ctx.workspace.directory;
    if (!applyDirectory(directory)) return directory;
    // The model reads the workspace in its context; a change in the middle of
    // a conversation is also pointed out once.
    ctx.directoryNote = ctx.conversation.length ? changeNote(directory, previous) : "";
    ui.activity(directory ? `Working folder\n${directory}` : `Working folder cleared\n${process.cwd()}`);
    return directory;
  }

  // The folder a saved conversation used (resume). Returns a warning when
  // that folder is gone and the default workspace is used instead.
  function restoreDirectory(saved) {
    const directory = normalizeDirectory(saved);
    ctx.directoryNote = "";
    if (directory && !isExistingDirectory(directory)) {
      applyDirectory(null);
      return `The folder this conversation worked in no longer exists: ${directory}. It continues in the default workspace, ${process.cwd()}.`;
    }
    applyDirectory(directory);
    return "";
  }

  // The one-time note about a change, for the next turn's context.
  function takeDirectoryNote() {
    const note = ctx.directoryNote;
    ctx.directoryNote = "";
    return note;
  }

  return { inWorkspace, setDirectory, restoreDirectory, takeDirectoryNote };
}
