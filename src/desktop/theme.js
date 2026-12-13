// The window's theme (#747): Settings, General, Appearance chooses System,
// Light or Dark (src/desktop/preferences.js). Electron's nativeTheme carries
// it to every page Wingman shows (the window, the splash, the crash page, the
// Files and Browser panels' own pages), whose stylesheets follow
// prefers-color-scheme. Applied before the window opens, so the first frame
// already has it.
import { THEMES } from "./preferences.js";

// The page's ground colour (--ground in style.css) under each theme, so a
// window opening or resizing never flashes the other one.
const GROUND = Object.freeze({ dark: "#000000", light: "#ffffff" });

// Sets nativeTheme.themeSource; an unknown value follows the system.
export function applyTheme(nativeTheme, theme) {
  const source = THEMES.includes(theme) ? theme : "system";
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  return source;
}

export const windowBackground = (nativeTheme) => (nativeTheme.shouldUseDarkColors ? GROUND.dark : GROUND.light);
