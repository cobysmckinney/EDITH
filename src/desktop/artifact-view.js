// The Artifacts panel's page: one native view in the main window that shows
// the document the user picked. An HTML artifact is shown as it is, a PDF in
// Chromium's PDF viewer, and a presentation or workbook as a preview page
// built here from the file (src/artifacts/). All of it runs in the offline
// artifact session (artifact-session.js): the page has no preload, no bridge
// to Orion and no network, and it cannot navigate away or open a window.
//
// The renderer names an artifact by chat and id; the file's path never
// comes from it.
import { WebContentsView } from "electron";
import { basename } from "node:path";
import { ARTIFACT_ID } from "../artifacts/store.js";
import { readPreview } from "../artifacts/preview.js";
import { PREVIEW_CSP, renderMessageHtml } from "../artifacts/preview-html.js";
import { HTML_ARTIFACT_CSP, artifactWebPreferences, createArtifactSession, lockPage } from "./artifact-session.js";
import { printHtmlToPdf } from "./pdf-print.js";
import { validPanelBounds } from "./zoom.js";
import { recordDiagnostic } from "../diagnostics.js";

const CONFIRMATION_MS = 750;
const LINK_INTERVAL_MS = 800;
const ZOOM_LIMITS = Object.freeze({ min: -3, max: 4 });
const HTML_TYPE = "text/html; charset=utf-8";
const PDF_TYPE = "application/pdf";

// Only the main process chooses the policy and MIME type. A failed preview
// gets a script-free problem page with a retry via the panel's Reload button.
function artifactDocument(record, result) {
  if (result.problem) {
    recordDiagnostic("artifact_preview_failed", { kind: record.kind });
    return { body: renderMessageHtml(`${basename(record.path)} cannot be shown`, result.problem), type: HTML_TYPE,
      csp: PREVIEW_CSP, problem: result.problem };
  }
  if (record.kind === "html") return { body: result.body, type: HTML_TYPE, csp: HTML_ARTIFACT_CSP };
  if (record.kind === "pdf") return { body: result.body, type: PDF_TYPE };
  return { ...result, type: HTML_TYPE, csp: PREVIEW_CSP };
}

const sameFile = (a, b) => a?.id === b.id && a.version === b.version && a.updatedAt === b.updatedAt && a.path === b.path && a.kind === b.kind;

