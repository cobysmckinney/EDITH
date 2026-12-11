import React, { memo, useRef } from 'react';
import { Icon } from './Icons.jsx';
import { ShowSidebarButton } from './Sidebar.jsx';
import { NAV_PAGES } from './nav-view.js';
import { parseTab } from './tabs-view.js';
import { chatStatusView, chatTitle } from './chat-store.js';
import { kindIcon } from './artifact-view.js';
import { tabLabel } from './browser-panel-view.js';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';

const PAGE_VIEW = Object.fromEntries([
  ...NAV_PAGES.map(page => [page.id, { label: page.label, icon: page.icon }]),
  ['bots', { label: 'Bots', icon: 'bot' }],
  ['settings', { label: 'Settings', icon: 'settings' }],
]);

// What the browser's tab says: a page waiting on the user, loading, or
// Wingman at work in one of its pages.
function browserState(view) {
  const tabs = view?.tabs ?? [];
  if (tabs.some(tab => tab.dialog || tab.certificate || tab.handoff?.waiting)) return { tone: 'attention', note: 'A page is waiting for you' };
  if (tabs.some(tab => tab.agent)) return { tone: 'agent', note: 'Wingman is working here' };
  if (tabs.some(tab => tab.loading)) return { tone: 'working', note: 'Loading' };
  return { tone: 'idle', note: '' };
}

// A tab's name, icon and state, from what the window knows. null for a tab
// whose chat or document is not known (yet).
function tabView(key, { list, chats, bots, browserView }) {
  const tab = parseTab(key);
  if (!tab) return null;
  if (tab.kind === 'page') return { ...PAGE_VIEW[tab.page], tone: 'idle' };
  if (tab.kind === 'browser') {
    const state = browserState(browserView);
    const shown = browserView?.tabs.find(item => item.id === browserView.activeTabId);
    return { label: 'Browser', icon: 'globe', tone: state.tone, title: [shown ? tabLabel(shown) : 'Browser', state.note].filter(Boolean).join(' — ') };
  }
  if (tab.kind === 'artifact') {
    const artifact = chats[tab.chatId]?.artifacts.find(item => item.id === tab.artifactId);
    return { label: artifact?.title ?? 'Document', icon: kindIcon(artifact?.kind), tone: 'idle' };
  }
  const summary = list.find(item => item.id === tab.chatId);
  if (!summary) return null;
  const bot = summary.botId ? bots?.find(item => item.id === summary.botId) : null;
  const status = chatStatusView(summary);
  const tone = status.status === 'working' ? 'working' : status.status === 'awaiting_approval' ? 'attention' : 'idle';
  const label = bot?.name ?? chatTitle(summary);
  return { label, icon: bot ? 'bot' : 'chat', tone, title: status.label ? `${label} — ${status.label}` : label };
}

function TabMark({ view }) {
  if (view.tone === 'working') return <span className="workspace-tab-mark" aria-hidden="true"><span className="spinner" /></span>;
  if (view.tone === 'attention') return <span className="workspace-tab-mark workspace-tab-alert" aria-hidden="true">!</span>;
  return <span className={`workspace-tab-mark${view.tone === 'agent' ? ' agent' : ''}`} aria-hidden="true">
    <Icon name={view.icon} size={14} />{view.tone === 'agent' && <span className="browser-agent-dot" />}
  </span>;
}

// Arrow keys move along the strip; Home and End jump to its ends.
function moveFocus(event) {
  const all = [...event.currentTarget.querySelectorAll('[role=tab]')];
  const at = all.indexOf(document.activeElement);
  if (at < 0) return;
  const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  all[(next + all.length) % all.length]?.focus();
}

// The strip of open tabs above the main pane: chats, pages, the browser and
// documents. Closing a chat's tab only hides it; the chat stays in the
// sidebar. state: tabs-view.js; front: the tab that has the main place (the
// one beside has it when the window is too narrow for both); shownBeside:
// whether the beside tab is on screen beside the one in front.
export const WorkspaceTabs = memo(function WorkspaceTabs({ state, front, shownBeside, list, chats, bots, browserView, collapsed, waitingOnYou,
  onActivate, onClose, onNewChat, onShowSidebar }) {
  const strip = useRef(null);
  const known = { list, chats, bots, browserView };
  return <div className="workspace-bar">
    {collapsed && <ShowSidebarButton className="icon-button show-sidebar" waiting={waitingOnYou} onClick={onShowSidebar}><Icon name="panel" size={17} /></ShowSidebarButton>}
    <div ref={strip} id="workspace-tabs" className="workspace-tabs" role="tablist" aria-label="Open tabs" onKeyDown={moveFocus}>
      {state.keys.map(key => {
        const view = tabView(key, known);
        if (!view) return null;
        const selected = key === front;
        const beside = key === state.beside && shownBeside;
        return <div key={key} className={`workspace-tab${selected ? ' selected' : ''}${beside ? ' beside' : ''} tone-${view.tone}`} data-tab-key={key}
          onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(key); } }}>
          <button type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1} className="workspace-tab-open"
            title={beside ? `${view.title ?? view.label} (shown beside)` : view.title ?? view.label} onClick={() => onActivate(key)}>
            <TabMark view={view} />
            <span className="workspace-tab-title">{view.label}</span>
            {beside && <span className="workspace-tab-beside" aria-label="shown beside"><Icon name="panel" size={12} /></span>}
          </button>
          <button type="button" className="icon-button workspace-tab-close" tabIndex={-1} aria-label={`Close the tab ${view.label}`}
            title={withShortcut('Close tab', 'close-tab', { mac: IS_MAC })} onClick={() => onClose(key)}>×</button>
        </div>;
      })}
    </div>
    <button type="button" id="workspace-new-chat" className="icon-button workspace-new" onClick={onNewChat} aria-label="New chat" title={withShortcut('New chat', 'new-chat', { mac: IS_MAC })}>
      <Icon name="plus" size={16} />
    </button>
  </div>;
});
