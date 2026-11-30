// Full paths of the programs that ship with Windows, for starting them.
//
// A program started by its bare name ("powershell.exe") is searched for, and
// on Windows the search begins in the current folder: a file of that name
// planted in the folder Wingman was started in would run instead. These paths
// come from %SystemRoot%, never from PATH or the working folder (as
// src/update/curl.js does for curl.exe).
import { win32 } from "node:path";

// A file in System32, for example "rundll32.exe" or "tar.exe".
export function windowsSystemTool(name, env = process.env) {
  return win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", name);
}

// Windows PowerShell 5.1, which every supported Windows has.
export function windowsPowerShell(env = process.env) {
  return windowsSystemTool(win32.join("WindowsPowerShell", "v1.0", "powershell.exe"), env);
}
