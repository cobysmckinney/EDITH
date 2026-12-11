// Admin rights helper (Windows): run_shell_elevated runs approved commands
// in one elevated PowerShell session per chat, started on first use after
// the user answers one UAC prompt (src/elevation.js has the launch, security
// checks and the runElevated API for other features).
//
// run_shell_elevated is a separate tool rather than an `elevated: true`
// parameter on run_shell: its definition carries `alwaysConfirm` (every call
// asks, whatever CONFIRM_TOOLS or approval rules say; deny rules still win)
// and `elevated` (the approval prompt shows "Runs as Administrator"), so the
// approval rules for normal run_shell never apply to elevated commands.
//
// Lifecycle: the session closes after ADMIN_IDLE_MINUTES (config, default 15)
// without commands, on admin_session close, on /new, and when the chat quits.
import {
  runElevated, elevatedSessionStatus, elevatedSessionLocation, closeElevatedSession, createElevationState, disposeElevationState,
} from "../elevation.js";
import { powerShellHost } from "../windows-system.js";

// The PowerShell the elevated session runs: PowerShell 7 when installed.
const ELEVATED_SHELL = powerShellHost().edition === "core" ? "PowerShell 7 (pwsh)" : "Windows PowerShell 5.1";

const RUN_SHELL_ELEVATED_DEFINITION = {
  type: "function",
  alwaysConfirm: true,
  elevated: true,
  // Checked and shown like run_shell; subagents never run anything elevated.
  shellCommand: "local",
  subagents: false,
  function: {
    name: "run_shell_elevated",
    description:
      `Run a PowerShell command as Administrator, in this chat's elevated ${ELEVATED_SHELL} session. ` +
      "Use it only after a normal run_shell command failed for lack of admin rights (Access is denied, " +
      "requires elevation, administrator privileges) or when the task clearly cannot work without them. " +
      "Every call needs the user's approval; the first call in a session also shows a Windows UAC prompt. " +
      "Variables, functions, modules and location persist between calls until the session closes. " +
      "Same result shape as run_shell.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "PowerShell command or script to run as Administrator." },
        timeout_ms: { type: "integer", description: "Timeout in milliseconds (same limits as run_shell)." },
        cwd: { type: "string", description: "Working directory for this command (optional)." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

const ADMIN_SESSION_DEFINITION = {
  type: "function",
  subagents: false,
  function: {
    name: "admin_session",
    description: "Inspect or close this chat's elevated (Administrator) PowerShell session used by run_shell_elevated. " +
      "status reports whether it is running, its PID, location and idle timeout; close ends it (do this when the " +
      "admin work is done).",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: ["status", "close"], description: "status or close." } },
      required: ["action"],
      additionalProperties: false,
    },
  },
};

function runShellElevatedTool(args = {}, context = {}) {
  return runElevated(context.state, args?.command, { signal: context.signal, timeoutMs: args?.timeout_ms, cwd: args?.cwd, onOutput: context.onOutput });
}

async function adminSessionTool(args = {}, context = {}) {
  const action = args?.action;
  if (action === "status") return elevatedSessionStatus(context.state);
  if (action === "close") {
    const result = await closeElevatedSession(context.state, "user");
    return result.closed
      ? { closed: true, note: "The elevated session ended; the next run_shell_elevated call asks for UAC consent again." }
      : { closed: false, note: "No elevated session was running." };
  }
  return { error: 'admin_session action must be "status" or "close".' };
}

export default {
  name: "elevation",
  present: {
    run_shell_elevated: { label: "Running as Administrator" }, admin_session: { label: "Checking admin session" },
  },
  platforms: ["win32"],
  group: {
    id: "admin",
    title: "Administrator commands",
    summary: "Load only after a command fails with \"Access is denied\" or needs elevation: runs commands in this chat's " +
      "elevated PowerShell session (one UAC prompt; every command asks approval). Explain why admin is needed first.",
  },
  definitions: [RUN_SHELL_ELEVATED_DEFINITION, ADMIN_SESSION_DEFINITION],
  readOnly: [],
  handlers: { run_shell_elevated: runShellElevatedTool, admin_session: adminSessionTool },
  // The approval checks resolve an elevated command's relative paths in the
  // elevated session's current location.
  location: { run_shell_elevated: (args, { state }) => elevatedSessionLocation(state) },
  guidance:
    "Admin rights: prefer non-elevated commands. Only when a command fails with \"Access is denied\", \"requires elevation\" " +
      "or a similar admin-rights error (or the task cannot work without admin rights), first tell the user in a sentence or two " +
      "why administrator rights are needed, then use run_shell_elevated (each call is approved by the user; the first also " +
      "shows a UAC prompt). Never use Start-Process -Verb RunAs in run_shell. If elevation is declined, do not retry; " +
      "close the session with admin_session {action: \"close\"} when the admin work is done.",
  createState: ({ agentId, ui } = {}) => createElevationState({ agentId, ui }),
  resetState: (state) => closeElevatedSession(state, "reset"),
  // An elevated session opened in the chat's previous folder ends too.
  workspaceChanged: (state) => closeElevatedSession(state, "reset"),
  disposeState: (state) => disposeElevationState(state, "quit"),
  // The desktop's "close admin session" button (agent.closeAdminSession).
  actions: { closeAdminSession: (state) => closeElevatedSession(state, "user") },
};
