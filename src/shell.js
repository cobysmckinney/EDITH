import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_SHELL_TIMEOUT_MS,
  MAX_SHELL_OUTPUT_CHARS,
  shellLabel,
} from "./constants.js";

export const POWERSHELL_EXECUTABLE = "powershell.exe";
const BASH_EXECUTABLE = "bash";
const SUPPRESS_OUTPUT = "ignore";

export function shellForPlatform(platform = process.platform) {
  return platform === "win32"
    ? { executable: POWERSHELL_EXECUTABLE, label: shellLabel(platform) }
    : { executable: BASH_EXECUTABLE, label: shellLabel(platform) };
}

// Arguments for a non-interactive powershell.exe run of `script`, passed
// base64-encoded so it needs no command-line quoting.
export function powerShellArguments(script) {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", encodePowerShellCommand(script)];
}

export function encodePowerShellCommand(command) {
  return Buffer.from(command, "utf16le").toString("base64");
}

export function normalizeShellTimeout(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_SHELL_TIMEOUT_MS;
  }

  const numeric = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric <= 0) {
    throw new Error(
      "run_shell timeout_ms must be a positive number of milliseconds."
    );
  }

  return Math.min(Math.round(numeric), MAX_SHELL_TIMEOUT_MS);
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
  const fallback = process.cwd();
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("run_shell cwd must be a nonempty directory path.");
  }
  if (value.includes("\0")) {
    throw new Error("run_shell cwd must not contain null characters.");
  }

  let target = value.trim();
  if (target === "~") target = homedir();
  else if (target.startsWith("~/") || target.startsWith("~\\")) {
    target = join(homedir(), target.slice(2));
  }

  const resolved = isAbsolute(target) ? target : resolvePath(fallback, target);

  if (!existsSync(resolved)) {
    throw new Error(`run_shell cwd does not exist: ${resolved}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new Error(`run_shell cwd is not a directory: ${resolved}`);
  }

  return resolved;
}

// Escalate cmdlet errors without treating native stderr as failure. Preserve
// native exit codes, including failures followed by a successful cmdlet.
export function buildPowerShellScript(command) {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }",
    "$ErrorActionPreference = 'Stop'",
    "$LASTEXITCODE = 0",
    "try {",
    command,
    "  if (-not $?) { exit 1 }",
    "  exit $LASTEXITCODE",
    "} catch {",
    "  [Console]::Error.WriteLine($_.ToString())",
    "  exit 1",
    "}",
  ].join("\n");
}

function collectStream(stream, onChunk) {
  if (!stream) return;
  // StringDecoder keeps multi-byte UTF-8 sequences intact across chunk borders,
  // which matters for non-ASCII paths and localized output on Windows.
  const decoder = new StringDecoder("utf8");
  stream.on("data", (chunk) => onChunk(decoder.write(chunk)));
  stream.on("error", () => {});
  stream.on("end", () => {
    const tail = decoder.end();
    if (tail) onChunk(tail);
  });
}

// When Windows PowerShell's error stream is redirected to a pipe, PowerShell
// serializes errors as CLIXML and prepends "#< CLIXML" to stderr. Strip that
// envelope so the model sees the human-readable message instead of raw XML.
export function cleanStderr(text) {
  if (typeof text !== "string" || !text) return "";
  if (!text.startsWith("#< CLIXML")) return text;

  const matches = [...text.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)];
  if (!matches.length) {
    return text.replace(/^#< CLIXML\r?\n?/, "");
  }

  return matches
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

function killProcessTree(child, onForce, spawnProcess, platform) {
  if (child.pid === undefined) return null;
  const killRoot = () => { try { child.kill("SIGKILL"); } catch {} };
  if (platform === "win32") {
    // Do not kill the parent before taskkill walks its descendants: doing so
    // can orphan the children before /T discovers them.
    try {
      const killer = spawnProcess("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, stdio: SUPPRESS_OUTPUT,
      });
      killer.on("error", killRoot);
      killer.on("close", (code) => { if (code !== 0) killRoot(); });
    } catch { killRoot(); }
  } else {
    // POSIX children run in their own process group, so cancellation can
    // terminate commands launched by bash as well as bash itself.
    try { process.kill(-child.pid, "SIGKILL"); }
    catch { killRoot(); }
  }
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

    const startedAt = Date.now();
    const usedBytes = { stdout: 0, stderr: 0 };
    const truncated = { stdout: false, stderr: false };
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let timer = null;
    let forceTimer = null;

    const child = spawnProcess(
      shell.executable,
      platform === "win32"
        ? powerShellArguments(buildPowerShellScript(command))
        : ["--noprofile", "--norc", "-c", command],
      {
        cwd,
        windowsHide: true,
        detached: platform !== "win32",
        stdio: [SUPPRESS_OUTPUT, "pipe", "pipe"],
      }
    );

    function onAbort() {
      if (settled || cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      forceTimer = killProcessTree(child, () => finish(null, "SIGKILL"), spawnProcess, platform);
    }

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    function finish(exitCode, signalName) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      signal?.removeEventListener("abort", onAbort);

      const result = {
        command,
        shell: shell.label,
        cwd,
        exit_code: typeof exitCode === "number" ? exitCode : null,
        stdout,
        stderr: cleanStderr(stderr),
        duration_ms: Date.now() - startedAt,
      };

      if (signalName) result.terminated_by_signal = signalName;
      if (truncated.stdout || truncated.stderr) {
        result.truncated = true;
        result.note = `Output was truncated at ${MAX_SHELL_OUTPUT_CHARS.toLocaleString()} characters per stream.`;
      }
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
      forceTimer = killProcessTree(child, () => finish(null, "SIGKILL"), spawnProcess, platform);
    }, timeoutMs);

    function accumulate(field, text) {
      const remaining = MAX_SHELL_OUTPUT_CHARS - usedBytes[field];
      if (remaining <= 0) {
        truncated[field] = true;
        return;
      }
      if (text.length > remaining) {
        truncated[field] = true;
        text = text.slice(0, remaining);
      }
      usedBytes[field] += text.length;
      if (field === "stdout") stdout += text;
      else stderr += text;
    }

    collectStream(child.stdout, (text) => accumulate("stdout", text));
    collectStream(child.stderr, (text) => accumulate("stderr", text));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        command,
        shell: shell.label,
        cwd,
        error: `Could not start ${shell.executable}: ${err.message}`,
      });
    });

    child.on("close", (code, signal) => finish(code, signal));
    if (signal?.aborted) onAbort();
  });
}
