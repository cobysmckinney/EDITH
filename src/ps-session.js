// A persistent PowerShell session for one agent (one desktop chat), in the
// PowerShell src/windows-system.js resolves: PowerShell 7 when installed,
// else Windows PowerShell 5.1. The host script runs in both.
//
// A long-lived pwsh.exe (or powershell.exe) runs a small host script (SESSION_HOST_SCRIPT)
// that owns a second runspace. Every run_shell command executes in that
// runspace's global scope, so variables, functions, imported modules,
// PSSessions and the current location persist between calls.
//
// Protocol:
// - Requests travel Node -> PowerShell over a private named pipe, one line of
//   base64 JSON each: {op: "run"|"status"|"stop", id, script?}. The pipe is
//   authenticated by a random token the host sends first. stdin is NUL, so
//   native programs that read input see end-of-file instead of the protocol.
// - Command output reaches Node on the host's real stdout/stderr, exactly as
//   it would from a one-off PowerShell process. When a request finishes, the host
//   writes "\n\x01EDITH-END:<id>:\n" to stderr and
//   "\n\x01EDITH-END:<id>:<base64 JSON reply>\n" to stdout. The id is random
//   per request, so command output cannot forge the end of a request.
// - Timeout and cancellation send {op: "stop"}: the host terminates processes
//   the command started (taskkill /T on its new children) and stops the
//   pipeline. If no reply arrives within the grace period, Node kills the
//   whole process tree; the next call starts a new session and the result
//   says that session state was lost.
// - One command at a time: calls are queued per session.
import { spawn } from "node:child_process";
import { killProcessTree as killTree } from "./process-tree.js";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { psQuote, psEmbeddedText } from "./powershell-quote.js";
import { recordDiagnostic } from "./diagnostics.js";
import { shellLabel, MAX_SHELL_TIMEOUT_MS, MAX_INTERNAL_TIMEOUT_MS } from "./constants.js";
import { shellEnvironment } from "./shell-environment.js";
import { workspaceDirectory } from "./workspace.js";
import { readSavedConfig } from "./config.js";
import { DEFAULT_SHELL_IDLE_MINUTES, readSetting } from "./settings-registry.js";
import {
  POWERSHELL_EXECUTABLE, POWERSHELL_PREAMBLE, STOPPED_EARLY_MESSAGE, createShellCapture, fullOutputHeader, normalizeShellTimeout,
  liveShellOutput, resolveShellCwd, runShellTool, validateShellCommand,
} from "./shell.js";

export const SESSION_STOP_GRACE_MS = 5_000;

// The highest timeout_ms a command may have: 300 s unless an internal caller
// raised it (bounded by MAX_INTERNAL_TIMEOUT_MS).
function sessionTimeoutLimit(maxTimeoutMs) {
  if (!Number.isFinite(maxTimeoutMs) || maxTimeoutMs <= MAX_SHELL_TIMEOUT_MS) return MAX_SHELL_TIMEOUT_MS;
  return Math.min(Math.round(maxTimeoutMs), MAX_INTERNAL_TIMEOUT_MS);
}
export const SESSION_STARTUP_TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 15_000;
const STDERR_MARKER_WAIT_MS = 1_000;
const EXIT_WAIT_MS = 5_000;
const END_MARKER = "\n\u0001EDITH-END:";
const STARTUP_STDERR_CHARS = 2_000;

// Runs inside pwsh.exe or powershell.exe. Kept free of backticks and "${" so it can live
// in a raw template literal. Reads its settings from WINGMAN_PS_CONFIG and
// removes both environment variables so child processes never inherit them.
export const SESSION_HOST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$edithUtf8 = New-Object System.Text.UTF8Encoding $false
try { [Console]::OutputEncoding = $edithUtf8 } catch { }
# PowerShell 7.2+: plain text, no ANSI colour codes, in what Wingman reads
# ($PSStyle is one per process, so this covers the session runspace too).
try { if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' } } catch { }
$edithStdout = [Console]::OpenStandardOutput()
$edithStderr = [Console]::OpenStandardError()
$edithConfig = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:WINGMAN_PS_CONFIG)) | ConvertFrom-Json
Remove-Item -LiteralPath Env:WINGMAN_PS_CONFIG, Env:WINGMAN_PS_BOOT -ErrorAction SilentlyContinue
$edithMark = [string][char]10 + [char]1 + 'EDITH-END:'
$edithFlags = [Reflection.BindingFlags]'Instance,NonPublic,Public'
# The console host creates its stdout writer the first time it writes, with
# the console encoding of that moment, and keeps it. Create it now, as UTF-8:
# had the first command with output changed [Console]::OutputEncoding first,
# all later PowerShell output of the session would arrive in that encoding.
# The property is internal to the console host (Windows PowerShell 5.1 and
# PowerShell 7 both have it); where it is missing this does nothing.
try {
  $edithConsoleHost = $Host.GetType().GetProperty('ExternalHost', $edithFlags).GetValue($Host)
  [void]$edithConsoleHost.GetType().GetProperty('OutputSerializer', $edithFlags).GetValue($edithConsoleHost)
} catch { }

