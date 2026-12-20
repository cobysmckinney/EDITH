import React, { useEffect } from 'react';
import { useLatest } from './ui.jsx';
import { placeTitle } from './nav-view.js';
import { IconButton } from './Icons.jsx';
import { SettingsPanel, SettingsStatus } from './SettingsPanel.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { BotsPage } from './BotsPage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { ReviewPage, ChangesPage } from './ReviewPage.jsx';
import { UsageSettings } from './UsageSettings.jsx';
import { libraryOwnerProps } from './bots-view.js';
import { HelpPage } from './HelpPage.jsx';
import { escapeGoesBack } from './place-keys.js';
import { SidebarOpener } from './Sidebar.jsx';

// Remount a library on owner change so drafts and late replies cannot cross bots.
function placeContent({ page, review, chatId, owner, refresh, requests, handlers, onError, directory, timetable, onBack, onLibraryChanged,
  providers, onProvidersChanged, update, onStartTour, unknownWindows }) {
  if (['memory', 'skills'].includes(page) && !owner) return <main className="page">This bot is unavailable.</main>;
  switch (page) {
    case 'memory': return <MemoryPage key={owner.id} {...libraryOwnerProps(owner.id, onLibraryChanged)} refresh={refresh} focus={requests.memoryFocus} onError={onError} onOpenSession={handlers.openSession} />;
    case 'bots': return <BotsPage key={requests.botFocus?.nonce} bots={directory} tasks={timetable} focus={requests.botFocus}
      refresh={refresh} onLibraryChanged={onLibraryChanged} onCompose={handlers.composeForBot}
      onEdit={handlers.manageBot} onCancel={onBack} onError={onError} onChat={handlers.openBot} onOpenSession={handlers.openSession} />;
    case 'skills': return <SkillsPage key={owner.id} {...libraryOwnerProps(owner.id, onLibraryChanged)} refresh={refresh} onError={onError} onCompose={handlers.composeForBot} />;
    case 'review': return <ReviewPage review={review} handlers={handlers} />;
    case 'action-history': return <ChangesPage key={chatId} chatId={chatId} refresh={refresh} />;
    case 'usage': return <main className="page" aria-label="Usage"><UsageSettings refresh={refresh} /></main>;
    case 'help': return <HelpPage request={requests.helpRequest} />;
    case 'settings': return <SettingsPanel loads={requests.loads} target={requests.settingsTarget} onTab={requests.setSettingsTab} onSave={requests.saveSettings} onError={onError}
      configWarnings={requests.configWarnings}
      providers={providers} onProvidersChanged={onProvidersChanged} onUseModel={handlers.switchModel} onStartTour={onStartTour}
      update={update} values={requests.displayed.settings} unknownWindows={unknownWindows}
      preferences={requests.displayed.preferences} onPreferences={requests.savePreferences}
      textSize={requests.displayed.textSize} onTextSize={requests.chooseTextSize} />;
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

// A place in the main area, in the chat's stead: Settings, Usage, Skills...
// It replaces the place shown before it; "Back to bot",
// Escape or Ctrl+W return to the chat (onBack). The pages are memoized and
// every handler given to them keeps one identity, so a streamed frame does
// not re-render them. requests: the pages' requests (usePageRequests);
// handlers: the window's chat handlers (useChatHandlers).
export function SectionPage(props) {
  const focus = props.page === 'bots' && props.requests.botFocus;
  const creating = focus?.target === 'new' || focus?.section === 'duplicate';
  const onBack = props.onBack;
  const owner = props.directory.profiles.find(profile => profile.id === props.requests.botFocus?.target);
  const library = ['skills', 'memory'].includes(props.page);
  const title = creating ? 'New bot' : focus?.section === 'appearance' ? 'Bot appearance'
    : library && owner ? `${owner.qualifiedName ?? owner.name} · ${placeTitle(props.page)}` : placeTitle(props.page);
  const content = placeContent({ ...props, owner, onBack });
  useEscapeBack(Boolean(content), onBack);
  if (!content) return null;
  return <div className="place" data-place={props.page}>
    <header className="place-nav hstack">
      <SidebarOpener />
      <IconButton id="place-back" icon="back" size={18} label="Back to bot" onClick={onBack} title="Back (Esc)" />
      <h1>{title}</h1>
      {props.page === 'settings' && <SettingsStatus saving={props.requests.saving}
        error={props.requests.settingsError} saved={props.requests.settingsSaved} />}
    </header>
    {content}
  </div>;
}
