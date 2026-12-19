// Whether Escape, pressed while a place is shown, goes back to the chat. It
// does not when something else in the window uses the key: a field being
// typed in (Escape clears or cancels there), an open menu or dialog, the
// tour, the Activity drawer, or a handler that already took it
// (defaultPrevented). doc: the document, for what is open; event: the keydown.
const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable=true]';
const MENUS_AND_DIALOGS = '[role=menu], [role=dialog], [role=alertdialog], dialog[open], [aria-modal=true], .tour-card';
const OPEN_OVER = `${MENUS_AND_DIALOGS}, #activity:not([hidden])`;

// An Escape of its own that nothing has taken.
function freeEscape(event) {
  if (event.key !== 'Escape' || event.defaultPrevented) return false;
  return !(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey);
}

function inField(event) {
  const target = event.target;
  return Boolean(target && typeof target.closest === 'function' && target.closest(EDITABLE));
}

export function escapeGoesBack(event, doc) {
  if (!freeEscape(event) || event.isComposing || event.repeat || doc.querySelector(OPEN_OVER)) return false;
  // Ctrl+, and Ctrl+K start in search. Clear a query before leaving the
  // page, and never treat a held key or IME cancellation as a second press.
  return !inField(event) || (event.target.dataset?.pageSearch === 'true' && event.target.value === '');
}

// Whether Escape closes the Activity drawer (drawer: its element). From
// inside it does, its own checkbox included; from elsewhere it is left to
// whatever else uses the key, as above.
export function escapeClosesDrawer(event, drawer, doc) {
  if (!freeEscape(event)) return false;
  if (drawer.contains(event.target)) return true;
  return !inField(event) && !doc.querySelector(MENUS_AND_DIALOGS);
}
