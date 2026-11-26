import React, { useState } from 'react';
import { Markdown } from './Markdown.jsx';
import { Spinner } from './Turn.jsx';
import { copyText } from './clipboard.js';
import { BRAND } from './brand.js';

// How long the panel takes to slide away; matches side-fall in style.css.
export const SIDE_CLOSE_MS = 160;

function CopyAnswer({ text }) {
  const [label, setLabel] = useState('Copy');
  const copy = () => copyText(text).then(() => setLabel('Copied'), () => setLabel('Copy failed'))
    .finally(() => setTimeout(() => setLabel('Copy'), 1500));
  return <button type="button" className="text-button small-button" onClick={copy}>{label}</button>;
}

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
  return <section id="side-panel" className={`side-panel${closing ? ' closing' : ''}`} role="dialog" aria-modal="false" aria-label="Side question" aria-busy={answering}>
    <header className="side-head">
      <span className="side-kicker">{answering && <Spinner />}Side question</span>
      <button type="button" className="icon-button side-close" onClick={onClose} aria-label="Close side answer" title="Close (Esc)">×</button>
    </header>
    <p className="side-question">{side.question}</p>
    <div className="side-body" tabIndex={0} aria-live="polite">
      {side.text ? <Markdown text={side.text} />
        : answering ? <p className="side-waiting">{author} is answering; the conversation carries on…</p> : null}
      {side.status === 'error' && <p className="side-error" role="alert">{side.error || 'The side question could not be answered.'}</p>}
    </div>
    <footer className="side-foot">
      <span>Not added to the conversation</span>
      {side.text && !answering && <CopyAnswer text={side.text} />}
    </footer>
  </section>;
}
