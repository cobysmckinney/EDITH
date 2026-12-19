import React, { createContext, memo, useContext, useRef, useState } from 'react';
import { trapTab } from './focus-policy.js';
import { escapeGoesBack } from './place-keys.js';
import { Icon, IconButton } from './Icons.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { filterByWords } from './search-view.js';
import { LogoMark } from './Logo.jsx';
import { relativeTime, waitingOnUser } from './chat-store.js';
import { wingman, botPresence, botRowLabel, mainConversation, botChatOf, chatsWithoutBots } from './bots-view.js';
import { SearchField, whenLabel, useMinute, useChange, useMenu, onMenuKeys, MenuItem } from './ui.jsx';
import { BOT_LINKS, navLayout } from './nav-view.js';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';
import { UpdateLine } from './UpdateLine.jsx';

// Shortcut keys shown in the tooltips of the controls that have one.
const SHORTCUT_OF = { history: 'history', settings: 'settings', help: 'shortcuts' };
const tip = (title, id) => (id ? withShortcut(title, id, { mac: IS_MAC }) : title);

// The hidden sidebar, for the button that brings it back wherever the
// window's top left is (the chat's header, a place, the panel with the whole
// place): { collapsed, waiting, onShow }, from App.
export const SidebarOpenerContext = createContext(null);

// The "Show sidebar" button, while the sidebar is hidden; nothing otherwise.
export function SidebarOpener() {
  const { collapsed, waiting = 0, onShow } = useContext(SidebarOpenerContext) ?? {};
  if (!collapsed) return null;
  const label = waiting > 0 ? `Show sidebar: ${waiting} ${waiting === 1 ? 'request needs' : 'requests need'} you` : 'Show sidebar';
  return <IconButton className={waiting > 0 ? 'show-sidebar has-badge' : 'show-sidebar'} onClick={onShow} label={label} title={tip(label, 'toggle-sidebar')}>
    <Icon name="panel" size={17} />
    {waiting > 0 && <span className="chat-badge sidebar-badge" aria-hidden="true">{waiting}</span>}
  </IconButton>;
}

// There is one destination per bot, regardless of how many saved sessions
// date from before the roster. Scheduled tasks live in Manage bots.
const BotRow = memo(function BotRow({ bot, chat, draft, selected, onOpen, onRun, onManage }) {
  const main = bot.id === MAIN_BOT;
  const now = useMinute();
  const presence = botPresence(bot, chat, at => whenLabel(at, now), draft);
  const { tone, sub, state, draft: unsent } = presence;
  const age = relativeTime(chat?.sessionId || chat?.customTitle ? chat.lastActivity : Date.parse(bot.lastRunAt), now);
  const label = botRowLabel(bot, chat, presence, age);
  return <li className={`bot-item bot-${tone}${selected ? ' selected' : ''}`} data-bot-id={bot.id} data-chat-id={chat?.id}>
    <button type="button" className="chat-open" aria-current={selected ? 'page' : undefined}
      onClick={() => onOpen(bot.id)} title={label}>
      <BotAvatar id={bot.id} state={state} />
      <span className="chat-text">
        <span className="roster-name"><span className="chat-title">{bot.name}</span>{' '}
          {main && <span className="main-label">Main</span>}{' '}
          {age && <span className="chat-time">{age}</span>}</span>{' '}
        <span className="chat-sub">{unsent && <b>Draft · </b>}{sub}</span>
        {tone === 'working' && sub !== 'Working' && sub !== 'Running' && <span className="sr-only"> Working</span>}
        {chat?.kept && <span className="sr-only"> Pinned</span>}
      </span>
    </button>
    <span className="chat-actions">
      {!main && bot.lastStatus !== 'running' && !bot.runsDisabled &&
        <IconButton icon="play" size={14} label={`Run ${bot.name} now`} title="Run now" onClick={() => onRun(bot.id)} />}
      <IconButton icon="more" label={`Manage ${bot.name}`} onClick={() => onManage(bot.id, 'profile')} />
    </span>
  </li>;
});

function ToolsMenu({ places, page, onNavigate, onSearch }) {
  const { root, trigger, open, setOpen, act } = useMenu();
  return <div className="sidebar-tools" ref={root}>
    <button type="button" className="place-row" ref={trigger} title="Tools" aria-label="Tools" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name="layers" /><span>Tools</span><Icon name="chevron" size={14} />
    </button>
    {open && <div className="header-menu" role="menu" aria-label="Tools" onKeyDown={onMenuKeys}>
      <MenuItem autoFocus id="search-history" onClick={act(onSearch)} title={tip('Search history', 'history')}><Icon name="search" />Search history</MenuItem>
      {places.map(({ id, label, icon, request }) => <MenuItem key={id} id={`nav-${id}`} aria-current={page === id ? 'page' : undefined}
        onClick={act(() => onNavigate(request ?? id))}><Icon name={icon} />{label}</MenuItem>)}
    </div>}
  </div>;
}

// A place's row: its icon and its name. A place opens in the main area.
// dot: why the row has a dot, such as an update waiting for an
// administrator on Settings (updates-view.js settingsDot); '' for none.
function PlaceRow({ id, label, icon, page, onNavigate, dot = '', domId = `nav-${id}` }) {
  const name = dot ? `${label} · ${dot}` : label;
  return <button type="button" id={domId} className={`place-row${dot ? ' has-dot' : ''}`} aria-current={page === id ? 'page' : undefined}
    aria-label={dot ? `${label} (${dot})` : label} title={tip(name, SHORTCUT_OF[id])} onClick={() => onNavigate(id)}>
    <Icon name={icon} size={16} /><span>{label}</span>{dot && <span className="nav-dot" aria-hidden="true" />}
  </button>;
}

