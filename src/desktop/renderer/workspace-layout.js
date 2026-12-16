// Where things show in the window: the chat in view, the place open over it
// (Settings, History...: one at a time), the right panel with the chat's
// browser or its files beside it or with the whole place (solo), and the
// sidebar, which gives way to the panel when the window is narrow. There is
// no tab strip (#754): the sidebar is the only list of chats. The rules are
// plain functions in panel-view.js and workspace-view.js.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fitsBesideChat } from './browser-panel-view.js';
import { artifactToOpen } from './artifact-view.js';
import { backToChat, chatForShortcut, closeFrontAction, closePanel, filesArtifact, panelLayout, pickedKey, readPanel, samePanel, showPanel,
  sidebarChatOrder, sidebarForPanel, storedPanel, toggleWide as widened } from './panel-view.js';
import { readStoredFlag as readFlag, writeStoredFlag as writeFlag, readStoredText, writeStoredText } from './stored-flag.js';
import { useStableCallback } from './ui.jsx';
import { placeToShow } from './workspace-view.js';
import { placeOffered } from './nav-view.js';

const api = window.wingman;
const SIDEBAR_KEY = 'wingman.sidebarCollapsed';
// '1' while the sidebar is hidden to make room for the panel, not by the
// user: kept across launches, so closing the panel after a relaunch brings
// the sidebar back (#962).
const SIDEBAR_FOR_PANEL_KEY = 'wingman.sidebarHiddenForPanel';
const NARROW = '(max-width: 760px)';
// Browser, Files or Remote Desktop, beside the chat or in the whole window.
const PANEL_KEY = 'wingman.panel';
// The tabs releases before 27.1 kept as edith.tabs (never written now; read
// through readStoredText's fallback): the panel starts from the browser's
// place in them until it has a saved state of its own.
const LEGACY_TABS_KEY = 'wingman.tabs';
// '0' once the user closes the browser: Wingman opening a page then no longer opens it.
const BROWSER_FOLLOW_KEY = 'wingman.browserFollow';