# Renders error records like the console host (message, position, category,
# error id), but never shows Wingman's wrapper script: a position inside the
# wrapper (Write-Error at the command's top level, a parse error) is left out,
# and a command name prefix is shown only for real commands and functions.
# Installed as the first ErrorRecord view of the session runspace, so errors
# still flow through Out-Default (in order with other output), and native
# programs keep writing straight to the inherited stdout/stderr.
$edithErrorView = @'
& {
  param($Record)
  $inv = $Record.InvocationInfo
  $lines = New-Object System.Collections.Generic.List[string]
  $name = $null
  if ($null -ne $inv -and $null -ne $inv.MyCommand -and [string]$inv.MyCommand.CommandType -ne 'Script' -and [string]$inv.MyCommand.Name) { $name = [string]$inv.MyCommand.Name }
  $message = $Record.ToString()
  if ($name) { $lines.Add($name + ' : ' + $message) } else { $lines.Add($message) }
  if ($null -ne $inv -and $inv.ScriptLineNumber -gt 0 -and ([string]$inv.Line) -notmatch '__edith_' -and ([string]$inv.PositionMessage)) { $lines.Add([string]$inv.PositionMessage) }
  if ($null -ne $Record.CategoryInfo) { $lines.Add('    + CategoryInfo          : ' + $Record.CategoryInfo.ToString()) }
  if ($Record.FullyQualifiedErrorId) { $lines.Add('    + FullyQualifiedErrorId : ' + $Record.FullyQualifiedErrorId) }
  ($lines -join [Environment]::NewLine) + [Environment]::NewLine
} $_
'@

function New-EdithSessionState {
  $iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
  try {
    $control = [System.Management.Automation.CustomControl]::Create().StartEntry().AddScriptBlockExpressionBinding($edithErrorView).EndEntry().EndControl()
    $control.OutOfBand = $true
    $views = New-Object 'System.Collections.Generic.List[System.Management.Automation.FormatViewDefinition]'
    $views.Add((New-Object System.Management.Automation.FormatViewDefinition 'ErrorInstance', $control))
    $definition = New-Object System.Management.Automation.ExtendedTypeDefinition 'System.Management.Automation.ErrorRecord', $views
    $builtIn = @($iss.Formats)
    $iss.Formats.Clear()
    $iss.Formats.Add((New-Object System.Management.Automation.Runspaces.SessionStateFormatEntry $definition))
    foreach ($entry in $builtIn) { $iss.Formats.Add($entry) }
  } catch { }
  return $iss
}

function Write-EdithBytes($Stream, [string]$Text) {
  $bytes = $edithUtf8.GetBytes($Text)
  $Stream.Write($bytes, 0, $bytes.Length)
  $Stream.Flush()
}

# The end markers go out as UTF-8 bytes on the process's own stdout and
# stderr, not through [Console]::Out: a command can change
# [Console]::OutputEncoding, and a marker written as UTF-16 is one Wingman never
# finds (the call then waits for its timeout and the session is ended).
function Send-EdithReply([string]$Id, $Payload) {
  $json = ConvertTo-Json -InputObject $Payload -Compress -Depth 5
  $data = [Convert]::ToBase64String($edithUtf8.GetBytes($json))
  try { [Console]::Error.Flush(); [Console]::Out.Flush() } catch { }
  Write-EdithBytes $edithStderr ($edithMark + $Id + ':' + [char]10)
  Write-EdithBytes $edithStdout ($edithMark + $Id + ':' + $data + [char]10)
}

function ConvertFrom-EdithLine([string]$Line) {
  try { return ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Line)) | ConvertFrom-Json) } catch { return $null }
}

function Receive-EdithLine {
  try { $line = $global:edithPending.GetAwaiter().GetResult() } catch { $line = $null }
  if ($null -ne $line) { $global:edithPending = $edithReader.ReadLineAsync() }
  return $line
}

function Get-EdithLocation {
  try { return $edithRunspace.SessionStateProxy.Path.CurrentFileSystemLocation.ProviderPath } catch { return $null }
}

# Whether the session's current location is a folder. After Set-Location to a
# registry key (or Cert:, Env:, ...) relative paths no longer name files.
function Test-EdithFileSystemLocation {
  try { return [string]$edithRunspace.SessionStateProxy.Path.CurrentLocation.Provider.Name -eq 'FileSystem' } catch { return $false }
}

# A private field of the console host, by either of its names: Windows
# PowerShell 5.1 names it 'name', PowerShell 7 '_name'.
function Get-EdithHostField($Type, [string]$Name) {
  $field = $Type.GetField($Name, $edithFlags)
  if ($null -eq $field) { $field = $Type.GetField('_' + $Name, $edithFlags) }
  return $field
}

# The code passed to 'exit' by the last command, or null. 'exit' in a hosted
# pipeline asks the console host to exit later; read and clear that request.
function Read-EdithExitRequest {
  try {
    $consoleHost = $Host.GetType().GetProperty('ExternalHost', $edithFlags).GetValue($Host)
    $type = $consoleHost.GetType()
    $called = Get-EdithHostField $type 'setShouldExitCalled'
    if (-not $called.GetValue($consoleHost)) { return $null }
    $codeField = Get-EdithHostField $type 'exitCodeFromRunspace'
    $code = [int]$codeField.GetValue($consoleHost)
    $called.SetValue($consoleHost, $false)
    $codeField.SetValue($consoleHost, 0)
    return $code
  } catch { return $null }
}

# Terminates the process trees of children this host started since $Since
# (the cancelled command's native programs), leaving conhost and processes
# started by earlier commands alone.
function Stop-EdithChildren([datetime]$Since) {
  $ErrorActionPreference = 'Continue'
  try { $children = @(Get-CimInstance -ClassName Win32_Process -Filter ('ParentProcessId = ' + $PID)) } catch { return }
  foreach ($child in $children) {
    if ($child.Name -eq 'conhost.exe') { continue }
    if ($null -ne $child.CreationDate -and $child.CreationDate -lt $Since) { continue }
    try {
      $info = New-Object System.Diagnostics.ProcessStartInfo ([IO.Path]::Combine([Environment]::SystemDirectory, 'taskkill.exe')), ('/PID ' + $child.ProcessId + ' /T /F')
      $info.UseShellExecute = $false
      $info.CreateNoWindow = $true
      $info.RedirectStandardOutput = $true
      $info.RedirectStandardError = $true
      $killer = [System.Diagnostics.Process]::Start($info)
      [void]$killer.WaitForExit(5000)
    } catch { }
  }
}

