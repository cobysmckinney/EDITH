// The main window's size, position and maximized state between launches,
// kept in ~/.edith/desktop-window.json: { version, bounds: { x, y, width,
// height }, maximized }. Numbers only; no content. Main process only.
//
// A saved place is used only while it is still on a display: a window whose
// title bar is off every display (a monitor that is gone, a changed layout)
// opens at the default size, where the system puts it.
import { readJsonFile, writeJsonAtomic } from "./json-file.js";

export const DEFAULT_SIZE = Object.freeze({ width: 1100, height: 800 });
export const MIN_SIZE = Object.freeze({ width: 480, height: 480 });
// How much of the title bar must be on a display to reach it with the mouse.
const REACHABLE = Object.freeze({ width: 120, height: 32 });
const SAVE_DELAY_MS = 500;

const integer = (value) => Number.isSafeInteger(value);

function cleanBounds(value) {
  if (!value || typeof value !== "object") return null;
  const { x, y, width, height } = value;
  if (![x, y, width, height].every(integer) || width < MIN_SIZE.width || height < MIN_SIZE.height || width > 32_768 || height > 32_768) return null;
  return { x, y, width, height };
}

function overlap(a, b) {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

// The BrowserWindow options for a saved state on these displays (Electron's
// screen.getAllDisplays(): each has a workArea rectangle).
export function windowPlacement(saved, displays = []) {
  const bounds = cleanBounds(saved?.bounds);
  const maximized = saved?.maximized === true;
  const areas = displays.map((display) => display?.workArea)
    .filter((area) => area && [area.x, area.y, area.width, area.height].every(integer) && area.width > 0 && area.height > 0);
  if (!bounds) return { ...DEFAULT_SIZE, maximized: false };
  const titleBar = { x: bounds.x, y: bounds.y, width: bounds.width, height: REACHABLE.height };
  const home = areas.find((area) => {
    const shared = overlap(titleBar, area);
    return shared.width >= Math.min(REACHABLE.width, bounds.width) && shared.height >= REACHABLE.height;
  });
  if (home) return { ...bounds, maximized };
  // Off every display: the saved size where it fits, at the system's place.
  const largest = areas.reduce((best, area) => (!best || area.width * area.height > best.width * best.height ? area : best), null);
  const fit = (size, room, minimum) => Math.max(minimum, Math.min(size, room ?? size));
  return { width: fit(bounds.width, largest?.width, MIN_SIZE.width), height: fit(bounds.height, largest?.height, MIN_SIZE.height), maximized };
}

// load(displays) -> placement; track(window) saves after each change (moved,
// resized, maximized) and saveNow(window) at once, for the close.
export function createWindowStateStore(path, { delayMs = SAVE_DELAY_MS } = {}) {
  let timer = null;

  function saveNow(window) {
    clearTimeout(timer);
    timer = null;
    try {
      if (!window || window.isDestroyed()) return;
      // Minimized or maximized, the normal bounds are where it comes back to.
      const bounds = cleanBounds(window.getNormalBounds());
      if (bounds) writeJsonAtomic(path, { version: 1, bounds, maximized: window.isMaximized() });
    } catch { /* the window's place is a convenience */ }
  }

  return {
    load(displays) { return windowPlacement(readJsonFile(path), displays); },
    track(window) {
      const later = () => {
        clearTimeout(timer);
        timer = setTimeout(() => saveNow(window), delayMs);
        timer.unref?.();
      };
      for (const event of ["resize", "move", "maximize", "unmaximize"]) window.on(event, later);
    },
    saveNow,
  };
}
