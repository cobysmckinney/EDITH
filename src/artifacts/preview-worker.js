// The viewer and show_artifact's PowerPoint outline share one bounded reader.
// Only this thread reads and parses the file. Transfer the finished bytes,
// keeping the object graph of a large workbook out of the desktop process.
import { parentPort, workerData } from "node:worker_threads";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { MAX_VIEW_BYTES } from "./kinds.js";

function readFile(path) {
  // A saved path may now be a FIFO. On POSIX, reach the descriptor check
  // without waiting inside open for a writer, even if the path just changed.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { problem: "It is not a file." };
    if (stats.size > MAX_VIEW_BYTES) return { problem: `It is larger than ${MAX_VIEW_BYTES / 1024 / 1024} MB.` };
    // Own the ArrayBuffer even for a small file. Never transfer a shared slab.
    const bytes = Buffer.allocUnsafeSlow(stats.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (offset !== stats.size || after.size !== stats.size || after.mtimeMs !== stats.mtimeMs) {
      return { problem: "The file changed while it was being read. Reload it to try again." };
    }
    return { bytes };
  } finally { closeSync(fd); }
}

function html(text) {
  return new TextEncoder().encode(text);
}

async function preview({ path, kind, title, outline }) {
  let file;
  try { file = readFile(path); }
  catch (error) {
    return { problem: error.code === "ENOENT" ? "The file is no longer there. It may have been moved or deleted." :
      `The file could not be read (${error.code ?? "error"}).` };
  }
  if (file.problem) return file;
  const { bytes } = file;
  if (kind === "html") return { body: bytes };
  if (kind === "pdf") return bytes.subarray(0, 5).toString("latin1") === "%PDF-" ? { body: bytes } : { problem: "It is not a PDF file." };
  try {
    // Files displayed as-is never need the Office parsers.
    if (kind === "pptx") {
      const { parsePresentation, presentationOutline } = await import("./pptx-preview.js");
      const slides = parsePresentation(bytes);
      if (outline) return presentationOutline(slides);
      const { renderPresentationHtml } = await import("./preview-html.js");
      return { body: html(renderPresentationHtml(slides, { title })),
        note: "A simplified preview. Open the file in PowerPoint for its exact layout, animations and effects." };
    }
    const { parseWorkbook } = await import("./xlsx-preview.js");
    const { renderWorkbookHtml } = await import("./preview-html.js");
    return { body: html(renderWorkbookHtml(parseWorkbook(bytes), { title })),
      note: "A preview. Formulas show the results stored in the file; open it in Excel to calculate and edit." };
  } catch (error) {
    const reason = /too long|too large/i.test(error.message) || /^This is not|has no (slides|visible sheets)|damaged/i.test(error.message)
      ? error.message : "The file is damaged, password-protected or in a form the preview does not read.";
    return { problem: `${reason} Use Open to view it in its own app.` };
  }
}

if (parentPort) {
  const result = await preview(workerData);
  parentPort.postMessage(result, result.body ? [result.body.buffer] : []);
}
