// Admin rights helper: one elevated PowerShell session per chat, in the
// PowerShell the resolver picks for elevated code (src/windows-system.js
// elevatedPowerShellHost): PowerShell 7 from Program Files\PowerShell\7 when it
// is installed, with Program Files read from the registry, never from
// %ProgramFiles% or %ProgramW6432%, which the user can set (#981; a folder only
// administrators can change), else Windows PowerShell 5.1 from System32.
// Nothing else is ever elevated.
//
// When a task needs administrator rights, Wingman starts ONE elevated helper
// for the chat (the user answers one UAC prompt) and runs approved commands
// in it, with the same host script and protocol as the normal persistent
// session (src/ps-session.js).
//
// Launch. An elevated process cannot inherit Wingman's pipes or environment,
// so the helper is started as
//   Start-Process cmd.exe -Verb RunAs -WindowStyle Hidden -ArgumentList
//     '/d /s /c ""<pwsh.exe or powershell.exe>" ... -Command <loader> <NUL 1>\\.\pipe\<out> 2>\\.\pipe\<err>"'
// cmd connects the helper's stdout/stderr to two output pipes Wingman listens
// on, so command output, native programs and the end markers travel exactly
// as in the normal session. The short loader on the command line connects to
// the control pipe, checks that the pipe's server process is this Wingman
// process (GetNamedPipeServerProcessId), sends the token, receives the host
// script and its settings over the pipe and runs it.
//
// What is enforced:
// - Random pipe names (128 bits) and a 256-bit token. The control pipe serves
//   exactly one client: the first that sends the token; the server is closed
//   right after that handshake and later connections are dropped. Each output
//   pipe accepts one connection and then closes.
// - The helper refuses to talk to a pipe server that is not this Wingman
//   process, so a squatted pipe instance never receives the token or sends it
//   commands.
// - After the handshake Wingman verifies what the helper reports and what
//   Windows reports about it: the helper runs as the same user SID as Wingman,
//   its token is elevated (Administrators role active), and the reported PID
//   is the PowerShell that was launched (its image name, and its full path
//   whenever Windows lets a non-elevated caller read it, equal to the
//   resolver's), whose parent is the cmd.exe the launch returned and whose
//   owner (when Windows lets a non-elevated caller read it) is the same user.
//   Any mismatch ends the helper and fails the start.
// - The UAC consent is the user's explicit approval to elevate; declining it
//   ("The operation was canceled by the user") returns a clear result. No
//   UAC prompt is attempted while the screen is locked (nobody can answer it)
//   or in unattended (headless/scheduled) runs.
// - Closing: the helper exits when its control pipe closes (idle timeout,
//   admin_session close, /new, chat quit, app exit, or Wingman dying).
// What is NOT enforced (documented limits):
// - Node pipe servers cannot set an ACL, and Wingman cannot read the client PID
//   of a pipe connection, so the binding between "the client that sent the
//   token" and "the PID it reports" rests on the token: it is only on the
//   elevated process's command line (high integrity, not readable by normal
//   processes) and on the short-lived non-elevated launcher's command line
//   (readable by other processes of the same user). Malware already running
//   as the same user is out of scope: it could drive Wingman itself.
// - The output pipes cannot authenticate cmd's redirection; a process that
//   connected first would only receive output, and the helper would then
//   fail to start (startup timeout).
// - A non-elevated Wingman cannot force-kill an elevated process. Ending the
//   helper relies on it exiting when the pipe closes (it stops the running
//   command's children first); taskkill is tried afterwards and may be denied.
//
// JS API for other features (for example safe changes):
//   runElevated(owner, script, { signal, timeoutMs, cwd, onOutput, maxTimeoutMs }) -> run_shell-style result
//     (maxTimeoutMs lets timeoutMs exceed run_shell's 300 s: Wingman's own
//     long runs, such as a change's apply script; never a tool argument)
//     (onOutput(text) receives output as it arrives, for the user's view only)
//     owner: the elevation feature state, an agent id, or any object with
//     agentId (a feature handler's context). It starts the helper (UAC) when
//     needed. It performs NO approval of its own: the caller must have shown
//     the user what will run as Administrator and obtained approval, exactly
//     like run_shell_elevated does. Refused in headless runs, while the screen
//     is locked (when a start is needed), and off Windows; such refusals and a
//     declined UAC prompt come back as { error, not_executed: true, elevation }.
//   elevatedSessionStatus(owner), closeElevatedSession(owner, reason)
//   Safe changes (src/change-runners.js) use runElevated for change_* calls the
//   user approved as "Runs as Administrator" (see assessChangeTool there).
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { randomBytes } from "node:crypto";
import { PowerShellSession, SESSION_HOST_SCRIPT, PIPE_PREFIX, listen, killProcessTree } from "./ps-session.js";
import { workspaceDirectory } from "./workspace.js";
import { psQuote, psEmbeddedText } from "./powershell-quote.js";
import { psReplyStatement, readReply } from "./powershell-reply.js";
import { runPowerShellScript } from "./powershell-run.js";
import { isScreenLocked } from "./screen-lock.js";
import { recordDiagnostic } from "./diagnostics.js";
import { elevatedPowerShellHost, windowsFolder, windowsSystemTool } from "./windows-system.js";
import { refuseElevationUnderTests } from "./test-elevation-guard.js";
import { readSavedConfig } from "./config.js";
import { DEFAULT_ADMIN_IDLE_MINUTES, readSetting } from "./settings-registry.js";

