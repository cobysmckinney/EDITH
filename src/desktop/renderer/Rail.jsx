import React, { useMemo, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';

const SCHEDULED_PREFIX = '[Scheduled] ';

export const PAGES = [
  { id: 'chat', label: 'Chat', icon: 'chat' },
  { id: 'memory', label: 'Memory', icon: 'memory', count: 'memories' },
  { id: 'schedule', label: 'Schedule', icon: 'clock', count: 'jobs' },
  { id: 'skills', label: 'Skills', icon: 'layers', count: 'skills' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

function sessionGroup(savedAt) {
  const value = new Date(savedAt);
  const now = new Date();
  if (value.toDateString() === now.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (value.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return 'Earlier';
}

function SessionRow({ item, selected, busy, onResume, onDelete }) {
  const [confirming, setConfirming] = useState(false);
  const scheduled = item.title?.startsWith(SCHEDULED_PREFIX);
  const title = (scheduled ? item.title.slice(SCHEDULED_PREFIX.length) : item.title) || 'Untitled conversation';
  return <div className={`session-row ${selected ? 'selected' : ''}`}>
    <button className="session-open" onClick={() => onResume(item.id)} disabled={busy} title={item.title}>
      {scheduled && <span className="session-kind" title="Scheduled task run"><Icon name="clock" size={13} /></span>}
      <span className="session-title">{title}</span>
      <small>{new Date(item.savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</small>
    </button>
    <button className="session-delete icon-button" aria-label={`Delete ${title}`} title="Delete conversation" onClick={() => setConfirming(true)} disabled={busy}>
      <Icon name="trash" size={14} />
    </button>
    {confirming && <div className="delete-confirm" role="alertdialog" aria-label="Delete conversation">
      Delete this saved conversation?
      <div><button onClick={() => setConfirming(false)}>Cancel</button><button onClick={() => { setConfirming(false); onDelete(item.id); }}>Delete</button></div>
    </div>}
  </div>;
}

const CHAT_STATUS = { idle: '', working: 'Working', awaiting_approval: 'Needs your answer', error: 'Needs attention', done: 'Done' };

// Chats open in this window. Each keeps running while another is shown.
function OpenChats({ chats, shownChatId, onShow, onCloseChat }) {
  if (chats.length < 2) return null;
  const waiting = chats.filter(chat => chat.status === 'awaiting_approval').length;
  return <section className="open-chats" aria-label="Open chats">
    <div className="conversations-head"><h2>Open chats</h2>{waiting > 0 && <span className="nav-count" title="Chats waiting for your answer">{waiting}</span>}</div>
    {chats.map(chat => <div key={chat.id} className={`chat-row ${chat.id === shownChatId ? 'selected' : ''}`}>
      <button className="chat-open" onClick={() => onShow(chat.id)} title={CHAT_STATUS[chat.status] || chat.title}>
        <span className={`chat-status chat-${chat.status}`} aria-label={CHAT_STATUS[chat.status] || 'Idle'} />
        <span className="session-title">{chat.title}</span>
      </button>
      <button className="chat-close icon-button" aria-label={`Close ${chat.title}`} title="Close chat" onClick={() => onCloseChat(chat.id)}>×</button>
    </div>)}
  </section>;
}

export function Rail({ page, onNavigate, counts, sessions, selectedId, onNew, onResume, onDelete, busy, open, onClose, model,
  chats = [], shownChatId = null, onShowChat, onCloseChat }) {
  const [query, setQuery] = useState('');
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = sessions.filter(item => (item.title || '').toLowerCase().includes(needle));
    return ['Today', 'Yesterday', 'Earlier'].map(name => ({ name, items: filtered.filter(item => sessionGroup(item.savedAt) === name) }));
  }, [sessions, query]);
  const go = id => { onNavigate(id); onClose(); };

  return <aside className={`rail ${open ? 'rail-open' : ''}`} aria-label={BRAND}>
    <div className="rail-top">
      <div className="brand">{BRAND}</div>
      <button className="icon-button close-rail" onClick={onClose} aria-label="Close menu">×</button>
    </div>
    <button id="new-chat" className="new-chat" onClick={() => { onNew(); onClose(); }}><Icon name="plus" /> New chat</button>
    <nav className="rail-nav" aria-label="Sections">
      {PAGES.map(item => <button key={item.id} id={item.id === 'settings' ? 'settings' : `nav-${item.id}`} className="nav-item"
        aria-current={page === item.id ? 'page' : undefined} onClick={() => go(item.id)}>
        <Icon name={item.icon} size={17} />{item.label}
        {item.id === 'chat' && busy && <span className="nav-dot" title="Working" />}
        {item.count && counts?.[item.count] > 0 && <span className="nav-count">{counts[item.count]}</span>}
      </button>)}
    </nav>
    <OpenChats chats={chats} shownChatId={shownChatId} onShow={id => { onShowChat(id); onClose(); }} onCloseChat={onCloseChat} />
    <section className="conversations" aria-label="Saved conversations">
      <div className="conversations-head"><h2>Conversations</h2></div>
      <label className="session-search"><Icon name="search" size={15} />
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search" aria-label="Search conversations" />
      </label>
      <div className="session-list">
        {groups.map(group => group.items.length > 0 && <section key={group.name} className="session-group"><h3>{group.name}</h3>
          {group.items.map(item => <SessionRow key={item.id} item={item} selected={(item.ids ?? [item.id]).includes(selectedId) && page === 'chat'} busy={busy}
            onResume={id => { onResume(id); onClose(); }} onDelete={onDelete} />)}
        </section>)}
        {!groups.some(group => group.items.length) && <p className="rail-empty">{query ? 'No conversation matches that search.' : 'Save a conversation to keep it here.'}</p>}
      </div>
    </section>
    <div className="connection" title="Model in use">
      <span className={`connection-dot ${busy ? 'working' : ''}`} />
      <span>{model || 'No model chosen yet'}</span>
    </div>
  </aside>;
}
