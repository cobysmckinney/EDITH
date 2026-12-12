import React from 'react';
import { SettingsPanel } from './SettingsPanel.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { SchedulePage } from './SchedulePage.jsx';
import { BotsPage } from './BotsPage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { ScriptsPage } from './ScriptsPage.jsx';
import { ChangesPage } from './ChangesPage.jsx';
import { HistoryPage } from './HistoryPage.jsx';
import { UsagePage } from './UsagePage.jsx';
import { HelpPage } from './HelpPage.jsx';

// A handler that does nothing, with one identity (a memoized page keeps its props).
const NOTHING = () => {};

// The page in the main pane when it is not the chat: Memory, Bots, Schedule,
// Skills, Scripts and Changes (Windows admin pack), Usage, History, Help or
// Settings. The pages are memoized and every handler given to them keeps one
// identity, so a streamed frame does not re-render them. requests: the
// pages' requests (usePageRequests); handlers: the window's chat handlers
// (useChatHandlers).
export function SectionPage({ page, refresh, featurePacks, sessions, openSessionIds, requests, handlers, onError, onBotsChanged,
  providers, onProvidersChanged, updateStatus, onUpdateStatus, onStartTour }) {
  const windowsAdmin = featurePacks?.windowsAdmin === true;
  switch (page) {
    case 'memory': return <MemoryPage refresh={refresh} focus={requests.memoryFocus} onError={onError} onChanged={NOTHING} onOpenSession={handlers.openSession} />;
    case 'bots': return <BotsPage refresh={refresh} focus={requests.botFocus} onChanged={onBotsChanged} onError={onError} onChat={handlers.openBot} onTeach={handlers.teachBot}
      onOpenSession={handlers.openSession} />;
    case 'schedule': return <SchedulePage refresh={refresh} onError={onError} onChanged={onBotsChanged} onOpenSession={handlers.openSession} onOpenBot={handlers.openBot} />;
    case 'skills': return <SkillsPage refresh={refresh} onError={onError} onCompose={requests.compose} />;
    case 'scripts': return windowsAdmin ? <ScriptsPage refresh={refresh} onError={onError} onCompose={requests.compose} /> : null;
    case 'changes': return windowsAdmin ? <ChangesPage refresh={refresh} onError={onError} onCompose={requests.compose} /> : null;
    case 'usage': return <UsagePage refresh={refresh} />;
    case 'history': return <HistoryPage sessions={sessions} openSessionIds={openSessionIds} onResume={handlers.resumeFromHistory} onDelete={handlers.deleteSession}
      onRename={handlers.renameSession} onKeep={handlers.keepSession} onSearch={handlers.searchSessions} focusSearch={requests.historySearch} />;
    case 'help': return <HelpPage request={requests.helpRequest} onError={onError} />;
    case 'settings': return <SettingsPanel initial={requests.settings} tab={requests.settingsTab} onTab={requests.setSettingsTab} onSave={requests.saveSettings} onError={onError}
      onEditGuidance={handlers.editGuidance}
      providers={providers} onProvidersChanged={onProvidersChanged} onUseModel={handlers.switchModel} onStartTour={onStartTour}
      updateStatus={updateStatus} onUpdateStatus={onUpdateStatus} saving={requests.savingSettings} error={requests.settingsError} />;
    default: return null;
  }
}
