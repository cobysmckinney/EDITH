import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { workspaceDirectory } from "./workspace.js";
import { shellFolder } from "./paths.js";
import { createOutputSpool } from "./output-files.js";
import { stopChildTree } from "./process-tree.js";
import { shellEnvironment } from "./shell-environment.js";
import { psQuote } from "./powershell-quote.js";
import { withoutPowerShell7ModulePaths } from "./windows-system.js";
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_SHELL_TIMEOUT_MS,
  POWERSHELL_HOST,
  shellLabel,
} from "./constants.js";

// By full path: started by bare name, Windows would first look in the child's
// working folder (the chat folder, or any cwd the model passes) for a planted copy.
// PowerShell 7 when installed (src/windows-system.js), worked out once in
// src/constants.js so a process never mixes the two.
export { POWERSHELL_HOST };
export const POWERSHELL_EXECUTABLE = POWERSHELL_HOST.path;
const BASH_EXECUTABLE = "bash";

// withoutPowerShell7ModulePaths lives in src/windows-system.js, beside the
// resolver, so modules that start PowerShell need not import this one.
export { withoutPowerShell7ModulePaths };

// The PSModulePath this process passes on to its PowerShell children: without
// PowerShell 7's module folders when Wingman runs Windows PowerShell 5.1, and
// unchanged for PowerShell 7, which puts its own folders first.
export function childModulePath(modulePath, host = POWERSHELL_HOST, platform = process.platform) {
  return platform === "win32" && host?.edition === "desktop" ? withoutPowerShell7ModulePaths(modulePath) : modulePath;
}

// Loaded before anything starts PowerShell, and children inherit it.
if (process.env.PSModulePath && childModulePath(process.env.PSModulePath) !== process.env.PSModulePath) {
  process.env.PSModulePath = childModulePath(process.env.PSModulePath);
}
const SUPPRESS_OUTPUT = "ignore";
// Each stream keeps its first and last characters so both the start of the
// output and the final errors survive. Two full streams stay well inside the
// 60,000-character tool result budget, including JSON escaping overhead.
export const SHELL_HEAD_CHARS = 12_000;
export const SHELL_TAIL_CHARS = 12_000;
// After the shell exits, background descendants may keep the pipes open.
// Wait briefly for trailing output, then stop reading.
export const SHELL_EXIT_GRACE_MS = 1_000;

export function shellForPlatform(platform = process.platform) {
  return platform === "win32"
    ? { executable: POWERSHELL_EXECUTABLE, label: shellLabel(platform) }
    : { executable: BASH_EXECUTABLE, label: shellLabel(platform) };
}

// Arguments for a non-interactive PowerShell run of `script` (pwsh.exe and
// powershell.exe take the same ones), passed base64-encoded so it needs no
// command-line quoting.
export function powerShellArguments(script) {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", encodePowerShellCommand(script)];
}

export function encodePowerShellCommand(command) {
  return Buffer.from(command, "utf16le").toString("base64");
}

// Windows accepts a process command line of at most 32,767 characters, the
// terminating null included. The encoded script is about 2.7 times as long as
// the command, so a command of roughly 11,000 characters still fits.
export const WINDOWS_COMMAND_LINE_CHARS = 32_766;

// The length of one argument as Node.js writes it on the command line: an
// empty argument or one with a space or tab is put in quotes. The executable
// counts too, so "C:\Program Files\PowerShell\7\pwsh.exe" is 2 longer.
// (The arguments here are flags and base64, with no quotes to escape.)
function commandLineLength(argument) {
  const text = String(argument);
  return text.length + (!text || /[ \t]/.test(text) ? 2 : 0);
}

// Whether Windows can start `executable` with these arguments.
export function fitsWindowsCommandLine(executable, args) {
  const parts = [executable, ...args];
  const length = parts.reduce((total, part) => total + commandLineLength(part), parts.length - 1);
  return length <= WINDOWS_COMMAND_LINE_CHARS;
}

function commandTooLongError(command) {
  return `This command is too long to run as a one-off PowerShell process (${command.length.toLocaleString("en-US")} characters): ` +
    "it does not fit on the Windows command line. Nothing was run. Save the script to a .ps1 file and run that file, " +
    "or split it into smaller commands.";
}

// maxMs: a higher limit an internal caller set (never a tool argument).
export function normalizeShellTimeout(value, maxMs = MAX_SHELL_TIMEOUT_MS) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_SHELL_TIMEOUT_MS;
  }

  const numeric = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric <= 0) {
    throw new Error(
      "run_shell timeout_ms must be a positive number of milliseconds."
    );
  }

  return Math.min(Math.round(numeric), maxMs);
}