function Invoke-EdithRun($Request) {
  # An earlier command may have changed the console's output code page (chcp
  # in a child, or [Console]::OutputEncoding). Native programs write in that
  # code page, so every command starts from UTF-8 again, as a one-off run does.
  try { [Console]::OutputEncoding = $edithUtf8 } catch { }
  $ps = [powershell]::Create()
  $ps.Runspace = $edithRunspace
  [void]$ps.AddScript([string]$Request.script, $false)
  # Like the console host: errors render through Out-Default to stderr (with
  # the session's error view), and native programs write straight to the
  # inherited stdout/stderr.
  $ps.Commands.Commands[0].MergeMyResults([System.Management.Automation.Runspaces.PipelineResultTypes]::Error, [System.Management.Automation.Runspaces.PipelineResultTypes]::Output)
  [void]$ps.AddCommand('Out-Default')
  $since = [DateTime]::Now.AddMilliseconds(-250)
  $async = $ps.BeginInvoke()
  $stopped = $false
  while (-not $async.IsCompleted) {
    $handles = [System.Threading.WaitHandle[]]@($async.AsyncWaitHandle, ([IAsyncResult]$global:edithPending).AsyncWaitHandle)
    if ([System.Threading.WaitHandle]::WaitAny($handles) -ne 1) { continue }
    $line = Receive-EdithLine
    if ($null -eq $line) { Stop-EdithChildren $since; [System.Diagnostics.Process]::GetCurrentProcess().Kill() }
    $control = ConvertFrom-EdithLine $line
    if ($null -ne $control -and $control.op -eq 'stop' -and $control.id -eq $Request.id -and -not $stopped) {
      $stopped = $true
      Stop-EdithChildren $since
      [void]$ps.BeginStop($null, $null)
    }
  }
  $failure = $null
  try { [void]$ps.EndInvoke($async) } catch { $failure = $_.Exception }
  $requested = Read-EdithExitRequest
  $wrapperCode = $null
  try {
    $wrapperCode = $edithRunspace.SessionStateProxy.GetVariable('__edith_exit')
    $edithRunspace.SessionStateProxy.PSVariable.Remove('__edith_exit')
  } catch { }
  $exitCode = 1
  if ($stopped) { $exitCode = $null }
  elseif ($null -ne $failure) {
    while ($failure -is [System.Management.Automation.MethodInvocationException] -and $null -ne $failure.InnerException) { $failure = $failure.InnerException }
    [Console]::Error.WriteLine($failure.Message)
  }
  elseif ($null -ne $requested) { $exitCode = $requested }
  elseif ($null -ne $wrapperCode) { $exitCode = [int]$wrapperCode }
  # The wrapper did not reach its end though nothing failed or stopped it: a
  # break to a label that no loop has gets past the wrapper's own loop.
  else { [Console]::Error.WriteLine('The command ended before it finished (for example a break to a label that no enclosing loop has); the statements after that point did not run.') }
  $ps.Dispose()
  return @{ exit_code = $exitCode; stopped = $stopped; cwd = (Get-EdithLocation); filesystem = (Test-EdithFileSystemLocation) }
}

function Get-EdithStatus {
  $ps = [powershell]::Create()
  $ps.Runspace = $edithRunspace
  [void]$ps.AddCommand('Get-Module')
  $modules = @($ps.Invoke() | ForEach-Object { [string]$_.Name })
  $ps.Commands.Clear()
  [void]$ps.AddCommand('Get-PSSession')
  $remote = @($ps.Invoke() | ForEach-Object { [string]$_.ComputerName + ' (' + [string]$_.State + ')' })
  $ps.Dispose()
  return @{ cwd = (Get-EdithLocation); ps_version = $PSVersionTable.PSVersion.ToString(); modules = $modules; ps_sessions = $remote }
}

# A loader that already connected and authenticated (the elevated helper,
# src/elevation.js) leaves $edithPipe and $edithReader set.
if ($null -eq $edithReader) {
  $edithPipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', [string]$edithConfig.pipe, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)
  $edithPipe.Connect(15000)
  $edithHello = $edithUtf8.GetBytes([string]$edithConfig.token + [char]10)
  $edithPipe.Write($edithHello, 0, $edithHello.Length)
  $edithPipe.Flush()
  $edithReader = New-Object System.IO.StreamReader($edithPipe, $edithUtf8)
}

$edithRunspace = [runspacefactory]::CreateRunspace($Host, (New-EdithSessionState))
$edithRunspace.ThreadOptions = [System.Management.Automation.Runspaces.PSThreadOptions]::ReuseThread
$edithRunspace.Open()
$edithInit = [powershell]::Create()
$edithInit.Runspace = $edithRunspace
[void]$edithInit.AddCommand('Set-Location').AddParameter('LiteralPath', [string]$edithConfig.cwd)
[void]$edithInit.Invoke()
$edithInit.Commands.Clear()
[void]$edithInit.AddScript('$ProgressPreference = ''SilentlyContinue''; $PSNativeCommandUseErrorActionPreference = $false; $OutputEncoding = New-Object System.Text.UTF8Encoding $false', $false)
[void]$edithInit.Invoke()
$edithInit.Dispose()

