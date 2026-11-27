import React, { memo, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';
import { chatStatusView, chatTitle, relativeTime, canSettle, sidebarSections } from './chat-store.js';
import { botSidebarView, botChatOf, botChatsWaiting, chatsWithoutBots } from './bots-view.js';
import { whenLabel } from './ui.jsx';
import { navLayout, menuIndexAfterKey } from './nav-view.js';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';

// Shortcut keys shown in the tooltips of the controls that have one.
const SHORTCUT_OF = { history: 'history', settings: 'settings', help: 'shortcuts' };
const tip = (title, id) => (id ? withShortcut(title, id, { mac: IS_MAC }) : title);

// The button that brings a hidden sidebar back, with how many chats wait on the user.
export function ShowSidebarButton({ waiting = 0, onClick, className = 'icon-button', children }) {
  const label = waiting > 0 ? `Show sidebar: ${waiting} ${waiting === 1 ? 'chat waits' : 'chats wait'} on you` : 'Show sidebar';
  return <button type="button" className={`${className}${waiting > 0 ? ' has-badge' : ''}`} onClick={onClick} aria-label={label} title={tip(label, 'toggle-sidebar')}>
    {children}{waiting > 0 && <span className="chat-badge sidebar-badge" aria-hidden="true">{waiting}</span>}
  </button>;
}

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

// Whether a folding group is open, remembered across launches.
function useRememberedOpen(storageKey, openByDefault) {
  const [open, setOpen] = useState(() => { try { const saved = localStorage.getItem(storageKey); return saved === null ? openByDefault : saved === '1'; } catch { return openByDefault; } });
  useEffect(() => { try { localStorage.setItem(storageKey, open ? '1' : '0'); } catch { /* storage unavailable */ } }, [open]);
  return [open, setOpen];
}

// A sidebar section that folds away under its heading. `urgent` shows the
// count as a badge (chats waiting on you) instead of a quiet number.
function SidebarGroup({ id, label, count, urgent, storageKey, openByDefault = true, actions, children }) {
  const [open, setOpen] = useRememberedOpen(storageKey, openByDefault);
  return <section className={`side-group ${id}-group`} aria-label={label}>
    <h2 className={`sidebar-heading group-heading ${id}-heading`}>
      <button type="button" className={`group-toggle ${id}-toggle`} aria-expanded={open} aria-controls={`${id}-list`} onClick={() => setOpen(value => !value)}>
        <Icon name="chevron" size={12} /><span>{label}</span>
        {count > 0 && (urgent ? <span className="chat-badge" title="Chats waiting on you">{count}</span> : <span className="group-count">{count}</span>)}
      </button>
      {actions && <span className="group-actions">{actions}</span>}
    </h2>
    {open && children}
  </section>;
}

function ChatList({ id, items, selectedChatId, page, now, onSelect, onRename, onClose, onSettle }) {
  return <ul id={id} className="side-list">
    {items.map(summary => <ChatItem key={summary.id} summary={summary} selected={page === 'chat' && summary.id === selectedChatId} now={now}
      onSelect={onSelect} onRename={onRename} onClose={onClose} onSettle={onSettle} />)}
  </ul>;
}

function BotIcon({ tone }) {
  if (tone === 'working') return <span className="bot-icon bot-icon-working" aria-hidden="true"><span className="spinner" /></span>;
  return <span className={`bot-icon bot-icon-${tone}`} aria-hidden="true"><Icon name="bot" size={14} /></span>;
}

// A bot's row opens the chat with that bot. chat: its open chat, if any,
// whose state (working, waiting on you, something new) shows on the row.
const BotItem = memo(function BotItem({ bot, chat, selected, onOpen, onRun, onManage }) {
  const view = botSidebarView(bot, whenLabel, chat);
  const running = bot.lastStatus === 'running';
  return <li className={`bot-item bot-${view.tone}${selected ? ' selected' : ''}`} data-bot-id={bot.id}>
    <button type="button" className="chat-open" aria-current={selected ? 'page' : undefined} onClick={() => onOpen(bot.id)} title={`Chat with ${bot.name} — ${view.sub}`}>
      <BotIcon tone={view.tone} />
      <span className="chat-text">
        <span className="chat-title">{bot.name}</span>
        <span className="chat-sub">{view.sub}</span>
      </span>
    </button>
    <span className="chat-actions">
      {!running && <button type="button" className="icon-button" aria-label={`Run ${bot.name} now`} title="Run now" onClick={() => onRun(bot.id)}><Icon name="play" size={13} /></button>}
      <button type="button" className="icon-button" aria-label={`Notebook and settings of ${bot.name}`} title="Notebook and settings" onClick={() => onManage(bot.id)}><Icon name="settings" size={13} /></button>
    </span>
  </li>;
});

// Bots stay pinned at the top: what each is doing, or when it runs next.
function BotsGroup({ bots, list, selectedChatId, page, onOpenBot, onRunBot, onManageBot, onNewBot, onNavigate }) {
  const actions = <>
    <button type="button" className="icon-button" aria-label="New bot" title="New bot" onClick={onNewBot}><Icon name="plus" size={14} /></button>
    <button type="button" id="nav-bots" className="icon-button" aria-label="Open Bots" title="All bots" onClick={() => onNavigate('bots')}><Icon name="arrow" size={14} /></button>
  </>;
  // A bot's chat that waits on the user is in no chat section: say so here.
  const waiting = botChatsWaiting(bots, list);
  return <SidebarGroup id="bots" label="Bots" count={waiting || (bots?.length ?? 0)} urgent={waiting > 0} storageKey="edith.botsOpen" actions={actions}>
    {bots?.length
      ? <ul id="bots-list" className="side-list">{bots.map(bot => {
        const chat = botChatOf(list, bot.id);
        return <BotItem key={bot.id} bot={bot} chat={chat} selected={page === 'chat' && Boolean(chat) && chat.id === selectedChatId}
          onOpen={onOpenBot} onRun={onRunBot} onManage={onManageBot} />;
      })}</ul>
      : bots && <button type="button" id="bots-list" className="side-empty" onClick={onNewBot}>Make a bot for a job EDITH should keep doing</button>}
  </SidebarGroup>;
}

// The sections without an icon of their own, in a menu that opens upward
// from the More button. revealed: the tour holds the menu open to point at
// an item in it, without taking focus.
function MoreMenu({ pages, page, revealed, onNavigate }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);
  const current = pages.find(entry => entry.id === page);
  const items = () => [...(root.current?.querySelectorAll('[role=menuitem]') ?? [])];
  useEffect(() => {
    if (!open) return undefined;
    const all = items();
    (all.find(item => item.getAttribute('aria-current') === 'page') ?? all[0])?.focus();
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);
  const onKeyDown = event => {
    if (!open) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus(); return; }
    if (event.key === 'Tab') { setOpen(false); return; }
    const all = items(), at = all.indexOf(document.activeElement);
    const next = menuIndexAfterKey(event.key, at, all.length);
    if (next !== at) { event.preventDefault(); all[next]?.focus(); }
  };
  const label = current ? `More sections (showing ${current.label})` : 'More sections';
  return <span ref={root} className="nav-more" onKeyDown={onKeyDown}>
    <button ref={trigger} type="button" id="nav-more" className={`nav-icon${current ? ' active' : ''}`} aria-haspopup="menu" aria-expanded={open || revealed}
      aria-controls="nav-menu" aria-label={label} title={current ? `More · ${current.label}` : 'More'} onClick={() => setOpen(value => !value)}>
      <Icon name="more" size={17} />
    </button>
    {(open || revealed) && <div id="nav-menu" className="nav-menu" role="menu" aria-label="More sections">
      {pages.map(({ id, label: name, icon }) => <button key={id} type="button" role="menuitem" id={`nav-${id}`} className="nav-menu-item"
        aria-current={page === id ? 'page' : undefined} onClick={() => { setOpen(false); onNavigate(id); }}>
        <Icon name={icon} size={16} /><span>{name}</span>
      </button>)}
    </div>}
  </span>;
}

