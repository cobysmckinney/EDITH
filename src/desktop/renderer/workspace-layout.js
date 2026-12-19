// Where things show in the window: the chat in view, the place open over it
// (Settings, History...: one at a time), the right panel with the chat's
// browser or its files beside it or with the whole place (solo), and the
// sidebar, which gives way to the panel when the window is narrow. The
// rules live in panel-view.js and workspace-view.js.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fitsBesideChat, NARROW_WIDTH } from './browser-panel-view.js';
import { artifactToOpen } from './artifact-view.js';
import { backToChat, closeFrontAction, closePanel, filesArtifact, panelLayout, pickedKey, readPanel, samePanel, showPanel,
  sidebarForPanel, storedPanel, toggleWide as widened } from './panel-view.js';
import { readStoredFlag as readFlag, writeStoredFlag as writeFlag, readStoredText, writeStoredText } from './stored-flag.js';
import { useLatest, useStableCallback, useStoredFlag } from './ui.jsx';
import { mainConversation } from './bots-view.js';
import { latestOnly } from './latest-only.js';
import { placeToShow } from './workspace-view.js';
import { placeOffered } from './nav-view.js';

const api = window.orion;
const SIDEBAR_KEY = 'orion.sidebarCollapsed';
// '1' while the sidebar is hidden to make room for the panel, not by the
// user: kept across launches, so closing the panel after a relaunch brings
// the sidebar back (#962).
const SIDEBAR_FOR_PANEL_KEY = 'orion.sidebarHiddenForPanel';
// Browser or Files, beside the chat or in the whole window.
const PANEL_KEY = 'orion.panel';
// The tabs releases before 27.1 kept as edith.tabs (never written now; read
// through readStoredText's fallback): the panel starts from the browser's
// place in them until it has a saved state of its own.
const LEGACY_TABS_KEY = 'orion.tabs';
// '0' once the user closes the browser: Orion opening a page then no longer opens it.
const BROWSER_FOLLOW_KEY = 'orion.browserFollow';

// When a panel or a page gives way, a waiting question has priority over
// the composer. Focus its card, never an answer, and respect any newer focus.
function focusChatAfterRender() {
  const from = document.activeElement;
  requestAnimationFrame(() => {
    if (document.activeElement !== from && document.activeElement !== document.body) return;
    (document.getElementById('prompt') ?? document.getElementById('input'))?.focus();
  });
}

// The right panel, remembered across launches. update() applies a change
// at once and returns the new state, so changes made one after another
// build on each other.
function usePanel() {
  const [panel, setPanelState] = useState(() => readPanel(readStoredText(PANEL_KEY), readStoredText(LEGACY_TABS_KEY)));
  const ref = useRef(panel);
  const update = useCallback(change => {
    const next = change(ref.current);
    if (samePanel(next, ref.current)) return ref.current;
    ref.current = next;
    setPanelState(next);
    return next;
  }, []);
  useEffect(() => { writeStoredText(PANEL_KEY, storedPanel(panel)); }, [panel]);
  return { panel, panelRef: ref, updatePanel: update };
}