$global:edithPending = $edithReader.ReadLineAsync()
$edithIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$edithElevated = ([Security.Principal.WindowsPrincipal]$edithIdentity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Send-EdithReply ([string]$edithConfig.token) @{ ready = $true; pid = $PID; ps_version = $PSVersionTable.PSVersion.ToString(); cwd = (Get-EdithLocation); elevated = $edithElevated; user_sid = $edithIdentity.User.Value }
while ($true) {
  $line = Receive-EdithLine
  if ($null -eq $line) { break }
  $request = ConvertFrom-EdithLine $line
  if ($null -eq $request -or $request.op -eq 'stop') { continue }
  try {
    if ($request.op -eq 'run') { $reply = Invoke-EdithRun $request }
    elseif ($request.op -eq 'status') { $reply = Get-EdithStatus }
    else { $reply = @{ error = 'Unknown session operation.' } }
  } catch { $reply = @{ error = 'Wingman session host error: ' + $_.Exception.Message } }
  Send-EdithReply ([string]$request.id) $reply
}
# The pipe closed: Wingman ended this session. Ending only this process (not
# its tree) leaves programs that earlier commands started, as a one-off
# PowerShell process would; a clean runspace shutdown here takes seconds.
[System.Diagnostics.Process]::GetCurrentProcess().Kill()
`;

// Loads SESSION_HOST_SCRIPT from the environment so the command line stays
// short. -Command (not -EncodedCommand) keeps the console host's error output
// as live text instead of CLIXML buffered until the process exits.
const HOST_LOADER = "iex ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:WINGMAN_PS_BOOT)))";

// Same exit-code rules as buildPowerShellScript in shell.js, but in the
// session's global scope and without exiting: native exit code if set, else 1
// when the last statement failed or a terminating error occurred, else 0.
// ErrorActionPreference is Stop at the start of every call.
//
// The command runs as a script block created from its own text and
// dot-sourced (so it still runs in the global scope): error positions then
// count lines and characters within the command, as in a console, instead of
// within this wrapper. Its success ($?) is taken by a statement appended after
// the command's last line. A terminating error is emitted as its ErrorRecord;
// the host's error formatter (SESSION_ERROR_FILTER) renders it. The one-pass
// loop around the command catches a break or continue that has no loop of its
// own (see STOPPED_EARLY_MESSAGE in shell.js).
export function buildSessionScript(command, cwd) {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    ...POWERSHELL_PREAMBLE,
    "$ErrorActionPreference = 'Stop'",
    "$global:LASTEXITCODE = 0",
    "$global:__edith_ok = $true",
    "try {",
    ...(cwd ? [`Set-Location -LiteralPath ${psQuote(cwd)}`] : []),
    "try { [Environment]::CurrentDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath } catch { }",
    `  $__edith_text = ${psEmbeddedText(command)}`,
    "  try { $__edith_block = [ScriptBlock]::Create($__edith_text + [Environment]::NewLine + [Environment]::NewLine + '$__edith_ok = $?') }",
    "  catch { $__edith_parse = $_.Exception; while ($null -ne $__edith_parse.InnerException) { $__edith_parse = $__edith_parse.InnerException }; throw $__edith_parse }",
    "  $global:__edith_done = $false",
    "  do { . $__edith_block; $global:__edith_done = $true } while ($false)",
    `  if (-not $global:__edith_done) { $global:__edith_exit = 1; [Console]::Error.WriteLine(${psQuote(STOPPED_EARLY_MESSAGE)}) }`,
    "  elseif ($LASTEXITCODE) { $global:__edith_exit = $LASTEXITCODE } elseif (-not $global:__edith_ok) { $global:__edith_exit = 1 } else { $global:__edith_exit = 0 }",
    "} catch {",
    "  $global:__edith_exit = 1",
    "  [Console]::Error.Write(($_ | Out-String -Width 4096))",
    "}",
    "Remove-Variable -Name __edith_ok, __edith_done, __edith_text, __edith_block, __edith_parse -Scope Global -ErrorAction Ignore",
  ].join("\n");
}

function encodeMessage(message) {
  return `${Buffer.from(JSON.stringify(message), "utf8").toString("base64")}\n`;
}

function decodePayload(text) {
  try { return JSON.parse(Buffer.from(text, "base64").toString("utf8")); } catch { return null; }
}

// Splits one output stream of the host into per-request text. Text that
// arrives while no request is waiting (late output from background
// processes) is dropped and counted: the next result says that it arrived.
// The last marker-length characters are held back so a marker split across
// chunks is still recognised.
export function createMarkerReader(stream) {
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let target = null;
  let idleChars = 0;

  function feed(text) {
    let rest = carry + text;
    carry = "";
    while (rest && target) {
      const marker = `${END_MARKER}${target.id}:`;
      const at = rest.indexOf(marker);
      if (at < 0) {
        const keep = Math.min(rest.length, marker.length - 1);
        if (rest.length > keep) target.onText(rest.slice(0, rest.length - keep));
        carry = rest.slice(rest.length - keep);
        return;
      }
      if (at > 0) target.onText(rest.slice(0, at));
      const end = rest.indexOf("\n", at + marker.length);
      if (end < 0) { carry = rest.slice(at); return; }
      const current = target;
      target = null;
      current.onMarker(rest.slice(at + marker.length, end));
      rest = rest.slice(end + 1);
    }
    // No request is waiting for this text. An end marker that arrives after
    // its request was given up on is the host's own, not a program's output.
    if (!rest.includes(END_MARKER)) idleChars += rest.length;
  }

  stream?.on("data", (chunk) => feed(decoder.write(chunk)));
  stream?.on("error", () => {});
  return {
    expect(next) { target = next; carry = ""; },
    // How many characters arrived while no request was waiting, since the
    // last call.
    takeIdleChars() { const count = idleChars; idleChars = 0; return count; },
    // Stops routing text; held-back text goes to the current target.
    release() {
      const current = target;
      target = null;
      if (current && carry && !carry.startsWith(END_MARKER)) current.onText(carry);
      carry = "";
    },
  };
}

// Resolves with true when `promise` settles first, false after `ms`. The
// timer is cleared either way, so it never holds the event loop afterwards.
async function settlesWithin(promise, ms) {
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([promise.then(() => true), expired]); } finally { clearTimeout(timer); }
}

// The session host is Windows-only, so its tree is always walked by taskkill.
export function killProcessTree(pid, spawnProcess = spawn) {
  return killTree(pid, { spawnProcess, platform: "win32" });
}

// Resolves with the authenticated pipe connection: the first line a client
// sends must be the token. Clients with a wrong token are dropped; once one
// client authenticated the server is closed and any later connection that
// still slips in is dropped, so exactly one client is ever served.
export function acceptAuthenticated(server, token) {
  return new Promise((resolve) => {
    let accepted = false;
    server.on("connection", (socket) => {
      socket.on("error", () => {});
      if (accepted) { socket.destroy(); return; }
      let received = "";
      const onData = (chunk) => {
        received += chunk.toString("utf8");
        const newline = received.indexOf("\n");
        if (newline < 0) {
          if (received.length > 256) socket.destroy();
          return;
        }
        socket.off("data", onData);
        if (!accepted && received.slice(0, newline).trim() === token) {
          accepted = true;
          server.close();
          resolve(socket);
        } else socket.destroy();
      };
      socket.on("data", onData);
    });
  });
}

export function listen(server, path) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
}

export const PIPE_PREFIX = "\\\\.\\pipe\\";

// Starts the host as a child of Wingman with its stdout/stderr piped and its
// settings in the environment. Host launchers (see PowerShellSession) resolve
// with { pid, stdout, stderr, exited, kill(), handles?, onConnected?(socket),
// verify?(info) }: `exited` settles when the host process is gone, `kill()`
// ends it (bounded) and `handles` are unref'd once the session is ready.
export async function launchLocalHost({ config, cwd, spawn: spawnProcess = spawn }) {
  const child = spawnProcess(POWERSHELL_EXECUTABLE,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", HOST_LOADER], {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: shellEnvironment({
        WINGMAN_PS_BOOT: Buffer.from(SESSION_HOST_SCRIPT, "utf8").toString("base64"),
        WINGMAN_PS_CONFIG: Buffer.from(JSON.stringify(config), "utf8").toString("base64"),
      }),
    });
  const exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve); });
  return {
    pid: child.pid,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    handles: [child, child.stdout, child.stderr],
    async kill() {
      if (child.pid) await killProcessTree(child.pid, spawnProcess);
      if (!await settlesWithin(exited, EXIT_WAIT_MS)) try { child.kill("SIGKILL"); } catch { /* already gone */ }
    },
  };
}

// For the first result of a session that replaced one Wingman did not end.
const SESSION_REPLACED_NOTE = "The PowerShell session process had ended since the previous command (Wingman did not end it), so this command ran in a new session started in the workspace: variables, functions, imported modules, PSSessions and the location from earlier commands are gone.";
// Everything the session host starts shares its stdout and stderr, so Wingman
// cannot tell a background program's lines from the running command's. Two
// things it can see: the command that starts a program in the session's
// console (Start-Process -NoNewWindow; aliases start and saps, and the
// parameter shortened down to -NoN), and output that arrived between two
// commands. Each adds a note to the result, where the model reads it.
const STARTS_IN_SESSION_CONSOLE = /(?:^|[\s;|&({])(?:start-process|saps|start)(?=\s)[^\n;|]*?\s-non[a-z]*\b/i;
const SHARED_OUTPUT_NOTE = "Start-Process -NoNewWindow starts a program that writes to this session's output. If it is still running, what it writes from now on shows up in the stdout or stderr of later commands; to keep that apart, start it with -RedirectStandardOutput and -RedirectStandardError files.";

function backgroundOutputNote(chars) {
  return `A program that an earlier command left running in the background (for example with Start-Process -NoNewWindow) still writes to this session's output: ${chars.toLocaleString("en-US")} characters arrived between the previous command and this one and were not kept. Anything it wrote while this command ran is mixed into this command's stdout or stderr. To keep such output apart, start the program with -RedirectStandardOutput and -RedirectStandardError files.`;
}

// For the first result after Wingman ended an idle session (SHELL_IDLE_MINUTES).
function idleEndedNote(idleMs) {
  const minutes = Math.round(idleMs / 60_000);
  const idle = minutes ? `${minutes} minute${minutes === 1 ? "" : "s"}` : "less than a minute";
  return `The PowerShell session had not been used for ${idle}, so Wingman ended it to free memory, and this command ran in a new session started in the workspace: variables, functions, imported modules, PSSessions and the location from earlier commands are gone.`;
}

// Session host processes running now, of every kind (chat, elevated,
// remote), for the watchdog's process_health record.
const liveHosts = new Set();
export function livePowerShellHosts() { return liveHosts.size; }

// Minutes a chat's session may sit unused before Wingman ends it; 0 never.
function shellIdleTimeoutMs() {
  let minutes = DEFAULT_SHELL_IDLE_MINUTES;
  try { minutes = readSetting("SHELL_IDLE_MINUTES", readSavedConfig()); } catch { /* default */ }
  return minutes * 60_000;
}

const SESSION_LOST_NOTE = "Session state (variables, functions, imported modules, PSSessions, location) was lost; the next run_shell call starts a new session in the workspace.";

// Never leave the model without a shell: run this call one-off.
async function runOneOffAfterStartFailure(err, args, signal, onOutput) {
  const result = await runShellTool(args, { signal, onOutput });
  result.session = "one-off";
  result.note = [result.note, `The persistent PowerShell session could not start (${err.message}); this command ran in a one-off process, so state does not persist.`].filter(Boolean).join(" ");
  return result;
}

// A chat's persistent PowerShell session, kept on `state` (the chat's
// shell-session feature state) and started in the chat's folder on first
// use. run_shell runs in it on Windows, and remote work caches its
// PSSessions there (src/remote.js).
export function chatPowerShellSession(state) {
  state.session ??= new PowerShellSession({ cwd: workspaceDirectory(), idleTimeoutMs: shellIdleTimeoutMs });
  return state.session;
}

export class PowerShellSession {
  #options;
  #host = null;
  #queue = Promise.resolve();
  #disposed = false;
  #starts = 0;
  #commands = 0;
  #cwd;
  // Whether #cwd is where the next command without cwd really starts: false
  // after a command that left no location report, or left the session in a
  // location that is not a folder (a registry key, for example).
  #cwdKnown = true;
  // A session process ended without Wingman ending it (killed from outside, a
  // crash) and no result has said so yet.
  #lostUnreported = false;
  // Wingman ended the session after idleTimeoutMs unused, and no result has said so yet.
  #idleEndedUnreported = false;
  #idleTimer = null;
  #idleEndedAfterMs = 0;
  // Counts calls, so an idle stop that waited in the queue behind one is dropped.
  #uses = 0;

  // options (all optional):
  //   cwd, spawn, stopGraceMs, startupTimeoutMs
  //   launcher(context)   starts the host process (default launchLocalHost);
  //                       context: { config, token, pipeName, cwd, spawn, signal }
  //   onStartFailure(err, args, signal, onOutput)  the result when no host could start
  //                       (default: run this call in a one-off process)
  //   label, lostNote, replacedNote, diagnosticName   wording of results and diagnostics
  //   idleTimeoutMs       ms (or a function returning them) a running session may
  //                       sit unused before it is ended; 0 or unset: never
  constructor(options = {}) {
    this.#options = {
      cwd: process.cwd(),
      spawn,
      stopGraceMs: SESSION_STOP_GRACE_MS,
      startupTimeoutMs: SESSION_STARTUP_TIMEOUT_MS,
      launcher: launchLocalHost,
      onStartFailure: runOneOffAfterStartFailure,
      label: `${shellLabel("win32")}, persistent session`,
      lostNote: SESSION_LOST_NOTE,
      replacedNote: SESSION_REPLACED_NOTE,
      diagnosticName: "shell_session",
      ...options,
    };
    this.#cwd = this.#options.cwd;
  }

  // PID of the running host process, or null.
  get pid() { return this.#host?.alive ? this.#host.pid : null; }

  // Whether a host process is running.
  get running() { return Boolean(this.#host?.alive); }

  // The folder a command without cwd starts in: the running session's current
  // location, or the session folder when the next command starts a new
  // session. null when a session runs but its location is not known.
  get location() {
    if (!this.#host?.alive) return this.#options.cwd;
    return this.#cwdKnown ? this.#cwd : null;
  }

  // Startup facts the host reported ({ pid, elevated, user_sid, ... }), or null.
  get info() { return this.#host?.alive ? { ...this.#host.info } : null; }

  // context: { signal, onOutput?, maxTimeoutMs? } where onOutput(text)
  // receives the command's output as it arrives (display only) and
  // maxTimeoutMs raises the 300 s limit on args.timeout_ms for Wingman's own
  // long runs (internal callers only; tool arguments never set it).
  run(args = {}, context = {}) {
    return this.#enqueue(async () => {
      this.#uses++;
      clearTimeout(this.#idleTimer);
      try { return await this.#run(args, context.signal, context.onOutput, context.maxTimeoutMs); }
      finally { this.#armIdleStop(); }
    });
  }

  status() { return this.#enqueue(() => this.#status()); }

  // Ends the current session after any running command; the next run starts fresh.
  reset() { return this.#enqueue(() => this.#shutdown("reset")); }

  // Ends the session now, interrupting a running command.
  async dispose() {
    this.#disposed = true;
    clearTimeout(this.#idleTimer);
    await this.#shutdown("dispose");
  }

  #idleTimeoutMs() {
    const value = typeof this.#options.idleTimeoutMs === "function" ? this.#options.idleTimeoutMs() : this.#options.idleTimeoutMs;
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  // After each call: end the session if no call comes within the idle time.
  // The next call starts a new one and its result says so.
  #armIdleStop() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    const idleMs = this.#idleTimeoutMs();
    if (!idleMs || this.#disposed || !this.#host?.alive) return;
    const uses = this.#uses;
    this.#idleTimer = setTimeout(() => {
      this.#enqueue(async () => {
        if (uses !== this.#uses || this.#disposed || !this.#host?.alive) return;
        await this.#shutdown("idle");
        this.#idleEndedUnreported = true;
        this.#idleEndedAfterMs = idleMs;
      }).catch(() => {});
    }, idleMs);
    this.#idleTimer.unref?.();
  }

  #enqueue(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #start(signal) {
    // 256-bit token; the pipe name is random too.
    const token = randomBytes(32).toString("hex");
    const pipeName = `wingman-ps-${process.pid}-${randomBytes(16).toString("hex")}`;
    const server = createServer();
    const diagnostic = this.#options.diagnosticName;
    let launched = null;
    try {
      await listen(server, `${PIPE_PREFIX}${pipeName}`);
      const connection = acceptAuthenticated(server, token);
      const config = { pipe: pipeName, token, cwd: this.#options.cwd };
      const startedAt = Date.now();
      launched = await this.#options.launcher({ config, token, pipeName, cwd: this.#options.cwd, spawn: this.#options.spawn, signal });
      const host = {
        pid: launched.pid, launched, socket: null, alive: true, startedAt, onExit: null,
        stdout: createMarkerReader(launched.stdout), stderr: createMarkerReader(launched.stderr),
      };
      host.exited = new Promise((resolve) => {
        launched.exited.then(() => {
          liveHosts.delete(host);
          if (!host.alive) return;
          host.alive = false;
          // Still the session's host, so not ended by reset, dispose or a
          // kill: whatever it held is gone. A command in flight reports that
          // itself (finish); otherwise the next result does.
          if (this.#host === host) {
            this.#lostUnreported = true;
            recordDiagnostic(`${diagnostic}_exited`, { duration_ms: Date.now() - host.startedAt });
          }
          resolve();
          host.onExit?.();
        });
      });
      if (launched.onConnected) connection.then((socket) => launched.onConnected(socket)).catch(() => {});
      let startupError = "";
      host.stderr.expect({ id: token, onText: (text) => { startupError = (startupError + text).slice(-STARTUP_STDERR_CHARS); }, onMarker: () => {} });
      const ready = new Promise((resolve) => {
        host.stdout.expect({ id: token, onText: () => {}, onMarker: (payload) => resolve(decodePayload(payload)) });
      });
      let outcome = "timeout";
      await settlesWithin(Promise.race([
        Promise.all([connection, ready]).then((value) => { outcome = value; }),
        host.exited.then(() => { outcome = "exited"; }),
      ]), this.#options.startupTimeoutMs);
      if (!Array.isArray(outcome)) {
        const detail = startupError.trim() ? `: ${startupError.trim()}` : "";
        throw new Error(outcome === "timeout"
          ? `The PowerShell session did not start within ${this.#options.startupTimeoutMs}ms${detail}`
          : `The PowerShell session process exited during startup${detail}`);
      }
      host.socket = outcome[0];
      host.socket.on("error", () => {});
      host.info = outcome[1] ?? {};
      // A launcher may check what the host reported (elevation, owner) and
      // refuse it; the host is then ended like any failed start.
      if (launched.verify) await launched.verify(host.info);
      if (Number.isSafeInteger(launched.hostPid?.(host.info))) host.pid = launched.hostPid(host.info);
      // Never keep Wingman alive just for an idle session; the pipe closing
      // when Wingman exits makes the host exit too.
      for (const handle of [...(launched.handles ?? []), host.socket]) handle?.unref?.();
      this.#cwd = host.info.cwd || this.#options.cwd;
      this.#cwdKnown = true;
      // Nothing written before the session was ready is a command's output.
      host.stdout.takeIdleChars();
      host.stderr.takeIdleChars();
      recordDiagnostic(`${diagnostic}_started`, { duration_ms: Date.now() - host.startedAt });
      if (host.alive) liveHosts.add(host);
      return host;
    } catch (err) {
      if (launched) await launched.kill().catch(() => {});
      recordDiagnostic(`${diagnostic}_start_failed`, { error: err });
      throw err;
    } finally {
      server.close();
    }
  }

  #send(host, message) {
    if (!host.alive || !host.socket || host.socket.destroyed) return false;
    try { host.socket.write(encodeMessage(message)); return true; } catch { return false; }
  }

  // Kills the host process tree and waits (bounded) for it to exit.
  async #kill(host, reason) {
    if (this.#host === host) this.#host = null;
    if (!host.alive) return;
    await host.launched.kill();
    await settlesWithin(host.exited, EXIT_WAIT_MS);
    recordDiagnostic(`${this.#options.diagnosticName}_killed`, { kind: reason, duration_ms: Date.now() - host.startedAt });
  }

  async #shutdown(reason) {
    const host = this.#host;
    this.#host = null;
    this.#cwd = this.#options.cwd;
    // The caller asked for a fresh session: nothing left to report.
    this.#lostUnreported = false;
    this.#idleEndedUnreported = false;
    if (!host) return { ended: false };
    if (host.alive) {
      // Closing the pipe makes the host stop the running command's
      // processes and exit; kill the tree if it does not.
      try { host.socket?.destroy(); } catch { /* already closed */ }
      if (!await settlesWithin(host.exited, EXIT_WAIT_MS)) await this.#kill(host, reason);
    }
    recordDiagnostic(`${this.#options.diagnosticName}_closed`, { kind: reason, duration_ms: Date.now() - host.startedAt });
    return { ended: true, pid: host.pid };
  }

  async #ensureHost(signal) {
    if (this.#host?.alive) return this.#host;
    this.#host = null;
    this.#host = await this.#start(signal);
    this.#starts++;
    return this.#host;
  }

  async #run(args, signal, onOutput, maxTimeoutMs) {
    if (this.#disposed) return { command: args.command, error: "The PowerShell session was closed; the command was not run." };
    if (signal?.aborted) return { command: args.command, error: "Cancelled before execution; the command was not run." };
    let command, timeoutMs, cwd;
    try {
      command = validateShellCommand(args.command);
      timeoutMs = normalizeShellTimeout(args.timeout_ms, sessionTimeoutLimit(maxTimeoutMs));
      cwd = args.cwd === undefined || args.cwd === null || args.cwd === "" ? null : resolveShellCwd(args.cwd);
    } catch (err) {
      return { command: args.command, error: err.message };
    }
    let host;
    try {
      host = await this.#ensureHost(signal);
    } catch (err) {
      return this.#options.onStartFailure(err, args, signal, onOutput);
    }
    if (this.#disposed) {
      // Closed while the host was starting: end it instead of leaving it behind.
      await this.#shutdown("dispose");
      return { command, error: "The PowerShell session was closed; the command was not run." };
    }
    if (signal?.aborted) return { command, error: "Cancelled before execution; the command was not run." };
    this.#commands++;
    return this.#execute(host, command, timeoutMs, cwd, signal, onOutput);
  }

  #execute(host, command, timeoutMs, cwd, signal, onOutput) {
    return new Promise((resolve) => {
      const id = randomBytes(12).toString("hex");
      const capture = createShellCapture({ kind: this.#options.captureKind ?? "run_shell" });
      const live = liveShellOutput(onOutput);
      const startedAt = Date.now();
      let reply = null;
      let stdoutDone = false;
      let stderrDone = false;
      let stopReason = null;
      let settled = false;
      let timer = null;
      let graceTimer = null;
      let stderrTimer = null;
      // This command runs in a session that replaced one which ended on its own.
      const replaced = this.#lostUnreported;
      this.#lostUnreported = false;
      // ...or in one that replaced a session Wingman ended for being idle.
      const idleEnded = this.#idleEndedUnreported ? this.#idleEndedAfterMs : 0;
      this.#idleEndedUnreported = false;
      // Output that arrived since the previous command ended: a background
      // program of an earlier command is writing to the session's streams.
      const idleChars = host.stdout.takeIdleChars() + host.stderr.takeIdleChars();

      const finish = (lost = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        clearTimeout(stderrTimer);
        signal?.removeEventListener("abort", onAbort);
        host.onExit = null;
        host.stdout.release();
        host.stderr.release();
        if (reply?.cwd) this.#cwd = reply.cwd;
        this.#cwdKnown = Boolean(reply?.cwd) && reply.filesystem !== false;
        const result = {
          command,
          shell: this.#options.label,
          session: "persistent",
          cwd: reply?.cwd ?? this.#cwd,
          exit_code: !lost && !stopReason && typeof reply?.exit_code === "number" ? reply.exit_code : null,
          stdout: "",
          stderr: "",
          duration_ms: Date.now() - startedAt,
        };
        capture.applyTo(result, { header: fullOutputHeader(result) });
        const notes = [];
        if (stopReason === "cancelled") {
          result.cancelled = true;
          result.error = lost
            ? "Command was cancelled; it did not stop in time, so the session process tree was terminated. Any partial output above is incomplete."
            : "Command was cancelled; the pipeline was stopped and processes it started were terminated. Session state was kept. Any partial output above is incomplete.";
        } else if (stopReason === "timed_out") {
          result.timed_out = true;
          result.error = lost
            ? `Command exceeded the ${timeoutMs}ms timeout and did not stop in time, so the session process tree was terminated. Increase timeout_ms or run a faster command.`
            : `Command exceeded the ${timeoutMs}ms timeout; the pipeline was stopped and processes it started were terminated. Session state was kept. Increase timeout_ms or run a faster command.`;
        } else if (lost) {
          result.error = "The PowerShell session process ended during this command; its outcome is unknown.";
        } else if (!reply) {
          result.error = "The PowerShell session did not report a result for this command.";
        } else if (reply.error) {
          result.error = String(reply.error);
        }
        if (idleChars) {
          result.background_output = true;
          notes.push(backgroundOutputNote(idleChars));
        }
        if (reply && !stopReason && STARTS_IN_SESSION_CONSOLE.test(command)) notes.push(SHARED_OUTPUT_NOTE);
        if (replaced) {
          result.session_reset = true;
          notes.push(this.#options.replacedNote);
        } else if (idleEnded) {
          result.session_reset = true;
          notes.push(idleEndedNote(idleEnded));
        }
        if (lost) {
          // Said here, so the next result need not repeat it.
          this.#lostUnreported = false;
          result.session_reset = true;
          notes.push(this.#options.lostNote);
        }
        if (notes.length) result.note = [result.note, ...notes].filter(Boolean).join(" ");
        resolve(result);
      };

      const abandon = () => this.#kill(host, stopReason ?? "lost").then(() => finish(true));
      const requestStop = (reason) => {
        if (stopReason || settled) return;
        stopReason = reason;
        clearTimeout(timer);
        if (!this.#send(host, { op: "stop", id })) { abandon(); return; }
        graceTimer = setTimeout(abandon, this.#options.stopGraceMs);
      };
      const onAbort = () => requestStop("cancelled");
      const checkDone = () => {
        if (!stdoutDone) return;
        if (stderrDone) { finish(false); return; }
        stderrTimer ??= setTimeout(() => finish(false), STDERR_MARKER_WAIT_MS);
      };

      host.stdout.expect({
        id,
        onText: (text) => { capture.append("stdout", text); live("stdout", text); },
        onMarker: (payload) => { reply = decodePayload(payload); stdoutDone = true; checkDone(); },
      });
      host.stderr.expect({
        id,
        onText: (text) => { capture.append("stderr", text); live("stderr", text); },
        onMarker: () => { stderrDone = true; checkDone(); },
      });
      host.onExit = () => { if (this.#host === host) this.#host = null; finish(!stdoutDone); };
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => requestStop("timed_out"), timeoutMs);
      if (!this.#send(host, { op: "run", id, script: buildSessionScript(command, cwd) })) {
        this.#kill(host, "lost").then(() => finish(true));
      }
    });
  }

  // Asks the idle host for its state.
  #query(host) {
    return new Promise((resolve) => {
      const id = randomBytes(12).toString("hex");
      let reply = null;
      const done = () => { clearTimeout(timer); host.onExit = null; host.stdout.release(); host.stderr.release(); resolve(reply); };
      const timer = setTimeout(done, STATUS_TIMEOUT_MS);
      host.stderr.expect({ id, onText: () => {}, onMarker: () => {} });
      host.stdout.expect({ id, onText: () => {}, onMarker: (payload) => { reply = decodePayload(payload); done(); } });
      host.onExit = done;
      if (!this.#send(host, { op: "status", id })) done();
    });
  }

  async #status() {
    const base = { persistent: true, commands_run: this.#commands, sessions_started: this.#starts };
    const host = this.#host;
    if (this.#disposed) return { ...base, running: false, note: "The session was closed." };
    if (!host?.alive) {
      const note = this.#lostUnreported
        ? "The session process ended on its own (Wingman did not end it), so its state was lost; the next run_shell call starts a new one in the workspace."
        : "No session process is running; the next run_shell call starts one in the workspace.";
      return { ...base, running: false, cwd: this.#options.cwd, note };
    }
    const reply = await this.#query(host);
    if (!reply) return { ...base, running: host.alive, pid: host.pid, error: "The session did not answer the status request." };
    return {
      ...base,
      running: true,
      pid: host.pid,
      ps_version: reply.ps_version ?? host.info.ps_version,
      cwd: reply.cwd ?? this.#cwd,
      modules: Array.isArray(reply.modules) ? reply.modules : [],
      ps_sessions: Array.isArray(reply.ps_sessions) ? reply.ps_sessions : [],
      started_at: new Date(host.startedAt).toISOString(),
      age_ms: Date.now() - host.startedAt,
    };
  }
}
