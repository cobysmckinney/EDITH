// What turns HTML into a PDF: Chromium's own printing. The desktop app does
// it in its artifact view's session (src/desktop/artifact-view.js) and
// registers itself here at startup. A process without a window (the
// terminal, a scheduled run) starts the desktop runtime just for the print
// (src/artifacts/pdf-runtime.js).
//
// A host is { printPdf(html, options, { signal }) => Buffer }. options:
// { size, landscape, marginMm } as checked by pdfPageOptions.
import { printPdfWithRuntime } from "./pdf-runtime.js";

let host = null;

export function setArtifactHost(next) {
  if (next !== null && typeof next?.printPdf !== "function") throw new Error("An artifact host needs a printPdf function.");
  host = next;
}

export function artifactHost() {
  return host;
}

export const PDF_PAGE_SIZES = Object.freeze(["Letter", "A4", "Legal", "Tabloid", "A3", "A5"]);
export const MAX_PDF_MARGIN_MM = 60;

// The page settings of a PDF, checked: { size, landscape, marginMm }.
// marginMm null leaves the margins to the page's own CSS (@page), or
// Chromium's default.
export function pdfPageOptions(page) {
  if (page === undefined || page === null) return { size: "Letter", landscape: false, marginMm: null };
  if (typeof page !== "object" || Array.isArray(page)) throw new Error("page must be an object: { size, landscape, margin_mm }.");
  const size = page.size ?? "Letter";
  const match = PDF_PAGE_SIZES.find((name) => name.toLowerCase() === String(size).toLowerCase());
  if (!match) throw new Error(`page.size must be one of ${PDF_PAGE_SIZES.join(", ")}.`);
  if (page.landscape !== undefined && typeof page.landscape !== "boolean") throw new Error("page.landscape must be true or false.");
  const margin = page.margin_mm;
  if (margin !== undefined && margin !== null && !(typeof margin === "number" && margin >= 0 && margin <= MAX_PDF_MARGIN_MM)) {
    throw new Error(`page.margin_mm must be a number from 0 to ${MAX_PDF_MARGIN_MM}.`);
  }
  return { size: match, landscape: page.landscape === true, marginMm: margin ?? null };
}

// Prints HTML to PDF bytes with whichever Chromium this process can reach.
export function printPdf(html, options, context = {}) {
  return host ? host.printPdf(html, options, context) : printPdfWithRuntime(html, options, context);
}

// How many pages a PDF written by Chromium has (0 when it cannot be told).
export function pdfPageCount(bytes) {
  const matches = bytes.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g);
  return matches ? matches.length : 0;
}
