// What Orion's DPAPI-protected stores share: a PowerShell child (PowerShell 7
// when installed, else Windows PowerShell 5.1; src/windows-system.js) that is
// handed its secret on stdin (never on a command line or in the environment)
// and the ACL that restricts a file or folder to the current Windows user.
//
// Used by stored host credentials (src/credentials.js, Windows admin pack),
// by the Microsoft 365 sign-in store (src/graph/token-store.js) and by saved
// API keys (src/key-store.js), which exist on every platform. This module
// therefore imports nothing from the pack.
import { spawn, spawnSync } from "node:child_process";
import { POWERSHELL_EXECUTABLE, powerShellArguments } from "./shell.js";
import { shellEnvironment } from "./shell-environment.js";

const STORE_TIMEOUT_MS = 30_000;

// Restricts a path to the current user (inheritance removed). Windows
// PowerShell 5.1's FileInfo and DirectoryInfo have SetAccessControl; in
// PowerShell 7 (.NET) it is the static FileSystemAclExtensions method.
export const ACL_FUNCTION = String.raw`
function Protect-StorePath([string]$Path, [bool]$Directory) {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if ($Directory) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  } else {
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
  }
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule($rule)
  # Only the DACL is written (Set-Acl with a new object would also try the SACL).
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSObject.Methods['SetAccessControl']) { $item.SetAccessControl($acl) }
  else {
    if (-not ('System.IO.FileSystemAclExtensions' -as [type])) { Add-Type -AssemblyName System.IO.FileSystem.AccessControl }
    [System.IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)
  }
}
`;

// Loads [Security.Cryptography.ProtectedData]: in PowerShell 7 (.NET) it is
// its own assembly, shipped with pwsh; in Windows PowerShell 5.1 it is in
// System.Security. Both editions make the same DPAPI call, so what one
// sealed the other opens.
const PROTECTED_DATA_FUNCTION = String.raw`
function Import-StoreProtection {
  if ('System.Security.Cryptography.ProtectedData' -as [type]) { return }
  try { Add-Type -AssemblyName System.Security.Cryptography.ProtectedData } catch { }
  if (-not ('System.Security.Cryptography.ProtectedData' -as [type])) { Add-Type -AssemblyName System.Security }
}
`;

// Only constant PowerShell fragments belong here. Paths, names and secret
// values are supplied on stdin. A Graph write already targets a new file
// and moves it under the sign-in lock, so it needs no second temporary file.
export const STORED_MARKER = "edith-stored";

export function writeSecretScript(action, { direct = false, credential = false } = {}) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${ACL_FUNCTION}
${credential ? "" : PROTECTED_DATA_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
${direct ? "" : "$temporary = $null"}
try {
${credential ? "" : "  Import-StoreProtection"}
  if (-not (Test-Path -LiteralPath $request.directory)) { New-Item -ItemType Directory -Path $request.directory -Force | Out-Null }
  Protect-StorePath $request.directory $true
${action}
  [Console]::Out.Write('${STORED_MARKER}')
} catch {
  [Console]::Error.Write($_.Exception.Message)
${direct ? "" : "  if ($temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }"}
  exit 1
}
`;
}

export function readSecretScript(action) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${PROTECTED_DATA_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  Import-StoreProtection
${action}
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;
}

// JSON for a PowerShell child's stdin. ASCII only: Windows PowerShell
// decodes redirected stdin with the OEM code page, which would silently turn
// "ä" or "€" into different characters.
export function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u0080-￿]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Runs a script with `input` on stdin. Resolves { code, stdout, stderr };
// each stream keeps its last maxOutputChars characters.
export function runWithStdin(script, input, { timeoutMs = STORE_TIMEOUT_MS, spawnProcess = spawn, maxOutputChars = 4000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnProcess(POWERSHELL_EXECUTABLE, powerShellArguments(script), { env: shellEnvironment(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) { resolve({ code: -1, stdout: "", stderr: error.message }); return; }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = (stdout + chunk).slice(-maxOutputChars); });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-maxOutputChars); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });
}

// runWithStdin for the synchronous stores (saved API keys are read where
// the configuration is, which is synchronous). Same result shape.
export function runWithStdinSync(script, input, { timeoutMs = STORE_TIMEOUT_MS, spawnProcessSync = spawnSync, maxOutputChars = 4000 } = {}) {
  let result;
  try {
    result = spawnProcessSync(POWERSHELL_EXECUTABLE, powerShellArguments(script), { env: shellEnvironment(), windowsHide: true, input, encoding: "utf8",
      timeout: timeoutMs, maxBuffer: Math.max(maxOutputChars * 4, 1_000_000) });
  } catch (error) { return { code: -1, stdout: "", stderr: error.message }; }
  const tail = (text) => String(text ?? "").slice(-maxOutputChars);
  if (result.error) return { code: -1, stdout: tail(result.stdout), stderr: result.error.message };
  return { code: result.status ?? -1, stdout: tail(result.stdout), stderr: tail(result.stderr) };
}
