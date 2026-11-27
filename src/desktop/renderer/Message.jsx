import React, { memo, useState } from 'react';
import { Markdown } from './Markdown.jsx';
import { BRAND, BRAND_INITIAL } from './brand.js';
import { copyText } from './clipboard.js';

export { Markdown };

// Copies text from a user click and says so for a moment.
export function CopyButton({ text, label = 'Copy', title }) {
  const [state, setState] = useState(label);
  const copy = () => copyText(text).then(() => setState('Copied'), () => setState('Copy failed'))
    .finally(() => setTimeout(() => setState(label), 1500));
  return <button type="button" className="text-button small-button" onClick={copy} title={title}>{state}</button>;
}

// A message's own actions (Copy), shown when it is hovered or focused.
export function MessageActions({ text, label = 'Copy', title = 'Copy as Markdown' }) {
  if (!String(text ?? '').trim()) return null;
  return <div className="message-actions"><CopyButton text={text} label={label} title={title} /></div>;
}

export function Author({ label, error = false, children }) {
  return <div className="message-author">
    <span className={`avatar${error ? ' avatar-error' : ''}`} aria-hidden="true">{error ? '!' : BRAND_INITIAL}</span>
    <span className="author-name">{label}</span>
    {children}
  </div>;
}

// RUN REPORT: a bot's unattended run reporting back in the chat with it.
// BTW: a side question that could not be shown in the side panel.
const ROLE_LABELS = { EDITH: BRAND, ERROR: 'Problem', SYSTEM: 'Notice', SETUP: 'Setup', STATUS: 'Status', CANCELLED: 'Stopped', 'RUN REPORT': 'Run report',
  TASK: 'Task', SESSIONS: 'Saved conversations', BTW: 'Side question' };

// Where a resumed conversation picks up: a quiet line across the column,
// with anything the user should know about the resume under it.
function SessionNote({ text }) {
  const [first = '', ...rest] = String(text).split('\n').filter(line => line.trim());
  return <div className="session-note" role="note">
    <p className="session-note-line"><span>{first}</span></p>
    {rest.map((line, index) => <p className="session-note-detail" key={index}>{line}</p>)}
  </div>;
}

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
// author: who replies in this chat when it is not EDITH itself (a bot's name).
export const Message = memo(function Message({ entry, onLearnedAction, author }) {
  if (entry.role === 'LEARNED' && entry.learned) return <LearnedNotice entry={entry} onAction={onLearnedAction} />;
  if (entry.role === 'SESSION') return <SessionNote text={entry.text} />;
  const user = /YOU|HISTORY/.test(entry.role);
  const error = /ERROR/.test(entry.role);
  if (user) {
    return <article className="message message-user" aria-label="You">
      <Markdown text={entry.text} />
      <MessageActions text={entry.text} />
    </article>;
  }
  // A reply outside a run is one from a resumed conversation: it reads like
  // a reply, not like a notice.
  const reply = entry.role === 'EDITH';
  return <article className={`message ${reply ? 'message-reply' : 'message-notice'}${error ? ' message-error' : ''}`} role={error ? 'alert' : undefined}>
    <Author error={error} label={(entry.role === 'EDITH' && author) || ROLE_LABELS[entry.role] || entry.role} />
    <Markdown text={entry.text} />
    {(reply || entry.role === 'RUN REPORT') && <MessageActions text={entry.text} />}
  </article>;
});
