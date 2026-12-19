// check_script: checks a PowerShell script by parsing it with PowerShell's
// own parser (never running it). The parse worker is process-wide and shared
// by every chat; src/script-check.js owns it.
import { checkScript } from "../script-check.js";
import { toolDefinition, param } from "./tool-definition.js";

const CHECK_SCRIPT_DEFINITION = toolDefinition("check_script",
  "Check a PowerShell script WITHOUT running it, using PowerShell's real parser: syntax errors with line/column, "
    + "commands used (cmdlets, functions, external apps, unknown; aliases resolved), required modules and whether they are installed, "
    + "risky operations (same rules as run_shell approvals), whether administrator rights are needed, PowerShell 7 vs "
    + "Windows PowerShell 5.1 compatibility, dynamic code (Invoke-Expression, & with computed names), and PSScriptAnalyzer findings when "
    + "that module is installed. Pass a file path or the script text. Read-only.",
  {
    path: param.string("Path of a .ps1/.psm1 file to check (relative to Orion's working directory or absolute). Give path or text, not both."),
    text: param.string("Script text to check. Give path or text, not both."),
    target_version: param.string("PowerShell version the script must run on. Default: the one run_shell uses on this computer (7 when PowerShell 7 is installed, else 5.1). Pass 5.1 for a script meant for machines that still run Windows PowerShell 5.1.", { enum: ["5.1", "7"] }),
  }, null);

async function handleCheckScript(args = {}, context = {}) {
  try {
    return await checkScript(args ?? {}, { signal: context.signal });
  } catch (error) {
    if (context.signal?.aborted) throw error;
    return { error: error.message };
  }
}

export default {
  name: "script-check",
  present: { check_script: { label: "Checking script" } },
  platforms: ["win32"],
  definitions: [CHECK_SCRIPT_DEFINITION],
  readOnly: ["check_script"],
  // run_shell still blocks syntax errors when this group is unloaded.
  group: {
    id: "powershell",
    title: "PowerShell checks",
    summary: "Check syntax, compatibility and risks in a PowerShell command or file without running it.",
  },
  handlers: { check_script: handleCheckScript },
  guidance: "Before running or saving a non-trivial PowerShell script, check it with check_script and fix syntax errors, "
    + "compatibility issues and unexpected risky findings first.",
};
