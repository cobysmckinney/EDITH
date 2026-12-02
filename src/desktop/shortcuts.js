// The desktop app's keyboard shortcuts: one table, read by the window's key
// listener (src/desktop/renderer/App.jsx), by the browser panel, which passes
// these keys on to the app while a web page has the keyboard
// (src/desktop/browser-view.js), and by the Help page's list.
//
// Every shortcut needs Ctrl (Cmd on a Mac), so no single key ever acts, and
// none approves or denies a request. Pure data and functions: unit-tested in
// Node, no DOM or Electron.

// id: the action the app runs. keys: how the list shows it (Ctrl reads Cmd on
// a Mac). match: the key and modifiers that trigger it, besides Ctrl/Cmd.
export const SHORTCUTS = [
  { id: "new-chat", keys: "Ctrl+N", label: "New chat", match: { key: "n" } },
  { id: "next-chat", keys: "Ctrl+Tab", label: "Next chat in the sidebar", match: { key: "tab" } },
  { id: "previous-chat", keys: "Ctrl+Shift+Tab", label: "Previous chat in the sidebar", match: { key: "tab", shift: true } },
  { id: "chat-number", keys: "Ctrl+1 … Ctrl+9", label: "Go to the first … ninth chat in the sidebar", match: { digit: true } },
  { id: "focus-composer", keys: "Ctrl+J", label: "Go to the message box", match: { key: "j" } },
  { id: "stop", keys: "Ctrl+.", label: "Stop the shown chat's task", match: { key: "." } },
  { id: "toggle-sidebar", keys: "Ctrl+B", label: "Show or hide the sidebar", match: { key: "b" } },
  { id: "toggle-browser", keys: "Ctrl+Shift+B", label: "Open or close the browser panel", match: { key: "b", shift: true } },
  { id: "history", keys: "Ctrl+K", label: "Search saved conversations (History)", match: { key: "k" } },
  { id: "settings", keys: "Ctrl+,", label: "Settings", match: { key: "," } },
  { id: "shortcuts", keys: "Ctrl+/", label: "This list of shortcuts (Help)", match: { key: "/", anyShift: true } },
  { id: "zoom-in", keys: "Ctrl+=", label: "Larger text", match: { key: "=", anyShift: true } },
  { id: "zoom-out", keys: "Ctrl+-", label: "Smaller text", match: { key: "-", anyShift: true } },
  { id: "zoom-reset", keys: "Ctrl+0", label: "Text at its usual size", match: { key: "0" } },
];

// Keys whose shifted form differs on common layouts: Ctrl+Shift+= arrives as "+".
const SHIFTED = { "+": "=", "_": "-" };

// A key press as plain fields, from a DOM KeyboardEvent (ctrlKey, metaKey...)
// or an Electron input event (control, meta...).
function chordOf(event) {
  const ctrl = Boolean(event?.ctrlKey ?? event?.control);
  const meta = Boolean(event?.metaKey ?? event?.meta);
  return {
    key: String(event?.key ?? "").toLowerCase(), code: String(event?.code ?? ""),
    ctrl, meta, shift: Boolean(event?.shiftKey ?? event?.shift), alt: Boolean(event?.altKey ?? event?.alt),
    composing: Boolean(event?.isComposing),
  };
}

// The shortcut a key press triggers: { id, index } (index: 0-8 for
// chat-number), or null. mac: Cmd is the command key there, Ctrl elsewhere.
// Ctrl+Tab stays Ctrl on a Mac too, as in other apps.
export function shortcutFor(event, { mac = false } = {}) {
  const chord = chordOf(event);
  if (chord.composing || chord.alt) return null;
  const command = mac ? chord.meta : chord.ctrl && !chord.meta;
  const tabCommand = chord.ctrl && !chord.meta;
  const digit = /^Digit([1-9])$/.exec(chord.code)?.[1] ?? (/^[1-9]$/.test(chord.key) ? chord.key : null);
  const key = SHIFTED[chord.key] ?? chord.key;
  for (const shortcut of SHORTCUTS) {
    const { match } = shortcut;
    if (!(match.key === "tab" ? tabCommand : command)) continue;
    if (match.digit) { if (digit && !chord.shift) return { id: shortcut.id, index: Number(digit) - 1 }; continue; }
    if (key !== match.key) continue;
    if (!match.anyShift && chord.shift !== Boolean(match.shift)) continue;
    return { id: shortcut.id };
  }
  return null;
}

// What the list and tooltips show for a shortcut on this platform.
export function shortcutKeys(id, { mac = false } = {}) {
  const keys = SHORTCUTS.find((shortcut) => shortcut.id === id)?.keys ?? "";
  return mac && !keys.startsWith("Ctrl+Tab") && !keys.startsWith("Ctrl+Shift+Tab") ? keys.replaceAll("Ctrl+", "Cmd+") : keys;
}

// A control's tooltip with its shortcut: "New chat (Ctrl+N)".
export function withShortcut(title, id, options) {
  const keys = shortcutKeys(id, options);
  return keys ? `${title} (${keys})` : title;
}

// Shortcuts that leave the message box alone while the user dictates into it
// (switching chats or pages would end the recording): only text size then.
// The shortcut list is a Help page, so it waits like the other pages.
const WHILE_DICTATING = new Set(["zoom-in", "zoom-out", "zoom-reset"]);
export function allowedWhileDictating(id) {
  return WHILE_DICTATING.has(id);
}

// The chat a chat shortcut moves to. ids: the chats in sidebar order;
// current: the shown one (or null). step: +1 next, -1 previous; index: a
// position (Ctrl+1..9). Returns a chat id, or null when there is none.
export function chatAfterShortcut(ids, current, { step = 0, index = null } = {}) {
  if (!Array.isArray(ids) || !ids.length) return null;
  if (index !== null) return ids[index] ?? null;
  const at = ids.indexOf(current);
  if (at < 0) return ids[step < 0 ? ids.length - 1 : 0];
  return ids[(at + step + ids.length) % ids.length];
}
