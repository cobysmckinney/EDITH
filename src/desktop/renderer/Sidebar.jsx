import React, { memo, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';
import { chatStatusView, chatTitle, relativeTime, canSettle, sidebarSections } from './chat-store.js';

export const NAV_PAGES = [
  { id: 'bots', label: 'Bots', icon: 'bot', count: 'bots' },
  { id: 'schedule', label: 'Schedule', icon: 'clock', count: 'jobs' },
  { id: 'skills', label: 'Skills', icon: 'layers', count: 'skills' },
  // pack: shown only when the overview says this platform has that feature pack.
  { id: 'scripts', label: 'Scripts', icon: 'code', count: 'scripts', pack: 'windowsAdmin' },
  { id: 'memory', label: 'Memory', icon: 'memory', count: 'memories' },
  { id: 'usage', label: 'Usage', icon: 'chart' },
  { id: 'history', label: 'History', icon: 'save' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

// The section pages this platform offers (featurePacks from the overview).
export const navPagesFor = featurePacks => NAV_PAGES.filter(item => !item.pack || featurePacks?.[item.pack] === true);

function StatusIcon({ view }) {
  if (view.status === 'working') return <span className="chat-icon chat-icon-working" aria-hidden="true"><span className="spinner" /></span>;
  const glyph = { awaiting_approval: '!', done: '✓', error: '✗', settled: '✓' }[view.status];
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


const ChatItem = memo(function ChatItem({ summary, selected, now, onSelect, onRename, onClose, onSettle }) {
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState(false);
  const view = summary.settled && summary.status === 'idle' ? { status: 'settled', tone: 'settled', label: '' } : chatStatusView(summary);
  const title = chatTitle(summary);
  const time = relativeTime(summary.settled ? summary.settledAt : summary.lastActivity, now);
  const sub = view.detail || view.label || (summary.settled ? `Settled${time ? ` · ${time}` : ''}` : time) || 'Idle';
  const settleLabel = summary.settled ? 'Reopen' : 'Settle';
  useEffect(() => {
    if (!menu) return undefined;
    const close = () => setMenu(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menu]);
  return <li className={`chat-item status-${view.status}${summary.settled ? ' settled' : ''}${selected ? ' selected' : ''}`} data-chat-id={summary.id}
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
      {(summary.settled || canSettle(summary)) && <button type="button" className="icon-button" aria-label={`${settleLabel} ${title}`}
        title={summary.settled ? 'Reopen: move back to Chats' : 'Settle: work is complete'} onClick={() => onSettle(summary.id, !summary.settled)}>
        <Icon name={summary.settled ? 'back' : 'check'} size={13} /></button>}
      <button type="button" className="icon-button" aria-label={`Rename ${title}`} title="Rename" onClick={() => setRenaming(true)}><Icon name="pencil" size={13} /></button>
      <button type="button" className="icon-button chat-close" aria-label={`Close ${title}`} title="Close chat" onClick={() => onClose(summary.id)}>×</button>
    </span>}
    {menu && <div className="chat-menu" role="menu" aria-label={`${title} actions`} onKeyDown={event => { if (event.key === 'Escape') setMenu(false); }}>
      {(summary.settled || canSettle(summary)) && <button type="button" role="menuitem" onClick={() => { setMenu(false); onSettle(summary.id, !summary.settled); }}>{settleLabel}</button>}
      <button type="button" role="menuitem" autoFocus onClick={() => { setMenu(false); setRenaming(true); }}>Rename</button>
      <button type="button" role="menuitem" onClick={() => { setMenu(false); onClose(summary.id); }}>Close chat</button>
    </div>}
  </li>;
});

// A sidebar section that folds away, remembering whether it was open.
// Working chats (running, or waiting for an approval) sit above the open
// chats, open by default; settled chats (work that is complete) sit below
// them, folded by default, until cleared (their conversations stay in History).
function ChatGroup({ id, label, storageKey, openByDefault, items, selectedChatId, page, now, onSelect, onRename, onClose, onSettle, action }) {
  const [open, setOpen] = useState(() => { try { const saved = localStorage.getItem(storageKey); return saved === null ? openByDefault : saved === '1'; } catch { return openByDefault; } });
  useEffect(() => { try { localStorage.setItem(storageKey, open ? '1' : '0'); } catch { /* storage unavailable */ } }, [open]);
  if (!items.length) return null;
  return <div className={`chat-group ${id}-group`}>
    <h2 className={`sidebar-heading group-heading ${id}-heading`}>
      <button type="button" className={`group-toggle ${id}-toggle`} aria-expanded={open} aria-controls={`${id}-list`} onClick={() => setOpen(value => !value)}>
        <Icon name="chevron" size={12} /> {label} <span className="nav-count">{items.length}</span>
      </button>
      {action}
    </h2>
    {open && <ul id={`${id}-list`}>
      {items.map(summary => <ChatItem key={summary.id} summary={summary} selected={page === 'chat' && summary.id === selectedChatId} now={now}
        onSelect={onSelect} onRename={onRename} onClose={onClose} onSettle={onSettle} />)}
    </ul>}
  </div>;
}



export const Sidebar = memo(function Sidebar({ list, selectedChatId, page, counts, featurePacks, awaitingApproval, collapsed, onToggle,
  onNewChat, onSelect, onRename, onClose, onSettle, onClearSettled, onNavigate }) {
  const now = useMinuteClock();
  const { working, open: openChats, settled: settledChats } = sidebarSections(list);
  const itemProps = { selectedChatId, page, now, onSelect, onRename, onClose, onSettle };
  return <aside id="sidebar" className={`sidebar${collapsed ? ' collapsed' : ''}`} aria-label="Chats and sections">
    <div className="sidebar-top">
      <span className="brand">{BRAND}</span>
      <button type="button" className="icon-button" onClick={onToggle} aria-label="Hide sidebar" title="Hide sidebar"><Icon name="panel" size={17} /></button>
    </div>
    <button id="new-chat" type="button" className="new-chat" onClick={onNewChat}><Icon name="plus" size={16} /> New chat</button>
    <nav className="chat-nav" aria-label="Open chats">
      <ChatGroup id="working" label={<>Working{awaitingApproval > 0 && <span className="chat-badge" title="Chats waiting for your approval">{awaitingApproval}</span>}</>}
        storageKey="edith.workingOpen" openByDefault items={working} {...itemProps} />
      {/* No empty heading when every chat is working or settled. */}
      {openChats.length > 0 && <h2 className="sidebar-heading">Chats</h2>}
      <ul id="chat-list">
        {openChats.map(summary => <ChatItem key={summary.id} summary={summary} selected={page === 'chat' && summary.id === selectedChatId} now={now}
          onSelect={onSelect} onRename={onRename} onClose={onClose} onSettle={onSettle} />)}
      </ul>
      <ChatGroup id="settled" label="Settled" storageKey="edith.settledOpen" openByDefault={false} items={settledChats} {...itemProps}
        action={<button type="button" className="text-button small-button settled-clear" title="Close settled chats; their conversations stay in History" onClick={onClearSettled}>Clear</button>} />
    </nav>
    <nav className="page-nav" aria-label="Sections">
      {navPagesFor(featurePacks).map(item => <button key={item.id} type="button" id={item.id === 'settings' ? 'settings' : `nav-${item.id}`} className="nav-item"
        aria-current={page === item.id ? 'page' : undefined} onClick={() => onNavigate(item.id)}>
        <Icon name={item.icon} size={16} /><span>{item.label}</span>
        {item.count && counts?.[item.count] > 0 && <span className="nav-count">{counts[item.count]}</span>}
      </button>)}
    </nav>
  </aside>;
});
