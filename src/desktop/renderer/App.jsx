import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Sidebar, SidebarOpenerContext } from './Sidebar.jsx';
import { ChatView } from './ChatView.jsx';
import { SectionPage } from './SectionPage.jsx';
import { useAppShortcuts } from './app-shortcuts.js';
import { ActivityDrawer } from './ActivityDrawer.jsx';
import { BrowserPanel } from './BrowserPanel.jsx';
import { HiddenDesktop, RemoteDesktopPanel, isSessionOpen } from './RemoteDesktopPanel.jsx';
import { ManagedNotice } from './ManagedNotice.jsx';
import { FilesPanel } from './ArtifactPanel.jsx';
import { EMPTY_BROWSER_VIEW, browserViewOf, bookmarksOf } from './browser-panel-view.js';
import { Splash } from './Splash.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { WorkspacePrompt } from './Dialogs.jsx';
import { Tour } from './Tour.jsx';
import { FirstRun } from './FirstRun.jsx';
import { Announcer } from './Announcer.jsx';
import { modeSettings } from './first-run-view.js';
import { FallbackBar } from './UpdateBars.jsx';
import { settingsMark } from './updates-view.js';
import { saveRestartRestore, restoreToApply } from './restart-restore.js';
import { startupNotice } from './whats-new-view.js';
import { fullTour } from './tour-steps.js';
import { WhatsNewContext } from './Welcome.jsx';
import { useStableCallback, NavigationContext, PreferencesContext } from './ui.jsx';
import { createStore, awaitingUserNotice, waitingOnUser, withBrowserWaits, unknownWindows } from './chat-store.js';
import { storeReducer, useChatEvents, useSnapshots, useProblems, useOverview, useBots, useProviders } from './window-store.js';
import { useWorkspaceLayout } from './workspace-layout.js';
import { usePageRequests } from './page-requests.js';
import { ChatActionsContext, useChatHandlers } from './chat-actions.js';
import { uncleanExitDetail, uncleanExitHeadline } from './unclean-exit-view.js';

// The window: the sidebar, the chat or a place in the main pane, the right
// panel with the chat's browser or its files beside it, the Activity drawer
// and what lies over them. There is no tab strip (#754). What
// is where is useWorkspaceLayout's (workspace-layout.js), what a page opens on
// is usePageRequests' (page-requests.js), and what is done with chats is
// useChatHandlers' (chat-actions.js); this puts them together.
const api = window.wingman;
const NO_ARTIFACTS = Object.freeze([]);

// Wingman's browser: its page tabs and bookmarks, kept current by events
// from the main process. onShow(requested) when Wingman opened a page
// (requested: Wingman asks for the user); the window decides where it shows.
function useBrowserPanel(onShow) {
  const [view, setView] = useState(EMPTY_BROWSER_VIEW);
  // The pages saved for later, by the user in the panel or by Wingman.
  const [bookmarks, setBookmarks] = useState([]);
  const [focusAddress, setFocusAddress] = useState(0);
  // A browser key pressed in a page ({ action, count }) and the latest find result.
  const [shortcut, setShortcut] = useState(null);
  const [findResult, setFindResult] = useState(null);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    api.browser.state().then(state => setView(browserViewOf(state) ?? EMPTY_BROWSER_VIEW)).catch(() => { /* the panel stays empty */ });
    api.browser.bookmarks().then(list => setBookmarks(bookmarksOf(list))).catch(() => { /* none are listed */ });
    const unsubscribe = api.chats.onEvent(event => {
      if (event?.type === 'browser-state') { const next = browserViewOf(event.view); if (next) setView(next); }
      else if (event?.type === 'browser-bookmarks') setBookmarks(bookmarksOf(event.bookmarks));
      else if (event?.type === 'browser-show') onShow(event.requested === true);
      else if (event?.type === 'browser-focus-address') setFocusAddress(value => value + 1);
      else if (event?.type === 'browser-shortcut' && typeof event.action === 'string') setShortcut(value => ({ action: event.action, count: (value?.count ?? 0) + 1 }));
      else if (event?.type === 'browser-find' && typeof event.tab === 'string') {
        setFindResult({ tab: event.tab, active: Number(event.active) || 0, matches: Number(event.matches) || 0 });
      }
    });
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => { unsubscribe(); window.removeEventListener('resize', onResize); };
  }, []);
  return { view, bookmarks, focusAddress, shortcut, findResult, windowWidth };
}

