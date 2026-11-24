import { extname } from "node:path";
import { openSync, readSync, closeSync } from "node:fs";
import { MAX_BINARY_SAMPLE_BYTES } from "./constants.js";

// Binary detection is shared by read_file, edit_file, and the search tools so a
// single definition decides what "not a text file" means.

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tif", ".tiff",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".class", ".o", ".obj", ".lib",
  ".zip", ".gz", ".tgz", ".bz2", ".7z", ".rar", ".xz", ".cab", ".msi",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".mp3", ".mp4", ".avi", ".mkv", ".mov", ".wav", ".flac", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".pyc", ".pdb", ".node", ".blob",
]);

export function isProbablyBinaryFile(fullPath) {
  if (BINARY_EXTENSIONS.has(extname(fullPath).toLowerCase())) return true;

  let handle;
  try {
    handle = openSync(fullPath, "r");
    const sample = Buffer.alloc(MAX_BINARY_SAMPLE_BYTES);
    const bytesRead = readSync(handle, sample, 0, sample.length, 0);
    for (let index = 0; index < bytesRead; index++) {
      if (sample[index] === 0) return true;
    }
    return false;
  } catch {
    // An unreadable file is treated as unsafe to decode.
    return true;
  } finally {
    if (handle !== undefined) {
      try { closeSync(handle); } catch {}
    }
  }
}
