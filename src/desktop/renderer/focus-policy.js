// When Wingman may move keyboard focus by itself.
//
// A prompt that appears, or a reply that finishes, used to take focus
// wherever the user was. Mid-sentence that sent the next Space or Enter to
// the Approve button, and moved the rest of a URL being typed in the
// browser's address bar into the message box.
//
// The rules, in one place and without the DOM so they can be tested:
//   - focus is never taken from a field the user is typing in;
//   - a prompt that arrives while the user is typing gets focus on its card,
//     not on a button, so no key press answers it;
//   - a prompt's affirmative buttons accept nothing for a moment after it
//     appears, which also covers a double-click landing on the next prompt.
//
// The same rules hold for the prompts of Wingman's browser (a page's
// confirm(), a site asking for a client certificate) and its address bar.

import { useEffect, useState } from "react";

// How long after a key press the user still counts as typing.
export const TYPING_WINDOW_MS = 1_500;
// How long a new prompt's Approve button ignores clicks and keys.
export const ARM_DELAY_MS = 600;

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "password", "number", "date", "datetime-local", "month", "time", "week"]);

// A field keystrokes go into: an enabled text input, textarea, select or
// editable element.
export function isTextEntry(element) {
  if (!element || element.disabled || element.readOnly) return false;
  const tag = String(element.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return TEXT_INPUT_TYPES.has(String(element.type ?? "").toLowerCase());
  return element.isContentEditable === true;
}

// Whether a hint to focus the message box may be followed: not while the
// user is in another field, a menu or a dialog such as the tour.
export function mayTakeFocus(active, { ownField = null } = {}) {
  if (!active || active === ownField) return true;
  if (isTextEntry(active)) return false;
  return !active.closest?.('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]');
}

// Where Tab goes while a dialog keeps the keyboard: round its own controls,
// and back to them when focus is anywhere else (a click on the backdrop
// leaves it on the page). null: the next control is inside, as Tab finds it.
// focusable: the dialog's controls in order; backwards: Shift+Tab.
export function trappedTabTarget(focusable, active, backwards = false) {
  if (!focusable.length) return null;
  const first = focusable[0], last = focusable.at(-1);
  const index = focusable.indexOf(active);
  if (index === -1) return backwards ? last : first;
  if (backwards) return index === 0 ? last : null;
  return index === focusable.length - 1 ? first : null;
}

// Keep Tab in a visible overlay, including when a backdrop click put focus
// on the document. Leave an inner menu or a scrolling box its own Tab.
export function trapTab(event, container) {
  if (event.key !== "Tab" || !container) return;
  const controls = [...container.querySelectorAll("button, input, select, textarea, summary, a[href], [tabindex]")]
    .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
  const active = document.activeElement;
  if (active !== container && container.contains(active) && !controls.includes(active)) return;
  const target = trappedTabTarget(controls, active, event.shiftKey);
  if (target) { event.preventDefault(); target.focus(); }
}

// Where focus goes when a prompt appears:
//   "stay"    the user is typing in a field that still works: leave it there
//   "card"    the user was typing (the message box has just been disabled):
//             the card, where Space and Enter do nothing
//   "button"  nobody is typing: the prompt's default button
// A default button that refuses (Deny on a risky action) keeps getting focus
// in the second case: a stray Enter there denies, which is the safe answer.
export function promptFocus({ active, lastKeyAt = 0, now = Date.now(), affirmative = true } = {}) {
  if (isTextEntry(active)) return "stay";
  return affirmative && now - lastKeyAt < TYPING_WINDOW_MS ? "card" : "button";
}

// Puts focus where a new prompt may have it (promptFocus) and reports when
// its affirmative buttons start accepting input (false for ARM_DELAY_MS).
// promptId: a new value is a new prompt. cardRef: the prompt's element
// (tabIndex -1); buttonRef: its default button or field. affirmative: false
// when that default refuses (Deny), so it may take focus from a typist.
export function usePromptFocus(promptId, cardRef, buttonRef, affirmative = true) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const target = promptFocus({ active: document.activeElement, lastKeyAt: lastTypedAt(), affirmative });
    if (target === "card") cardRef.current?.focus();
    else if (target === "button") buttonRef.current?.focus();
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), ARM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [promptId]);
  return armed;
}

// The time of the last key that types something. Modifier keys alone, and
// keys pressed on a button, do not count as typing.
let lastKeyAt = 0;
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Tab", "Escape"]);
export function noteKey(event, now = Date.now()) {
  if (MODIFIERS.has(event?.key) || String(event?.target?.tagName ?? "").toUpperCase() === "BUTTON") return;
  lastKeyAt = now;
}
export const lastTypedAt = () => lastKeyAt;

// Starts watching key presses in a window; returns a function that stops.
export function watchTyping(target) {
  const listener = (event) => noteKey(event);
  target.addEventListener("keydown", listener, true);
  return () => target.removeEventListener("keydown", listener, true);
}

// Arrow keys in a menu (#759): Down and Up move to the next or the previous
// item, wrapping, Home and End to the first or the last. index: the item
// with focus (-1 for none); count: the items that can take focus. Returns
// the item to focus, or null for a key a menu does not use.
export function menuStep(key, index, count) {
  if (count <= 0) return null;
  if (key === "ArrowDown") return index < 0 ? 0 : (index + 1) % count;
  if (key === "ArrowUp") return index < 0 ? count - 1 : (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
