import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Sidebar, ShowSidebarButton } from './Sidebar.jsx';
import { MORE_MENU } from './nav-view.js';
import { ChatView } from './ChatView.jsx';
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
import { useAppShortcuts } from './app-shortcuts.js';
import { chatAfterShortcut } from '../shortcuts.js';
import { chatsWithoutBots } from './bots-view.js';
import { ActivityDrawer } from './ActivityDrawer.jsx';
import { BrowserPanel } from './BrowserPanel.jsx';
import { ArtifactPanel } from './ArtifactPanel.jsx';
import { artifactToOpen, shownArtifact } from './artifact-view.js';
import { EMPTY_BROWSER_VIEW, browserViewOf, bookmarksOf, fitsBesideChat, isBrowserSolo, panelShowingMain } from './browser-panel-view.js';
import { Splash } from './Splash.jsx';
import { WorkspacePrompt } from './Dialogs.jsx';
import { Tour } from './Tour.jsx';
import { startupTour } from './tour-steps.js';
import { useLoader, useStableCallback, NavigationContext } from './ui.jsx';
import { readStoredFlag as readFlag, writeStoredFlag as writeFlag, readStoredText, writeStoredText } from './stored-flag.js';
import { createStore, receiveEvents, hydrate, selectChat, localError, setReasoning, chatsNeedingSnapshot, markLearnedUndone, dismissSide, inputRestored, unsentInput, awaitingUserNotice, sidebarSections, waitingOnUser, errorNeedsToast } from './chat-store.js';

const api = window.edith;
const SIDEBAR_KEY = 'edith.sidebarCollapsed';
const NARROW = '(max-width: 760px)';
const BROWSER_OPEN_KEY = 'edith.browserOpen';
// '0' once the user closes the panel: Wingman opening a page then no longer opens it.
const BROWSER_FOLLOW_KEY = 'edith.browserFollow';
const TOAST_MS = 6000;
// A handler that does nothing, with one identity (a memoized page keeps its props).
const NOTHING = () => {};

function reducer(store, action) {
  switch (action.type) {
    case 'events': return receiveEvents(store, action.events, action.now);
    case 'hydrate': return hydrate(store, action.chatId, action.snapshot, action.now);
    case 'select': return selectChat(store, action.chatId);
    case 'error': return localError(store, action.chatId, action.text, action.now);
    case 'reasoning': return setReasoning(store, action.chatId, action.visible);
    case 'drawer': return { ...store, drawerOpen: action.open ?? !store.drawerOpen };
    case 'setup-done': return { ...store, setupRequired: false };
    case 'learned-undone': return markLearnedUndone(store, action.chatId, action.entryId);
    case 'side-dismiss': return dismissSide(store, action.chatId, action.id);
    case 'input-restored': return inputRestored(store, action.chatId, action.nonce);
    case 'restore-unsent': return unsentInput(store, action.chatId, action.text, action.nonce);
    default: return store;
  }
}

function readCollapsed() {
  return readFlag(SIDEBAR_KEY, null) ?? window.matchMedia?.(NARROW).matches ?? false;
}

// Subscribes to every chat's events. Streamed text is batched to at most one
// store update per frame; any other event flushes the batch first, so events
// still apply in order.
function useChatEvents(dispatch) {
  useEffect(() => {
    let queue = [], frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame); frame = 0;
      if (!queue.length) return;
      const events = queue; queue = [];
      dispatch({ type: 'events', events, now: Date.now() });
    };
    const unsubscribe = api.chats.onEvent(event => {
      queue.push(event);
      if (event?.type === 'append') { if (!frame) frame = requestAnimationFrame(flush); return; }
      flush();
    });
    return () => { cancelAnimationFrame(frame); unsubscribe(); };
  }, []);
}

// Fetches the snapshot of every chat the store has not rebuilt yet (new
// chats, and all chats after a reload): the shown chat at once, then the
// others one at a time while the page is idle, so a start with many open
// chats shows the first one without waiting for the rest.
const IDLE_SNAPSHOT_MS = 2000;
// Runs `run` when the page is idle; returns a function that cancels it. The
// website's demo also runs in browsers without requestIdleCallback.
function whenIdle(run) {
  if (typeof requestIdleCallback !== 'function') { const timer = setTimeout(run, 50); return () => clearTimeout(timer); }
  const handle = requestIdleCallback(run, { timeout: IDLE_SNAPSHOT_MS });
  return () => cancelIdleCallback(handle);
}
function useSnapshots(store, dispatch) {
  const pending = useRef(new Set());
  const fetchSnapshot = chatId => {
    if (pending.current.has(chatId)) return;
    pending.current.add(chatId);
    api.chats.snapshot(chatId)
      .then(snapshot => dispatch({ type: 'hydrate', chatId, snapshot, now: Date.now() }))
      .catch(() => { /* closed meanwhile; its status update removes it */ })
      .finally(() => pending.current.delete(chatId));
  };
  const waiting = chatsNeedingSnapshot(store);
  const shown = waiting.includes(store.selectedChatId) ? store.selectedChatId : null;
  const next = shown ? null : waiting[0] ?? null;
  useEffect(() => { if (shown) fetchSnapshot(shown); }, [shown]);
  useEffect(() => (next ? whenIdle(() => fetchSnapshot(next)) : undefined), [next]);
}

