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

// A message outside a reply: the user's own, an error, or a notice.
// Memoized so a streamed token re-renders only the message it belongs to.
export const Message = memo(function Message({ entry }) {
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
