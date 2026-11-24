import React, { memo, useLayoutEffect, useRef } from 'react';
import { createMarkdownView } from '../markdown.js';
import { BRAND, BRAND_INITIAL } from './brand.js';

// One streaming view per message: finished blocks render once, and each
// update only rebuilds the unfinished tail.
export function Markdown({ text }) {
  const target = useRef(null);
  const view = useRef(null);
  useLayoutEffect(() => {
    if (!target.current) return;
    view.current ??= createMarkdownView(target.current);
    view.current.update(text);
  }, [text]);
  return <div className="message-content" ref={target} />;
}

export function Author({ label, error = false }) {
  return <div className="message-author">
    <span className="avatar">{error ? '!' : BRAND_INITIAL}</span>
    <span>{label}</span>
  </div>;
}

// Memoized so a streamed token re-renders only the message it belongs to.
export const Message = memo(function Message({ entry }) {
  const user = /YOU|HISTORY/.test(entry.role);
  const error = /ERROR/.test(entry.role);
  return <article className={`message ${user ? 'message-user' : ''} ${error ? 'message-error' : ''}`}>
    {!user && <Author error={error} label={entry.role === 'EDITH' ? BRAND : entry.role} />}
    <Markdown text={entry.text} />
  </article>;
});
