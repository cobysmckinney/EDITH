// What a page asked Wingman's browser for and did not get, in words for the
// result of the action that caused it. None of these shows anything on
// screen (Wingman's browser opens no window for a page), so the result is the
// only place Wingman learns that the page asked.
const NOTES = {
  tab_limit: ({ maxTabs }) => `The page tried to open a new tab, but Wingman already has ${maxTabs} tabs open in this chat, the most allowed, so none was opened. `
    + "Close a tab Wingman opened (close_tab) or ask the user to close some, then repeat the action.",
  loaded_limit: ({ maxLoaded }) => `The page tried to open a new tab, but Wingman's browser already has ${maxLoaded} pages loaded, the most at once, `
    + "and none can be set aside while the chats using them work, so none was opened. Close a tab Wingman opened (close_tab), then repeat the action.",
  not_web: () => "The page tried to open a new tab for an address that is not a web page, so none was opened: Wingman's browser opens only http and https addresses.",
  file_chooser: () => "The page asked for a file to be chosen. No file window was opened, and no file was attached: "
    + "use operation upload with the file field's ref and the files' paths (take a snapshot if you have no ref for it).",
  print: () => "The page asked to print. Wingman's browser does not print: no print window was opened and nothing was printed. "
    + "If the user needs the page on paper or as a file, tell them; a download link on the page still works.",
  color_chooser: () => "The page tried to open a color picker. Wingman's browser opens no color window, so no color was chosen. "
    + "If the page has a text field for the color (a hex code such as #1a73e8), type it there; otherwise tell the user the color could not be set.",
  bluetooth: () => "The page asked to connect to a Bluetooth device. Wingman's browser gives pages no devices: none was chosen and the page was told the request was cancelled. "
    + "If the site needs the device, tell the user that Wingman's browser cannot connect to it.",
};

export const PAGE_REQUEST_KINDS = Object.freeze(Object.keys(NOTES));

// kinds: the requests refused since the last report (any iterable of kinds).
// Each kind is told once, in a fixed order.
export function pageRequestNotes(kinds, details = {}) {
  const asked = new Set(kinds);
  return PAGE_REQUEST_KINDS.filter((kind) => asked.has(kind)).map((kind) => NOTES[kind](details));
}
