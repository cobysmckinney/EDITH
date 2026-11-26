// The app focuses its message box when it starts and after each reply, and
// an approval's button when one is asked for. In a page, that would pull the
// visitor's keyboard focus into the demo and scroll the page to it, so focus
// waits until they use the demo, and never scrolls.
//
// Only the visitor's own input counts. The demo's driver types a scenario
// and presses Enter with events it makes itself; those are not trusted
// events and must not open the gate, or autoplay alone would let the next
// reply take the page's focus.
// target: the demo's window. prototype: whose focus() is held back.
// Returns a function that says whether the visitor has used the demo.
export function installFocusGate(target, prototype) {
  let engaged = false;
  const engage = event => { if (event.isTrusted) engaged = true; };
  target.addEventListener('pointerdown', engage, true);
  target.addEventListener('keydown', engage, true);
  const focus = prototype.focus;
  prototype.focus = function focusInDemo(options) {
    if (engaged) focus.call(this, { ...options, preventScroll: true });
  };
  return () => engaged;
}