const UAC_ANSWER_TIMEOUT_MS = 5 * 60_000;
const HELPER_EXIT_WAIT_MS = 5_000;
const PID_POLL_MS = 250;
const ERROR_CANCELLED = 1223;

const CMD_PATH = () => windowsSystemTool("cmd.exe");

// "PowerShell 7 (pwsh.exe), elevated (Administrator) session"
const elevatedLabel = (host) => `${host.label}, elevated (Administrator) session`;
const ELEVATED_REPLACED_NOTE = "The elevated session had ended since the previous command (Wingman did not end it), so this command ran in a new one, after Windows asked for UAC consent again: variables, location and imported modules from earlier commands are gone.";
const ELEVATED_LOST_NOTE ="The elevated session ended, so its state (variables, location, imported modules) was lost; the next run_shell_elevated call starts a new one and Windows asks for UAC consent again.";

// Injected by tests only (configureElevationForTests); never read from config
// or the environment, so production always launches through UAC and always
// requires an elevated helper.
let testOverrides = null;

// One elevation state per agent, so other features can find their chat's
// helper by agent id.
const statesByAgent = new Map();

class ElevationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Content-free counts per outcome (requested, granted, declined, failed,
// refused, closed): each event carries the running total for its outcome.
const elevationCounts = new Map();
const count = (outcome, extra = {}) => {
  elevationCounts.set(outcome, (elevationCounts.get(outcome) ?? 0) + 1);
  recordDiagnostic("elevation", { outcome, ...extra, count: elevationCounts.get(outcome) });
};

// ---- launch ----------------------------------------------------------------


// The helper's loader: runs elevated, connects to the control pipe, checks the
// pipe server is Wingman, authenticates and runs the host script it receives.
// It stays short (cmd.exe limits its command line to 8191 characters), so it
// reads the boot message with plain ConvertFrom-Json: its two strings, the
// host script and the base64 settings, can never look like a date, which is
// what PowerShell 7's ConvertFrom-Json would change (see PS_JSON_READER).
function buildHelperLoader({ pipeName, token, serverPid }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$edithUtf8 = New-Object System.Text.UTF8Encoding $false",
    `$edithPipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', ${psQuote(pipeName)}, [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)`,
    "$edithPipe.Connect(15000)",
    "Add-Type -Namespace EdithElevation -Name NativePipe -MemberDefinition '[DllImport(\"kernel32.dll\", SetLastError = true)] public static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint serverProcessId);'",
    "$edithServerPid = [uint32]0",
    "$edithServerOk = [EdithElevation.NativePipe]::GetNamedPipeServerProcessId($edithPipe.SafePipeHandle.DangerousGetHandle(), [ref]$edithServerPid)",
    `if (-not $edithServerOk -or $edithServerPid -ne ${Number(serverPid)}) { [Console]::Error.WriteLine('Wingman helper: the pipe server is not Wingman; stopping.'); $edithPipe.Dispose(); exit 3 }`,
    `$edithHello = $edithUtf8.GetBytes(${psQuote(token)} + [char]10)`,
    "$edithPipe.Write($edithHello, 0, $edithHello.Length)",
    "$edithPipe.Flush()",
    "$edithReader = New-Object System.IO.StreamReader($edithPipe, $edithUtf8)",
    "$edithBoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($edithReader.ReadLine())) | ConvertFrom-Json",
    "$env:WINGMAN_PS_CONFIG = [string]$edithBoot.config",
    "Invoke-Expression ([string]$edithBoot.script)",
  ].join("\n");
}

