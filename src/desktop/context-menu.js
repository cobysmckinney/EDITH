// The app window's right-click menu, built from Electron's context-menu
// params: spelling suggestions for a misspelled word, Copy link address on a
// link, Cut/Copy/Paste/Select all in a text field, Copy on selected text.
// Nothing in it navigates or opens anything. Pages of Wingman's browser have
// their own rules (src/desktop/browser-view.js) and never get this menu.
// Pure: returns Electron menu template items; the main process pops it up.

const MAX_SUGGESTIONS = 6;

// actions: { replaceMisspelling(word), addToDictionary(word), copyText(text) }
export function contextMenuTemplate(params = {}, actions = {}) {
  const groups = [];
  const flags = params.editFlags ?? {};
  const word = typeof params.misspelledWord === "string" ? params.misspelledWord : "";
  if (params.isEditable && word) {
    const suggestions = (Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions : [])
      .filter((item) => typeof item === "string" && item).slice(0, MAX_SUGGESTIONS);
    groups.push([
      ...(suggestions.length
        ? suggestions.map((suggestion) => ({ label: suggestion, click: () => actions.replaceMisspelling?.(suggestion) }))
        : [{ label: "No spelling suggestions", enabled: false }]),
      { label: "Add to dictionary", click: () => actions.addToDictionary?.(word) },
    ]);
  }
  const link = typeof params.linkURL === "string" ? params.linkURL : "";
  if (link) groups.push([{ label: "Copy link address", click: () => actions.copyText?.(link) }]);
  if (params.isEditable) {
    groups.push([
      { role: "cut", label: "Cut", enabled: flags.canCut !== false },
      { role: "copy", label: "Copy", enabled: flags.canCopy !== false },
      { role: "paste", label: "Paste", enabled: flags.canPaste !== false },
    ], [{ role: "selectAll", label: "Select all", enabled: flags.canSelectAll !== false }]);
  } else if (String(params.selectionText ?? "").trim()) {
    groups.push([{ role: "copy", label: "Copy" }]);
  }
  return groups.flatMap((group, index) => (index ? [{ type: "separator" }, ...group] : group));
}
