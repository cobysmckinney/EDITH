// Small rules of Wingman's browser that need nothing from Electron: its user
// agent, what the address bar opens, and where a download is saved.
import { existsSync } from "node:fs";
import { extname, join, win32 } from "node:path";
import { isWebUrl, MAX_URL_CHARS } from "./operations.js";

const SEARCH_URL = "https://duckduckgo.com/?q=";
const UA_PRODUCTS = new Set(["Mozilla", "AppleWebKit", "Chrome", "Safari"]);

// Chromium's user agent without the Electron and app tokens some sign-in
// pages reject.
export function browserUserAgent(userAgent) {
  return String(userAgent).replace(/ ([A-Za-z][\w.-]*)\/\S+/g, (token, product) => (UA_PRODUCTS.has(product) ? token : ""));
}

// What the address bar opens: a web address as typed, or a search for the text.
export function addressToUrl(input) {
  const text = String(input ?? "").trim();
  if (!text || text.length > MAX_URL_CHARS) return null;
  if (isWebUrl(text)) return text;
  const looksLikeHost = /^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#].*)?$/i.test(text) && !/\s/.test(text);
  if (looksLikeHost) {
    const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(text);
    const candidate = `${local ? "http" : "https"}://${text}`;
    if (isWebUrl(candidate)) return candidate;
  }
  return `${SEARCH_URL}${encodeURIComponent(text)}`;
}

// The last part of the name a site suggests, without characters a file name
// cannot have. Both / and \ end a folder, on every platform.
export function safeFileName(name) {
  const cleaned = win32.basename(String(name || "download")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "").slice(0, 150);
  return cleaned || "download";
}

// A path in the folder that no existing file has.
export function uniquePath(folder, name, exists = existsSync) {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let count = 0; count < 1_000; count++) {
    const candidate = join(folder, count ? `${stem} (${count})${extension}` : name);
    if (!exists(candidate)) return candidate;
  }
  return join(folder, `${stem} ${Date.now()}${extension}`);
}

// Whether a download may not be saved at a path: a file has it, or a
// download still in progress will (Chromium writes under another name until
// it is done). entries: { path, state } of the browser's downloads.
export function downloadPathTaken(path, entries, exists = existsSync) {
  const key = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  return exists(path) || entries.some((entry) => entry.state === "progressing" && key(entry.path) === key(path));
}

// Keeps at most max downloads, newest first: the oldest finished ones go,
// and one still in progress stays (it is still reported and waited for).
export function trimDownloads(entries, max) {
  for (let index = entries.length - 1; index >= 0 && entries.length > max; index--) {
    if (entries[index].state !== "progressing") entries.splice(index, 1);
  }
  return entries;
}
