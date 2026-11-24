import React, { memo, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';
import { chatStatusView, chatTitle, relativeTime } from './chat-store.js';

export const NAV_PAGES = [
  { id: 'schedule', label: 'Schedule', icon: 'clock', count: 'jobs' },
  { id: 'skills', label: 'Skills', icon: 'layers', count: 'skills' },
  { id: 'scripts', label: 'Scripts', icon: 'code', count: 'scripts' },
  { id: 'memory', label: 'Memory', icon: 'memory', count: 'memories' },
  { id: 'history', label: 'History', icon: 'save' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

function StatusIcon({ view }) {
  if (view.status === 'working') return <span className="chat-icon chat-icon-working" aria-hidden="true"><span className="spinner" /></span>;
  const glyph = { awaiting_approval: '!', done: '✓', error: '✗' }[view.status];
  return <span className={`chat-icon chat-icon-${view.tone}`} aria-hidden="true">{glyph ?? ''}</span>;
}

// Re-renders once a minute for the relative times.
function useMinuteClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function RenameField({ title, onDone }) {
  const [value, setValue] = useState(title);
  const field = useRef(null);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const finish = save => onDone(save && value.trim() && value.trim() !== title ? value.trim() : null);
  return <input ref={field} className="chat-rename" value={value} maxLength={80} aria-label="Chat name"
    onChange={event => setValue(event.target.value)} onBlur={() => finish(true)}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    }} />;
}

const ChatItem = memo(function ChatItem({ summary, selected, now, onSelect, onRename, onClose }) {
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState(false);
  const view = chatStatusView(summary);
  const title = chatTitle(summary);
  const time = relativeTime(summary.lastActivity, now);
  const sub = view.detail || view.label || time || 'Idle';
  useEffect(() => {
    if (!menu) return undefined;
    const close = () => setMenu(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menu]);
  return <li className={`chat-item status-${view.status}${selected ? ' selected' : ''}`} data-chat-id={summary.id}
    onContextMenu={event => { event.preventDefault(); setMenu(true); }}>
    {renaming
      ? <RenameField title={title} onDone={value => { setRenaming(false); if (value) onRename(summary.id, value); }} />
      : <button type="button" className="chat-open" aria-current={selected ? 'page' : undefined} onClick={() => onSelect(summary.id)}
        title={view.label ? `${title} — ${view.label}` : title}>
        <StatusIcon view={view} />
        <span className="chat-text">
          <span className="chat-title">{title}</span>
          <span className="chat-sub">{sub}{view.label && time ? <span className="chat-time"> · {time}</span> : null}</span>
        </span>
      </button>}
    {!renaming && <span className="chat-actions">
      <button type="button" className="icon-button" aria-label={`Rename ${title}`} title="Rename" onClick={() => setRenaming(true)}><Icon name="pencil" size={13} /></button>
      <button type="button" className="icon-button chat-close" aria-label={`Close ${title}`} title="Close chat" onClick={() => onClose(summary.id)}>×</button>
    </span>}
    {menu && <div className="chat-menu" role="menu" aria-label={`${title} actions`} onKeyDown={event => { if (event.key === 'Escape') setMenu(false); }}>
      <button type="button" role="menuitem" autoFocus onClick={() => { setMenu(false); setRenaming(true); }}>Rename</button>
      <button type="button" role="menuitem" onClick={() => { setMenu(false); onClose(summary.id); }}>Close chat</button>
    </div>}
  </li>;
});

export const Sidebar = memo(function Sidebar({ list, selectedChatId, page, counts, awaitingApproval, collapsed, onToggle,
  onNewChat, onSelect, onRename, onClose, onNavigate }) {
  const now = useMinuteClock();
  return <aside id="sidebar" className={`sidebar${collapsed ? ' collapsed' : ''}`} aria-label="Chats and sections">
    <div className="sidebar-top">
      <span className="brand">{BRAND}</span>
      <button type="button" className="icon-button" onClick={onToggle} aria-label="Hide sidebar" title="Hide sidebar"><Icon name="panel" size={17} /></button>
    </div>
    <button id="new-chat" type="button" className="new-chat" onClick={onNewChat}><Icon name="plus" size={16} /> New chat</button>
    <nav className="chat-nav" aria-label="Open chats">
      <h2 className="sidebar-heading">Chats{awaitingApproval > 0 && <span className="chat-badge" title="Chats waiting for your approval">{awaitingApproval}</span>}</h2>
      <ul id="chat-list">
        {list.map(summary => <ChatItem key={summary.id} summary={summary} selected={page === 'chat' && summary.id === selectedChatId} now={now}
          onSelect={onSelect} onRename={onRename} onClose={onClose} />)}
      </ul>
    </nav>
    <nav className="page-nav" aria-label="Sections">
      {NAV_PAGES.map(item => <button key={item.id} type="button" id={item.id === 'settings' ? 'settings' : `nav-${item.id}`} className="nav-item"
        aria-current={page === item.id ? 'page' : undefined} onClick={() => onNavigate(item.id)}>
        <Icon name={item.icon} size={16} /><span>{item.label}</span>
        {item.count && counts?.[item.count] > 0 && <span className="nav-count">{counts[item.count]}</span>}
      </button>)}
    </nav>
  </aside>;
});
