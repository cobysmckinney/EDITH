import React, { memo, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { BRAND } from './brand.js';
import { LogoMark } from './Logo.jsx';
import { chatStatusView, chatTitle, relativeTime, canSettle, sidebarSections } from './chat-store.js';
import { botSidebarView, botChatOf, botChatsWaiting, chatsWithoutBots, taskSidebarView } from './bots-view.js';
import { whenLabel, useStoredFlag, useDismiss, useFocusAfterRender, RenameField } from './ui.jsx';
import { BOT_LINKS, navLayout } from './nav-view.js';
import { shortcutKeys, withShortcut } from '../shortcuts.js';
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

const ChatItem = memo(function ChatItem({ summary, selected, now, onSelect, onRename, onClose, onSettle }) {
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState(false);
  const view = summary.settled && summary.status === 'idle' ? { status: 'settled', tone: 'settled', label: '' } : chatStatusView(summary);
  const title = chatTitle(summary);
  const time = relativeTime(summary.settled ? summary.settledAt : summary.lastActivity, now);
  const sub = view.detail || view.label || (summary.settled ? `Settled${time ? ` · ${time}` : ''}` : time) || 'Idle';
  const settleLabel = summary.settled ? 'Reopen' : 'Settle';
  // One menu at a time: any press outside it closes it (a right-click on
  // another chat too), and so does Escape wherever focus is.
  const menuRef = useRef(null);
  const openRef = useRef(null);
  const focusOpen = useFocusAfterRender(openRef);
  useDismiss(menu, menuRef, () => setMenu(false), { escape: true, returnTo: openRef });
  return <li className={`chat-item status-${view.status}${summary.settled ? ' settled' : ''}${selected ? ' selected' : ''}`} data-chat-id={summary.id}
    onContextMenu={event => { event.preventDefault(); setMenu(true); }}>
    {renaming
      ? <RenameField className="chat-rename" label="Chat name" title={title} onDone={(value, byKey) => { setRenaming(false); if (byKey) focusOpen(); if (value) onRename(summary.id, value); }} />
      : <button ref={openRef} type="button" className="chat-open" aria-current={selected ? 'page' : undefined} onClick={() => onSelect(summary.id)}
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
    {menu && <div ref={menuRef} className="chat-menu" role="menu" aria-label={`${title} actions`}>
      {(summary.settled || canSettle(summary)) && <button type="button" role="menuitem" onClick={() => { setMenu(false); onSettle(summary.id, !summary.settled); }}>{settleLabel}</button>}
      <button type="button" role="menuitem" autoFocus onClick={() => { setMenu(false); setRenaming(true); }}>Rename</button>
      <button type="button" role="menuitem" onClick={() => { setMenu(false); onClose(summary.id); }}>Close chat</button>
    </div>}
  </li>;
});

// Whether a folding group is open, remembered across launches.
const useRememberedOpen = useStoredFlag;

// A band of the sidebar that folds away under its heading. `urgent` shows
// the count as a badge (chats waiting on you) instead of a quiet number.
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

// A bot's icon, or a clock for a scheduled task, toned by what it is doing.
function BotIcon({ tone, icon = 'bot' }) {
  if (tone === 'working') return <span className="bot-icon bot-icon-working" aria-hidden="true"><span className="spinner" /></span>;
  return <span className={`bot-icon bot-icon-${tone}`} aria-hidden="true"><Icon name={icon} size={14} /></span>;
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

// A scheduled task's row (#757): a task has no chat, so the row shows it on
// the Bots page (onManage), where its runs and reports are.
const TaskItem = memo(function TaskItem({ job, onRun, onManage }) {
  const view = taskSidebarView(job, whenLabel);
  const running = job.lastStatus === 'running';
  return <li className={`bot-item task-item bot-${view.tone}`} data-task-id={job.id}>
    <button type="button" className="chat-open" onClick={() => onManage(job.id)} title={`${job.name} — ${view.sub}`}>
      <BotIcon tone={view.tone} icon="clock" />
      <span className="chat-text">
        <span className="chat-title">{job.name}</span>
        <span className="chat-sub">{view.sub}</span>
      </span>
    </button>
    {!running && <span className="chat-actions">
      <button type="button" className="icon-button" aria-label={`Run ${job.name} now`} title="Run now" onClick={() => onRun(job.id)}><Icon name="play" size={13} /></button>
    </span>}
  </li>;
});

// Bots, under the chats, and the scheduled tasks with them (board M9): what
// each is doing, or when it runs next. Below the list, labelled links to the
// Bots page and to its Upcoming view. tasks: the scheduled tasks, null while
// they load.
function BotsGroup({ bots, tasks, botsView, list, selectedChatId, page, onOpenBot, onRunBot, onManageBot, onRunTask, onNewBot, onNavigate }) {
  const actions = <button type="button" className="icon-button" aria-label="New bot" title="New bot" onClick={onNewBot}><Icon name="plus" size={14} /></button>;
  // A bot's chat that waits on the user is in no chat band: say so here.
  const waiting = botChatsWaiting(bots, list);
  const jobs = Array.isArray(tasks) ? tasks : [];
  const count = (bots?.length ?? 0) + jobs.length;
  return <SidebarGroup id="bots" label="Bots" count={waiting || count} urgent={waiting > 0} storageKey="edith.botsOpen" actions={actions}>
    {count > 0
      ? <ul id="bots-list" className="side-list">{(bots ?? []).map(bot => {
        const chat = botChatOf(list, bot.id);
        return <BotItem key={bot.id} bot={bot} chat={chat} selected={page === 'chat' && Boolean(chat) && chat.id === selectedChatId}
          onOpen={onOpenBot} onRun={onRunBot} onManage={onManageBot} />;
      })}{jobs.map(job => <TaskItem key={job.id} job={job} onRun={onRunTask} onManage={onManageBot} />)}</ul>
      : bots && <button type="button" id="bots-list" className="side-empty" onClick={onNewBot}>Make a bot for a job Wingman should keep doing</button>}
    <p className="side-links">
      {BOT_LINKS.map(({ id, label, request, view }) => <button key={id} type="button" id={`nav-${id}`} className="side-link" aria-current={page === 'bots' && botsView === view ? 'page' : undefined}
        onClick={() => onNavigate(request)}>{label}</button>)}
    </p>
  </SidebarGroup>;
}

// A place's row: its icon and its name. A place opens in the main area.
// dot: why the row has a dot, such as an update waiting for an
// administrator on Settings (updates-view.js settingsDot); '' for none.
function PlaceRow({ id, label, icon, page, onNavigate, dot = '', domId = `nav-${id}` }) {
  const name = dot ? `${label} · ${dot}` : label;
  return <button type="button" id={domId} className={`place-row${dot ? ' has-dot' : ''}`} aria-current={page === id ? 'page' : undefined}
    aria-label={dot ? `${label} (${dot})` : undefined}
    title={SHORTCUT_OF[id] ? tip(name, SHORTCUT_OF[id]) : (dot ? name : undefined)} onClick={() => onNavigate(id)}>
    <Icon name={icon} size={16} /><span>{label}</span>{dot && <span className="nav-dot" aria-hidden="true" />}
  </button>;
}

// The search box: until the command palette exists (board M8) it opens
// History with its search taking the keyboard, as Ctrl+K does.
function SearchButton({ onSearch }) {
  const keys = shortcutKeys('history', { mac: IS_MAC });
  return <button type="button" id="sidebar-search" className="sidebar-search" onClick={onSearch} aria-keyshortcuts={keys.replaceAll('Cmd', 'Meta').replaceAll('Ctrl', 'Control')}
    title={tip('Search chats in History', 'history')}>
    <Icon name="search" size={15} /><span className="sidebar-search-label">Search chats</span>{keys && <kbd aria-hidden="true">{keys.replace('+', ' ')}</kbd>}
  </button>;
}

// The sidebar (board M1): search and New chat; then Needs you, Chats and
// Bots; then the places as labelled rows (Skills, Memory, History, and
// Scripts and Changes with the Windows admin pack); Help and Settings at the
// foot. Places open in the main area and are never tabs. settingsDot: an
// update waits for an administrator (updates-view.js settingsDot).
export const Sidebar = memo(function Sidebar({ list, selectedChatId, page, bots, tasks = null, botsView = 'all', featurePacks, collapsed, onToggle, onSearch, settingsDot = false,
  onNewChat, onSelect, onRename, onClose, onSettle, onClearSettled, onNavigate, onOpenBot, onRunBot, onManageBot, onRunTask, onNewBot }) {
  const now = useMinuteClock();
  // A bot's chat opens from the bot's row, not from the chat bands.
  const { attention, chats, settled } = sidebarSections(chatsWithoutBots(list, bots));
  const { places, foot } = navLayout(featurePacks);
  const listProps = { selectedChatId, page, now, onSelect, onRename, onClose, onSettle };
  const placeProps = { page, onNavigate };
  return <aside id="sidebar" className={`sidebar${collapsed ? ' collapsed' : ''}`} aria-label="Chats and places">
    <div className="sidebar-top">
      <span className="brand"><LogoMark size={26} small={false} />{BRAND}</span>
      <button type="button" className="icon-button" onClick={onToggle} aria-label="Hide sidebar" title={tip('Hide sidebar', 'toggle-sidebar')}><Icon name="panel" size={17} /></button>
    </div>
    <SearchButton onSearch={onSearch} />
    <button id="new-chat" type="button" className="new-chat" onClick={onNewChat} title={tip('New chat', 'new-chat')}><Icon name="plus" size={16} /> New chat</button>
    <div className="sidebar-scroll">
      <nav className="chat-nav" aria-label="Chats">
        {attention.length > 0 && <SidebarGroup id="attention" label="Needs you" count={attention.length} urgent storageKey="edith.attentionOpen">
          <ChatList id="attention-list" items={attention} {...listProps} /></SidebarGroup>}
        <SidebarGroup id="chats" label="Chats" count={chats.length} storageKey="edith.openChatsOpen">
          <ChatList id="chats-list" items={chats} {...listProps} />
        </SidebarGroup>
        {settled.length > 0 && <SidebarGroup id="settled" label="Settled" count={settled.length} storageKey="edith.settledOpen" openByDefault={false}
          actions={<button type="button" className="text-button small-button settled-clear" title="Close settled chats; their conversations stay in History" onClick={onClearSettled}>Clear</button>}>
          <ChatList id="settled-list" items={settled} {...listProps} /></SidebarGroup>}
      </nav>
      <BotsGroup bots={bots} tasks={tasks} botsView={botsView} list={list} selectedChatId={selectedChatId} page={page}
        onOpenBot={onOpenBot} onRunBot={onRunBot} onManageBot={onManageBot} onRunTask={onRunTask} onNewBot={onNewBot} onNavigate={onNavigate} />
    </div>
    <nav id="places" className="places" aria-label="Places">
      {places.map(place => <PlaceRow key={place.id} {...place} {...placeProps} />)}
    </nav>
    <nav className="sidebar-foot" aria-label="Help and settings">
      {foot.map(place => <PlaceRow key={place.id} {...place} {...placeProps} domId={place.id === 'settings' ? 'settings' : undefined}
        dot={place.id === 'settings' && settingsDot ? 'an update needs an administrator' : ''} />)}
    </nav>
  </aside>;
});