function readCollapsed() {
  return readFlag(SIDEBAR_KEY, null) ?? window.matchMedia?.(NARROW).matches ?? false;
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
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // The place open over the chat (a page id: 'settings', 'history'...), or null.
  const [place, setPlace] = useState(null);
  const placeRef = useRef(place);
  placeRef.current = place;
  const featurePacksRef = useRef(featurePacks);
  featurePacksRef.current = featurePacks;
  const sidebarRef = useRef({ list, bots });
  sidebarRef.current = { list, bots };
  // What the main area shows: a place, or the chat in view.
  const page = place ?? 'chat';
  // The document the Files panel shows, per chat and conversation (pickedKey).
  const [picked, setPicked] = useState(() => new Map());
  const pick = (chat, id) => setPicked(map => (map.get(pickedKey(chat)) === id ? map : new Map(map).set(pickedKey(chat), id)));

  // Brings a chat into view, in the place of a place shown. tell: false
  // when the main process already made it the active chat. The panel stays
  // as it is: it shows the chat in view's browser or files (#809).
  const showChat = useCallback((chatId, tell = true) => {
    if (!chatId) return;
    setPlace(null);
    if (chatId !== storeRef.current.selectedChatId) dispatch({ type: 'select', chatId });
    if (tell) api.chats.activate(chatId).catch(report);
  }, []);
  // Shows a place in the main area, in the place of the one shown, or the
  // chat ('chat'). A place this platform lacks is not opened.
  const openPage = useCallback((target, chatId = storeRef.current.selectedChatId) => {
    if (target === 'chat') { setPlace(null); showChat(chatId, chatId !== storeRef.current.selectedChatId); return; }
    const next = placeToShow(target, featurePacksRef.current);
    if (next) setPlace(next);
  }, []);
  // "Back to chat", Escape or Ctrl+W on a place: the chat in view comes back.
  const back = useCallback(() => {
    openPage('chat');
    requestAnimationFrame(() => document.getElementById('input')?.focus());
  }, []);

  // The sidebar hidden to make room for the panel (sidebarForPanel); the
  // user showing or hiding it themselves ends that.
  const sidebarHiddenForPanel = useRef(null);
  if (sidebarHiddenForPanel.current === null) sidebarHiddenForPanel.current = readFlag(SIDEBAR_FOR_PANEL_KEY, false);
  const hiddenForPanel = value => {
    if (sidebarHiddenForPanel.current === value) return;
    sidebarHiddenForPanel.current = value;
    writeFlag(SIDEBAR_FOR_PANEL_KEY, value);
  };
  const toggleSidebar = useCallback(() => { hiddenForPanel(false); setCollapsed(value => !value); }, []);
  const showSidebar = useCallback(() => { hiddenForPanel(false); setCollapsed(false); }, []);
  const hideSidebar = useCallback(() => { hiddenForPanel(false); setCollapsed(true); }, []);
  const closeSidebarIfNarrow = useCallback(() => { if (window.matchMedia?.(NARROW).matches) setCollapsed(true); }, []);
  // A chat picked in the sidebar or a list.
  const select = useCallback(chatId => {
    showChat(chatId);
    closeSidebarIfNarrow();
  }, []);

  const layout = panelLayout(panel, { windowWidth, collapsed, place });
  const { solo } = layout;
  shownRef.current = { page, solo };
  // Whether the panel is on screen now (handlers run between renders).
  const layoutNow = (place = placeRef.current) => panelLayout(panelRef.current, { windowWidth: window.innerWidth, collapsed: collapsedRef.current, place });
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
  // Wingman opened a page in the chat in view (the main process never asks
  // for another chat's): the browser shows unless the user closed it; a
  // page that needs the user always shows.
  const followBrowser = useCallback(requested => {
    const { open, kind } = panelRef.current;
    if (requested || (!(open && kind === 'rdp') && readFlag(BROWSER_FOLLOW_KEY, true))) showBrowser();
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
  const toggleRdp = useCallback(() => choosePanel('rdp', { toggle: true }), []);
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

  // The chat Ctrl+Tab, Ctrl+Shift+Tab or Ctrl+1..9 goes to, in the sidebar's order, or null.
  const chatForKeys = useCallback(move => {
    const { list: listed, bots: shownBots } = sidebarRef.current;
    return chatForShortcut(sidebarChatOrder(listed, shownBots), storeRef.current.selectedChatId, move);
  }, []);
  // Ctrl+W: on a place, back to the chat; otherwise the panel closes if it is on screen.
  const closeFront = useCallback(() => {
    const action = closeFrontAction({ place: placeRef.current, panelShown: shownNow() });
    if (action === 'back') back();
    else if (action === 'close-panel') closeShownPanel();
  }, []);

  // The sidebar makes room for the panel beside the chat, and comes back
  // when the panel is closed or has the whole place, also after a relaunch.
  const { wantsBeside } = layout;
  useEffect(() => {
    const change = sidebarForPanel({ wantsBeside, collapsed, hiddenForPanel: sidebarHiddenForPanel.current, windowWidth: window.innerWidth });
    if (change === 'hide') { hiddenForPanel(true); setCollapsed(true); }
    else if (change === 'show') { hiddenForPanel(false); setCollapsed(false); }
  }, [wantsBeside]);

  const selectedId = store.selectedChatId;
  const chat = selectedId ? store.chats[selectedId] : null;
  // A notification was clicked: its chat is selected; it comes into view.
  useEffect(() => { if (store.showChatRequest) openPage('chat'); }, [store.showChatRequest]);
  // A place this platform turns out not to have (the overview came later) closes.
  useEffect(() => { if (place && !placeOffered(place, featurePacks)) setPlace(null); }, [place, featurePacks]);
  // Wingman made or showed a document in the chat on screen.
  const artifactSeen = useRef(null);
  const artifactRequest = page === 'chat' ? chat?.artifactRequest ?? null : null;
  useEffect(() => {
    const { last, id } = artifactToOpen(artifactSeen.current, page === 'chat' ? chat?.id ?? null : null, artifactRequest);
    artifactSeen.current = last;
    if (id) showArtifact(chat.id, id);
  }, [page === 'chat' ? chat?.id : null, artifactRequest?.nonce]);
  useEffect(() => { writeFlag(SIDEBAR_KEY, collapsed); }, [collapsed]);

  // What the panel shows: the chat in view's browser, or its files (the
  // document last picked in this conversation, else the newest; none: the
  // panel says so).
  const panelShown = layout.shown;
  const browserShown = panelShown && panel.kind === 'browser';
  const filesShown = panelShown && panel.kind === 'files';
  const artifact = filesShown ? filesArtifact(chat, picked.get(pickedKey(chat)) ?? null) : null;
  // The expand button shows when the window has room for two panes.
  const canSplit = fitsBesideChat(windowWidth, true);

  // The panels are memoized: these keep one identity.
  // Another of the chat's documents, in the place of the one shown.
  const pickArtifact = useStableCallback(id => { if (chat) pick(chat, id); });
  const closeBrowser = useStableCallback(closeShownPanel);
  const toggleWide = useStableCallback(() => updatePanel(widened));
  // The panel's switch.
  const switchPanel = useStableCallback(kind => choosePanel(kind));
  // "Chat" in a panel with the whole place, "Show the chat" for a chat that
  // waits, and "Ask Wingman": the chat comes back into view.
  const showChatInView = useStableCallback(chatId => {
    if (chatId) showChat(chatId);
    if (layout.solo) updatePanel(state => backToChat(state, fitsBesideChat(window.innerWidth, true)));
  });
  // A link a document asked to open goes to Wingman's browser.
  const openLink = useStableCallback(url => { api.browser.open(url).then(showBrowser, report); });

  return {
    page, place, collapsed, solo, panel, panelShown, browserShown, filesShown, artifact, canSplit,
    showChat, select, openPage, back, chatForKeys, closeFront,
    followBrowser, toggleRdp, toggleBrowser, closeBrowser, showArtifact, toggleArtifacts, pickArtifact, toggleWide, switchPanel, showChatInView, openLink,
    toggleSidebar, showSidebar, hideSidebar, closeSidebarIfNarrow,
  };
}
