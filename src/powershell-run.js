// Starting PowerShell (pwsh.exe, or powershell.exe where PowerShell 7 is not
// installed; src/windows-system.js) for a bounded run: runPowerShellProcess is the one
// spawn / timeout / cancel / exit skeleton, shared by runPowerShellScript
// (below) and a safe change's script runs (src/change-runners.js).
//
// runPowerShellScript runs a short, bounded PowerShell script and reads back
// its stdout. Used by the Windows toast notification tool and the safe-change
// programs. This is deliberately not run_shell: the caller embeds
// model-controlled text as base64 inside the script, so it needs no quoting
// and none of run_shell's cwd/streaming machinery.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { POWERSHELL_EXECUTABLE as POWERSHELL, powerShellArguments } from "./shell.js";
import { stopChildTree } from "./process-tree.js";
import { shellEnvironment } from "./shell-environment.js";

const OUTPUT_LIMIT = 16_000;
// How long a finished script's output pipes are read before it is reported.
const EXIT_GRACE_MS = 1_000;

// Runs PowerShell with `args`, passing each output chunk (a Buffer) to
// onStdout / onStderr along with stop(reason), which ends the run and its
// whole process tree. Resolves once it has ended:
//   { code, stopped }   stopped: "" or the reason ("timed_out", "cancelled",
//                       or what the caller passed to stop)
//   { startError }      PowerShell could not be started
// The caller checks signal.aborted before starting.
export function runPowerShellProcess(args, { timeoutMs, signal, onStdout = () => {}, onStderr = () => {} } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(POWERSHELL, args, { env: shellEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { return resolve({ startError: `Could not start ${POWERSHELL}: ${error.message}` }); }
    let settled = false, stopped = "", graceTimer = null;
    // The whole tree: a script's own child processes must not outlive it.
    const stop = (reason) => { if (!stopped) stopped = reason; stopChildTree(child); };
    const timer = setTimeout(() => stop("timed_out"), timeoutMs);
    const onAbort = () => stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    child.stdout.on("data", (chunk) => onStdout(chunk, stop));
    child.stderr.on("data", (chunk) => onStderr(chunk, stop));
    child.on("error", (error) => finish({ startError: `Could not start ${POWERSHELL}: ${error.message}` }));
    const ended = (code) => finish({ code, stopped });
    // "close" waits for every holder of the output pipes, including a program
    // the script left running in the background. Report the script's own exit
    // shortly after it instead of a false timeout once that program ends.
    child.on("exit", (code) => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        ended(code);
      }, EXIT_GRACE_MS);
      graceTimer.unref?.();
    });
    child.on("close", ended);
  });
}

const STOP_MESSAGES = {
  timed_out: "PowerShell operation timed out.",
  cancelled: "PowerShell operation cancelled; its outcome may be unknown.",
};

// Resolves { stdout } when the script exits 0, else { error } (with
// outcome_unknown when it was stopped). outputLimit bounds each stream: more
// output than that stops the script, since callers only expect a short
// reply. keepOutput adds what the script printed to an error result too.
// The default limit leaves room for PowerShell 7's slower start.
export const DEFAULT_SCRIPT_TIMEOUT_MS = 20_000;
export async function runPowerShellScript(script, timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS, signal, { outputLimit = OUTPUT_LIMIT, keepOutput = false } = {}) {
  if (signal?.aborted) return { error: "PowerShell operation cancelled.", not_executed: true };
  const output = { stdout: "", stderr: "" };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const collect = (field) => (chunk, stop) => {
    const textValue = decoders[field].write(chunk);
    const available = Math.max(0, outputLimit - output[field].length);
    output[field] += textValue.slice(0, available);
    if (textValue.length > available) stop("PowerShell output exceeded its limit.");
  };
  const run = await runPowerShellProcess(powerShellArguments(script), { timeoutMs, signal, onStdout: collect("stdout"), onStderr: collect("stderr") });
  const printed = keepOutput ? { stdout: output.stdout } : {};
  if (run.startError) return { error: run.startError };
  if (run.stopped) return { error: STOP_MESSAGES[run.stopped] ?? run.stopped, outcome_unknown: true, ...printed };
  if (run.code !== 0) return { error: output.stderr.trim() || `powershell exited with code ${run.code}`, ...printed };
  return { stdout: output.stdout };
}