// Search opens the first matching bot on Enter.
export const Sidebar = memo(function Sidebar({ list, selectedChatId, page, main, savedDraft, bots, mainBot = wingman, tasks = null, featurePacks, collapsed, compact, onCompact, overlay, onToggle, onSearch, settingsDot = '', update = null,
  onNavigate, onOpenBot, onRunBot, onManageBot, onNewBot }) {
  const hide = useRef(null);
  const [query, setQuery] = useState('');
  const rail = compact && !overlay;
  useChange(overlay, open => {
    if (document.querySelector('[aria-modal=true]')) return;
    if (open) hide.current?.focus();
    else if (collapsed && (document.activeElement === document.body || document.activeElement?.closest('#sidebar'))) {
      [...document.querySelectorAll('.show-sidebar')].find(button => button.offsetWidth)?.focus();
    }
  });
  const overlayKey = event => {
    if (escapeGoesBack(event, document)) { event.preventDefault(); onToggle(); }
    else trapTab(event, event.currentTarget);
  };
  const primary = main ?? mainConversation(list, bots, selectedChatId);
  const earlier = chatsWithoutBots(list, bots).filter(chat => chat.id !== primary?.id && !chat.settled);
  const waiting = waitingOnUser(earlier);
  const updates = earlier.filter(item => item.status === 'done').length;
  const results = tasks?.reduce((count, item) => count + (item.newResults || 0), 0);
  const { places, foot } = navLayout(featurePacks);
  const history = places.find(place => place.id === 'history');
  const tools = [BOT_LINKS[1], ...places.filter(place => place !== history)];
  const placeProps = { page, onNavigate };
  const entries = filterByWords([mainBot, ...(bots ?? [])], rail ? '' : query, bot => [bot.name, bot.mission]);
  const clear = () => setQuery('');
  useChange(selectedChatId, clear);
  useChange(page, clear);
  const searchKeys = event => {
    if (event.key === 'Escape' && query) { event.preventDefault(); clear(); }
    if (event.key === 'Enter' && !event.nativeEvent.isComposing && entries.length) {
      clear();
      onOpenBot(entries[0].id);
    }
  };
  return <aside id="sidebar" className={`sidebar${collapsed ? ' collapsed' : ''}${rail ? ' compact' : ''}`} aria-label="Bots and places" onKeyDown={overlay ? overlayKey : undefined}>
    <div className="sidebar-top">
      {!rail && <span className="brand"><LogoMark size={26} small={false} />Bots</span>}
      {!overlay && <IconButton icon="panel" size={18} label={rail ? 'Expand bot list' : 'Compact bot list'} onClick={() => { clear(); onCompact(!compact); }} />}
      {!rail && <IconButton ref={hide} icon="back" size={17} label="Hide sidebar" title={tip('Hide sidebar', 'toggle-sidebar')} onClick={onToggle} />}
    </div>
    <div className="bot-tools">
      {!rail && <SearchField id="sidebar-search" value={query} placeholder="Find a bot" label="Find a bot" onChange={setQuery} onKeyDown={searchKeys} />}
      <button id="new-bot" type="button" className="primary-button" aria-label="New bot" title={tip('New bot', 'new-chat')} onClick={() => { clear(); onNewBot(); }}>
        <Icon name="plus" size={17} />{!rail && 'New bot'}
      </button>
    </div>
    <div className="sidebar-scroll">
      <nav className="bots-group" aria-label="Bots" onClick={clear}>
        <ul id="bots-list" className="side-list">{entries.map(bot => {
          const chat = bot.id === MAIN_BOT ? primary : botChatOf(list, bot.id);
          const selected = page === 'chat' && chat?.id === selectedChatId && Boolean(chat);
          return <BotRow key={bot.id} bot={bot} chat={chat} selected={selected}
            draft={chat && !selected ? savedDraft?.(chat.id) : null} onManage={onManageBot} onOpen={onOpenBot} onRun={onRunBot} />;
        })}</ul>
        {!entries.length && <button type="button" className="side-empty" onClick={clear}>No matches · Clear search</button>}
      </nav>
    </div>
    <nav id="places" className="places" aria-label="Places">
      <PlaceRow {...BOT_LINKS[0]} {...placeProps} icon="sliders" dot={results ? 'New task results' : ''} />
      <ToolsMenu places={tools} {...placeProps} onSearch={onSearch} />
      <PlaceRow {...history} {...placeProps} dot={waiting ? 'Needs you' : updates ? 'New results' : ''} />
    </nav>
    <nav className="sidebar-foot" aria-label="Help and settings">
      {foot.map(place => <PlaceRow key={place.id} {...place} {...placeProps} domId={place.id === 'settings' ? 'settings' : undefined}
        dot={place.id === 'settings' ? settingsDot : ''} />)}
    </nav>
    {update && <UpdateLine onExpand={rail ? () => onCompact(false) : undefined} view={update.view} onStatus={update.onStatus} onError={update.onError} onBeforeRestart={update.onBeforeRestart} />}
  </aside>;
});
