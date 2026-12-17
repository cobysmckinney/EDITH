// The Artifacts panel's page: one native view in the main window that shows
// the document the user picked. An HTML artifact is shown as it is, a PDF in
// Chromium's PDF viewer, and a presentation or workbook as a preview page
// built here from the file (src/artifacts/). All of it runs in the offline
// artifact session (artifact-session.js): the page has no preload, no bridge
// to Wingman and no network, and it cannot navigate away or open a window.
//
// The renderer names an artifact by chat and id; the file's path never
// comes from it.
import { WebContentsView } from "electron";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { MAX_VIEW_BYTES } from "../artifacts/kinds.js";
import { ARTIFACT_ID } from "../artifacts/store.js";
import { parsePresentation } from "../artifacts/pptx-preview.js";
import { parseWorkbook } from "../artifacts/xlsx-preview.js";
import { PREVIEW_CSP, renderMessageHtml, renderPresentationHtml, renderWorkbookHtml } from "../artifacts/preview-html.js";
import { HTML_ARTIFACT_CSP, artifactWebPreferences, createArtifactSession, lockPage } from "./artifact-session.js";
import { printHtmlToPdf } from "./pdf-print.js";
import { recordDiagnostic } from "../diagnostics.js";

const PREVIEW_TIME_MS = 20_000;
const LINK_INTERVAL_MS = 800;
const ZOOM_LIMITS = Object.freeze({ min: -3, max: 4 });
const HTML_TYPE = "text/html; charset=utf-8";
const PDF_TYPE = "application/pdf";

function validBounds(bounds) {
  if (bounds === null) return true;
  return Boolean(bounds) && typeof bounds === "object" && ["x", "y", "width", "height"].every((key) => Number.isSafeInteger(bounds[key]) && bounds[key] >= 0 && bounds[key] <= 20_000)
    && bounds.width >= 50 && bounds.height >= 50;
}

// A check for the preview parsers: stops a file that takes too long to read.
function deadline(ms) {
  const end = Date.now() + ms;
  return () => { if (Date.now() > end) throw new Error("The file takes too long to read for a preview."); };
}

// The page for a file: { body, type, csp }, and a note when the page is a
// simplified view of the file. A file that cannot be shown gets a message
// page; `problem` then says why.
function artifactDocument(record) {
  const message = (problem) => ({ body: renderMessageHtml(`${basename(record.path)} cannot be shown`, problem), type: HTML_TYPE, csp: PREVIEW_CSP, problem });
  let bytes;
  try {
    const stats = statSync(record.path);
    if (!stats.isFile()) return message("It is not a file.");
    if (stats.size > MAX_VIEW_BYTES) return message(`It is larger than ${Math.round(MAX_VIEW_BYTES / 1024 / 1024)} MB.`);
    bytes = readFileSync(record.path);
  } catch (error) {
    return message(error.code === "ENOENT" ? "The file is no longer there. It may have been moved or deleted." : `The file could not be read (${error.code ?? "error"}).`);
  }
  try {
    if (record.kind === "html") return { body: bytes, type: HTML_TYPE, csp: HTML_ARTIFACT_CSP };
    if (record.kind === "pdf") {
      if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return message("It is not a PDF file.");
      return { body: bytes, type: PDF_TYPE };
    }
    const check = deadline(PREVIEW_TIME_MS);
    if (record.kind === "pptx") {
      return { body: renderPresentationHtml(parsePresentation(bytes, { check }), { title: record.title }), type: HTML_TYPE, csp: PREVIEW_CSP,
        note: "A simplified preview. Open the file in PowerPoint for its exact layout, animations and effects." };
    }
    return { body: renderWorkbookHtml(parseWorkbook(bytes, { check }), { title: record.title }), type: HTML_TYPE, csp: PREVIEW_CSP,
      note: "A preview. Formulas show the results stored in the file; open it in Excel to calculate and edit." };
  } catch (error) {
    recordDiagnostic("artifact_preview_failed", { kind: record.kind, error });
    const reason = /too long|too large/i.test(error.message) ? error.message
      : /^This is not|has no (slides|visible sheets)|damaged/i.test(error.message) ? error.message
      : "The file is damaged, password-protected or in a form the preview does not read.";
    return message(`${reason} Use Open to view it in its own app.`);
  }
}

// options: send(event) to the renderer; lookup(chatId, id) resolves an
// artifact's record ({ id, kind, title, path, bytes, version }) or null.
export function createArtifactManager({ send = () => {}, lookup }) {
  const artifacts = createArtifactSession();
  let mainWindow = null, view = null, bounds = null, shown = null, published = null, disposed = false, lastLink = 0, attached = false;
  let loadId = 0;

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
      send({ type: "artifact-view", state: { ...viewState(), problem: "The preview stopped working. Reload it to continue." } });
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
    if (disposed) throw new Error("Wingman is closing.");
    if (typeof id !== "string" || !ARTIFACT_ID.test(id)) throw new Error("Invalid artifact.");
    const record = lookup(chatId, id);
    if (!record) throw new Error("That artifact is no longer listed in this chat.");
    const request = ++loadId;
    await artifacts.ready;
    // The panel may already be closed or showing a different chat.
    if (disposed) throw new Error("Wingman is closing.");
    if (request !== loadId) return viewState();
    const document = artifactDocument(record);
    const next = artifacts.publish(document, basename(record.path));
    const target = ensureView();
    shown = { chatId, id, kind: record.kind, version: record.version, note: document.note, problem: document.problem };
    target.webContents.setZoomLevel(0);
    place();
    const previous = published;
    published = next;
    try { await target.webContents.loadURL(next.url); }
    catch (error) {
      // A newer load replaced this one: that is not a failure.
      if (published !== next) return viewState();
      recordDiagnostic("artifact_load_failed", { kind: record.kind, error });
      shown.problem = "The document could not be loaded.";
    } finally { previous?.withdraw(); }
    return viewState();
  }

  // End the page and its scripts. Background chats can still use the
  // offline session to print PDFs after the main window has closed.
  function closePreview() {
    loadId++;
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
      if (!validBounds(next)) throw new Error("Invalid artifact bounds.");
      bounds = next === null ? null : { x: next.x, y: next.y, width: next.width, height: next.height };
      place();
      return true;
    },
  };

  return {
    user,
    // The artifact host (src/artifacts/host.js): HTML to PDF, offline.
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
      closePreview();
      artifacts.dispose();
    },
  };
}
