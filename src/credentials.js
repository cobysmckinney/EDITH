// DPAPI-protected Windows credentials for remote hosts, in the main process.
//
// A credential is collected by the UI's secure prompt (never typed into chat,
// never sent to the model), then handed to a powershell.exe child over stdin
// (never on the command line or in the environment). PowerShell builds a
// PSCredential and Export-Clixml writes it to ~/.edith/credentials/<ref>.xml:
// the password is a SecureString encrypted with current-user DPAPI, so only
// this Windows account on this machine can decrypt it. The folder and file
// get a protected ACL that grants only the current user.
//
// The model only ever sees the credential_ref name. Remote scripts load the
// file by path with Import-Clixml inside PowerShell and never print it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { POWERSHELL_EXECUTABLE, powerShellArguments } from "./shell.js";
import { CREDENTIAL_REF_PATTERN } from "./hosts.js";
import { psQuote } from "./powershell-quote.js";

export const CREDENTIALS_DIR = join(CONFIG_DIR, "credentials");
export const MAX_USERNAME_CHARS = 256;
export const MAX_PASSWORD_CHARS = 1024;
const STORE_TIMEOUT_MS = 30_000;

export function credentialPath(ref, directory = CREDENTIALS_DIR) {
  if (typeof ref !== "string" || !CREDENTIAL_REF_PATTERN.test(ref)) throw new Error("Invalid credential_ref.");
  return join(directory, `${ref}.xml`);
}

export function hasCredential(ref, directory = CREDENTIALS_DIR) {
  try { return statSync(credentialPath(ref, directory)).isFile(); } catch { return false; }
}

// Identifies the credential file stored under `ref` as it is now, without
// reading it: storing the credential again (a new file replaces the old one)
// or removing it changes the stamp. "" when nothing is stored.
export function credentialStamp(ref, directory = CREDENTIALS_DIR) {
  try {
    const stats = statSync(credentialPath(ref, directory), { bigint: true });
    return `${stats.ino}.${stats.mtimeNs}.${stats.size}`;
  } catch { return ""; }
}

// Validates the secure prompt's answer: { username, password } with plain
// strings, no control characters in the user name. Returns a fresh object
// with only those two fields, or throws (without echoing the values).
export function validateCredentialAnswer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid credential answer.");
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("username") || !keys.includes("password")) throw new Error("Invalid credential answer.");
  const { username, password } = value;
  if (typeof username !== "string" || !username.trim() || username.length > MAX_USERNAME_CHARS || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new Error(`Enter a user name (up to ${MAX_USERNAME_CHARS} characters, e.g. DOMAIN\\admin or admin@corp.example).`);
  }
  if (typeof password !== "string" || !password.length || password.length > MAX_PASSWORD_CHARS || password.includes("\0")) {
    throw new Error(`Enter a password (up to ${MAX_PASSWORD_CHARS} characters).`);
  }
  return { username: username.trim(), password };
}

// Restricts a path to the current user (inheritance removed).
export const ACL_FUNCTION = String.raw`
function Protect-EdithPath([string]$Path, [bool]$Directory) {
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
  (Get-Item -LiteralPath $Path -Force).SetAccessControl($acl)
}
`;

// Reads { path, directory, username, password } as JSON from stdin.
const STORE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${ACL_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$temporary = $null
try {
  if (-not (Test-Path -LiteralPath $request.directory)) { New-Item -ItemType Directory -Path $request.directory -Force | Out-Null }
  Protect-EdithPath $request.directory $true
  $secure = ConvertTo-SecureString -String ([string]$request.password) -AsPlainText -Force
  $request.password = $null
  $credential = New-Object System.Management.Automation.PSCredential([string]$request.username, $secure)
  $temporary = $request.path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  $credential | Export-Clixml -LiteralPath $temporary -Force
  Protect-EdithPath $temporary $false
  Move-Item -LiteralPath $temporary -Destination $request.path -Force
  Protect-EdithPath $request.path $false
  [Console]::Out.Write('edith-stored')
} catch {
  [Console]::Error.Write($_.Exception.Message)
  if ($temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
  exit 1
}
`;

// JSON for a powershell.exe child's stdin. ASCII only: Windows PowerShell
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
      child = spawnProcess(POWERSHELL_EXECUTABLE, powerShellArguments(script), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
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

// Stores { username, password } under `ref`. Resolves { stored: true, ref }
// or { error }. The error never contains the password or user name.
export async function storeCredential(ref, answer, { directory = CREDENTIALS_DIR, platform = process.platform, spawnProcess } = {}) {
  if (platform !== "win32") return { error: "Stored WinRM credentials need Windows (DPAPI)." };
  let path;
  let credential;
  try { path = credentialPath(ref, directory); credential = validateCredentialAnswer(answer); }
  catch (error) { return { error: error.message }; }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const input = asciiJson({ path, directory, username: credential.username, password: credential.password });
  const result = await runWithStdin(STORE_SCRIPT, input, { spawnProcess });
  if (result.code !== 0 || !result.stdout.includes("edith-stored") || !existsSync(path)) {
    const detail = String(result.stderr || "").replaceAll(credential.password, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 300);
    return { error: `The credential could not be stored${detail ? `: ${detail}` : "."}` };
  }
  return { stored: true, ref };
}

export function removeCredential(ref, directory = CREDENTIALS_DIR) {
  const path = credentialPath(ref, directory);
  const existed = existsSync(path);
  rmSync(path, { force: true });
  return existed;
}

// PowerShell that loads the credential into $variable inside the calling
// script, by path only. The caller never writes the variable to output.
export function credentialLoadScript(ref, variable = "edithCredential", directory = CREDENTIALS_DIR) {
  const path = credentialPath(ref, directory);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new Error("Invalid variable name.");
  return `$${variable} = Import-Clixml -LiteralPath ${psQuote(path)}`;
}
