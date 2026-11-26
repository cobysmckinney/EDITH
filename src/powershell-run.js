// Runs a short, bounded PowerShell script and reads back its stdout. Used by
// the Windows toast notification tool. This is deliberately not run_shell:
// the caller embeds model-controlled text as base64 inside the script, so it
// needs no quoting and none of run_shell's timeout/cwd/streaming machinery.

import { spawn } from "node:child_process";
import { POWERSHELL_EXECUTABLE as POWERSHELL, powerShellArguments } from "./shell.js";
import { stopChildTree } from "./process-tree.js";
import { shellEnvironment } from "./shell-environment.js";

const OUTPUT_LIMIT = 16_000;
// How long a finished script's output pipes are read before it is reported.
const EXIT_GRACE_MS = 1_000;

export function runPowerShellScript(script, timeoutMs = 10_000, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ error: "PowerShell operation cancelled.", not_executed: true });
    let child;
    try {
      child = spawn(POWERSHELL, powerShellArguments(script), { env: shellEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return resolve({ error: `Could not start ${POWERSHELL}: ${err.message}` });
    }

    const output = { stdout: "", stderr: "" };
    let settled = false;
    let stopped = "";
    let graceTimer = null;
    // The whole tree: a script's own child processes must not outlive it.
    const stop = reason => { stopped = reason; stopChildTree(child); };
    const timer = setTimeout(() => stop("PowerShell operation timed out."), timeoutMs);
    const onAbort = () => stop("PowerShell operation cancelled; its outcome may be unknown.");
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    // Keep at most OUTPUT_LIMIT characters per stream; more output than that
    // stops the script, since these helpers only expect a short reply.
    const collect = (field) => (chunk) => {
      const available = Math.max(0, OUTPUT_LIMIT - output[field].length);
      output[field] += chunk.slice(0, available);
      if (chunk.length > available) stop("PowerShell output exceeded its limit.");
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", collect("stdout"));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", collect("stderr"));
    child.on("error", (err) => finish({ error: `Could not start ${POWERSHELL}: ${err.message}` }));
    const ended = (code) => {
      if (stopped) return finish({ error: stopped, outcome_unknown: true });
      if (code !== 0) return finish({ error: output.stderr.trim() || `powershell exited with code ${code}` });
      finish({ stdout: output.stdout });
    };
    // "close" waits for every holder of the output pipes, so a native program
    // the script started could keep a stopped or finished call from returning.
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
