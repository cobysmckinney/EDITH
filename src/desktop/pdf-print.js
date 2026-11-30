// Prints an HTML document to PDF with Chromium, in the offline artifact
// session (src/desktop/artifact-session.js). The page's own scripts run (a
// chart drawn on a canvas prints), but it cannot load anything or go
// anywhere. Used by the desktop app and by the small print entrypoint that
// other Wingman processes start (pdf-print-main.js).
import { BrowserWindow } from "electron";
import { HTML_ARTIFACT_CSP, artifactWebPreferences, lockPage } from "./artifact-session.js";

export const PRINT_TIMEOUT_MS = 60_000;
const SETTLE_SCRIPT = "Promise.race([document.fonts.ready, new Promise(done => setTimeout(done, 3000))]).then(() => new Promise(done => setTimeout(done, 120)))";
const MM_PER_INCH = 25.4;

function pdfSettings({ size = "Letter", landscape = false, marginMm = null } = {}) {
  const inches = marginMm === null ? null : marginMm / MM_PER_INCH;
  return { printBackground: true, pageSize: size, landscape, preferCSSPageSize: true,
    margins: inches === null ? { marginType: "default" } : { marginType: "custom", top: inches, bottom: inches, left: inches, right: inches } };
}

// artifacts: the result of createArtifactSession. options: { size,
// landscape, marginMm }. Resolves the PDF's bytes.
export async function printHtmlToPdf(artifacts, html, options, { signal, timeoutMs = PRINT_TIMEOUT_MS } = {}) {
  signal?.throwIfAborted();
  await artifacts.ready;
  // Stopped while the session got ready: the abort listener below would not hear it.
  signal?.throwIfAborted();
  const published = artifacts.publish({ body: html, type: "text/html; charset=utf-8", csp: HTML_ARTIFACT_CSP }, "print.html");
  const window = new BrowserWindow({ show: false, width: 1100, height: 1400, skipTaskbar: true, title: "Wingman PDF",
    webPreferences: artifactWebPreferences(artifacts.session, { backgroundThrottling: false }) });
  let timer, onAbort;
  const stopped = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("The page took too long to print. Simplify it (a script may never finish) and try again.")), timeoutMs);
    onAbort = () => reject(signal.reason ?? new Error("Cancelled."));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const print = async () => {
    lockPage(window.webContents);
    await window.webContents.loadURL(published.url);
    try { await window.webContents.executeJavaScript(SETTLE_SCRIPT, true); } catch { /* print what is there */ }
    return window.webContents.printToPDF(pdfSettings(options));
  };
  try {
    const bytes = await Promise.race([print(), stopped]);
    return Buffer.from(bytes);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    published.withdraw();
    if (!window.isDestroyed()) window.destroy();
  }
}