// Once per launch, when the shown chat is ready and nothing waits on the
// user (first-run setup finishes first): the first time, the welcome screen
// offers the tour (offerTour) and nothing starts by itself (#755); after an
// update, the What's new card on the welcome screen (#736), which stays
// until dismissed. No tour starts by itself: the offer's Show me and the
// card's start one. A release with nothing to say is recorded as seen.
function useStartupNotice(ready, offerTour, showCard) {
  const checked = useRef(false);
  useEffect(() => {
    if (!ready || checked.current) return;
    checked.current = true;
    api.tour.status().then(view => {
      const notice = startupNotice(view);
      if (notice?.kind === 'offer') offerTour();
      else if (notice?.kind === 'card') showCard(notice.card);
      else if (notice?.kind === 'seen') api.tour.markSeen().catch(() => {});
    }).catch(() => { /* nothing this launch */ });
  }, [ready]);
}

// First-run setup (#755): the three screens take the window until setup is
// done, unless the person chose Settings instead (guided: false). The
// mode chosen on the last screen (Asks first or Works on its own) is saved
// as the default for new chats, as Settings saves it.
function useFirstRun({ store, handlers, navigate }) {
  const [guided, setGuided] = useState(true);
  const finish = useCallback(async mode => {
    await api.saveSettings(modeSettings(mode));
    await handlers.finishSetup();
  }, []);
  const openSettings = useCallback(() => { setGuided(false); navigate('settings', 'models'); }, []);
  const resumeGuided = useCallback(() => setGuided(true), []);
  return { shown: store.setupRequired && guided, finish, openSettings, resumeGuided };
}

// The last run ended without a clean quit (#774): said once, quietly.
// Details opens its debug pack in the Activity drawer; nothing is sent.
function UncleanExitBar({ notice, onDetails, onDismiss }) {
  if (!notice) return null;
  const detail = uncleanExitDetail(notice);
  return <div className="update-ready-bar is-notice" role="status" id="unclean-exit">
    <span><strong>{uncleanExitHeadline(notice)}</strong>{detail && ` ${detail}`}</span>
    {notice.pack && <button type="button" className="outline-button small-button" onClick={onDetails}>Details</button>}
    <button type="button" className="icon-button" onClick={onDismiss} aria-label="Close">×</button>
  </div>;
}

// The notice, asked for once when the window starts.
function useUncleanExitNotice(onDetails) {
  const [notice, setNotice] = useState(null);
  useEffect(() => { api.uncleanExit.notice().then(setNotice, () => { /* no notice this launch */ }); }, []);
  const dismiss = useCallback(() => { setNotice(null); api.uncleanExit.dismiss().catch(() => {}); }, []);
  const details = useCallback(() => { if (notice?.pack) onDetails(notice.pack); }, [notice, onDetails]);
  return { notice, dismiss, details };
}

// The window's own preferences (automatic Done, usage figures), read once
// and replaced by what Settings saves.
// The window's own preferences, and its text size (the zoom level, which
// Ctrl+= and Ctrl+- also change): { level, percent, size }.
function useWindowPreferences() {
  const [preferences, setPreferences] = useState({ autoDoneDays: 7, showUsage: false, modelDone: true, theme: 'system' });
  const [textSize, setTextSize] = useState(null);
  useEffect(() => {
    api.preferences().then(setPreferences, () => { /* the defaults stay */ });
    api.textSize?.().then(setTextSize, () => { /* shown once it changes */ });
  }, []);
  const save = useCallback(changes => api.setPreferences(changes).then(view => { setPreferences(view); return view; }), []);
  const chooseTextSize = useCallback(size => api.setTextSize(size).then(view => { setTextSize(view); return view; }), []);
  return { preferences, save, textSize, setTextSize, chooseTextSize };
}

// "<title>" is Done and in History, with Undo (board M2).
function DoneNotice({ notice, onUndo, onDismiss }) {
  if (!notice) return null;
  return <div className="toast done-toast" role="status">
    <span>{notice.byWingman ? <>Wingman marked "{notice.title}" Done. It is in History.</> : <>"{notice.title}" is Done and in History.</>}</span>
    <button id="done-undo" type="button" className="text-button small-button" onClick={onUndo}>Undo</button>
    <button type="button" className="icon-button" onClick={onDismiss} aria-label="Dismiss">×</button>
  </div>;
}