// The foot of the sidebar: the browser and the pinned sections as icons, the
// other sections under More, and Settings apart on the right.
function SectionNav({ page, featurePacks, browserOpen, revealMore, onNavigate, onToggleBrowser }) {
  const { pinned, more } = navLayout(featurePacks);
  const item = ({ id, label, icon }, domId = `nav-${id}`) => <button key={id} type="button" id={domId} className="nav-icon"
    aria-current={page === id ? 'page' : undefined} aria-label={label} title={tip(label, SHORTCUT_OF[id])} onClick={() => onNavigate(id)}>
    <Icon name={icon} size={17} />
  </button>;
  return <nav className="page-nav" aria-label="Sections">
    <div className="nav-icons">
      {/* Not a page: EDITH's browser opens as a panel beside whatever is shown. */}
      <button type="button" id="nav-browser" className="nav-icon" aria-pressed={browserOpen} aria-label="Browser" title={tip('Browser', 'toggle-browser')} onClick={onToggleBrowser}>
        <Icon name="globe" size={17} />
      </button>
      {pinned.map(entry => item(entry))}
      {more.length > 0 && <MoreMenu pages={more} page={page} revealed={revealMore} onNavigate={onNavigate} />}
    </div>
    {item({ id: 'settings', label: 'Settings', icon: 'settings' }, 'settings')}
  </nav>;
}

