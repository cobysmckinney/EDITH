import React, { useEffect } from 'react';
import { useLatest } from './ui.jsx';
import { placeTitle } from './nav-view.js';
import { IconButton } from './Icons.jsx';
import { SettingsPanel, SettingsStatus } from './SettingsPanel.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { BotsPage } from './BotsPage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { ScriptsPage } from './ScriptsPage.jsx';
import { ChangesPage } from './ChangesPage.jsx';
import { HistoryPage } from './HistoryPage.jsx';
import { HelpPage } from './HelpPage.jsx';
import { escapeGoesBack } from './place-keys.js';
import { SidebarOpener } from './Sidebar.jsx';

// A handler that does nothing, with one identity (a memoized page keeps its props).
const NOTHING = () => {};

// The place's page: Memory, Bots (with the scheduled tasks), Skills, Scripts and Changes
// (Windows admin pack), History, Help or Settings; null for the chat.
function placeContent({ page, bot, refresh, featurePacks, sessions, requests, handlers, onError, directory, timetable, list, onMain, onBack,
  providers, onProvidersChanged, update, onStartTour, preferences, onPreferences, unknownWindows, textSize, onTextSize }) {
  const windowsAdmin = featurePacks?.windowsAdmin === true;
  switch (page) {
    case 'memory': return <MemoryPage refresh={refresh} focus={requests.memoryFocus} onError={onError} onChanged={NOTHING} onOpenSession={handlers.openSession} />;
    case 'bots': return <BotsPage activeBot={bot} bots={directory} tasks={timetable} list={list} focus={requests.botFocus} onShow={requests.showBots}
      onEdit={handlers.manageBot} onNew={handlers.newBot} onCancel={onBack} onError={onError} onMain={onMain} onChat={handlers.openBot} onTeach={handlers.teachBot} onOpenSession={handlers.openSession} />;
    case 'skills': return <SkillsPage refresh={refresh} onError={onError} onCompose={requests.compose} />;
    case 'scripts': return windowsAdmin ? <ScriptsPage refresh={refresh} onError={onError} onCompose={requests.compose} /> : null;
    case 'changes': return windowsAdmin ? <ChangesPage refresh={refresh} onError={onError} onCompose={requests.compose} /> : null;
    case 'history': return <HistoryPage sessions={sessions} list={list} bots={directory.data?.bots} savedDraft={handlers.savedDraft} onResume={handlers.resumeFromHistory} onDelete={handlers.deleteSession}
      onRename={handlers.renameSession} onKeep={handlers.keepSession} onSearch={handlers.searchSessions} focusSearch={requests.historySearch} />;
    case 'help': return <HelpPage request={requests.helpRequest} onError={onError} />;
    case 'settings': return <SettingsPanel initial={requests.settings} target={requests.settingsTarget} onTab={requests.setSettingsTab} onSave={requests.saveSettings} onError={onError}
      bot={bot} onManageBot={handlers.manageBot} onEditGuidance={handlers.editGuidance} refresh={refresh} configWarnings={requests.configWarnings}
      providers={providers} onProvidersChanged={onProvidersChanged} onUseModel={handlers.switchModel} onStartTour={onStartTour}
      update={update} pending={requests.pendingSettings}
      preferences={preferences} onPreferences={onPreferences} unknownWindows={unknownWindows} textSize={textSize} onTextSize={onTextSize} />;
    default: return null;
  }
}

// Escape goes back to the chat while a place is shown, unless something in
// the window uses the key first (escapeGoesBack).
function useEscapeBack(shown, onBack) {
  const back = useLatest(onBack);
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = event => {
      // A disabled field loses focus while saving. Escape must not discard
      // that editor before a refusal can return the draft to the user.
      if (!escapeGoesBack(event, document) || document.querySelector('.place [aria-busy=true]')) return;
      event.preventDefault();
      back.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);
}

// A place in the main area, in the chat's stead: Settings, History, Skills...
// It replaces the place shown before it; "Back to bot",
// Escape or Ctrl+W return to the chat (onBack). The pages are memoized and
// every handler given to them keeps one identity, so a streamed frame does
// not re-render them. requests: the pages' requests (usePageRequests);
// handlers: the window's chat handlers (useChatHandlers).
export function SectionPage(props) {
  const focus = props.page === 'bots' && props.requests.botFocus;
  const creating = focus?.target === 'new' || focus?.section === 'duplicate';
  const editing = creating || focus?.section;
  const returnToList = editing && focus.fromList;
  const returnToSettings = editing && focus.fromSettings;
  const onBack = returnToList ? () => props.requests.showBots(null, returnToList)
    : returnToSettings ? () => props.requests.navigate('settings') : props.onBack;
  const title = creating ? 'New bot' : focus?.section === 'appearance' ? 'Bot appearance' : editing ? 'Manage bot' : placeTitle(props.page);
  const content = placeContent({ ...props, onBack });
  useEscapeBack(Boolean(content), onBack);
  if (!content) return null;
  return <div className="place" data-place={props.page}>
    <header className="place-nav hstack">
      <SidebarOpener />
      <IconButton id="place-back" icon="back" size={18} label={returnToList ? 'Back to bots' : returnToSettings ? 'Back to Settings' : 'Back to bot'} onClick={onBack} title="Back (Esc)" />
      <h1>{title}</h1>
      {props.page === 'settings' && <SettingsStatus saving={props.requests.pendingSettings.length > 0}
        error={props.requests.settingsError} saved={props.requests.settingsSaved} />}
    </header>
    {content}
  </div>;
}
