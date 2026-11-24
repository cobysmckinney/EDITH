import { extname } from "node:path";
import { openSync, readSync, closeSync, readFileSync } from "node:fs";
import { TextDecoder } from "node:util";
import { MAX_BINARY_SAMPLE_BYTES } from "./constants.js";

// Binary detection is shared by read_file, edit_file, and the search tools so a
// single definition decides what "not a text file" means. Text decoding lives
// here too, so every tool reads UTF-8, UTF-16 and legacy ANSI files alike.

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".tif", ".tiff",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".class", ".o", ".obj", ".lib",
  ".zip", ".gz", ".tgz", ".bz2", ".7z", ".rar", ".xz", ".cab", ".msi",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".mp3", ".mp4", ".avi", ".mkv", ".mov", ".wav", ".flac", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".pyc", ".pdb", ".node", ".blob",
]);

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const LEGACY_TEXT_ENCODING = "windows-1252";

// The byte order mark, if any: UTF-16 files written by Windows PowerShell 5.1
// redirection start with FF FE and contain NUL bytes in every ASCII character.
export function detectBom(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return null;
}

function decodeUtf16Sample(sample, encoding) {
  const even = sample.subarray(0, sample.length - (sample.length % 2));
  return new TextDecoder(encoding).decode(even);
}

export function isProbablyBinaryFile(fullPath) {
  if (BINARY_EXTENSIONS.has(extname(fullPath).toLowerCase())) return true;

  let handle;
  try {
    handle = openSync(fullPath, "r");
    const buffer = Buffer.alloc(MAX_BINARY_SAMPLE_BYTES);
    const sample = buffer.subarray(0, readSync(handle, buffer, 0, buffer.length, 0));
    const bom = detectBom(sample);
    if (bom === "utf-16le" || bom === "utf-16be") {
      // UTF-16 text has NUL bytes but no NUL characters.
      return decodeUtf16Sample(sample, bom).includes("\0");
    }
    return sample.includes(0);
  } catch {
    // An unreadable file is treated as unsafe to decode.
    return true;
  } finally {
    if (handle !== undefined) {
      try { closeSync(handle); } catch {}
    }
  }
}

// Decodes file bytes as text. A BOM decides the encoding; otherwise strict
// UTF-8 is tried first and, when it fails, the legacy ANSI code page (Excel
// CSV exports, old Windows tools) unless fallback is null. The BOM is not part
// of the returned text; encodeText puts it back.
export function decodeText(bytes, { fallback = LEGACY_TEXT_ENCODING } = {}) {
  const bom = detectBom(bytes);
  if (bom) {
    return { text: new TextDecoder(bom).decode(bytes), encoding: bom, bom: true };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), encoding: "utf-8", bom: false };
  } catch (error) {
    if (!fallback) throw new Error("File is not valid UTF-8 text.", { cause: error });
    return { text: new TextDecoder(fallback).decode(bytes), encoding: fallback, bom: false };
  }
}

export function readTextFile(path, options) {
  const bytes = readFileSync(path);
  return { bytes, ...decodeText(bytes, options) };
}

// Encodes text back into the encoding decodeText reported. Legacy code pages
// cannot be written losslessly here, so they are refused.
export function encodeText(text, { encoding = "utf-8", bom = false } = {}) {
  if (encoding === "utf-8") {
    const body = Buffer.from(text, "utf8");
    return bom ? Buffer.concat([UTF8_BOM, body]) : body;
  }
  if (encoding === "utf-16le" || encoding === "utf-16be") {
    const body = Buffer.from(`${bom ? "﻿" : ""}${text}`, "utf16le");
    return encoding === "utf-16be" ? body.swap16() : body;
  }
  throw new Error(`Writing ${encoding} text is not supported.`);
}

// True when decoding and re-encoding reproduces the exact bytes, so an edit
// cannot silently change characters the model never saw.
export function isLosslessText(bytes, decoded) {
  try { return encodeText(decoded.text, decoded).equals(bytes); } catch { return false; }
}