export const Sidebar = memo(function Sidebar({ list, selectedChatId, page, bots, featurePacks, collapsed, onToggle, browserOpen, onToggleBrowser, revealMore,
  onNewChat, onSelect, onRename, onClose, onSettle, onClearSettled, onNavigate, onOpenBot, onRunBot, onManageBot, onNewBot }) {
  const now = useMinuteClock();
  // A bot's chat opens from the bot's row, not from the chat sections.
  const { attention, working, open: openChats, settled } = sidebarSections(chatsWithoutBots(list, bots));
  const listProps = { selectedChatId, page, now, onSelect, onRename, onClose, onSettle };
  return <aside id="sidebar" className={`sidebar${collapsed ? ' collapsed' : ''}`} aria-label="Chats and sections">
    <div className="sidebar-top">
      <span className="brand">{BRAND}</span>
      <button type="button" className="icon-button" onClick={onToggle} aria-label="Hide sidebar" title={tip('Hide sidebar', 'toggle-sidebar')}><Icon name="panel" size={17} /></button>
    </div>
    <button id="new-chat" type="button" className="new-chat" onClick={onNewChat} title={tip('New chat', 'new-chat')}><Icon name="plus" size={16} /> New chat</button>
    <div className="sidebar-scroll">
      <BotsGroup bots={bots} list={list} selectedChatId={selectedChatId} page={page}
        onOpenBot={onOpenBot} onRunBot={onRunBot} onManageBot={onManageBot} onNewBot={onNewBot} onNavigate={onNavigate} />
      <nav className="chat-nav" aria-label="Open chats">
        {attention.length > 0 && <SidebarGroup id="attention" label="Needs attention" count={attention.length} urgent storageKey="edith.attentionOpen">
          <ChatList id="attention-list" items={attention} {...listProps} /></SidebarGroup>}
        {working.length > 0 && <SidebarGroup id="working" label="Working" count={working.length} storageKey="edith.workingOpen">
          <ChatList id="working-list" items={working} {...listProps} /></SidebarGroup>}
        {openChats.length > 0 && <SidebarGroup id="open" label="Open" count={openChats.length} storageKey="edith.openChatsOpen">
          <ChatList id="chat-list" items={openChats} {...listProps} /></SidebarGroup>}
        {settled.length > 0 && <SidebarGroup id="settled" label="Settled" count={settled.length} storageKey="edith.settledOpen" openByDefault={false}
          actions={<button type="button" className="text-button small-button settled-clear" title="Close settled chats; their conversations stay in History" onClick={onClearSettled}>Clear</button>}>
          <ChatList id="settled-list" items={settled} {...listProps} /></SidebarGroup>}
      </nav>
    </div>
    <SectionNav page={page} featurePacks={featurePacks} browserOpen={browserOpen} revealMore={revealMore} onNavigate={onNavigate} onToggleBrowser={onToggleBrowser} />
  </aside>;
});
