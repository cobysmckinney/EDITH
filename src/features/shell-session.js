// Persistent shell per chat. On Windows, run_shell runs in one long-lived
// PowerShell session per agent (src/ps-session.js; PowerShell 7 when
// installed, else Windows PowerShell 5.1), so variables,
// functions, modules, PSSessions and the location persist between calls.
// fresh: true runs a one-off process as before. On Linux and macOS every
// call stays a one-off bash process.
//
// Lifecycle: the session starts on the first run_shell call, restarts after
// shell_session reset or a command that could not be stopped, is reset when
// the conversation is reset (/new: a new conversation starts from a clean
// shell), and is closed when the agent quits.
import { chatPowerShellSession } from "../ps-session.js";
import { runShellTool } from "../shell.js";

const persistent = process.platform === "win32";

export const SHELL_SESSION_TOOL_DEFINITION = {
  type: "function",
  // The chat's session is the chat's: subagents never reset it.
  subagents: false,
  function: {
    name: "shell_session",
    description:
      "Inspect or restart this chat's persistent PowerShell session used by run_shell. " +
      "status reports whether it is running, its current location, PowerShell version, " +
      "loaded modules, open PSSessions and age. reset ends it (variables, functions, " +
      "modules, PSSessions and location are discarded); the next run_shell call starts " +
      "a fresh session in the workspace.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "reset"], description: "status or reset." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
};

// This chat's PowerShell session (also used by run_remote for cached PSSessions).
export const sessionFor = chatPowerShellSession;

export async function runShellInSession(args = {}, context = {}) {
  const { fresh, ...shellArgs } = args ?? {};
  if (!persistent || fresh === true || !context.state) {
    const result = await runShellTool(shellArgs, context);
    if (persistent && fresh === true) result.session = "one-off";
    return result;
  }
  return sessionFor(context.state).run(shellArgs, context);
}

// Where a run_shell call without cwd starts, for the approval checks (the
// `location` hook): the session's current location, which Set-Location in
// an earlier call may have moved out of the workspace. A one-off run and the
// first call of a chat start in the workspace.
export function runShellLocation(args = {}, { state } = {}) {
  if (!persistent || args?.fresh === true || !state?.session) return undefined;
  return state.session.location;
}

export async function shellSessionTool(args = {}, context = {}) {
  const action = args?.action;
  if (action !== "status" && action !== "reset") return { error: 'shell_session action must be "status" or "reset".' };
  if (!persistent) return { persistent: false, note: "Every run_shell call runs in a new bash process; nothing persists between calls." };
  const state = context.state ?? {};
  if (action === "status") {
    return state.session ? state.session.status() : {
      persistent: true, running: false, note: "No session yet; the first run_shell call starts one in the workspace.",
    };
  }
  const ended = state.session ? await state.session.reset() : { ended: false };
  return {
    reset: true,
    ended_running_session: Boolean(ended?.ended),
    note: "The next run_shell call starts a fresh PowerShell session in the workspace.",
  };
}

async function closeSession(state) {
  const session = state?.session;
  if (!session) return;
  state.session = null;
  await session.dispose();
}

export default {
  name: "shell-session",
  present: { shell_session: { label: "Checking shell session" } },
  // Without a persistent session there is nothing to inspect or reset, so the
  // tool is not offered where every call is its own process.
  definitions: persistent ? [SHELL_SESSION_TOOL_DEFINITION] : [],
  readOnly: [],
  handlers: { run_shell: runShellInSession, shell_session: shellSessionTool },
  location: { run_shell: runShellLocation },
  guidance: persistent
    ? "Shell: run_shell keeps one PowerShell session per chat, so variables, functions, imported modules, PSSessions " +
      "and Set-Location persist between calls (ErrorActionPreference is Stop at the start of each call). Use fresh: true " +
      "for an isolated one-off process and shell_session {action: \"status\"|\"reset\"} to inspect or restart the session. " +
      "If a result has session_reset, earlier state is gone. When output is shortened, full_output_path holds all of it: " +
      "page it with read_file or search_files instead of re-running."
    : "Shell: when run_shell output is shortened, full_output_path holds all of it: page it with read_file or search_files instead of re-running.",
  createState: () => ({ session: null }),
  resetState: closeSession,
  // The next run_shell call starts a session in the chat's new folder.
  workspaceChanged: closeSession,
  disposeState: closeSession,
};