// The cmd.exe argument string that starts the helper with its stdout and
// stderr connected to Wingman's output pipes. Everything variable is hex or
// base64, so nothing in it is special to cmd.
function buildHelperArguments({ pipeName, token, serverPid, outName, errName, host }) {
  const command = `iex (${psEmbeddedText(buildHelperLoader({ pipeName, token, serverPid }))})`;
  const powershell = `"${host.path}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command ${command}`;
  return `/d /s /c "${powershell} <NUL 1>${PIPE_PREFIX}${outName} 2>${PIPE_PREFIX}${errName}"`;
}

// Starts cmd.exe elevated through UAC (Start-Process -Verb RunAs) from a
// short non-elevated PowerShell. Resolves { pid } of the elevated cmd.exe.
async function startProcessElevated({ file, args, signal }) {
  // Tests pass their own launch (configureElevationForTests).
  refuseElevationUnderTests("The administrator session");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $p = Start-Process -FilePath ${psQuote(file)} -ArgumentList ${psQuote(args)} -Verb RunAs -WindowStyle Hidden -PassThru`,
    `  ${psReplyStatement("@{ ok = $true; pid = $p.Id }")}`,
    "} catch {",
    "  $e = $_.Exception; $code = 0",
    "  while ($null -ne $e -and -not ($e -is [ComponentModel.Win32Exception])) { $e = $e.InnerException }",
    "  if ($null -ne $e) { $code = $e.NativeErrorCode }",
    `  ${psReplyStatement("@{ ok = $false; code = $code; message = $_.Exception.Message }")}`,
    "}",
  ].join("\n");
  const result = await runPowerShellScript(script, UAC_ANSWER_TIMEOUT_MS, signal);
  if (result.error) {
    if (signal?.aborted) throw new ElevationError("cancelled", "Cancelled while waiting for the UAC prompt; the elevated session was not started.");
    if (result.outcome_unknown) throw new ElevationError("timeout", "Nobody answered the UAC prompt in time; the elevated session was not started.");
    throw new Error(result.error);
  }
  const reply = readReply(result.stdout).value;
  if (!reply) throw new Error("The UAC launcher did not report a result.");
  if (!reply.ok) {
    const error = new Error(String(reply.message || "Start-Process failed."));
    error.nativeCode = reply.code;
    throw error;
  }
  return { pid: Number(reply.pid) };
}

// Test helper: starts the helper NOT elevated with the same command line,
// loader, pipes and protocol. Only reachable through configureElevationForTests.
export function startHelperWithoutElevation({ file, args }) {
  // Starts in the system directory like an elevated cmd.exe does.
  const child = spawn(file, [args], { cwd: windowsFolder(), windowsVerbatimArguments: true, windowsHide: true, stdio: "ignore" });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve({ pid: child.pid }); });
  });
}

// Maps a launch failure to an ElevationError with a stable code.
export function classifyLaunchError(error) {
  if (error instanceof ElevationError) return error;
  const message = String(error?.message ?? error);
  if (error?.nativeCode === ERROR_CANCELLED || /cancell?ed by the user/i.test(message)) {
    return new ElevationError("declined", "The UAC prompt was declined or cancelled, so nothing ran as Administrator. Ask the user before trying again.");
  }
  return new ElevationError("failed", `Windows could not start the elevated session: ${message}`);
}

// ---- process checks ----------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  // EPERM (an elevated process a normal one may not signal) still means alive.
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Resolves when `pid` no longer exists. stop() ends the polling.
function watchPidGone(pid) {
  let timer = null;
  let stopped = false;
  const gone = new Promise((resolve) => {
    const check = () => {
      if (stopped) return;
      if (!pidAlive(pid)) { resolve(); return; }
      timer = setTimeout(check, PID_POLL_MS);
      timer.unref?.();
    };
    check();
  });
  return { gone, stop() { stopped = true; clearTimeout(timer); } };
}

async function settlesWithin(promise, ms) {
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([promise.then(() => true), expired]); } finally { clearTimeout(timer); }
}

// What Windows says about the helper process, from Wingman's own context.
async function inspectHelperProcess(pid) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    `$p = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + ${Number(pid)})`,
    "$owner = $null",
    "if ($null -ne $p) { try { $r = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid; if ($r.ReturnValue -eq 0) { $owner = [string]$r.Sid } } catch { } }",
    "$out = @{ me = $me; found = ($null -ne $p); name = [string]$p.Name; path = [string]$p.ExecutablePath; parent = [int]$p.ParentProcessId; owner = $owner }",
    "[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $out))",
  ].join("\n");
  const result = await runPowerShellScript(script, 30_000);
  if (result.error) throw new Error(`could not inspect the helper process (${result.error})`);
  return JSON.parse(String(result.stdout).trim());
}

const samePath = (a, b) => String(a).replace(/\//g, "\\").toLowerCase() === String(b).replace(/\//g, "\\").toLowerCase();

// Throws unless the helper is the elevated PowerShell that was launched
// (host: the resolver's { path, image }) and runs as this user. Its full path
// is compared whenever Windows reports it; a non-elevated caller may not be
// allowed to read an elevated process's path, and then the image name is.
export async function verifyHelper(info, { launcherPid, requireElevated = true, inspect = inspectHelperProcess, host = elevatedPowerShellHost() }) {
  const fail = (why) => { throw new ElevationError("verification_failed", `The elevated helper failed verification (${why}); it was stopped and nothing ran.`); };
  if (!Number.isSafeInteger(info?.pid)) fail("no process id reported");
  if (requireElevated && info.elevated !== true) fail("its token is not elevated");
  const facts = await inspect(info.pid);
  if (!facts?.found) fail("the reported process does not exist");
  if (String(facts.name).toLowerCase() !== String(host.image).toLowerCase()) fail(`the reported process is not ${host.image}`);
  if (facts.path && !samePath(facts.path, host.path)) fail(`the reported process is not ${host.path}`);
  if (Number.isSafeInteger(launcherPid) && facts.parent !== launcherPid) fail("the reported process was not started by the launched cmd.exe");
  if (!facts.me || info.user_sid !== facts.me) fail("it runs as a different user");
  if (facts.owner && facts.owner !== facts.me) fail("the process owner is a different user");
}

// ---- output pipes --------------------------------------------------------------

// A pipe server for one of the helper's output streams: the first connection
// feeds `stream`, the server then closes and later connections are dropped.
async function listenForOutput(name) {
  const stream = new PassThrough();
  const server = createServer();
  let socket = null;
  server.on("connection", (connection) => {
    connection.on("error", () => {});
    if (socket) { connection.destroy(); return; }
    socket = connection;
    server.close();
    connection.on("data", (chunk) => stream.write(chunk));
  });
  await listen(server, `${PIPE_PREFIX}${name}`);
  return {
    stream,
    get socket() { return socket; },
    close() { try { server.close(); } catch { /* closed */ } socket?.destroy(); },
  };
}

// ---- the session launcher -------------------------------------------------------

function launchOptions() {
  return testOverrides
    ? { start: testOverrides.launch, requireElevated: false }
    : { start: startProcessElevated, requireElevated: true };
}

// A PowerShellSession launcher that starts the host elevated (see the top).
async function launchElevatedHost({ config, token, pipeName, signal }) {
  if (process.platform !== "win32") throw new ElevationError("unsupported", "Administrator sessions are only available on Windows.");
  if (await isScreenLocked()) {
    count("refused", { kind: "screen_locked" });
    throw new ElevationError("screen_locked", "The screen is locked, so nobody can answer a UAC prompt; the elevated session was not started. Try again when the user is back.");
  }
  const { start, requireElevated } = launchOptions();
  // Resolved once: the program launched is the program verified.
  const host = elevatedPowerShellHost();
  if (!host.installed) throw new ElevationError("failed", `Windows could not start the elevated session: PowerShell was not found at ${host.path}.`);
  const outName = `wingman-out-${process.pid}-${randomBytes(16).toString("hex")}`;
  const errName = `wingman-err-${process.pid}-${randomBytes(16).toString("hex")}`;
  const out = await listenForOutput(outName);
  const err = await listenForOutput(errName).catch((error) => { out.close(); throw error; });
  const closePipes = () => { out.close(); err.close(); };
  const args = buildHelperArguments({ pipeName, token, serverPid: process.pid, outName, errName, host });
  count("requested");
  let launched;
  try {
    launched = await start({ file: CMD_PATH(), args, signal });
  } catch (error) {
    closePipes();
    const classified = classifyLaunchError(error);
    count(classified.code === "declined" ? "declined" : "failed", { kind: classified.code });
    throw classified;
  }
  count("granted");
  const launcherPid = launched.pid;
  // The elevated cmd.exe lives exactly as long as the helper PowerShell, and
  // Wingman can always tell whether a PID exists (even one it may not signal).
  const watcher = watchPidGone(launcherPid);
  const exited = watcher.gone;
  exited.then(closePipes);
  let control = null;
  return {
    pid: launcherPid,
    stdout: out.stream,
    stderr: err.stream,
    exited,
    onConnected(socket) {
      control = socket;
      const boot = { script: SESSION_HOST_SCRIPT, config: Buffer.from(JSON.stringify(config), "utf8").toString("base64") };
      socket.write(`${Buffer.from(JSON.stringify(boot), "utf8").toString("base64")}\n`);
    },
    verify: (info) => verifyHelper(info, { launcherPid, requireElevated, host }),
    hostPid: (info) => info.pid,
    get handles() { return [out.socket, err.socket]; },
    async kill() {
      // The helper exits when its control pipe closes.
      try { control?.destroy(); } catch { /* closed */ }
      if (!await settlesWithin(exited, HELPER_EXIT_WAIT_MS)) {
        // Usually denied for an elevated process; recorded when it fails.
        const killed = await killProcessTree(launcherPid);
        if (!killed) recordDiagnostic("elevation_kill_failed", { kind: "taskkill" });
        await settlesWithin(exited, HELPER_EXIT_WAIT_MS);
      }
      closePipes();
      // Also the end of a start that failed (the session calls kill). A
      // process that could not be ended is not polled for ever (#688).
      watcher.stop();
    },
  };
}

// ---- per-chat state ---------------------------------------------------------------

function adminIdleTimeoutMs() {
  if (testOverrides?.idleMs) return testOverrides.idleMs;
  let minutes = DEFAULT_ADMIN_IDLE_MINUTES;
  try { minutes = readSetting("ADMIN_IDLE_MINUTES", readSavedConfig()); } catch { /* default */ }
  return minutes * 60_000;
}

export function createElevationState({ agentId, ui } = {}) {
  const state = { elevation: true, agentId, ui, session: null, idleTimer: null, busy: 0, closing: null, startedAt: null, commands: 0 };
  if (agentId) statesByAgent.set(agentId, state);
  return state;
}

function resolveState(owner) {
  if (owner?.elevation === true) return owner;
  const agentId = typeof owner === "string" ? owner : owner?.agentId;
  return agentId ? statesByAgent.get(agentId) ?? null : null;
}

function notify(state) {
  const active = Boolean(state.session?.running);
  if (state.notifiedActive === active) return;
  state.notifiedActive = active;
  try { state.ui?.adminSession?.({ active }); } catch { /* the indicator is cosmetic */ }
}

function clearIdle(state) {
  clearTimeout(state.idleTimer);
  state.idleTimer = null;
}

function scheduleIdle(state) {
  clearIdle(state);
  if (!state.session?.running) return;
  state.idleTimer = setTimeout(() => { closeElevatedSession(state, "idle"); }, adminIdleTimeoutMs());
  state.idleTimer.unref?.();
}

function startFailureResult(err, args) {
  const error = err instanceof ElevationError ? err : classifyLaunchError(err);
  return { command: args.command, error: error.message, not_executed: true, elevation: error.code };
}

function sessionFor(state) {
  state.session ??= new PowerShellSession({
    cwd: workspaceDirectory(),
    launcher: launchElevatedHost,
    onStartFailure: startFailureResult,
    label: elevatedLabel(elevatedPowerShellHost()),
    lostNote: ELEVATED_LOST_NOTE,
    replacedNote: ELEVATED_REPLACED_NOTE,
    diagnosticName: "admin_session",
    captureKind: "run_shell_elevated",
    startupTimeoutMs: testOverrides?.startupTimeoutMs ?? 60_000,
  });
  return state.session;
}

function refusal(code, message, command) {
  return { ...(command === undefined ? {} : { command }), error: message, not_executed: true, elevation: code };
}

// Runs one script in the chat's elevated session; see the API notes on top.
export async function runElevated(owner, script, { signal, timeoutMs, cwd, onOutput, maxTimeoutMs } = {}) {
  const state = resolveState(owner);
  if (process.platform !== "win32") return refusal("unsupported", "Administrator sessions are only available on Windows.", script);
  if (!state) return refusal("no_state", "No chat owns this elevated session request.", script);
  if (state.ui?.headless === true) {
    count("refused", { kind: "headless" });
    return refusal("headless", "Not executed: commands that run as Administrator need the user at the computer (UAC prompt and approval); this unattended run cannot do that. Tell the user so they can run it in an interactive Wingman chat.", script);
  }
  if (state.closing) await state.closing;
  const session = sessionFor(state);
  const wasRunning = session.running;
  clearIdle(state);
  state.busy++;
  let result;
  try {
    result = await session.run({ command: script, ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }), ...(cwd ? { cwd } : {}) }, { signal, onOutput, maxTimeoutMs });
  } finally {
    state.busy--;
  }
  if (session.running) {
    if (!wasRunning) state.startedAt = Date.now();
    state.commands++;
    if (!state.busy) scheduleIdle(state);
  } else if (wasRunning) {
    count("closed", { kind: "lost" });
  }
  notify(state);
  if (result && !result.not_executed) result.elevated = true;
  return result;
}

// Where the next elevated command without cwd starts (the feature's
// `location` hook): the elevated session's current location, null when that
// is not known, undefined when no session exists yet (it starts in the
// workspace).
export function elevatedSessionLocation(owner) {
  const session = resolveState(owner)?.session;
  return session ? session.location : undefined;
}

export async function elevatedSessionStatus(owner) {
  const state = resolveState(owner);
  const session = state?.session;
  if (!session?.running) {
    return { active: false, elevated: false, idle_timeout_minutes: adminIdleTimeoutMs() / 60_000,
      note: "No elevated session. run_shell_elevated starts one after the user approves the command and answers the UAC prompt." };
  }
  const status = await session.status();
  return {
    active: Boolean(status.running), elevated: session.info?.elevated === true, pid: status.pid, cwd: status.cwd,
    ps_version: status.ps_version, modules: status.modules, commands_run: state.commands,
    started_at: state.startedAt ? new Date(state.startedAt).toISOString() : undefined,
    idle_timeout_minutes: adminIdleTimeoutMs() / 60_000,
  };
}

// Ends the chat's elevated session (if any). reason: "user", "idle", "reset", "quit".
export function closeElevatedSession(owner, reason = "user") {
  const state = resolveState(owner);
  if (!state) return Promise.resolve({ closed: false });
  clearIdle(state);
  const session = state.session;
  if (!session) return Promise.resolve({ closed: false });
  const wasRunning = session.running;
  const pid = session.pid;
  state.session = null;
  state.closing = (async () => {
    try { await session.dispose(); } finally { state.closing = null; }
    if (wasRunning) count("closed", { kind: reason });
    state.startedAt = null;
    state.commands = 0;
    notify(state);
    return wasRunning ? { closed: true, pid } : { closed: false };
  })();
  return state.closing;
}

export async function disposeElevationState(state, reason = "quit") {
  if (!state) return;
  await closeElevatedSession(state, reason);
  if (state.agentId && statesByAgent.get(state.agentId) === state) statesByAgent.delete(state.agentId);
}

// ---- test hooks (function injection only) ------------------------------------------

// launch({ file, args, signal }) replaces Start-Process -Verb RunAs, and the
// "helper is elevated" check is skipped. Pass startHelperWithoutElevation to
// run the real loader, pipes and protocol without UAC.
export function configureElevationForTests({ launch, idleMs, startupTimeoutMs } = {}) {
  if (typeof launch !== "function") throw new Error("configureElevationForTests needs a launch function.");
  testOverrides = { launch, idleMs, startupTimeoutMs };
}

export function resetElevationForTests() { testOverrides = null; }