export function App() {
  const [store, dispatch] = useReducer(storeReducer, undefined, createStore);
  // A debug pack the Activity drawer opens on: { name, nonce }.
  const [packRequest, setPackRequest] = useState(null);
  const showPack = useCallback(name => { setPackRequest({ name, nonce: Date.now() }); dispatch({ type: 'drawer', open: true }); }, []);
  const packShown = useCallback(() => setPackRequest(null), []);
  const unclean = useUncleanExitNotice(showPack);
  const storeRef = useRef(store);
  storeRef.current = store;
  const [launched, setLaunched] = useState(false);
  const [splashGone, setSplashGone] = useState(false);
  const [tour, setTour] = useState(null);
  // The welcome screen offers the tour (first launch, until answered).
  const [tourOffered, setTourOffered] = useState(false);
  const showBrowserRef = useRef(null);
  const browser = useBrowserPanel(requested => showBrowserRef.current(requested));
  const { toast, toastKind, setToast, dismissToast, report, shownRef } = useProblems(storeRef, dispatch);
  const refresh = store.scheduleVersion + store.runsFinished;
  const overview = useOverview(refresh);
  const { bots: sidebarBots, tasks: sidebarTasks, reloadBots } = useBots(refresh);
  // The chats, each with what its browser waits on the user for (#809): a
  // chat out of view whose page needs the user is marked Needs you; the
  // panel stays with the chat in view. A working chat whose tab the user
  // took over says Paused (#848).
  const list = useMemo(() => withBrowserWaits(store.list, browser.view.waiting, browser.view.paused), [store.list, browser.view.waiting, browser.view.paused]);
  const layout = useWorkspaceLayout({ store, storeRef, dispatch, report, windowWidth: browser.windowWidth, featurePacks: overview?.featurePacks, list, bots: sidebarBots, shownRef });
  showBrowserRef.current = layout.followBrowser;
  const { page, collapsed, solo } = layout;
  const requests = usePageRequests({ page, openPage: layout.openPage, closeSidebarIfNarrow: layout.closeSidebarIfNarrow, storeRef });
  const { navigate } = requests;

  const selectedId = store.selectedChatId;
  const [remote, setRemote] = useState(null);
  const rdpShown = layout.panelShown && layout.panel.kind === 'rdp';
  const onRemoteState = useStableCallback(event => {
    if (event?.type !== 'rdp-state') return;
    setRemote(event);
    if (event.chatId !== storeRef.current.selectedChatId) return;
    const { phase, reason } = event.view;
    if (phase === 'starting') layout.switchPanel('rdp');
    // The hidden session bar disappears on a drop. Keep sign-in details
    // in the panel and leave the user's current work in front.
    if (!rdpShown && (phase === 'failed' || (phase === 'ended' && reason != null))) {
      setToast('Remote Desktop disconnected. Open RDP to review the connection.');
    }
  });
  useEffect(() => api.chats.onEvent(onRemoteState), []);
  const rdp = overview?.featurePacks?.windowsAdmin === true && !overview.policy?.disableRemoteDesktop;
  const rdpView = remote?.chatId === selectedId ? remote?.view : null;
  const rdpActive = isSessionOpen(rdpView);
  const chat = selectedId ? store.chats[selectedId] : null;
  const summary = list.find(item => item.id === selectedId) ?? null;
  const { providers, setProviders, loadProviders } = useProviders(report, chat?.model, refresh);
  const handlers = useChatHandlers({ storeRef, dispatch, report, layout, pages: requests, reloadBots, setProviders });
  const windowPreferences = useWindowPreferences();
  // Models whose context window is not known, for Settings, AI model (#742); a
  // new list only when the models change.
  const windowsKey = unknownWindows(store.chats).map(item => `${item.providerId}\n${item.model}`).join('\n');
  const windowsUnknown = useMemo(() => unknownWindows(storeRef.current.chats), [windowsKey]);
  // An update view a request returned, held like one main sent (the one
  // copy: the update line and Settings, Updates both read store.updateStatus).
  const receiveUpdateStatus = useCallback(view => dispatch({ type: 'events', events: [{ type: 'update-status', view }], now: Date.now() }), []);

  useChatEvents(dispatch);
  useSnapshots(store, dispatch);
  const start = useCallback(async () => {
    const { activeChatId, restore: handed } = await api.ready();
    const view = await api.chats.list();
    dispatch({ type: 'events', events: [{ type: 'chats:status', ...view }], now: Date.now() });
    dispatch({ type: 'select', chatId: activeChatId });
    // A restart into an update (#736): the chat that was open, with the
    // text that was in its message box, as main handed it over (#998).
    const restore = restoreToApply(handed);
    if (restore && view.chats?.some(item => item?.id === restore.chatId)) {
      if (restore.chatId !== activeChatId) layout.select(restore.chatId);
      if (restore.text) handlers.restoreUnsent(restore.chatId, restore.text);
    }
  }, []);
  // A read-only composer shows unconfirmed dictation. Keep the underlying
  // draft for a restart or when adding a suggestion from a panel.
  const draftText = chatId => {
    const input = document.getElementById('input');
    return input && !input.readOnly ? input.value : handlers.savedDraft(chatId)?.text ?? '';
  };
  const prepareRestart = useCallback(() => {
    const chatId = storeRef.current.selectedChatId;
    const text = draftText(chatId);
    return saveRestartRestore({ chatId, text });
  }, []);
  const sidebarUpdate = useMemo(() => ({ view: store.updateStatus, onStatus: receiveUpdateStatus, onError: report, onBeforeRestart: prepareRestart }), [store.updateStatus]);
  useEffect(() => {
    handlers.refreshSessions().catch(report);
    loadProviders();
    start().catch(report).finally(() => setLaunched(true));
    // An update downloaded during an earlier run may already be ready.
    api.updates.status().then(receiveUpdateStatus).catch(() => {});
  }, []);

  // The tour runs over the chat page; finishing or skipping it records the
  // installed release as seen, so it is not offered again until an update.
  const startTour = useCallback(next => { layout.openPage('chat'); setTour(next); }, []);
  // Each step says where its target lives (`area`).
  const tourStep = useCallback(step => {
    if (step.area === 'sidebar') layout.showSidebar();
    else if (step.area === 'chat') layout.closeSidebarIfNarrow();
  }, []);
  const closeTour = useCallback(() => { setTour(null); api.tour.markSeen().catch(() => { /* offered again next launch */ }); }, []);
  const offerTour = useCallback(() => setTourOffered(true), []);
  // What's new after an update (#736): dismissing it, or finishing its tour, records the release as seen.
  const [whatsNewCard, setWhatsNewCard] = useState(null);
  useStartupNotice(splashGone && page === 'chat' && Boolean(summary?.ready) && !chat?.prompt && !store.setupRequired, offerTour, setWhatsNewCard);
  const whatsNew = useMemo(() => (whatsNewCard ? {
    card: whatsNewCard,
    onDismiss: () => { setWhatsNewCard(null); api.tour.markSeen().catch(() => { /* shown again next launch */ }); },
    onTour: () => { setWhatsNewCard(null); startTour(whatsNewCard.tour); },
    onNotes: () => navigate('settings', 'updates'),
  } : null), [whatsNewCard]);
  // "Show me" takes the tour; "Not now" records it as seen, as finishing it does.
  const tourOffer = useMemo(() => (tourOffered ? {
    onShow: () => { setTourOffered(false); startTour(fullTour()); },
    onDismiss: () => { setTourOffered(false); api.tour.markSeen().catch(() => { /* offered again next launch */ }); },
  } : null), [tourOffered]);
  const firstRun = useFirstRun({ store, handlers, navigate });

  const shownBot = summary?.botId ? sidebarBots?.find(bot => bot.id === summary.botId) ?? null : null;
  // Keyboard shortcuts (src/desktop/shortcuts.js): Ctrl+Tab and Ctrl+1..9
  // walk the sidebar's chats; Ctrl+W on a place goes back to the chat,
  // otherwise it closes the panel.
  const focusComposer = () => { layout.openPage('chat'); requestAnimationFrame(() => document.getElementById('input')?.focus()); };
  useAppShortcuts((id, index) => {
    const goTo = chatId => { if (chatId) layout.select(chatId); };
    switch (id) {
      case 'new-chat': handlers.newChat(); break;
      case 'next-chat': goTo(layout.chatForKeys({ step: 1 })); break;
      case 'previous-chat': goTo(layout.chatForKeys({ step: -1 })); break;
      case 'chat-number': goTo(layout.chatForKeys({ index })); break;
      case 'close-tab': layout.closeFront(); break;
      case 'focus-composer': focusComposer(); break;
      case 'stop': { const shown = storeRef.current.chats[storeRef.current.selectedChatId]; if (shown?.busy) handlers.chatActions.stop(shown.id); break; }
      case 'toggle-sidebar': layout.toggleSidebar(); break;
      case 'toggle-browser': layout.toggleBrowser(); break;
      case 'history': requests.searchHistory(); break;
      case 'settings': navigate('settings'); break;
      case 'shortcuts': requests.showHelp('shortcuts'); break;
      case 'zoom-in': case 'zoom-out': case 'zoom-reset':
        api.zoom(id.slice(5)).then(view => { windowPreferences.setTextSize(view); setToast(`Text size ${view.percent}%`); }, report); break;
      default: break;
    }
  });
  // The conversations open in a chat, for History: session id -> { done, auto, byWingman }
  // (done: the chat is Done; auto: it became Done by itself; byWingman:
  // Wingman marked it Done).
  const openSessionIds = useMemo(() => new Map(store.list.filter(item => item.sessionId)
    .map(item => [item.sessionId, { done: item.settled === true, auto: item.settledAuto === true, byWingman: item.settledByModel === true }])), [store.list]);
  // Wingman marked a chat Done: the notice offers Undo (#748).
  useEffect(() => { if (store.doneByWingman) handlers.showDoneByWingman(store.doneByWingman); }, [store.doneByWingman]);
  // Leaving the chat for a page (Settings, History, ...) counts as leaving it.
  useEffect(() => { api.chats.inView?.(page === 'chat')?.catch?.(() => {}); }, [page]);
  const activity = useMemo(() => {
    const own = (chat?.activity ?? []).filter(entry => chat?.reasoning || entry.role !== 'THINKING');
    return [...store.globalActivity, ...own].sort((a, b) => a.at - b.at);
  }, [chat?.activity, chat?.reasoning, store.globalActivity]);

  // The drawer is memoized: its handlers keep one identity, so a streamed
  // frame (a new store) does not re-render it.
  // Closing the drawer with its own button or Escape gives the keyboard back to
  // the header's "⋯" button, whose menu opens it (on a place, to "Back to
  // chat"), not to the page body. Escape pressed elsewhere leaves focus there.
  const closeActivity = useCallback(() => {
    const active = document.activeElement;
    const held = !active || active === document.body || Boolean(active.closest('#activity'));
    dispatch({ type: 'drawer', open: false });
    if (held) (document.getElementById('chat-menu-toggle') ?? document.getElementById('place-back'))?.focus();
  }, []);
  const openUsage = useCallback(() => navigate('usage'), []);
  const changeReasoning = useStableCallback(visible => handlers.setReasoningVisible(selectedId, visible));

  // The right panel: the chat's browser or its files, beside the chat or
  // with the whole place (solo).
  const browserSolo = solo;
  const { browserShown, filesShown, panelShown } = layout;
  const { toggleWide, closeBrowser, pickArtifact, switchPanel, showChatInView, openLink: openArtifactLink } = layout;
  const artifactCount = chat?.artifacts.length ?? 0;
  // The panel's head: one object per change, so the memoized panels keep still.
  const panelHead = useMemo(() => ({ rdp, rdpActive, kind: layout.panel.kind, files: artifactCount, solo: browserSolo, canSplit: layout.canSplit, wide: layout.panel.wide,
    onKind: switchPanel, onWide: toggleWide, onClose: closeBrowser, onChat: showChatInView }), [rdp, rdpActive, layout.panel.kind, layout.panel.wide, artifactCount, browserSolo, layout.canSplit]);
  // "Ask Wingman" in the browser's suggestions: the text goes to the shown
  // chat's message box (nothing is sent), and the chat comes into view.
  const askWingman = useStableCallback(text => {
    const draft = draftText(selectedId);
    requests.compose(draft.trim() ? `${draft}\n\n${text}` : text);
    if (browserSolo) showChatInView(null);
  });
  // A request for approval is in a chat, which solo mode hides: the panel says so.
  const hiddenRequest = useMemo(() => (browserSolo ? awaitingUserNotice(list, selectedId, sidebarBots) : null), [browserSolo, list, selectedId, sidebarBots]);
  // The sidebar's button where the window's top left is, while it is hidden.
  const waitingCount = waitingOnUser(list);
  const sidebarOpener = useMemo(() => ({ collapsed, waiting: waitingCount, onShow: layout.showSidebar }), [collapsed, waitingCount]);
  if (firstRun.shown) {
    return <FirstRunWindow firstRun={firstRun} providers={providers} onProvidersChanged={setProviders}
      launched={launched} version={store.updateStatus?.current?.version} onSplashGone={setSplashGone} />;
  }
  return <NavigationContext.Provider value={navigate}><PreferencesContext.Provider value={windowPreferences.preferences}><ChatActionsContext.Provider value={handlers.chatActions}><SidebarOpenerContext.Provider value={sidebarOpener}><WhatsNewContext.Provider value={whatsNew}>
    <div className={`app-shell${collapsed ? ' sidebar-collapsed' : ''}${panelShown ? ' browser-open' : ''}${browserSolo ? ' browser-solo' : ''}`}>
    {page === 'chat' && chat && <a className="skip-link" href="#input" onClick={event => { event.preventDefault(); document.getElementById('input')?.focus(); }}>Skip to message box</a>}
    <Announcer list={list} selectedChatId={selectedId} />
    {/* Each part of the window fails on its own (#771): the rest, and the composer, keep working. */}
    <ErrorBoundary area="sidebar">
    <Sidebar list={list} selectedChatId={selectedId} page={page} bots={sidebarBots} tasks={sidebarTasks} botsView={requests.botsView} featurePacks={overview?.featurePacks}
      collapsed={collapsed} onToggle={layout.toggleSidebar} onNewChat={handlers.newChat} onSelect={layout.select} onSearch={requests.searchHistory}
      onRename={handlers.rename} onSettle={handlers.settle} onPin={handlers.pin} onNavigate={navigate}
      onOpenBot={handlers.openBot} onRunBot={handlers.runBot} onManageBot={handlers.manageBot} onRunTask={handlers.runTask} onNewBot={handlers.newBot} settingsDot={settingsMark(requests.configWarnings, store.updateStatus)} update={sidebarUpdate} />
    </ErrorBoundary>
    {!collapsed && <button type="button" className="sidebar-scrim" onClick={layout.hideSidebar} aria-label="Hide sidebar" tabIndex={-1} />}
    <div className="workspace">
      <ManagedNotice policy={overview?.policy} />
      {rdpActive && !rdpShown && <HiddenDesktop chatId={selectedId} view={rdpView}
        onShow={() => { layout.openPage('chat'); switchPanel('rdp'); }} onError={report} />}
      <div className="workspace-body">
        <div className="main-pane">
          {/* Solo hides this pane: the side pane shows the toast then (ToastBar). */}
          {toast && !browserSolo && <div className="toast" role={toastKind === 'error' ? 'alert' : 'status'}><span>{toast}</span><button type="button" className="icon-button" onClick={dismissToast} aria-label="Dismiss">×</button></div>}
          {!toast && <DoneNotice notice={handlers.doneNotice} onUndo={handlers.undoDone} onDismiss={handlers.dismissDone} />}
          <FallbackBar view={store.updateStatus} onError={report} onBeforeRestart={prepareRestart} />
          <UncleanExitBar notice={unclean.notice} onDetails={unclean.details} onDismiss={unclean.dismiss} />
          {page === 'chat' && (chat
            ? <ErrorBoundary key={chat.id} area="chat"><ChatView key={chat.id} chat={chat} summary={summary} bot={shownBot} providers={providers} overview={overview}
              setupRequired={store.setupRequired} onGuidedSetup={firstRun.resumeGuided} tourOffer={tourOffer} activityOpen={store.drawerOpen} browserOpen={browserShown} rdpOpen={rdpShown} rdpActive={rdpActive} artifactOpen={filesShown}
              savedDraft={handlers.savedDraft(chat.id)} savedScroll={handlers.savedScroll(chat.id)}
              composeRequest={requests.composeRequest} attachRequest={requests.attachRequest?.chatId === chat.id ? requests.attachRequest.nonce : 0}
              revealRequest={requests.revealRequest?.chatId === chat.id ? requests.revealRequest : null} /></ErrorBoundary>
            : <main className="chat chat-loading workspace-empty" aria-busy={!launched}>
              {launched
                ? <><p className="page-note">Pick a chat in the sidebar, or start a new one.</p>
                  <button type="button" className="primary-button small-button" onClick={handlers.newChat}>New chat</button></>
                : <p className="page-note">Starting Wingman…</p>}
            </main>)}
          <ErrorBoundary area="page" resetKey={page}>
          <SectionPage page={page} onBack={layout.back} refresh={refresh} featurePacks={overview?.featurePacks} sessions={store.sessions} openSessionIds={openSessionIds}
            requests={requests} handlers={handlers} onError={report} onBotsChanged={reloadBots}
            providers={providers} onProvidersChanged={setProviders} updateStatus={store.updateStatus} onUpdateStatus={receiveUpdateStatus} onStartTour={startTour} onBeforeRestart={prepareRestart}
            preferences={windowPreferences.preferences} onPreferences={windowPreferences.save} unknownWindows={windowsUnknown}
            textSize={windowPreferences.textSize} onTextSize={windowPreferences.chooseTextSize} />
          </ErrorBoundary>
        </div>
        {browserShown && <ErrorBoundary area="browser"><BrowserPanel view={browser.view} bookmarks={browser.bookmarks} head={panelHead} focusAddress={browser.focusAddress}
          shortcut={browser.shortcut} findResult={browser.findResult}
          waiting={hiddenRequest} onShowChat={showChatInView} toast={browserSolo ? toast : ''} onDismissToast={dismissToast} onAsk={askWingman} onError={report} /></ErrorBoundary>}
        {rdpShown && <ErrorBoundary key={selectedId} area="remote-desktop"><RemoteDesktopPanel head={panelHead} chatId={selectedId}
          view={rdpView} onAsk={askWingman} waiting={hiddenRequest} onShowChat={showChatInView} toast={browserSolo ? toast : ''}
          onDismissToast={dismissToast} onError={report} refresh={refresh} /></ErrorBoundary>}
        {filesShown && <ErrorBoundary key={chat ? `${chat.id}:${chat.conversation}` : 'none'} area="artifact"><FilesPanel chatId={chat?.id ?? null} conversation={chat?.conversation ?? 0}
          artifact={layout.artifact} artifacts={chat?.artifacts ?? NO_ARTIFACTS} head={panelHead} onPick={pickArtifact}
          onOpenLink={openArtifactLink} waiting={hiddenRequest} onShowChat={showChatInView} toast={browserSolo ? toast : ''} onDismissToast={dismissToast} onError={report} /></ErrorBoundary>}
      </div>
    </div>
    <ErrorBoundary area="activity" overlay>
    <ActivityDrawer open={store.drawerOpen} chatId={selectedId} onClose={closeActivity} onOpenUsage={openUsage} entries={activity}
      reasoning={Boolean(chat?.reasoning)} onReasoningChange={changeReasoning} refresh={refresh} packRequest={packRequest} onPackShown={packShown} onError={report} />
    </ErrorBoundary>
    <Splash ready={launched} version={store.updateStatus?.current?.version} onGone={() => setSplashGone(true)} />
    {handlers.workspacePrompt && <WorkspacePrompt onCancel={handlers.cancelWorkspacePrompt}
      onResumeHere={() => handlers.resume(handlers.workspacePrompt.sessionId, true, handlers.workspacePrompt.query)} />}
    {tour && page === 'chat' && <ErrorBoundary area="tour" overlay><Tour tour={tour} onStep={tourStep} onClose={closeTour} /></ErrorBoundary>}
  </div></WhatsNewContext.Provider></SidebarOpenerContext.Provider></ChatActionsContext.Provider></PreferencesContext.Provider></NavigationContext.Provider>;
}

// The window while first-run setup is shown (#755): only its screens, with no
// sidebar or chat behind them, and the splash while Wingman starts.
function FirstRunWindow({ firstRun, providers, onProvidersChanged, launched, version, onSplashGone }) {
  return <ErrorBoundary area="setup">
    <FirstRun providers={providers} onProvidersChanged={onProvidersChanged} onFinish={firstRun.finish} onUseSettings={firstRun.openSettings} />
    <Splash ready={launched} version={version} onGone={() => onSplashGone(true)} />
  </ErrorBoundary>;
}