export function validateShellCommand(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("run_shell needs a nonempty command string.");
  }
  if (value.includes("\0")) {
    throw new Error("run_shell command must not contain null characters.");
  }
  return value;
}

export function resolveShellCwd(value) {
  const fallback = workspaceDirectory();
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("run_shell cwd must be a nonempty directory path.");
  }
  if (value.includes("\0")) {
    throw new Error("run_shell cwd must not contain null characters.");
  }

  const resolved = shellFolder(value.trim(), fallback);

  if (!existsSync(resolved)) {
    throw new Error(`run_shell cwd does not exist: ${resolved}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new Error(`run_shell cwd is not a directory: ${resolved}`);
  }

  return resolved;
}

// In PowerShell a break or continue with no loop around it does not raise an
// error: it silently ends everything that is running, the wrapper's own
// exit-code statements included. Both wrappers (this file's and the persistent
// session's) run the command inside a one-pass loop that catches it, and then
// say so with this text on stderr and exit code 1.
export const STOPPED_EARLY_MESSAGE = "The command stopped early: break or continue ran outside a loop, which in PowerShell ends " +
  "the whole command, so the statements after it did not run. Inside ForEach-Object use return to go on to the next item.";

// Settings both wrappers (this file's and the persistent session's) start
// with, valid in Windows PowerShell 5.1 and PowerShell 7 alike:
// - a native program's nonzero exit code is its exit code, never a
//   PowerShell error: with $PSNativeCommandUseErrorActionPreference on
//   (PowerShell 7.3+), ErrorActionPreference Stop would throw on it. In 5.1
//   this is an unused variable.
// - output is plain text, without ANSI colour codes ($PSStyle is 7.2+).
//   Constrained Language Mode may refuse the property set; it is skipped.
export const POWERSHELL_PREAMBLE = [
  "$PSNativeCommandUseErrorActionPreference = $false",
  "try { if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' } } catch { }",
];

// Escalate cmdlet errors without treating native stderr as failure. Preserve
// native exit codes, including failures followed by a successful cmdlet.
//
// The command runs as a script block created from its own text and
// dot-sourced, like the persistent session's wrapper (buildSessionScript in
// ps-session.js). Pasted inside this wrapper's try block it could not start
// with `using` or `param`, which PowerShell accepts only at the start of a
// script, and its error positions counted the wrapper's lines. The text is a
// single-quoted literal, not base64: the whole script is base64-encoded again
// for the command line, whose length Windows limits.
export function buildPowerShellScript(command) {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    ...POWERSHELL_PREAMBLE,
    "try { $OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }",
    "$ErrorActionPreference = 'Stop'",
    "$LASTEXITCODE = 0",
    "$edithOk = $true",
    "$edithDone = $false",
    "try {",
    `  $edithText = ${psQuote(command)}`,
    "  try { $edithBlock = [ScriptBlock]::Create($edithText + [Environment]::NewLine + [Environment]::NewLine + '$edithOk = $?') }",
    "  catch { $edithParse = $_.Exception; while ($null -ne $edithParse.InnerException) { $edithParse = $edithParse.InnerException }; throw $edithParse }",
    "  do { . $edithBlock; $edithDone = $true } while ($false)",
    `  if (-not $edithDone) { [Console]::Error.WriteLine(${psQuote(STOPPED_EARLY_MESSAGE)}); exit 1 }`,
    "  if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    "  if (-not $edithOk) { exit 1 }",
    "  exit 0",
    "} catch {",
    "  [Console]::Error.WriteLine($_.ToString())",
    "  exit 1",
    "}",
  ].join("\n");
}

// Returns a flush function for streams that are destroyed before "end".
function collectStream(stream, onChunk) {
  if (!stream) return () => {};
  // StringDecoder keeps multi-byte UTF-8 sequences intact across chunk borders,
  // which matters for non-ASCII paths and localized output on Windows.
  const decoder = new StringDecoder("utf8");
  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    const tail = decoder.end();
    if (tail) onChunk(tail);
  };
  stream.on("data", (chunk) => { if (!flushed) onChunk(decoder.write(chunk)); });
  stream.on("error", () => {});
  stream.on("end", flush);
  return flush;
}

// Keeps the first SHELL_HEAD_CHARS and the last SHELL_TAIL_CHARS of a stream.
export function createOutputBuffer(headLimit = SHELL_HEAD_CHARS, tailLimit = SHELL_TAIL_CHARS) {
  let head = "";
  let tail = "";
  let totalChars = 0;
  return {
    append(text) {
      totalChars += text.length;
      if (head.length < headLimit) {
        const room = headLimit - head.length;
        head += text.slice(0, room);
        text = text.slice(room);
      }
      if (!text) return;
      tail += text;
      // Trim lazily so long outputs are not copied on every chunk.
      if (tail.length > tailLimit * 2) tail = tail.slice(-tailLimit);
    },
    get totalChars() { return totalChars; },
    get truncated() { return totalChars > headLimit + tailLimit; },
    text() {
      if (totalChars <= headLimit + tailLimit) return head + tail;
      const omitted = totalChars - headLimit - tailLimit;
      return `${head}\n… [${omitted.toLocaleString("en-US")} characters omitted] …\n${tail.slice(-tailLimit)}`;
    },
  };
}

function truncationNote(buffers, fullOutputPath) {
  const parts = Object.entries(buffers)
    .filter(([, buffer]) => buffer.truncated)
    .map(([name, buffer]) => `${name} had ${buffer.totalChars.toLocaleString("en-US")} characters`);
  const next = fullOutputPath
    ? "The complete stdout and stderr are saved, labeled, in the file at full_output_path; read it in pages with read_file or search it with search_files instead of re-running the command."
    : "Redirect output to a file and read it in pages for the full text.";
  return `Output was shortened: ${parts.join(", ")}. Each shortened stream keeps its first ${SHELL_HEAD_CHARS.toLocaleString("en-US")} and last ${SHELL_TAIL_CHARS.toLocaleString("en-US")} characters; the middle is omitted. ${next}`;
}

// Collects a command's stdout and stderr: head+tail text for the tool result,
// and the complete streams spooled to an output file once either stream is
// longer than the head+tail budget. Memory stays bounded either way.
export function createShellCapture({ kind = "run_shell", spool = createOutputSpool } = {}) {
  const buffers = { stdout: createOutputBuffer(), stderr: createOutputBuffer() };
  let fullOutput = null;
  try { fullOutput = spool({ kind, threshold: SHELL_HEAD_CHARS + SHELL_TAIL_CHARS }); } catch { fullOutput = null; }
  return {
    append(stream, text) {
      if (!text) return;
      buffers[stream].append(text);
      try { fullOutput?.append(stream, text); } catch { fullOutput?.discard(); fullOutput = null; }
    },
    // Adds stdout, stderr and (when shortened) truncated, note and
    // full_output_path to `result`.
    applyTo(result, { header = "" } = {}) {
      result.stdout = buffers.stdout.text();
      result.stderr = cleanStderr(buffers.stderr.text());
      if (!buffers.stdout.truncated && !buffers.stderr.truncated) {
        fullOutput?.discard();
        return result;
      }
      let saved = null;
      try { saved = fullOutput?.finish({ header }) ?? null; } catch { fullOutput?.discard(); }
      result.truncated = true;
      if (saved) {
        result.full_output_path = saved.path;
        if (saved.truncated) result.full_output_truncated = true;
      }
      result.note = truncationNote(buffers, saved?.path);
      return result;
    },
    discard() { fullOutput?.discard(); },
  };
}

// First lines of a full-output file: when and how the command ran, never
// the command text itself.
export function fullOutputHeader(result) {
  return [
    `Wingman run_shell full output, saved ${new Date().toISOString()}`,
    `shell: ${result.shell ?? ""}`,
    `cwd: ${result.cwd ?? ""}`,
    `exit_code: ${result.exit_code ?? "none"}`,
  ].join("\n");
}

// When Windows PowerShell's error stream is redirected to a pipe, PowerShell
// serializes errors as CLIXML and prepends "#< CLIXML" to stderr. Strip that
// envelope so the model sees the human-readable message instead of raw XML.
export function cleanStderr(text) {
  if (typeof text !== "string" || !text) return "";
  // A native program's own stderr can come before the envelope.
  const marker = text.indexOf("#< CLIXML");
  if (marker < 0) return text;
  const before = text.slice(0, marker);
  const envelope = text.slice(marker);

  const matches = [...envelope.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)];
  if (!matches.length) {
    return before + envelope.replace(/^#< CLIXML\r?\n?/, "");
  }

  return before + matches
    .map((match) =>
      match[1]
        .replace(/_x000D_/g, "")
        .replace(/_x000A_/g, "\n")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&")
    )
    .join("")
    .trim();
}

// Forwards a command's output as it arrives to context.onOutput (the user's
// live view of the step), never into the result. Windows PowerShell's CLIXML
// error envelope is left out; the cleaned stderr is in the final result.
export function liveShellOutput(onOutput) {
  if (typeof onOutput !== "function") return () => {};
  let clixml = false;
  return (stream, text) => {
    if (!text) return;
    if (stream === "stderr" && (clixml || text.startsWith("#< CLIXML") || text.includes("<Objs "))) { clixml = true; return; }
    try { onOutput(text); } catch { /* display only */ }
  };
}

// POSIX children run in their own process group, so cancellation can
// terminate commands launched by bash as well as bash itself.
function killShellTree(child, onForce, spawnProcess, platform) {
  if (child.pid === undefined) return null;
  const killRoot = () => { try { child.kill("SIGKILL"); } catch {} };
  stopChildTree(child, { spawnProcess, platform });
  // Bounded wait, not a claim that descendants were proven dead.
  const forceTimer = setTimeout(() => { killRoot(); onForce(); }, 5_000);
  forceTimer.unref?.();
  return forceTimer;
}

// Cancellation is cooperative: the caller passes the request's AbortSignal, and
// an abort requests termination of the process tree rather than waiting for
// the command timeout. Windows must verify descendant termination separately.
export function runShellTool(args = {}, context = {}, dependencies = {}) {
  const spawnProcess = dependencies.spawn ?? spawn;
  const platform = dependencies.platform ?? process.platform;
  const shell = shellForPlatform(platform);
  const signal = context?.signal;

  if (signal?.aborted) {
    return Promise.resolve({
      command: args.command,
      error: "Cancelled before execution; the command was not run.",
    });
  }

  return new Promise((resolve) => {
    let command;
    let timeoutMs;
    let cwd;
    try {
      command = validateShellCommand(args.command);
      timeoutMs = normalizeShellTimeout(args.timeout_ms);
      cwd = resolveShellCwd(args.cwd);
    } catch (err) {
      return resolve({ command: args.command, error: err.message });
    }
    const shellArguments = platform === "win32"
      ? powerShellArguments(buildPowerShellScript(command))
      : ["--noprofile", "--norc", "-c", command];
    if (platform === "win32" && !fitsWindowsCommandLine(shell.executable, shellArguments)) {
      return resolve({ command, error: commandTooLongError(command), not_executed: true });
    }

    const startedAt = Date.now();
    const output = createShellCapture();
    const live = liveShellOutput(context?.onOutput);
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let timer = null;
    let forceTimer = null;
    let graceTimer = null;

    // spawn throws when the system refuses the call outright (an argument
    // list it cannot pass, for example); that is a result, not a rejection.
    let child;
    try {
      child = spawnProcess(shell.executable, shellArguments, {
        cwd,
        env: shellEnvironment(),
        windowsHide: true,
        detached: platform !== "win32",
        stdio: [SUPPRESS_OUTPUT, "pipe", "pipe"],
      });
    } catch (err) {
      output.discard();
      return resolve({
        command,
        shell: shell.label,
        cwd,
        error: `Could not start ${shell.executable}: ${err.message}`,
        not_executed: true,
      });
    }

    function onAbort() {
      if (settled || cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      forceTimer = killShellTree(child, () => finish(null, "SIGKILL"), spawnProcess, platform);
    }

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    function finish(exitCode, signalName) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      flushStdout();
      flushStderr();

      const result = {
        command,
        shell: shell.label,
        cwd,
        exit_code: typeof exitCode === "number" ? exitCode : null,
        stdout: "",
        stderr: "",
        duration_ms: Date.now() - startedAt,
      };

      if (signalName) result.terminated_by_signal = signalName;
      output.applyTo(result, { header: fullOutputHeader(result) });
      if (cancelled) {
        result.cancelled = true;
        result.error = "Command was cancelled; process-tree termination was requested. Verify child processes if needed. Any partial output above is incomplete.";
      } else if (timedOut) {
        result.timed_out = true;
        result.error = `Command exceeded the ${timeoutMs}ms timeout; process-tree termination was requested. Increase timeout_ms or run a faster command.`;
      } else if (exitCode === null) {
        result.error = `The ${shell.label} process was terminated before it reported an exit code.`;
      }

      resolve(result);
    }

    timer = setTimeout(() => {
      timedOut = true;
      forceTimer = killShellTree(child, () => finish(null, "SIGKILL"), spawnProcess, platform);
    }, timeoutMs);

    const flushStdout = collectStream(child.stdout, (text) => { output.append("stdout", text); live("stdout", text); });
    const flushStderr = collectStream(child.stderr, (text) => { output.append("stderr", text); live("stderr", text); });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      output.discard();
      clearTimeout(timer);
      clearTimeout(forceTimer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        command,
        shell: shell.label,
        cwd,
        error: `Could not start ${shell.executable}: ${err.message}`,
      });
    });

    // "close" waits for every pipe holder, including background grandchildren
    // (Start-Process -NoNewWindow, "cmd &"). Resolve shortly after "exit" with
    // the real exit code instead of waiting for them until the timeout.
    child.on("exit", (code, signal) => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal);
      }, SHELL_EXIT_GRACE_MS);
      graceTimer.unref?.();
    });
    child.on("close", (code, signal) => finish(code, signal));
    if (signal?.aborted) onAbort();
  });
}
