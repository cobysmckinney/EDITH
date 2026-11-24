import React, { memo } from 'react';
import { Markdown } from './Markdown.jsx';
import { BRAND, BRAND_INITIAL } from './brand.js';

export { Markdown };

export function Author({ label, error = false, children }) {
  return <div className="message-author">
    <span className={`avatar${error ? ' avatar-error' : ''}`} aria-hidden="true">{error ? '!' : BRAND_INITIAL}</span>
    <span className="author-name">{label}</span>
    {children}
  </div>;
}

const ROLE_LABELS = { EDITH: BRAND, ERROR: 'Problem', SYSTEM: 'Notice', SETUP: 'Setup', STATUS: 'Status', CANCELLED: 'Stopped' };

// "EDITH learned a new skill: X" with View and Undo. Plain text only.
function LearnedNotice({ entry, onAction }) {
  const { learned } = entry;
  return <article className="message message-notice message-learned" aria-label="Learning">
    <Author label="Learned" />
    <p className="learned-text">{entry.text}{learned.undone ? ' (undone)' : ''}</p>
    {onAction && <div className="row-actions">
      <button type="button" className="outline-button small-button" onClick={() => onAction(entry, 'view')}>View</button>
      {learned.undoable && <button type="button" className="text-button small-button" onClick={() => onAction(entry, 'undo')}>Undo</button>}
    </div>}
  </article>;
}

// A message outside a reply: the user's own, an error, or a notice.
// Memoized so a streamed token re-renders only the message it belongs to.
export const Message = memo(function Message({ entry, onLearnedAction }) {
  if (entry.role === 'LEARNED' && entry.learned) return <LearnedNotice entry={entry} onAction={onLearnedAction} />;
  const user = /YOU|HISTORY/.test(entry.role);
  const error = /ERROR/.test(entry.role);
  if (user) {
    return <article className="message message-user" aria-label="You">
      <Markdown text={entry.text} />
    </article>;
  }
  return <article className={`message message-notice${error ? ' message-error' : ''}`} role={error ? 'alert' : undefined}>
    <Author error={error} label={ROLE_LABELS[entry.role] ?? entry.role} />
    <Markdown text={entry.text} />
  </article>;
});