// store: the chat store (storeRef: the same, current in handlers).
// windowWidth: the window's width as last drawn. featurePacks: the
// overview's, for the pages this platform has. list and bots: the
// sidebar's (the chats with their browser waits, and the bots), for its order
// of chats. shownRef: set to { page, solo } on each render (useProblems).
export function useWorkspaceLayout({ store, storeRef, dispatch, report, windowWidth, featurePacks, list, bots, shownRef }) {
  const { panel, panelRef, updatePanel } = usePanel();
  // Resizing or zooming into a narrow chat must not put the sidebar over
  // it. Opening that overlay never changes the saved wide-window choice.
  const narrow = windowWidth <= NARROW_WIDTH;
  const [desktopCollapsed, setDesktopCollapsed] = useStoredFlag(SIDEBAR_KEY, false);
  const [overlayClosed, setOverlayClosed] = useState(true);
  // When the search field is hidden, borrow the narrow layout's overlay.
  // Leave the saved sidebar width, open panels and message draft alone.
  const [finding, setFinding] = useState(false);
  const beforeFind = useRef(null);
  const finishFind = () => { beforeFind.current = null; setFinding(false); };
  useLayoutEffect(() => {
    if (finding) return;
    beforeFind.current?.focus({ preventScroll: true });
    beforeFind.current = null;
  }, [finding]);
  const findBot = useCallback(() => {
    const input = document.getElementById('sidebar-search');
    if (input?.offsetWidth) { input.focus(); input.select(); }
    else { beforeFind.current = document.activeElement; setFinding(true); }
  }, []);
  const collapsed = narrow ? overlayClosed : desktopCollapsed;
  const [compact, setCompact] = useStoredFlag('orion.compactBots', false);
  const sidebar = useLatest({ collapsed, compact });
  useEffect(() => { if (!narrow) setOverlayClosed(true); }, [narrow]);
  // The place open over the chat (a page id: 'settings', 'history'...), or null.
  const [place, showPlace] = useState(null);
  // An IPC reply from an earlier choice must not reopen a bot over a
  // different bot, History or an editor, even on the same page.
  const [visits] = useState(latestOnly);
  const setPlace = next => { visits.start(); finishFind(); showPlace(next); };
  const placeRef = useLatest(place);
  const featurePacksRef = useLatest(featurePacks);
  const lastMain = useRef(null);
  const main = mainConversation(list, bots, store.selectedChatId, lastMain.current);
  useLayoutEffect(() => { lastMain.current = main; }, [main]);
  // What the main area shows: a place, or the chat in view.
  const page = place ?? 'chat';
  // The document the Files panel shows, per chat and conversation (pickedKey).
  const [picked, setPicked] = useState(() => new Map());
  const pick = (chat, id) => setPicked(map => (map.get(pickedKey(chat)) === id ? map : new Map(map).set(pickedKey(chat), id)));

  // Brings a chat into view, in the place of a place shown. tell: false
  // when the main process already made it the active chat. The panel stays
  // as it is: it shows the chat in view's browser or files (#809).
  const showChat = useCallback((chatId, tell = true) => {
    setPlace(null);
    if (!chatId) return;
    if (chatId !== storeRef.current.selectedChatId) dispatch({ type: 'select', chatId });
    if (tell) api.chats.activate(chatId).catch(error => report(error, chatId));
  }, []);
  // Shows a place in the main area, in the place of the one shown, or the
  // chat ('chat'). A place this platform lacks is not opened.
  const openPage = useCallback((target, chatId = storeRef.current.selectedChatId) => {
    if (target === 'chat') return showChat(chatId, chatId !== storeRef.current.selectedChatId);
    const next = placeToShow(target, featurePacksRef.current);
    if (next) setPlace(next);
  }, []);
  const back = useCallback(() => {
    openPage('chat');
    focusChatAfterRender();
  }, []);

  // The sidebar hidden to make room for the panel (sidebarForPanel); the
  // user showing or hiding it themselves ends that.
  const [hiddenForPanel, setHiddenForPanel] = useStoredFlag(SIDEBAR_FOR_PANEL_KEY, false);
  const setSidebar = useStableCallback(value => {
    if (finding) { setFinding(false); return; }
    // A click can follow a resize before the window's resize event fires.
    if (window.innerWidth <= NARROW_WIDTH) return setOverlayClosed(value);
    setHiddenForPanel(false);
    setDesktopCollapsed(value);
  });
  const toggleSidebar = useCallback(() => setSidebar(value => !value), []);
  const showSidebar = useCallback(() => setSidebar(false), []);
  const hideSidebar = useCallback(() => setSidebar(true), []);
  const closeSidebarIfNarrow = useCallback(() => { finishFind(); setOverlayClosed(true); }, []);
  // A chat picked in the sidebar or a list.
  const select = useCallback(chatId => {
    showChat(chatId);
    closeSidebarIfNarrow();
  }, []);

  const layout = panelLayout(panel, { windowWidth, collapsed, compact, place });
  const { solo } = layout;
  shownRef.current = { page, solo };
  // Whether the panel is on screen now (handlers run between renders).
  const layoutNow = (place = placeRef.current) => panelLayout(panelRef.current, { windowWidth: window.innerWidth, ...sidebar.current, place });
  const shownNow = () => layoutNow().shown;

  // Opens the panel on a kind. A panel opened while a place covers it
  // (it has the whole place) shows in the place's stead.
  const openPanel = kind => {
    updatePanel(state => showPanel(state, kind));
    if (placeRef.current && layoutNow(null).solo) setPlace(null);
  };
  const showBrowser = useCallback(() => {
    const current = panelRef.current;
    if (!(current.open && current.kind === 'browser' && shownNow())) openPanel('browser');
  }, []);
  // Orion opened a page in the chat in view (the main process never asks
  // for another chat's): the browser shows unless the user closed it; a
  // page that needs the user always shows.
  const followBrowser = useCallback(requested => {
    if (requested || readFlag(BROWSER_FOLLOW_KEY, true)) showBrowser();
  }, []);
  const closeShownPanel = useCallback(() => {
    if (panelRef.current.open && panelRef.current.kind === 'browser') writeFlag(BROWSER_FOLLOW_KEY, false);
    updatePanel(closePanel);
    // Closing a focused panel removes its controls. Leave focus alone if
    // the user has already moved to another control or a dialog.
    requestAnimationFrame(() => {
      if (!panelRef.current.open && document.activeElement === document.body && !document.querySelector('[role="dialog"], [role="alertdialog"]')) {
        document.getElementById('input')?.focus();
      }
    });
  }, []);
  // A header button or the panel's switch: Browser or Files. toggle: the
  // header's button closes the panel when it is on that kind already.
  const choosePanel = useCallback((kind, { toggle = false } = {}) => {
    const current = panelRef.current;
    if (toggle && current.open && current.kind === kind && shownNow()) { closeShownPanel(); return; }
    if (kind === 'browser') writeFlag(BROWSER_FOLLOW_KEY, true);
    openPanel(kind);
  }, []);
  const toggleBrowser = useCallback(() => choosePanel('browser', { toggle: true }), []);
  // A document of the chat in view, in the Files panel.
  const showArtifact = useCallback((chatId, id) => {
    const chat = storeRef.current.chats[chatId];
    if (!chat) return;
    pick(chat, id);
    openPanel('files');
  }, []);
  // The header's Files button.
  const toggleArtifacts = useCallback(() => choosePanel('files', { toggle: true }), []);

  // Ctrl+W: on a place, back to the chat; otherwise the panel closes if it is on screen.
  const closeFront = useCallback(() => {
    const action = closeFrontAction({ place: placeRef.current, panelShown: shownNow() });
    if (action === 'back') back();
    else if (action === 'close-panel') closeShownPanel();
  }, []);

  // Recheck at each width threshold, not on every pixel: if the user
  // opens the sidebar again, it stays until they ask for the chat.
  const { wantsBeside } = layout;
  const canSplit = fitsBesideChat(windowWidth, true);
  const fitsWithSidebar = fitsBesideChat(windowWidth, false, compact);
  const fitSidebar = useStableCallback(() => {
    const change = sidebarForPanel({ wantsBeside, collapsed, compact, hiddenForPanel, windowWidth: window.innerWidth });
    if (!change) return;
    setHiddenForPanel(change === 'hide');
    setDesktopCollapsed(change === 'hide');
  });
  useLayoutEffect(fitSidebar, [fitSidebar, wantsBeside, canSplit, fitsWithSidebar]);

  const selectedId = store.selectedChatId;
  const chat = selectedId ? store.chats[selectedId] : null;
  // A notification was clicked: its chat is selected; it comes into view.
  useEffect(() => { if (store.showChatRequest) openPage('chat'); }, [store.showChatRequest]);
  // A place this platform turns out not to have (the overview came later) closes.
  useEffect(() => { if (place && !placeOffered(place, featurePacks)) setPlace(null); }, [place, featurePacks]);
  // Orion made or showed a document in the chat on screen.
  const artifactSeen = useRef(null);
  const artifactRequest = page === 'chat' ? chat?.artifactRequest ?? null : null;
  useEffect(() => {
    const { last, id } = artifactToOpen(artifactSeen.current, page === 'chat' ? chat?.id ?? null : null, artifactRequest);
    artifactSeen.current = last;
    if (id) showArtifact(chat.id, id);
  }, [page === 'chat' ? chat?.id : null, artifactRequest?.nonce]);

  // What the panel shows: the chat in view's browser, or its files (the
  // document last picked in this conversation, else the newest; none: the
  // panel says so).
  const panelShown = layout.shown;
  const browserShown = panelShown && panel.kind === 'browser';
  const filesShown = panelShown && panel.kind === 'files';
  const artifact = filesShown ? filesArtifact(chat, picked.get(pickedKey(chat)) ?? null) : null;

  // The panels are memoized: these keep one identity.
  // Another of the chat's documents, in the place of the one shown.
  const pickArtifact = useStableCallback(id => { if (chat) pick(chat, id); });
  const closeBrowser = useStableCallback(closeShownPanel);
  const toggleWide = useStableCallback(() => updatePanel(widened));
  // The panel's switch.
  const switchPanel = useStableCallback(kind => choosePanel(kind));
  // "Chat" in a panel with the whole place, "Show the chat" for a chat that
  // waits, and "Ask Orion": the chat comes back into view.
  const showChatInView = useStableCallback(chatId => {
    if (chatId) showChat(chatId);
    if (!layout.solo) return;
    updatePanel(state => backToChat(state, fitsBesideChat(window.innerWidth, true)));
    if (wantsBeside) fitSidebar();
    focusChatAfterRender();
  });
  // A link a document asked to open goes to Orion's browser.
  const openLink = useStableCallback(url => { api.browser.open(url, storeRef.current.selectedChatId).then(showBrowser, report); });

  return {
    page, place, collapsed: collapsed && !finding, compact, setCompact, solo, panel, panelShown, browserShown, filesShown, artifact, canSplit,
    sidebarOverlay: finding || (narrow && !collapsed), findBot, finding,
    beginVisit: visits.start, showChat, select, openPage, back, closeFront, main, currentMain: () => lastMain.current?.id,
    followBrowser, toggleBrowser, closeBrowser, showArtifact, toggleArtifacts, pickArtifact, toggleWide, switchPanel, showChatInView, openLink,
    toggleSidebar, showSidebar, hideSidebar, closeSidebarIfNarrow,
  };
}
