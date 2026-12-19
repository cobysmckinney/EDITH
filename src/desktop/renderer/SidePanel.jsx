import React from 'react';
import { CloseButton } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { Spinner } from './Turn.jsx';
import { CopyButton } from './ui.jsx';
import { BRAND } from './brand.js';

// How long the panel takes to slide away; matches side-fall in style.css.
export const SIDE_CLOSE_MS = 160;

// The answer to a side question (/btw): a panel that slides up from the
// message box while the conversation carries on underneath. It is not part
// of the conversation: closing it discards the answer, and stops the
// question when it is still being answered.
// side: { id, question, text, status: 'answering' | 'done' | 'error', error }.
// closing: it is sliding away (the owner removes it after SIDE_CLOSE_MS).
// author: who answers (a bot's name in the chat with that bot).
export function SidePanel({ side, closing, onClose, author = BRAND }) {
  if (!side) return null;
  // The answer is read from its start, so the panel does not follow the stream.
  const answering = side.status === 'answering';
  // "Close (Esc)" also from inside the panel; the keyboard goes back to the message box.
  const keyDown = event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
    document.getElementById('input')?.focus();
  };
  return <section id="side-panel" className={`side-panel vstack${closing ? ' closing' : ''}`} role="dialog" aria-modal="false" aria-label="Side question" aria-busy={answering} onKeyDown={keyDown}>
    <header className="side-head spread">
      <span className="side-kicker inline-row">{answering && <Spinner />}Side question</span>
      <CloseButton className="side-close" label="Close side answer" title="Close (Esc)" onClick={onClose} />
    </header>
    <p className="side-question">{side.question}</p>
    <div className="side-body" tabIndex={0} aria-live="polite">
      {side.text ? <Markdown text={side.text} />
        : answering ? <p className="side-waiting subtext">{author} is answering while work continues…</p> : null}
      {side.status === 'error' && <p className="side-error" role="alert">{side.error || 'The side question could not be answered.'}</p>}
    </div>
    <footer className="side-foot spread caption">
      <span>Separate from your main request</span>
      {side.text && !answering && <CopyButton text={side.text} />}
    </footer>
  </section>;
}
