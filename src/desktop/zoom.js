// Text size of the app window (Ctrl+= / Ctrl+- / Ctrl+0): a Chromium zoom
// level (factor 1.2^level), stepped, bounded and remembered across launches.
// Pure apart from the small store; the main process applies it.
import { readFileSync } from "node:fs";
import { replaceStoreFile } from "../store-file.js";

export const ZOOM_STEP = 0.5;
export const MIN_ZOOM_LEVEL = -2;
export const MAX_ZOOM_LEVEL = 3;

const clampLevel = (level) => Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, level));
// A saved or current level on the step grid and within bounds.
export function normalZoomLevel(value) {
  return Number.isFinite(value) ? clampLevel(Math.round(value / ZOOM_STEP) * ZOOM_STEP) : 0;
}

// direction: "in", "out" or "reset".
export function nextZoomLevel(level, direction) {
  if (direction === "reset") return 0;
  const current = normalZoomLevel(level);
  if (direction === "in") return clampLevel(current + ZOOM_STEP);
  if (direction === "out") return clampLevel(current - ZOOM_STEP);
  throw new Error("Invalid text size change.");
}

export const zoomPercent = (level) => Math.round(100 * 1.2 ** normalZoomLevel(level));

// The browser panel reports its area in the page's CSS pixels; the native
// page is placed in window pixels, which are CSS pixels times the zoom factor.
export function scaleBounds(bounds, factor) {
  if (!bounds || !Number.isFinite(factor) || factor <= 0 || factor === 1) return bounds;
  const x = Math.round(bounds.x * factor), y = Math.round(bounds.y * factor);
  return { x, y, width: Math.max(0, Math.round((bounds.x + bounds.width) * factor) - x), height: Math.max(0, Math.round((bounds.y + bounds.height) * factor) - y) };
}

// { level(), save(level) } over a small JSON file: { "zoomLevel": n }.
export function createZoomStore(path) {
  let level = 0;
  try { level = normalZoomLevel(JSON.parse(readFileSync(path, "utf8"))?.zoomLevel); } catch { /* the usual size */ }
  return {
    level: () => level,
    save(value) {
      level = normalZoomLevel(value);
      try { replaceStoreFile(path, `${JSON.stringify({ zoomLevel: level })}\n`); } catch { /* applies until Wingman restarts */ }
      return level;
    },
  };
}
