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

// Page zoom steps, as other browsers have them (1 is 100 %). The browser's
// own profile remembers a site's zoom for every tab of that site while
// Wingman runs (Chromium keeps zoom per host).
export const PAGE_ZOOM_FACTORS = Object.freeze([0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]);

// The zoom factor after a step: direction "in", "out" or "reset".
export function nextPageZoom(factor, direction) {
  if (direction === "reset") return 1;
  const current = Number.isFinite(factor) && factor > 0 ? factor : 1;
  if (direction === "in") return PAGE_ZOOM_FACTORS.find((step) => step > current + 0.001) ?? PAGE_ZOOM_FACTORS.at(-1);
  if (direction === "out") return PAGE_ZOOM_FACTORS.findLast((step) => step < current - 0.001) ?? PAGE_ZOOM_FACTORS[0];
  throw new Error("Invalid page zoom.");
}

export const MAX_LINK_CHARS = 2_048;
// A link's address as the panel shows it under the page: a web address
// without a user name or password; "" for anything else.
export function linkAddress(value) {
  if (typeof value !== "string" || !isWebUrl(value) || value === "about:blank") return "";
  const url = new URL(value);
  url.username = ""; url.password = "";
  return url.href.slice(0, MAX_LINK_CHARS);
}

// Keeps at most max downloads, newest first: the oldest finished ones go,
// and one still in progress stays (it is still reported and waited for).
export function trimDownloads(entries, max) {
  for (let index = entries.length - 1; index >= 0 && entries.length > max; index--) {
    if (entries[index].state !== "progressing") entries.splice(index, 1);
  }
  return entries;
}
