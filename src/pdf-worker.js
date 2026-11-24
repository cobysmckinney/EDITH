// Untrusted PDF parsing is isolated from the agent event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

const MAX_PAGES = 100;
const MAX_TEXT_ITEMS = 10_000;
const MAX_TEXT_CHARS = 8_000;
const IMAGE_OPS = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask]);

async function parse(bytes) {
  if (!Buffer.from(bytes.subarray(0, 8)).toString('latin1').startsWith('%PDF-')) throw new Error('Malformed PDF.');
  let task;
  try {
    task = getDocument({ data: bytes, useSystemFonts: false,
      disableFontFace: true, isEvalSupported: false, verbosity: 0,
      stopAtErrors: true });
    const document = await task.promise;
    if (document.numPages > MAX_PAGES) throw new Error('PDF page limit exceeded.');
    const items = [], warnings = [];
    let textCount = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const parts = [];
      let chars = 0;
      for (const entry of content.items) {
        if (++textCount > MAX_TEXT_ITEMS) throw new Error('PDF text item limit exceeded.');
        if (typeof entry.str !== 'string') continue;
        chars += entry.str.length + (entry.hasEOL ? 1 : 0);
        if (chars > MAX_TEXT_CHARS + 2) throw new Error('PDF page text exceeds the extraction item limit.');
        parts.push(entry.str);
        if (entry.hasEOL) parts.push('\n');
      }
      const text = parts.join('').trim();
      if (text.length > MAX_TEXT_CHARS) throw new Error('PDF page text exceeds the extraction item limit.');
      if (text) items.push({ page: pageNumber, text });
      else {
        const operators = await page.getOperatorList();
        if (operators.fnArray.some(op => IMAGE_OPS.has(op))) warnings.push(`Page ${pageNumber} is image-only; OCR unavailable.`);
        else warnings.push(`Page ${pageNumber} has no extractable text layer; OCR unavailable.`);
      }
      page.cleanup();
    }
    return { items, header: null, warnings, complete: warnings.length === 0 };
  } catch (error) {
    if (/^PDF (page|text item|page text) .*limit/.test(error.message)) throw error;
    if (error.name === 'PasswordException' || /password/i.test(error.name)) throw new Error('Encrypted PDF; password-protected extraction unavailable.');
    throw new Error('Malformed or unsupported PDF; extraction unavailable.');
  } finally {
    if (task) await task.destroy();
  }
}

try {
  const result = await parse(workerData);
  // Avoid cloning excessive output across the worker boundary.
  if (JSON.stringify(result).length > 1_000_000) throw new Error('PDF worker output limit exceeded.');
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
