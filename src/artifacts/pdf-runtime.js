// Prints HTML to PDF from a process that has no Chromium of its own (the
// terminal, a scheduled run): starts Wingman's desktop runtime with a small
// entrypoint (src/desktop/pdf-print-main.js) that prints one page offline and
// exits. No window is shown.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PDF_PRINT_TIMEOUT_MS = 90_000;
const ENTRYPOINT = fileURLToPath(new URL("../desktop/pdf-print-main.js", import.meta.url));
const UNAVAILABLE = "Creating a PDF needs Wingman's desktop runtime, which is not available here";

async function runtimeExecutable() {
  try {
    const { resolveElectronExecutable } = await import("../desktop/launch.js");
    return await resolveElectronExecutable();
  } catch (error) {
    throw new Error(`${UNAVAILABLE}: ${error.message} Create the page as HTML instead, or make the PDF in the desktop app.`);
  }
}

function waitForExit(child, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stderr = "";
    const settle = (finish, value) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); finish(value); };
    const stop = (reason) => {
      settle(reject, reason);
      try { child.kill(); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => stop(new Error("Creating the PDF took too long and was stopped.")), timeoutMs);
    const onAbort = () => stop(signal.reason ?? new Error("Cancelled."));
    child.stderr?.on("data", (chunk) => { if (stderr.length < 4_000) stderr += chunk; });
    child.once("error", (error) => settle(reject, new Error(`${UNAVAILABLE}: ${error.message}`)));
    // "close" comes after stderr has been read to its end; "exit" can come
    // before, which would lose the reason the child printed.
    child.once("close", (code) => settle(resolve, { code, stderr }));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// options: { size, landscape, marginMm }. Resolves the PDF's bytes.
export async function printPdfWithRuntime(html, options, { signal, timeoutMs = PDF_PRINT_TIMEOUT_MS, resolveExecutable = runtimeExecutable, start = spawn } = {}) {
  signal?.throwIfAborted();
  const executable = await resolveExecutable();
  signal?.throwIfAborted();
  const folder = mkdtempSync(join(tmpdir(), "wingman-pdf-"));
  try {
    const input = join(folder, "page.html"), output = join(folder, "page.pdf");
    writeFileSync(input, html, { encoding: "utf8", mode: 0o600 });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = start(executable, [ENTRYPOINT, input, output, JSON.stringify(options), join(folder, "profile")], { stdio: ["ignore", "ignore", "pipe"], env, windowsHide: true });
    const { code, stderr } = await waitForExit(child, signal, timeoutMs);
    signal?.throwIfAborted();
    if (code !== 0) {
      const reason = /^EDITH-PDF: (.+)$/m.exec(stderr)?.[1];
      throw new Error(reason ? `The PDF could not be created: ${reason}` : `The PDF could not be created (the desktop runtime exited with code ${code}).`);
    }
    return readFileSync(output);
  } finally {
    try { removeTreeSync(folder, { maxRetries: 3 }); } catch { /* a temporary folder */ }
  }
}
