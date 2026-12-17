// Text size of the app window (Ctrl+= / Ctrl+- / Ctrl+0): a Chromium zoom
// level (factor 1.2^level), stepped, bounded and remembered across launches.
// Pure apart from the small store; the main process applies it.
import { readFileSync } from "node:fs";
import { writeWholeFile } from "../core/store.js";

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

// Text size in Settings, General, Appearance (#747): four steps on the same
// zoom levels Ctrl+= and Ctrl+- move through (91 %, 100 %, 120 %, 144 %).
export const TEXT_SIZES = Object.freeze([
  Object.freeze({ id: "small", label: "Small", level: -0.5 }),
  Object.freeze({ id: "default", label: "Default", level: 0 }),
  Object.freeze({ id: "large", label: "Large", level: 1 }),
  Object.freeze({ id: "larger", label: "Larger", level: 2 }),
]);

// What the window shows of a level: { level, percent, size } where size is
// the step's id, or null for a level between steps (set with Ctrl+=).
export function textSizeView(level) {
  const value = normalZoomLevel(level);
  return { level: value, percent: zoomPercent(value), size: TEXT_SIZES.find((step) => step.level === value)?.id ?? null };
}

// The zoom level of a step's id; anything else is refused.
export function textSizeLevel(id) {
  const step = TEXT_SIZES.find((entry) => entry.id === id);
  if (!step) throw new Error("Choose a text size.");
  return step.level;
}

// The 50-pixel minimum applies in the renderer's CSS pixels. A legitimate
// native view can be smaller when the window is zoomed out.
export function validPanelBounds(bounds, minimum = 1) {
  if (bounds === null) return true;
  const keys = ["x", "y", "width", "height"];
  return Boolean(bounds) && typeof bounds === "object" && !Array.isArray(bounds) && Object.keys(bounds).length === keys.length
    && keys.every(key => Number.isSafeInteger(bounds[key]) && bounds[key] >= 0 && bounds[key] <= 20_000)
    && bounds.width >= minimum && bounds.height >= minimum;
}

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
      try { writeWholeFile(path, `${JSON.stringify({ zoomLevel: level })}\n`); } catch { /* applies until Wingman restarts */ }
      return level;
    },
  };
}
