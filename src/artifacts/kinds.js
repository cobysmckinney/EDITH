// The kinds of document Wingman shows as an artifact. A kind is named by its
// file extension. create_artifact writes pages, PDFs and presentations (the
// `type` the model passes); a workbook comes from write_document.
import { extname } from "node:path";

// opensInOwnApp: the desktop offers to open the file in the app the system
// has for it. Never an HTML page: it is model output, shown only in the
// Artifacts panel's locked-down session, never in the user's browser with
// its network access (#398). It can still be shown in its folder or copied.
export const ARTIFACT_KINDS = Object.freeze({
  html: Object.freeze({ label: "HTML page", extension: ".html", extensions: [".html", ".htm"], mime: "text/html", opensInOwnApp: false }),
  pdf: Object.freeze({ label: "PDF", extension: ".pdf", extensions: [".pdf"], mime: "application/pdf", opensInOwnApp: true }),
  pptx: Object.freeze({ label: "PowerPoint presentation", extension: ".pptx", extensions: [".pptx"],
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", opensInOwnApp: true }),
  xlsx: Object.freeze({ label: "Excel workbook", extension: ".xlsx", extensions: [".xlsx"],
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", opensInOwnApp: true }),
});

export const ARTIFACT_TYPES = Object.freeze(Object.keys(ARTIFACT_KINDS));
// The kinds create_artifact writes itself.
export const CREATABLE_TYPES = Object.freeze(["html", "pdf", "pptx"]);

// Files larger than this are not loaded for display.
export const MAX_VIEW_BYTES = 64 * 1024 * 1024;

// The kind of a file by its extension, or null when it is not one Wingman shows.
export function artifactKindOf(path) {
  const extension = extname(String(path ?? "")).toLowerCase();
  return ARTIFACT_TYPES.find((kind) => ARTIFACT_KINDS[kind].extensions.includes(extension)) ?? null;
}

// Whether an artifact of this kind may be opened in its own app.
export function opensInOwnApp(kind) {
  return isArtifactType(kind) && ARTIFACT_KINDS[kind].opensInOwnApp === true;
}

export function isArtifactType(value) {
  return typeof value === "string" && Object.hasOwn(ARTIFACT_KINDS, value);
}
