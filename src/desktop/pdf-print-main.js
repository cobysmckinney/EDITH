// Entrypoint for one PDF print, started with the desktop runtime by a Wingman
// process that has no window (src/artifacts/pdf-runtime.js):
//   <electron> pdf-print-main.js <input.html> <output.pdf> <options json> <profile folder>
// Prints the page offline, writes the PDF and exits. It shows no window and
// takes no part in the desktop app (no single-instance lock, its own profile).
import { app } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { createArtifactSession } from "./artifact-session.js";
import { hardenRendererProcesses } from "./page-hardening.js";
import { printHtmlToPdf } from "./pdf-print.js";

const [input, output, optionsText, profile] = process.argv.slice(2);
const fail = (error) => { process.stderr.write(`EDITH-PDF: ${String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 500)}\n`); app.exit(1); };

if (!input || !output || !profile) fail(new Error("pdf-print-main needs an input file, an output file and a profile folder."));
else {
  app.setPath("userData", profile);
  app.disableHardwareAcceleration();
  hardenRendererProcesses(app);
  // Without a visible window Electron would otherwise quit before printing.
  app.on("window-all-closed", () => {});
  app.whenReady().then(async () => {
    const options = optionsText ? JSON.parse(optionsText) : {};
    const bytes = await printHtmlToPdf(createArtifactSession("wingman-pdf-print"), readFileSync(input, "utf8"), options);
    writeFileSync(output, bytes, { mode: 0o600 });
    app.exit(0);
  }).catch(fail);
}
