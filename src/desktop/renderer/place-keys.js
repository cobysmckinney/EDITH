// Whether Escape, pressed while a place is shown, goes back to the chat. It
// does not when something else in the window uses the key: a field being
// typed in (Escape clears or cancels there), an open menu or dialog, the
// tour, or a handler that already took it (defaultPrevented). doc: the
// document, for what is open; event: the keydown.
const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable=true]';
const OPEN_OVER = '[role=menu], [role=dialog], [role=alertdialog], dialog[open], [aria-modal=true], .tour-card';

export function escapeGoesBack(event, doc) {
  if (event.key !== 'Escape' || event.defaultPrevented) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  const target = event.target;
  if (target && typeof target.closest === 'function' && target.closest(EDITABLE)) return false;
  return !doc.querySelector(OPEN_OVER);
}
