import React, { memo, useEffect, useRef, useState } from 'react';
import { announcement } from './announce-view.js';

// The window's one polite live region (#759), off screen: it says when a
// chat starts, needs the user's answer, finishes or fails (announce-view.js).
// It is in the page from the start, as screen readers only follow regions
// that were already there, and it keeps its last sentence: nothing blanks it
// when the reply finishes. A new sentence is a new node, so the same words
// twice ("Finished." for two replies in a row) are spoken twice.
export const Announcer = memo(function Announcer({ list, selectedChatId }) {
  const states = useRef(null);
  const [said, setSaid] = useState({ text: '', serial: 0 });
  useEffect(() => {
    const { states: next, text } = announcement(states.current, list, selectedChatId);
    states.current = next;
    if (text) setSaid(last => ({ text, serial: last.serial + 1 }));
  }, [list]);
  return <div id="announcer" className="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {said.text && <span key={said.serial}>{said.text}</span>}
  </div>;
});
