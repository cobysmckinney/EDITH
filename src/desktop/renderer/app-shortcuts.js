// The window's keyboard shortcuts (the table is src/desktop/shortcuts.js):
// one keydown listener on the window, and the same keys passed on by the
// browser panel while a web page has the keyboard ('app-shortcut' events).
import { useEffect, useRef } from 'react';
import { SHORTCUTS, allowedWhileDictating, shortcutFor } from '../shortcuts.js';

export const IS_MAC = /Mac/i.test(globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? '');
const KNOWN = new Set(SHORTCUTS.map(shortcut => shortcut.id));
// Holding a key repeats only text size.
const REPEATS = new Set(['zoom-in', 'zoom-out']);

// The message box is read-only only while the user dictates into it.
const dictating = () => document.getElementById('input')?.readOnly === true;

// run(id, index): called with the shortcut's id (and a bot position for
// Ctrl+1..9). It always sees the latest `run`.
export function useAppShortcuts(run) {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    const perform = (id, index) => {
      if (!KNOWN.has(id) || (dictating() && !allowedWhileDictating(id))) return false;
      if (document.querySelector('dialog[open], [aria-modal=true]') && !id.startsWith('zoom-')) return false;
      latest.current(id, index);
      return true;
    };
    const onKeyDown = event => {
      if (event.defaultPrevented) return;
      const shortcut = shortcutFor(event, { mac: IS_MAC });
      if (!shortcut || (event.repeat && !REPEATS.has(shortcut.id))) return;
      if (perform(shortcut.id, shortcut.index)) event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    const unsubscribe = window.wingman.chats.onEvent(event => {
      if (event?.type !== 'app-shortcut' || typeof event.action !== 'string') return;
      perform(event.action, Number.isSafeInteger(event.index) && event.index >= 0 && event.index < 9 ? event.index : undefined);
    });
    return () => { window.removeEventListener('keydown', onKeyDown); unsubscribe(); };
  }, []);
}
