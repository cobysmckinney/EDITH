import React, { useEffect, useRef } from 'react';
import { Icon } from './Icons.jsx';
import { SettingsPanel } from './SettingsPanel.jsx';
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
function placeContent({ page, refresh, featurePacks, sessions, openSessionIds, requests, handlers, onError, onBotsChanged,
  providers, onProvidersChanged, updateStatus, onUpdateStatus, onStartTour, onBeforeRestart, preferences, onPreferences, unknownWindows, textSize, onTextSize }) {
  const windowsAdmin = featurePacks?.windowsAdmin === true;
  switch (page) {
    case 'memory': return <MemoryPage refresh={refresh} focus={requests.memoryFocus} onError={onError} onChanged={NOTHING} onOpenSession={handlers.openSession} />;
    case 'bots': return <BotsPage refresh={refresh} focus={requests.botFocus} view={requests.botsView} onView={requests.setBotsView} onChanged={onBotsChanged} onError={onError} onChat={handlers.openBot} onTeach={handlers.teachBot}
      onOpenSession={handlers.openSession} />;
    case 'skills': return <SkillsPage refresh={refresh} onError={onError} onCompose={requests.compose} />;
    case 'scripts': return windowsAdmin ? <ScriptsPage refresh={refresh} onError={onError} onCompose={requests.compose} /> : null;
    case 'changes': return windowsAdmin ? <ChangesPage refresh={refresh} onError={onError} onCompose={requests.compose} /> : null;
    case 'history': return <HistoryPage sessions={sessions} openSessionIds={openSessionIds} onResume={handlers.resumeFromHistory} onDelete={handlers.deleteSession}
      onRename={handlers.renameSession} onKeep={handlers.keepSession} onSearch={handlers.searchSessions} focusSearch={requests.historySearch} />;
    case 'help': return <HelpPage request={requests.helpRequest} onError={onError} />;
    case 'settings': return <SettingsPanel initial={requests.settings} tab={requests.settingsTab} onTab={requests.setSettingsTab} onSave={requests.saveSettings} onError={onError}
      onEditGuidance={handlers.editGuidance} refresh={refresh} configWarnings={requests.configWarnings}
      providers={providers} onProvidersChanged={onProvidersChanged} onUseModel={handlers.switchModel} onStartTour={onStartTour} onBeforeRestart={onBeforeRestart}
      updateStatus={updateStatus} onUpdateStatus={onUpdateStatus} saving={requests.savingSettings} error={requests.settingsError}
      preferences={preferences} onPreferences={onPreferences} unknownWindows={unknownWindows} textSize={textSize} onTextSize={onTextSize} />;
    default: return null;
  }
}

// Escape goes back to the chat while a place is shown, unless something in
// the window uses the key first (escapeGoesBack).
function useEscapeBack(shown, onBack) {
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = event => { if (escapeGoesBack(event, document)) { event.preventDefault(); back.current(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);
}

// A place in the main area, in the chat's stead: Settings, History, Skills...
// It replaces the place shown before it; "Back to chat",
// Escape or Ctrl+W return to the chat (onBack). The pages are memoized and
// every handler given to them keeps one identity, so a streamed frame does
// not re-render them. requests: the pages' requests (usePageRequests);
// handlers: the window's chat handlers (useChatHandlers).
export function SectionPage(props) {
  const content = placeContent(props);
  useEscapeBack(Boolean(content), props.onBack);
  if (!content) return null;
  return <div className="place" data-place={props.page}>
    <div className="place-nav">
      <SidebarOpener />
      <button type="button" id="place-back" className="text-button place-back" onClick={props.onBack} title="Back to chat (Esc)">
        <Icon name="back" size={15} />Back to chat
      </button>
    </div>
    {content}
  </div>;
}