// Wingman's browser: its tabs (kept current by events from the main process)
// and whether the panel is open. The panel opens when Wingman opens a page,
// until the user closes it; Wingman asking for the user (show) always opens it.
function useBrowserPanel() {
  const [view, setView] = useState(EMPTY_BROWSER_VIEW);
  // The pages saved for later, by the user in the panel or by Wingman.
  const [bookmarks, setBookmarks] = useState([]);
  const [open, setOpen] = useState(() => readFlag(BROWSER_OPEN_KEY, false));
  const [wide, setWide] = useState(false);
  const [focusAddress, setFocusAddress] = useState(0);
  // A browser key pressed in a page ({ action, count }) and the latest find result.
  const [shortcut, setShortcut] = useState(null);
  const [findResult, setFindResult] = useState(null);
  // Counts requests to see the browser (Wingman opened a page, the user opened
  // the panel): the browser then comes in front of an artifact.
  const [shows, setShows] = useState(0);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    api.browser.state().then(state => setView(browserViewOf(state) ?? EMPTY_BROWSER_VIEW)).catch(() => { /* the panel stays empty */ });
    api.browser.bookmarks().then(list => setBookmarks(bookmarksOf(list))).catch(() => { /* none are listed */ });
    const unsubscribe = api.chats.onEvent(event => {
      if (event?.type === 'browser-state') { const next = browserViewOf(event.view); if (next) setView(next); }
      else if (event?.type === 'browser-bookmarks') setBookmarks(bookmarksOf(event.bookmarks));
      else if (event?.type === 'browser-show') { if (event.requested === true || readFlag(BROWSER_FOLLOW_KEY, true)) { setOpen(true); setShows(value => value + 1); } }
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
  useEffect(() => { writeFlag(BROWSER_OPEN_KEY, open); }, [open]);
  const toggle = useCallback(() => { setShows(value => value + 1); setOpen(value => { writeFlag(BROWSER_FOLLOW_KEY, !value); return !value; }); }, []);
  const close = useCallback(() => { writeFlag(BROWSER_FOLLOW_KEY, false); setOpen(false); }, []);
  // Shows the browser (a link from an artifact opens there).
  const show = useCallback(() => { setOpen(true); setShows(value => value + 1); }, []);
  // The user asked for a chat or a page while the browser may have the whole
  // pane: make room for it. The side pane may hold an artifact instead
  // (artifactOpen), which shares the browser's width. Returns
  // panelShowingMain's answer: whether the side pane stays open and whether
  // the sidebar has to give way for that.
  // (Not the user closing the panel: Wingman opening a page still opens it.)
  const panel = useRef({ open, wide });
  panel.current = { open, wide };
  const showMain = useCallback((sidebarCollapsed, artifactOpen = false) => {
    const { open: browserOpen, wide: browserWide } = panel.current;
    const next = panelShowingMain({ open: browserOpen || artifactOpen, wide: browserWide }, window.innerWidth, sidebarCollapsed);
    setOpen(browserOpen && next.open); setWide(next.wide);
    return next;
  }, []);
  return { view, bookmarks, open, wide, focusAddress, shortcut, findResult, windowWidth, shows, toggle, close, show, showMain, toggleWide: useCallback(() => setWide(value => !value), []) };
}

// Which artifact each chat's panel shows, and whether the artifact or the
// browser has the side pane when both are open (the one asked for last).
// The panel opens when Wingman makes or shows a document in the chat on
// screen, not later for one made while the chat was hidden. chats: every
// chat by id, for the conversation an artifact is opened in.
function useArtifactPanel(chat, chats, browserShows) {
  const [open, setOpen] = useState({}); // chat id -> { id, conversation }
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const [front, setFront] = useState('browser');
  const lastRequest = useRef(null); // the chat on screen and its request, as last seen
  const openArtifact = useCallback((chatId, id) => {
    const conversation = chatsRef.current[chatId]?.conversation ?? 0;
    setOpen(value => ({ ...value, [chatId]: { id, conversation } }));
    setFront('artifact');
  }, []);
  const closeArtifact = useCallback(chatId => setOpen(value => { const { [chatId]: _closed, ...rest } = value; return rest; }), []);
  const request = chat?.artifactRequest ?? null;
  useEffect(() => {
    const { last, id } = artifactToOpen(lastRequest.current, chat?.id ?? null, request);
    lastRequest.current = last;
    if (id) openArtifact(chat.id, id);
  }, [chat?.id, request?.nonce]);
  useEffect(() => { if (browserShows) setFront('browser'); }, [browserShows]);
  // An artifact of an earlier conversation in the chat is not shown.
  const artifact = shownArtifact(open, chat);
  return { artifact, front, opened: open, openArtifact, closeArtifact };
}

// Offers the feature tour once per launch, when the shown chat is ready and
// nothing waits on the user (first-run setup finishes first): the full tour
// the first time, what is new after an update that added steps.
function useStartupTour(ready, startTour) {
  const checked = useRef(false);
  useEffect(() => {
    if (!ready || checked.current) return;
    checked.current = true;
    api.tour.status().then(view => { const tour = startupTour(view); if (tour) startTour(tour); }).catch(() => { /* no tour this launch */ });
  }, [ready]);
}

// A downloaded update, ready to start. Restarting keeps working chats going
// in the background; they open in the new window when their tasks end.
function UpdateReadyBar({ view, onError }) {
  const [hidden, setHidden] = useState('');
  const [restarting, setRestarting] = useState(false);
  const ready = view?.ready;
  if (!ready || hidden === ready.commit) return null;
  const restart = () => { setRestarting(true); api.updates.restart().catch(error => { setRestarting(false); onError(error); }); };
  return <div className="update-ready-bar" role="status">
    <span><strong>Wingman {ready.version} is ready.</strong> Restart to use it; running tasks keep going and open here when they finish.</span>
    <button type="button" className="primary-button small-button" onClick={restart} disabled={restarting}>{restarting ? 'Restarting…' : 'Restart to update'}</button>
    <button type="button" className="icon-button" onClick={() => setHidden(ready.commit)} aria-label="Later">×</button>
  </div>;
}

const WELCOME_SINCE_KEY = 'edith.welcomeSince';
const readWelcomeSince = () => readStoredText(WELCOME_SINCE_KEY);
const writeWelcomeSince = value => writeStoredText(WELCOME_SINCE_KEY, value);

export function App() {
  const [store, dispatch] = useReducer(reducer, undefined, createStore);
  const [page, setPage] = useState('chat');
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [providers, setProviders] = useState(null);
  const [settings, setSettings] = useState(null);
  const [settingsError, setSettingsError] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState('general');
  const [workspacePrompt, setWorkspacePrompt] = useState(null); // { sessionId, query }: resuming it asks first
  const [composeRequest, setComposeRequest] = useState(null);
  const [revealRequest, setRevealRequest] = useState(null); // { chatId, query, nonce }: a chat opened from History's search, shown at its match
  const [attachRequest, setAttachRequest] = useState(null);
  const [toast, setToast] = useState('');
  const [tour, setTour] = useState(null);
  const [tourReveal, setTourReveal] = useState(null); // the menu the current tour step holds open
  const [botFocus, setBotFocus] = useState(null); // { target: bot id | 'new', nonce }
  const [memoryFocus, setMemoryFocus] = useState(null); // { name, nonce }: the Memory page, on one memory
  const [helpRequest, setHelpRequest] = useState(null); // { topic, query, nonce }: the Help page, on a topic or search
  const [historySearch, setHistorySearch] = useState(0); // changes when History's search should take the keyboard
  const [launched, setLaunched] = useState(false);
  const [splashGone, setSplashGone] = useState(false);
  const browser = useBrowserPanel();
  const drafts = useRef(new Map());
  const scrolls = useRef(new Map());
  const storeRef = useRef(store);
  storeRef.current = store;
  const artifactsRef = useRef(null);
  const pageRef = useRef(page);
  pageRef.current = page;
  // Whether the side pane has the whole place (set where that is worked out).
  const soloRef = useRef(false);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // Shows a page (or the chat) in the main pane, also when the browser has
  // the whole pane: what the user asked for must not open behind it. The
  // same goes for an artifact of the chat to be shown (chatId; the selected
  // one by default), which closes when no room is left beside it.
  const openPage = useCallback((target, chatId = storeRef.current.selectedChatId) => {
    setPage(target);
    const artifactOpen = target === 'chat' && Boolean(chatId) && shownArtifact(artifactsRef.current?.opened, storeRef.current.chats[chatId]) != null;
    const next = browser.showMain(collapsedRef.current, artifactOpen);
    if (next.collapseSidebar) { sidebarHiddenForPanel.current = true; setCollapsed(true); }
    if (artifactOpen && !next.open) artifactsRef.current.closeArtifact(chatId);
  }, []);

  const selectedId = store.selectedChatId;
  const chat = selectedId ? store.chats[selectedId] : null;
  const summary = store.list.find(item => item.id === selectedId) ?? null;
  const refresh = store.scheduleVersion + store.runsFinished;
  // The side pane beside the chat: the chat's artifact, or Wingman's browser.
  const artifacts = useArtifactPanel(chat, store.chats, browser.shows);
  const artifactShown = page === 'chat' && Boolean(artifacts.artifact) && (artifacts.front === 'artifact' || !browser.open);
  const browserShown = browser.open && !artifactShown;
  const sideOpen = artifactShown || browserShown;
  // The sidebar makes room when the side pane opens beside the chat in a
  // window too narrow for all three, and comes back when the pane closes.
  const sidebarHiddenForPanel = useRef(false);
  useEffect(() => {
    if (sideOpen && !collapsed && !fitsBesideChat(window.innerWidth, false) && fitsBesideChat(window.innerWidth, true)) {
      sidebarHiddenForPanel.current = true;
      setCollapsed(true);
    } else if (!sideOpen && sidebarHiddenForPanel.current) {
      sidebarHiddenForPanel.current = false;
      setCollapsed(false);
    }
  }, [sideOpen]);
  // The welcome brief lists the runs since the user last left this window.
  const [overviewSince, setOverviewSince] = useState(readWelcomeSince);
  useEffect(() => {
    const leave = () => writeWelcomeSince(new Date().toISOString());
    const back = () => setOverviewSince(readWelcomeSince());
    window.addEventListener('blur', leave);
    window.addEventListener('beforeunload', leave);
    window.addEventListener('focus', back);
    return () => { window.removeEventListener('blur', leave); window.removeEventListener('beforeunload', leave); window.removeEventListener('focus', back); };
  }, []);
  const { data: overview } = useLoader(() => api.overview(overviewSince), refresh, overviewSince);
  const { data: botsData, reload: reloadBots } = useLoader(api.bots.view, refresh);

  // A problem the window ran into: in the conversation of the chat it is
  // about (chatId; the shown chat by default), and also as a toast when that
  // conversation is not on screen (another page or chat, or the side pane
  // has the whole place) or a run is writing its reply there (the chat's
  // Activity log keeps it; localError).
  const report = useCallback((error, chatId) => {
    const text = error?.message || String(error);
    const { selectedChatId, chats } = storeRef.current;
    const target = chatId && chats[chatId] ? chatId : selectedChatId;
    dispatch({ type: 'error', chatId: target, text, now: Date.now() });
    if (errorNeedsToast(storeRef.current, target, { page: pageRef.current, solo: soloRef.current })) setToast(text);
  }, []);
  const dismissToast = useCallback(() => setToast(''), []);
  // An update view a request returned, held like one main sent (the one
  // copy: the bar and Settings, Updates both read store.updateStatus).
  const receiveUpdateStatus = useCallback(view => dispatch({ type: 'events', events: [{ type: 'update-status', view }], now: Date.now() }), []);
  // A message that could not be sent after its chat's message box went
  // away (the user switched chats): its text goes back to that box when it
  // is next shown, and its attachments to the saved draft, unless the user
  // has typed or attached something there since.
  const restoreUnsent = useCallback((chatId, text, attachments = []) => {
    if (text) dispatch({ type: 'restore-unsent', chatId, text, nonce: Date.now() });
    const saved = drafts.current.get(chatId);
    if (attachments.length && !saved?.attachments?.length) drafts.current.set(chatId, { text: saved?.text ?? '', attachments });
  }, []);
  const loadProviders = useCallback(() => api.providers().then(setProviders).catch(report), []);

  useChatEvents(dispatch);
  // A notification was clicked: its chat is selected; show the chat page.
  useEffect(() => { if (store.showChatRequest) openPage('chat'); }, [store.showChatRequest]);
  useSnapshots(store, dispatch);
  const start = useCallback(async () => {
    const { activeChatId } = await api.ready();
    const view = await api.chats.list();
    dispatch({ type: 'events', events: [{ type: 'chats:status', ...view }], now: Date.now() });
    dispatch({ type: 'select', chatId: activeChatId });
  }, []);
  useEffect(() => {
    api.sessions().then(sessions => dispatch({ type: 'events', events: [{ type: 'sessions', sessions }], now: Date.now() })).catch(report);
    loadProviders();
    start().catch(report).finally(() => setLaunched(true));
    // An update downloaded during an earlier run may already be ready.
    api.updates.status().then(receiveUpdateStatus).catch(() => {});
  }, []);
  // The model of the shown chat changed (a /model command): refresh the picker.
  useEffect(() => { if (chat?.model) loadProviders(); }, [chat?.model]);
  // A finished run may have switched a provider off (usage limit).
  useEffect(() => { if (refresh) loadProviders(); }, [refresh]);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(''), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => { writeFlag(SIDEBAR_KEY, collapsed); }, [collapsed]);

  // "Show reasoning in replies": shown at once; main owns the setting (#502)
  // and its reasoning-visible event confirms it, or the box goes back.
  const setReasoningVisible = useCallback((chatId, visible) => {
    dispatch({ type: 'reasoning', chatId, visible });
    api.chats.setReasoning(chatId, visible).catch(error => { dispatch({ type: 'reasoning', chatId, visible: !visible }); report(error); });
  }, []);
  const closeSidebarIfNarrow = () => { if (window.matchMedia?.(NARROW).matches) setCollapsed(true); };
  const select = useCallback(chatId => {
    openPage('chat', chatId);
    closeSidebarIfNarrow();
    dispatch({ type: 'select', chatId });
    api.chats.activate(chatId).catch(report);
  }, []);
  // The shown chat when it is empty, idle and not a bot's chat (which keeps
  // to its bot): a new or resumed conversation may take it over.
  const emptyOrdinaryChat = () => {
    const { chats, list, selectedChatId } = storeRef.current;
    const current = chats[selectedChatId];
    // A chat still opening its saved conversation (sessionId) is not empty.
    const listed = list.find(item => item.id === selectedChatId);
    const usable = current && !current.entries.length && !current.busy && !current.prompt && !listed?.botId && !listed?.sessionId;
    return usable ? current : null;
  };
  const newChat = useCallback(async () => {
    const current = emptyOrdinaryChat();
    openPage('chat');
    closeSidebarIfNarrow();
    // The shown chat is still empty: use it rather than open another.
    if (current) { document.getElementById('input')?.focus(); return; }
    try { const created = await api.chats.create(); dispatch({ type: 'select', chatId: created.id }); }
    catch (error) { report(error); }
  }, []);
  const rename = useCallback((chatId, title) => { api.chats.rename(chatId, title).catch(report); }, []);
  // Settling the shown chat moves to the most recent open chat (the main
  // process picks it and the store follows its active chat).
  const settle = useCallback((chatId, settled) => {
    if (settled) openPage('chat');
    api.chats.settle(chatId, settled).catch(report);
  }, []);
  const clearSettled = useCallback(() => {
    api.chats.list().then(view => view.chats.filter(item => item.settled).forEach(item => { drafts.current.delete(item.id); scrolls.current.delete(item.id); }))
      .then(() => api.chats.clearSettled()).catch(report);
  }, []);
  const close = useCallback(chatId => {
    drafts.current.delete(chatId); scrolls.current.delete(chatId);
    api.chats.close(chatId).catch(report);
  }, []);
  // navigate('settings', tab) opens a Settings tab; without one, the last
  // tab shown. Until setup is done Settings opens on Models (providers).
  const navigate = useCallback(async (target, tab) => {
    openPage(target);
    closeSidebarIfNarrow();
    if (target !== 'settings') return;
    if (tab || storeRef.current.setupRequired) setSettingsTab(tab ?? 'models');
    setSettingsError('');
    try { setSettings(await api.getSettings()); } catch (error) { setSettingsError(error.message); }
  }, []);
  const refreshSessions = () => api.sessions().then(sessions => dispatch({ type: 'events', events: [{ type: 'sessions', sessions }], now: Date.now() }));
  const finishSetup = async () => {
    if (!storeRef.current.setupRequired) return;
    dispatch({ type: 'setup-done' });
    openPage('chat');
    await api.ready();
  };

  // query: the words a History search found it by; the chat opens at them.
  const resume = async (sessionId, here = false, query = '') => {
    const current = emptyOrdinaryChat();
    try {
      const chatId = current ? (await api.chats.resume(current.id, sessionId, here)).chatId : (await api.chats.openSession(sessionId, here)).id;
      setWorkspacePrompt(null);
      setRevealRequest(query ? { chatId, query, nonce: Date.now() } : null);
      dispatch({ type: 'select', chatId });
      openPage('chat');
      await refreshSessions();
    } catch (error) {
      // A session from another workspace asks before resuming here.
      if (!here && error.message.includes('different workspace')) setWorkspacePrompt({ sessionId, query });
      else report(error);
    }
  };
  // Deleting runs as a command in an idle chat: the shown one if it is idle.
  const deleteSaved = async sessionId => {
    const { chats, list, selectedChatId } = storeRef.current;
    const idle = id => chats[id] && !chats[id].busy && !chats[id].prompt;
    const chatId = idle(selectedChatId) ? selectedChatId : list.find(item => idle(item.id))?.id;
    if (!chatId) { report(new Error('Finish or stop the running tasks first, then delete the conversation.')); return; }
    try { await api.chats.deleteSession(chatId, sessionId); await refreshSessions(); } catch (error) { report(error); }
  };
  // History rows: a name, Keep, and words inside conversations.
  const renameSaved = (sessionId, title) => api.renameSession(sessionId, title).then(refreshSessions).catch(report);
  const keepSaved = (sessionId, kept) => api.keepSession(sessionId, kept).then(refreshSessions).catch(report);
  const searchSaved = useCallback(query => api.searchSessions(query), []);
  const saveSettings = async values => {
    setSavingSettings(true); setSettingsError('');
    try {
      setSettings(await api.saveSettings(values));
      return true;
    } catch (error) { setSettingsError(error.message); return false; }
    finally { setSavingSettings(false); }
  };
  // Switches provider and model together. During first-run setup, choosing
  // the first provider also starts the agent.
  // A chat's model (from its picker, or the shown chat from Settings), which
  // also becomes the default for new chats. During first-run setup there is
  // no chat yet: it sets the default and finishes setup.
  const switchModel = useCallback(async (providerId, modelId, chatId) => {
    const target = storeRef.current.setupRequired ? undefined : chatId ?? storeRef.current.selectedChatId ?? undefined;
    try { setProviders(await api.useModel(providerId, modelId, target)); await finishSetup(); } catch (error) { report(error); }
  }, []);

  const actions = useMemo(() => ({
    submit: (chatId, text, attachmentIds) => api.chats.submit(chatId, text, attachmentIds),
    updateTask: async (chatId, text) => {
      const state = await api.chats.taskState(chatId);
      if (!state.taskId || !(await api.chats.updateTask(chatId, state.taskId, text))) {
        throw new Error('Your follow-up did not reach the task (it may have just finished). It is back in the message box.');
      }
    },
    // A side question (/btw): its answer arrives as 'side' events. Closing
    // the panel discards the answer and stops a question still in flight.
    sideQuestion: (chatId, question) => api.chats.sideQuestion(chatId, question),
    dismissSide: (chatId, id) => {
      dispatch({ type: 'side-dismiss', chatId, id });
      api.chats.dismissSide(chatId, id).catch(() => { /* already answered or closed */ });
    },
    stop: chatId => { api.chats.cancel(chatId).catch(error => report(error, chatId)); },
    closeAdmin: chatId => { api.chats.closeAdmin(chatId).catch(error => report(error, chatId)); },
    setMode: (chatId, mode) => { api.chats.setMode(chatId, mode).catch(error => report(error, chatId)); },
    setForeground: allowed => { api.chats.setForeground(allowed).catch(report); },
    // The folder the chat works in; the main process shows the folder dialog.
    pickDirectory: chatId => { api.chats.pickDirectory(chatId).catch(error => report(error, chatId)); },
    openDirectory: chatId => { api.chats.openDirectory(chatId).catch(error => report(error, chatId)); },
    // "Show in folder" for a file a reply wrote (an id from its 'turn-files' event).
    revealFile: (chatId, fileId) => { api.chats.revealFile(chatId, fileId).catch(error => report(error, chatId)); },
    clearDirectory: chatId => { api.chats.clearDirectory(chatId).catch(error => report(error, chatId)); },
    settle: (chatId, settled) => { api.chats.settle(chatId, settled).catch(error => report(error, chatId)); },
    answer: (chatId, requestId, value) => { api.chats.answer(chatId, requestId, value).catch(error => report(error, chatId)); },
    answerCredential: (chatId, requestId, value) => { api.chats.answerCredential(chatId, requestId, value).catch(error => report(error, chatId)); },
    keep: (chatId, kept) => api.chats.keep(chatId, kept).then(refreshSessions).catch(error => report(error, chatId)),
    forceQuit: () => api.forceQuit().catch(report),
    attach: chatId => setAttachRequest({ chatId, nonce: Date.now() }),
    navigate, report, restoreUnsent, useModel: switchModel,
    // A run on the welcome brief: the bot's chat, or the task's run.
    openRun: run => (run.bot ? openBot(run.jobId) : run.session ? resume(run.session) : navigate('schedule')),
    // The chat with a bot: run the bot unattended, open its page, close the
    // chat. (runBot and showBots are defined below; they are called later.)
    runBot: botId => runBot(botId),
    manageBot: botId => showBots(botId),
    closeChat: chatId => close(chatId),
    toggleActivity: () => dispatch({ type: 'drawer' }),
    toggleBrowser: () => toggleBrowserRef.current(),
    // An artifact card, or the header's Artifacts button: with the panel on
    // one of the chat's documents it closes; otherwise it shows the newest.
    openArtifact: (chatId, id) => artifactsRef.current.openArtifact(chatId, id),
    toggleArtifacts: chatId => {
      const { artifact, shown, openArtifact, closeArtifact } = artifactsRef.current;
      const newest = storeRef.current.chats[chatId]?.artifacts.at(-1);
      if (shown) closeArtifact(chatId);
      else if (artifact ?? newest) openArtifact(chatId, (artifact ?? newest).id);
    },
    showSidebar: () => setCollapsed(false),
    saveDraft: (chatId, value) => drafts.current.set(chatId, value),
    saveScroll: (chatId, value) => scrolls.current.set(chatId, value),
    consumeCompose: () => setComposeRequest(null),
    consumeReveal: nonce => setRevealRequest(current => (current?.nonce === nonce ? null : current)),
    inputRestored: (chatId, nonce) => dispatch({ type: 'input-restored', chatId, nonce }),
    // View or Undo on a "learned" notice in a chat.
    // A bot's notebook update (kind 'notebook', name: the bot's id) opens
    // that bot's page, and Undo puts back the notebook it replaced (refused
    // once the notebook is no longer the one this notice produced). A saved
    // or suggested memory opens the Memory page on it, and Undo forgets it.
    learnedAction: async (chatId, entry, action) => {
      const notebook = entry.learned?.kind === 'notebook';
      const memory = entry.learned?.kind === 'memory';
      if (action === 'view') { if (notebook) showBots(entry.learned.name); else if (memory) showMemory(entry.learned.name); else navigate('skills'); return; }
      if (action !== 'undo' || !entry.learned?.undoable) return;
      try {
        if (notebook) { await api.bots.action(entry.learned.name, 'restore-notebook', entry.learned.version); reloadBots(); }
        else if (memory) await api.undoMemory(entry.learned.name, entry.learned.version);
        else await api.learning.undo(entry.learned.name, entry.learned.version);
        dispatch({ type: 'learned-undone', chatId, entryId: entry.id });
      } catch (error) { report(error, chatId); }
    },
  }), []);
  // The tour runs over the chat page; finishing or skipping it records the
  // installed release as seen, so it is not offered again until an update.
  const startTour = useCallback(next => { openPage('chat'); setTour(next); }, []);
  // Each step says where its target lives (`area`) and which menu it is in (`reveal`).
  const tourStep = useCallback(step => {
    if (step.area === 'sidebar') setCollapsed(false);
    else if (step.area === 'chat') closeSidebarIfNarrow();
    setTourReveal(step.reveal ?? null);
  }, []);
  const closeTour = useCallback(() => { setTour(null); setTourReveal(null); api.tour.markSeen().catch(() => { /* offered again next launch */ }); }, []);
  useStartupTour(splashGone && page === 'chat' && Boolean(summary?.ready) && !chat?.prompt && !store.setupRequired, startTour);

  // The browser button: with an artifact in front of an open browser, it
  // brings the browser forward instead of closing it.
  const toggleBrowserRef = useRef(null);
  toggleBrowserRef.current = () => { if (browser.open && artifactShown) browser.show(); else browser.toggle(); };
  const toggleBrowser = useCallback(() => toggleBrowserRef.current(), []);
  const compose = text => { setComposeRequest({ text, nonce: Date.now() }); openPage('chat'); };
  const toggleSidebar = useCallback(() => setCollapsed(value => !value), []);
  // Bots pinned in the sidebar (null until loaded); a row opens the chat with that bot.
  const sidebarBots = useMemo(() => (botsData ? (Array.isArray(botsData.bots) ? botsData.bots : []) : null), [botsData]);
  const shownBot = summary?.botId ? sidebarBots?.find(bot => bot.id === summary.botId) ?? null : null;
  // The Bots page, on one bot (or the new-bot form).
  const showBots = useCallback(target => { setBotFocus({ target, nonce: Date.now() }); navigate('bots'); }, []);
  // Shows the chat with a bot (its last conversation, or a new one).
  // Resolves the chat's id, or null when it could not be opened.
  const openBot = useCallback(async botId => {
    try {
      const opened = await api.bots.chat(botId);
      dispatch({ type: 'select', chatId: opened.id });
      openPage('chat');
      closeSidebarIfNarrow();
      return opened.id;
    } catch (error) { report(error); return null; }
  }, []);
  // Teaching happens in the bot's own chat: open it with the request drafted.
  const teachBot = useCallback(async bot => { if (await openBot(bot.id)) compose(bot.teachPrompt); }, []);
  const manageBot = useCallback(botId => showBots(botId), []);
  const newBot = useCallback(() => showBots('new'), []);
  const runBot = useCallback(botId => { api.bots.action(botId, 'run').then(reloadBots, report); }, []);
  // A run's notification was clicked: that bot's chat, that task's run.
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type !== 'open-run') return;
    if (event.botId) openBot(event.botId);
    else if (event.sessionId) resume(event.sessionId);
    else navigate('schedule');
  }), []);
  // A focus request applies to one visit of the Bots page.
  useEffect(() => { if (page !== 'bots') setBotFocus(null); }, [page]);
  const showMemory = useCallback(name => { setMemoryFocus({ name, nonce: Date.now() }); navigate('memory'); }, []);
  // The Help page, on a topic (an id from its list) or searching for words.
  const showHelp = useCallback((topic = null, query = '') => { setHelpRequest({ topic, query, nonce: Date.now() }); navigate('help'); }, []);
  useEffect(() => { if (page !== 'help') setHelpRequest(null); }, [page]);
  // /help and /docs in the shown chat open Help instead of filling the conversation.
  useEffect(() => api.chats.onEvent(event => {
    if (event?.type !== 'open-help' || event.chatId !== storeRef.current.selectedChatId) return;
    showHelp(typeof event.topic === 'string' ? event.topic : null, typeof event.query === 'string' ? event.query.slice(0, 100) : '');
  }), []);
  // Keyboard shortcuts (src/desktop/shortcuts.js). The chats in sidebar order
  // are the ones the user sees there: waiting, working, then open.
  const sidebarChatIds = () => {
    const { attention, working, open } = sidebarSections(chatsWithoutBots(storeRef.current.list, sidebarBots));
    return [...attention, ...working, ...open].map(item => item.id);
  };
  const focusComposer = () => { openPage('chat'); requestAnimationFrame(() => document.getElementById('input')?.focus()); };
  useAppShortcuts((id, index) => {
    const goTo = target => { if (target) select(target); };
    const current = pageRef.current === 'chat' ? storeRef.current.selectedChatId : null;
    switch (id) {
      case 'new-chat': newChat(); break;
      case 'next-chat': goTo(chatAfterShortcut(sidebarChatIds(), current, { step: 1 })); break;
      case 'previous-chat': goTo(chatAfterShortcut(sidebarChatIds(), current, { step: -1 })); break;
      case 'chat-number': goTo(chatAfterShortcut(sidebarChatIds(), current, { index })); break;
      case 'focus-composer': focusComposer(); break;
      case 'stop': { const shown = storeRef.current.chats[storeRef.current.selectedChatId]; if (shown?.busy) actions.stop(shown.id); break; }
      case 'toggle-sidebar': toggleSidebar(); break;
      case 'toggle-browser': toggleBrowserRef.current(); break;
      case 'history': navigate('history'); setHistorySearch(Date.now()); break;
      case 'settings': navigate('settings'); break;
      case 'shortcuts': showHelp('shortcuts'); break;
      case 'zoom-in': case 'zoom-out': case 'zoom-reset':
        api.zoom(id.slice(5)).then(view => setToast(`Text size ${view.percent}%`), report); break;
      default: break;
    }
  });
  useEffect(() => { if (page !== 'memory') setMemoryFocus(null); }, [page]);
  const openSessionIds = useMemo(() => new Set(store.list.map(item => item.sessionId).filter(Boolean)), [store.list]);
  const activity = useMemo(() => {
    const own = (chat?.activity ?? []).filter(entry => chat?.reasoning || entry.role !== 'THINKING');
    return [...store.globalActivity, ...own].sort((a, b) => a.at - b.at);
  }, [chat?.activity, chat?.reasoning, store.globalActivity]);

  // The pages, the side panels and the drawer are memoized: their handlers
  // keep one identity, so a streamed frame (a new store) does not re-render them.
  const openSession = useStableCallback(id => resume(id));
  const resumeFromHistory = useStableCallback((id, query) => resume(id, false, query));
  const deleteSession = useStableCallback(deleteSaved);
  const renameSession = useStableCallback(renameSaved);
  const keepSession = useStableCallback(keepSaved);
  const composeMessage = useStableCallback(compose);
  const saveSettingsValues = useStableCallback(saveSettings);
  const editGuidance = useStableCallback(() => { if (selectedId) { openPage('chat'); actions.submit(selectedId, '/agents edit').catch(error => report(error, selectedId)); } });
  const pickArtifact = useStableCallback(id => artifacts.openArtifact(selectedId, id));
  const closeShownArtifact = useStableCallback(() => artifacts.closeArtifact(selectedId));
  const openArtifactLink = useStableCallback(url => { api.browser.open(url).then(browser.show, report); });
  // Closing the drawer with its own button gives the keyboard back to the
  // header button that opens it (on the chat page), not to the page body.
  const closeActivity = useCallback(() => {
    dispatch({ type: 'drawer', open: false });
    document.getElementById('activity-toggle')?.focus();
  }, []);
  const openUsage = useCallback(() => navigate('usage'), []);
  const changeReasoning = useStableCallback(visible => setReasoningVisible(selectedId, visible));

  artifactsRef.current = { ...artifacts, shown: artifactShown };
  // Beside the chat when there is room; otherwise the side pane has the place.
  const browserFits = fitsBesideChat(browser.windowWidth, collapsed);
  // The side pane (the browser or an artifact) has the place of the chat.
  const browserSolo = isBrowserSolo({ open: sideOpen, wide: browser.wide }, browserFits);
  soloRef.current = browserSolo;
  // A request for approval is in the chat, which solo mode hides: the panel says so.
  const hiddenRequest = useMemo(() => (browserSolo ? awaitingUserNotice(store.list, selectedId, sidebarBots) : null), [browserSolo, store.list, selectedId, sidebarBots]);
  return <NavigationContext.Provider value={navigate}><div className={`app-shell${collapsed ? ' sidebar-collapsed' : ''}${sideOpen ? ' browser-open' : ''}${browserSolo ? ' browser-solo' : ''}`}>
    <a className="skip-link" href="#input" onClick={event => { event.preventDefault(); document.getElementById('input')?.focus(); }}>Skip to message box</a>
    <Sidebar list={store.list} selectedChatId={selectedId} page={page} bots={sidebarBots} featurePacks={overview?.featurePacks}
      collapsed={collapsed} onToggle={toggleSidebar} onNewChat={newChat} onSelect={select} browserOpen={browserShown} onToggleBrowser={toggleBrowser}
      revealMore={Boolean(tour) && page === 'chat' && tourReveal === MORE_MENU}
      onRename={rename} onClose={close} onSettle={settle} onClearSettled={clearSettled} onNavigate={navigate}
      onOpenBot={openBot} onRunBot={runBot} onManageBot={manageBot} onNewBot={newBot} />
    {!collapsed && <button type="button" className="sidebar-scrim" onClick={() => setCollapsed(true)} aria-label="Hide sidebar" tabIndex={-1} />}
    <div className="main-pane">
      {/* Solo hides this pane: the side pane shows the toast then (ToastBar). */}
      {toast && !browserSolo && <div className="toast" role="alert"><span>{toast}</span><button type="button" className="icon-button" onClick={dismissToast} aria-label="Dismiss">×</button></div>}
      <UpdateReadyBar view={store.updateStatus} onError={report} />
      {page === 'chat' && (chat
        ? <ChatView key={chat.id} chat={chat} summary={summary} bot={shownBot} providers={providers} overview={overview}
          setupRequired={store.setupRequired} activityOpen={store.drawerOpen} browserOpen={browserShown} artifactOpen={artifactShown} sidebarCollapsed={collapsed} waitingOnYou={waitingOnUser(store.list)}
          savedDraft={drafts.current.get(chat.id)} savedScroll={scrolls.current.get(chat.id)}
          composeRequest={composeRequest} attachRequest={attachRequest?.chatId === chat.id ? attachRequest.nonce : 0}
          revealRequest={revealRequest?.chatId === chat.id ? revealRequest : null} actions={actions} />
        : <main className="chat chat-loading" aria-busy="true"><p className="page-note">Starting Wingman…</p></main>)}
      {page !== 'chat' && collapsed && <ShowSidebarButton className="icon-button show-sidebar" waiting={waitingOnUser(store.list)} onClick={() => setCollapsed(false)}>☰</ShowSidebarButton>}
      {page === 'memory' && <MemoryPage refresh={refresh} focus={memoryFocus} onError={report} onChanged={NOTHING} onOpenSession={openSession} />}
      {page === 'bots' && <BotsPage refresh={refresh} focus={botFocus} onChanged={reloadBots} onError={report} onChat={openBot} onTeach={teachBot} onOpenSession={openSession} />}
      {page === 'schedule' && <SchedulePage refresh={refresh} onError={report} onChanged={reloadBots} onOpenSession={openSession} onOpenBot={openBot} />}
      {page === 'skills' && <SkillsPage refresh={refresh} onError={report} onCompose={composeMessage} />}
      {page === 'scripts' && overview?.featurePacks?.windowsAdmin === true && <ScriptsPage refresh={refresh} onError={report} onCompose={composeMessage} />}
      {page === 'changes' && overview?.featurePacks?.windowsAdmin === true && <ChangesPage refresh={refresh} onError={report} onCompose={composeMessage} />}
      {page === 'usage' && <UsagePage refresh={refresh} />}
      {page === 'history' && <HistoryPage sessions={store.sessions} openSessionIds={openSessionIds} onResume={resumeFromHistory} onDelete={deleteSession}
        onRename={renameSession} onKeep={keepSession} onSearch={searchSaved} focusSearch={historySearch} />}
      {page === 'help' && <HelpPage request={helpRequest} onError={report} />}
      {page === 'settings' && <SettingsPanel initial={settings} tab={settingsTab} onTab={setSettingsTab} onSave={saveSettingsValues} onError={report}
        onEditGuidance={editGuidance}
        providers={providers} onProvidersChanged={setProviders} onUseModel={switchModel} onStartTour={startTour}
        updateStatus={store.updateStatus} onUpdateStatus={receiveUpdateStatus} saving={savingSettings} error={settingsError} />}
    </div>
    {browserShown && <BrowserPanel view={browser.view} bookmarks={browser.bookmarks} solo={browserSolo} canSplit={browserFits} wide={browser.wide} focusAddress={browser.focusAddress}
      shortcut={browser.shortcut} findResult={browser.findResult}
      waiting={hiddenRequest} onShowChat={select} toast={browserSolo ? toast : ''} onDismissToast={dismissToast} onWide={browser.toggleWide} onClose={browser.close} onError={report} />}
    {artifactShown && <ArtifactPanel key={`${chat.id}:${chat.conversation}`} chatId={chat.id} artifact={artifacts.artifact} artifacts={chat.artifacts} solo={browserSolo} canSplit={browserFits} wide={browser.wide}
      onWide={browser.toggleWide} onPick={pickArtifact} onClose={closeShownArtifact}
      onOpenLink={openArtifactLink} waiting={hiddenRequest} onShowChat={select} toast={browserSolo ? toast : ''} onDismissToast={dismissToast} onError={report} />}
    <ActivityDrawer open={store.drawerOpen} chatId={selectedId} onClose={closeActivity} onOpenUsage={openUsage} entries={activity}
      reasoning={Boolean(chat?.reasoning)} onReasoningChange={changeReasoning} refresh={refresh} onError={report} />
    <Splash ready={launched} version={store.updateStatus?.current?.version} onGone={() => setSplashGone(true)} />
    {workspacePrompt && <WorkspacePrompt onCancel={() => setWorkspacePrompt(null)} onResumeHere={() => resume(workspacePrompt.sessionId, true, workspacePrompt.query)} />}
    {tour && page === 'chat' && <Tour tour={tour} onStep={tourStep} onClose={closeTour} />}
  </div></NavigationContext.Provider>;
}
