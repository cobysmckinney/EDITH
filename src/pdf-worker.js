// Untrusted PDF parsing is isolated from the agent event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

const MAX_PAGES = 100;
// Totals bound the worker's work; one dense page is truncated, not fatal.
const MAX_TEXT_ITEMS = 200_000;
const MAX_TEXT_CHARS = 8_000;
const IMAGE_OPS = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask]);

// Count from the first visible character. Once the buffer is full, check
// for more text without keeping the rest of a large decoded string.
function pageText(items) {
  let text = '', truncated = false;
  for (const { str, hasEOL } of items) {
    if (typeof str !== 'string') continue;
    const value = text ? str : str.trimStart();
    const room = MAX_TEXT_CHARS - text.length;
    text += value.slice(0, room);
    if (value.length > room && /\S/.test(value.slice(room))) {
      truncated = true;
      break;
    }
    if (text && hasEOL && text.length < MAX_TEXT_CHARS) text += '\n';
  }
  if (truncated && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return { text: text.trimEnd(), truncated };
}

async function parse(bytes) {
  if (!Buffer.from(bytes.subarray(0, 8)).toString('latin1').startsWith('%PDF-')) throw new Error('Malformed PDF.');
  let task;
  try {
    task = getDocument({ data: bytes, useSystemFonts: false,
      disableFontFace: true, isEvalSupported: false, verbosity: 0,
      stopAtErrors: true });
    const document = await task.promise;
    const items = [], warnings = [];
    // A longer document is read up to the page limit; the rest is named as omitted.
    const pages = Math.min(document.numPages, MAX_PAGES);
    if (document.numPages > MAX_PAGES) {
      warnings.push(`PDF page limit reached: the document has ${document.numPages} pages; pages ${MAX_PAGES + 1}-${document.numPages} omitted.`);
    }
    let textCount = 0;
    for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      if (textCount + content.items.length > MAX_TEXT_ITEMS) {
        warnings.push(`PDF text item limit reached; pages ${pageNumber}-${pages} omitted.`);
        page.cleanup();
        break;
      }
      textCount += content.items.length;
      const { text, truncated } = pageText(content.items);
      if (truncated) {
        warnings.push(`Page ${pageNumber} text truncated at ${MAX_TEXT_CHARS} characters; the rest of the page was omitted.`);
      }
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
