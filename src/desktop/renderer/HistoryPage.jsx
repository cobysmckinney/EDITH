import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Empty } from './ui.jsx';

const SCHEDULED_PREFIX = '[Scheduled] ';
const GROUPS = ['Today', 'Yesterday', 'Earlier'];

function sessionGroup(savedAt, now = new Date()) {
  const value = new Date(savedAt);
  if (value.toDateString() === now.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return value.toDateString() === yesterday.toDateString() ? 'Yesterday' : 'Earlier';
}

function SessionRow({ item, open, onResume, onDelete }) {
  const [confirming, setConfirming] = useState(false);
  const scheduled = item.title?.startsWith(SCHEDULED_PREFIX);
  const title = (scheduled ? item.title.slice(SCHEDULED_PREFIX.length) : item.title) || 'Untitled conversation';
  return <li className={`session-row${open ? ' selected' : ''}`}>
    <button type="button" className="session-open" onClick={() => onResume(item.id)} title={item.title}>
      {scheduled && <span className="session-kind" title="Scheduled task run"><Icon name="clock" size={13} /></span>}
      <span className="session-title">{title}</span>
      {item.recovery && <span className="tag">Recovery</span>}
      {open && <span className="tag tag-sage">Open</span>}
      <small>{new Date(item.savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</small>
    </button>
    <button type="button" className="session-delete icon-button" aria-label={`Delete ${title}`} title="Delete conversation" onClick={() => setConfirming(true)}>
      <Icon name="trash" size={14} />
    </button>
    {confirming && <div className="delete-confirm" role="alertdialog" aria-label="Delete conversation">
      <span>Delete this saved conversation?</span>
      <div><button type="button" onClick={() => setConfirming(false)}>Cancel</button>
        <button type="button" onClick={() => { setConfirming(false); onDelete(item.id); }}>Delete</button></div>
    </div>}
  </li>;
}

// Saved conversations: resume one in a chat, or delete it.
// focusSearch: changes when the search field should take the keyboard (Ctrl+K).
export function HistoryPage({ sessions, openSessionIds, onResume, onDelete, focusSearch = 0 }) {
  const [query, setQuery] = useState('');
  const search = useRef(null);
  useEffect(() => { if (focusSearch) { search.current?.focus(); search.current?.select(); } }, [focusSearch]);
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = sessions.filter(item => (item.title || '').toLowerCase().includes(needle));
    return GROUPS.map(name => ({ name, items: filtered.filter(item => sessionGroup(item.savedAt) === name) }));
  }, [sessions, query]);
  const isOpen = item => (item.ids ?? [item.id]).some(id => openSessionIds.has(id));
  return <main className="page" aria-label="History">
    <PageHeader title="History" description="Saved and recovered conversations. Opening one continues it in a chat. A bot's conversation and its runs are with the bot." />
    <div className="page-toolbar">
      <label className="session-search"><Icon name="search" size={15} />
        <input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search conversations" aria-label="Search conversations" />
      </label>
    </div>
    {groups.map(group => group.items.length > 0 && <section key={group.name} className="session-group" aria-label={group.name}>
      <h2 className="section-title">{group.name}</h2>
      <ul className="session-list">{group.items.map(item => <SessionRow key={item.id} item={item} open={isOpen(item)} onResume={onResume} onDelete={onDelete} />)}</ul>
    </section>)}
    {!groups.some(group => group.items.length) && <Empty title={query ? 'Nothing matches' : 'No saved conversations yet'}>
      {query ? 'Try another search.' : 'Use Save in a chat to keep a conversation here. Recovery checkpoints appear here too.'}
    </Empty>}
  </main>;
}
