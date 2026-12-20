// Run short PowerShell programs for Windows notifications, the UAC launcher
// and JSON queries. Output and execution time are bounded. The caller
// embeds model-controlled text as base64 inside the program.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { POWERSHELL_EXECUTABLE as POWERSHELL, powerShellArguments } from "./shell.js";
import { stopChildTree } from "./process-tree.js";
import { watchChild } from "./child-completion.js";
import { shellEnvironment } from "./shell-environment.js";

const OUTPUT_LIMIT = 16_000;

// Runs PowerShell with `args`, passing each output chunk (a Buffer) to
// onStdout / onStderr along with stop(reason), which ends the run and its
// whole process tree. Resolves on completion or when the stop grace expires:
//   { code, stopped }   stopped: "" or the reason ("timed_out", "cancelled",
//                       or what the caller passed to stop)
//   { startError }      PowerShell could not be started
// The caller checks signal.aborted before starting.
function runPowerShellProcess(args, { timeoutMs, signal, onStdout = () => {}, onStderr = () => {} } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(POWERSHELL, args, { env: shellEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) { return resolve({ startError: `Could not start ${POWERSHELL}: ${error.message}` }); }
    const stop = watchChild(child, {
      timeoutMs, signal, terminate: stopChildTree,
      onFinish: ({ code, stopped, error }) => resolve(error
        ? { startError: `Could not start ${POWERSHELL}: ${error.message}` }
        : { code, stopped }),
    });
    child.stdout.on("data", (chunk) => onStdout(chunk, stop));
    child.stderr.on("data", (chunk) => onStderr(chunk, stop));
  });
}

const STOP_MESSAGES = {
  timed_out: "PowerShell operation timed out.",
  cancelled: "PowerShell operation cancelled; its outcome may be unknown.",
};

// Resolves { stdout } when the script exits 0, else { error } (with
// outcome_unknown when it was stopped). OUTPUT_LIMIT bounds each stream: more
// output than that stops the script, since callers only expect a short
// reply.
// The default limit leaves room for PowerShell 7's slower start.
const DEFAULT_SCRIPT_TIMEOUT_MS = 20_000;
export async function runPowerShellScript(script, timeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS, signal) {
  if (signal?.aborted) return { error: "PowerShell operation cancelled.", not_executed: true };
  const output = { stdout: "", stderr: "" };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const collect = (field) => (chunk, stop) => {
    const textValue = decoders[field].write(chunk);
    const available = Math.max(0, OUTPUT_LIMIT - output[field].length);
    output[field] += textValue.slice(0, available);
    if (textValue.length > available) stop("PowerShell output exceeded its limit.");
  };
  const run = await runPowerShellProcess(powerShellArguments(script), { timeoutMs, signal, onStdout: collect("stdout"), onStderr: collect("stderr") });
  if (run.startError) return { error: run.startError };
  if (run.stopped) return { error: STOP_MESSAGES[run.stopped] ?? run.stopped, outcome_unknown: true };
  if (run.code == null) return { error: output.stderr.trim() || "PowerShell ended without an exit code.", outcome_unknown: true };
  if (run.code !== 0) return { error: output.stderr.trim() || `powershell exited with code ${run.code}` };
  return { stdout: output.stdout };
}
