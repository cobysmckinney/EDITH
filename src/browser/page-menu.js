// The right-click menu of a page in Wingman's browser, built from Electron's
// context-menu params: open a link or image in a new tab, copy its address,
// edit a field, copy or search for selected text, or go back, forward and
// reload. Everything stays in Wingman's browser: nothing opens in another
// app, and a link that is not a web page gets no "open" item.
// Pure: returns Electron menu template items; src/desktop/browser-view.js
// pops it up for the user's own right-clicks, never for Wingman's.
import { isWebUrl } from "./operations.js";

const MAX_SUGGESTIONS = 5;
const SEARCH_LABEL_CHARS = 28;
// The most text a search from the menu sends to the search page.
const MAX_SEARCH_CHARS = 400;

const webAddress = (value) => (typeof value === "string" && value !== "about:blank" && isWebUrl(value) ? value : "");

// A selection's text as the menu's label shows it, on one line.
function searchLabel(text) {
  const line = text.replace(/\s+/g, " ").trim();
  return `Search the web for "${line.length > SEARCH_LABEL_CHARS ? `${line.slice(0, SEARCH_LABEL_CHARS - 1)}…` : line}"`;
}

// params: Electron's context-menu params. page: { canGoBack, canGoForward }.
// actions: { openInNewTab(url), copyText(text), copyImage(x, y), search(text),
// replaceMisspelling(word), cut(), copy(), paste(), selectAll(), back(),
// forward(), reload() }.
export function pageMenuTemplate(params = {}, page = {}, actions = {}) {
  const groups = [];
  const flags = params.editFlags ?? {};
  const editable = params.isEditable === true;
  const word = editable && typeof params.misspelledWord === "string" ? params.misspelledWord : "";
  if (word) {
    const suggestions = (Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions : [])
      .filter((item) => typeof item === "string" && item).slice(0, MAX_SUGGESTIONS);
    groups.push(suggestions.length
      ? suggestions.map((suggestion) => ({ label: suggestion, click: () => actions.replaceMisspelling?.(suggestion) }))
      : [{ label: "No spelling suggestions", enabled: false }]);
  }
  const link = webAddress(params.linkURL);
  if (link) {
    groups.push([
      { label: "Open link in new tab", click: () => actions.openInNewTab?.(link) },
      { label: "Copy link address", click: () => actions.copyText?.(link) },
    ]);
  }
  const image = params.mediaType === "image" ? webAddress(params.srcURL) : "";
  if (image) {
    groups.push([
      { label: "Open image in new tab", click: () => actions.openInNewTab?.(image) },
      { label: "Copy image", click: () => actions.copyImage?.(params.x, params.y) },
      { label: "Copy image address", click: () => actions.copyText?.(image) },
    ]);
  }
  const selection = String(params.selectionText ?? "");
  if (editable) {
    groups.push([
      { label: "Cut", enabled: flags.canCut !== false, click: () => actions.cut?.() },
      { label: "Copy", enabled: flags.canCopy !== false, click: () => actions.copy?.() },
      { label: "Paste", enabled: flags.canPaste !== false, click: () => actions.paste?.() },
      { label: "Select all", enabled: flags.canSelectAll !== false, click: () => actions.selectAll?.() },
    ]);
  } else if (selection.trim()) {
    groups.push([
      { label: "Copy", click: () => actions.copy?.() },
      { label: searchLabel(selection), click: () => actions.search?.(selection.trim().slice(0, MAX_SEARCH_CHARS)) },
    ]);
  }
  // Right-clicking the page itself: where to go.
  if (!groups.length) {
    groups.push([
      { label: "Back", enabled: page.canGoBack === true, click: () => actions.back?.() },
      { label: "Forward", enabled: page.canGoForward === true, click: () => actions.forward?.() },
      { label: "Reload", click: () => actions.reload?.() },
    ]);
    const address = webAddress(params.pageURL);
    if (address) groups.push([{ label: "Copy page address", click: () => actions.copyText?.(address) }]);
  }
  return groups.flatMap((group, index) => (index ? [{ type: "separator" }, ...group] : group));
}