// options: send(event) to the renderer; lookup(chatId, id) resolves an
// artifact's record ({ id, kind, title, path, bytes, version }) or null.
export function createArtifactManager({ send = () => {}, lookup, confirmationMs = CONFIRMATION_MS }) {
  const artifacts = createArtifactSession();
  let mainWindow = null, view = null, bounds = null, shown = null, published = null, disposed = false, lastLink = 0, attached = false;
  let loading = null;
  const waiting = new Set();

  // The renderer may be busy, hidden, or on a different chat. A tool waits
  // briefly for the actual page load, then reports only that it asked. No
  // close, superseding selection, or late callback can confirm another file.
  function confirmPreview(chatId, record, signal) {
    if (disposed || !usable() || signal?.aborted) return "requested";
    return new Promise(resolve => {
      const entry = { chatId, record, finish };
      const stop = () => finish("requested");
      const timer = setTimeout(stop, confirmationMs);
      function finish(status) {
        waiting.delete(entry);
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve(status);
      }
      waiting.add(entry);
      signal?.addEventListener("abort", stop, { once: true });
    });
  }

  function report(chatId, record, status) {
    for (const entry of waiting) {
      if (entry.chatId === chatId && sameFile(entry.record, record)) entry.finish(status);
    }
  }

  // A closed chat can disappear while the worker reads a file.
  function currentFile(chatId, record) {
    try { return sameFile(lookup(chatId, record.id), record); }
    catch { return false; }
  }

  function onLink(url) {
    // A page may ask once in a while, not in a loop.
    const now = Date.now();
    if (disposed || now - lastLink < LINK_INTERVAL_MS) return;
    lastLink = now;
    send({ type: "artifact-link", url: url.slice(0, 2048) });
  }

  function ensureView() {
    if (view && !view.webContents.isDestroyed()) return view;
    // plugins: Chromium's PDF viewer.
    view = new WebContentsView({ webPreferences: artifactWebPreferences(artifacts.session, { plugins: true }) });
    attached = false;
    const contents = view.webContents;
    lockPage(contents, url => { if (view?.webContents === contents) onLink(url); });
    // Ctrl+wheel zooms the page, as in a browser.
    contents.on("zoom-changed", (_event, direction) => {
      const level = contents.getZoomLevel() + (direction === "in" ? 0.5 : -0.5);
      contents.setZoomLevel(Math.max(ZOOM_LIMITS.min, Math.min(ZOOM_LIMITS.max, level)));
    });
    contents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit" || disposed || view?.webContents !== contents) return;
      recordDiagnostic("artifact_view_gone", { kind: String(details.reason).slice(0, 40) });
      if (!shown) return;
      shown.problem = "The preview stopped working. Reload it to continue.";
      send({ type: "artifact-view", state: viewState() });
    });
    return view;
  }

  const usable = () => Boolean(mainWindow) && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized();

  // Puts the view in the window at the panel's bounds, or takes it out.
  function place() {
    if (!view || view.webContents.isDestroyed()) return;
    const wanted = bounds !== null && shown !== null && usable();
    if (wanted && !attached) { mainWindow.contentView.addChildView(view); attached = true; }
    if (!wanted && attached) { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view); attached = false; }
    if (wanted) view.setBounds(bounds);
  }

  function viewState() {
    return shown ? { chatId: shown.chatId, id: shown.id, kind: shown.kind, version: shown.version, note: shown.note ?? "", problem: shown.problem ?? "" } : null;
  }

  async function load(chatId, id) {
    if (disposed) throw new Error("Orion is closing.");
    if (typeof id !== "string" || !ARTIFACT_ID.test(id)) throw new Error("Invalid artifact.");
    const record = lookup(chatId, id);
    if (!record) throw new Error("That artifact is no longer listed in Files.");
    // Never leave the previous chat's document visible under a new heading.
    closePreview();
    loading = new AbortController();
    const { signal } = loading;
    shown = { chatId, id, kind: record.kind, version: record.version };
    try {
      await artifacts.ready;
      if (signal.aborted) return null;
      const result = await readPreview(record, { signal });
      if (signal.aborted) return null;
      if (!currentFile(chatId, record)) { closePreview(); return null; }
      const document = artifactDocument(record, result);
      published = artifacts.publish(document, basename(record.path));
      const target = ensureView();
      Object.assign(shown, { note: document.note, problem: document.problem });
      target.webContents.setZoomLevel(0);
      place();
      await target.webContents.loadURL(published.url);
      if (signal.aborted) return null;
      if (!currentFile(chatId, record)) { closePreview(); return null; }
      // A successful navigation to Chromium's PDF viewer does not tell us
      // whether the viewer decoded and displayed any pages.
      const confirmed = record.kind !== "pdf" && attached && usable();
      report(chatId, record, shown.problem ? "failed" : confirmed ? "shown" : "requested");
    } catch (error) {
      if (signal.aborted) return null;
      recordDiagnostic("artifact_load_failed", { kind: record.kind, error });
      shown.problem = "The document could not be loaded.";
      report(chatId, record, "failed");
    }
    return viewState();
  }

  // End the page and its scripts. Background chats can still use the
  // offline session to print PDFs after the main window has closed.
  function closePreview() {
    loading?.abort();
    loading = null;
    shown = null;
    place();
    published?.withdraw();
    published = null;
    const contents = view?.webContents;
    view = null;
    attached = false;
    lastLink = 0;
    try { if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
    return true;
  }

  // --- The user's side (the Artifacts panel, over IPC) -------------------------

  const user = {
    // Shows an artifact of a chat. Resolves the view's state.
    show: (chatId, id) => load(chatId, id),
    // Reads the shown artifact's file again.
    reload: () => (shown ? load(shown.chatId, shown.id) : null),
    // Nothing is shown any more (the panel closed).
    clear: closePreview,
    // Where the panel shows the page (in the main window's content area), or
    // null while the panel is closed or covered.
    setBounds(next) {
      if (!validPanelBounds(next)) throw new Error("Invalid artifact bounds.");
      bounds = next === null ? null : { x: next.x, y: next.y, width: next.width, height: next.height };
      place();
      return true;
    },
  };

  return {
    user,
    // The artifact host (src/artifacts/host.js): preview confirmation and offline PDF printing.
    confirmPreview,
    printPdf: (html, options, context = {}) => printHtmlToPdf(artifacts, html, options, context),
    attachWindow(window) {
      if (mainWindow && mainWindow !== window) { bounds = null; closePreview(); }
      mainWindow = window;
      if (!window) return;
      for (const name of ["minimize", "restore", "hide", "show"]) window.on(name, place);
      window.once("closed", () => {
        if (mainWindow !== window) return;
        mainWindow = null;
        bounds = null;
        closePreview();
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of waiting) entry.finish("requested");
      closePreview();
      artifacts.dispose();
    },
  };
}
