// Where things show in the window: the tabs (tabs-view.js) and which one is
// in front, the place open over the chat (Settings, History...: never a tab,
// and one at a time), the browser or a document beside it or with the whole
// place (solo), and the sidebar, which gives way to them when the window is
// narrow. The rules are plain functions in workspace-view.js.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fitsBesideChat } from './browser-panel-view.js';
import { shownArtifact, artifactToOpen } from './artifact-view.js';
import { BROWSER_TAB, activateTab, artifactTab, canSitBeside, chatTab, closeTab, hideBeside, pageOf, parseTab, pruneTabs, showBeside,
  storedTabs, tabAfterShortcut, tabKind } from './tabs-view.js';
import { readStoredFlag as readFlag, writeStoredFlag as writeFlag, readStoredText, writeStoredText } from './stored-flag.js';
import { useStableCallback } from './ui.jsx';
import { artifactsToggle, placeToShow, readTabs, replaceSide, sameTabs, sideLayout, sidebarForPanel, tabsToKeep, tabsWithSelected, toggleSideWide,
  visibleTabs } from './workspace-view.js';
import { placeOffered } from './nav-view.js';

const api = window.edith;
const SIDEBAR_KEY = 'edith.sidebarCollapsed';
const NARROW = '(max-width: 760px)';
// The open tabs, the one in front and the one beside it (tabs-view.js).
const TABS_KEY = 'edith.tabs';
// '0' once the user closes the browser: Wingman opening a page then no longer opens it.
const BROWSER_FOLLOW_KEY = 'edith.browserFollow';

function readCollapsed() {
  return readFlag(SIDEBAR_KEY, null) ?? window.matchMedia?.(NARROW).matches ?? false;
}

// The window's tabs, remembered across launches. update() applies a change
// at once and returns the new state, so changes made one after another
// build on each other.
function useTabs() {
  const [tabs, setTabsState] = useState(() => readTabs(readStoredText(TABS_KEY)));
  const ref = useRef(tabs);
  const update = useCallback(change => {
    const next = change(ref.current);
    if (sameTabs(next, ref.current)) return ref.current;
    ref.current = next;
    setTabsState(next);
    return next;
  }, []);
  useEffect(() => { writeStoredText(TABS_KEY, JSON.stringify(storedTabs(tabs))); }, [tabs]);
  return { tabs, tabsRef: ref, updateTabs: update };
}

// store: the chat store (storeRef: the same, current in handlers).
// windowWidth: the window's width as last drawn. launched: the first list of
// chats has arrived (tabs of chats that are gone close then). featurePacks:
// the overview's, for the pages this platform has. shownRef: set to
// { page, solo } on each render (useProblems).
export function useWorkspaceLayout({ store, storeRef, dispatch, report, windowWidth, launched, featurePacks, shownRef }) {
  const { tabs, tabsRef, updateTabs } = useTabs();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // The place open over the chat (a page id: 'settings', 'history'...), or null.
  const [place, setPlace] = useState(null);
  const placeRef = useRef(place);
  placeRef.current = place;
  const featurePacksRef = useRef(featurePacks);
  featurePacksRef.current = featurePacks;
  // What the main area shows: a place, or what the tab in front shows
  // ('chat', 'browser' or 'artifact'; 'none' with no tab open).
  const page = place ?? pageOf(tabs.active) ?? 'none';
  // The last document shown of each chat, for the header's Artifacts button.
  const lastArtifact = useRef(new Map());
  // The selection the main process makes next (after closing or settling
  // the chat in front) comes to the front even from another tab.
  const followSelection = useRef(false);

  // Tells the store and the main process which chat is shown, when a tab
  // change brought another chat to the front.
  const selectShown = (next, tell = true) => {
    const tab = parseTab(next.active);
    if (tab?.kind !== 'chat' || tab.chatId === storeRef.current.selectedChatId) return;
    dispatch({ type: 'select', chatId: tab.chatId });
    if (tell) api.chats.activate(tab.chatId).catch(report);
  };
  const changeTabs = (change, tell = true) => { const next = updateTabs(change); selectShown(next, tell); return next; };
  // Brings a chat's tab to the front (opening it), in the place of a place
  // shown. tell: false when the main process already made it the active chat.
  const showChat = useCallback((chatId, tell = true) => {
    if (!chatId) return;
    setPlace(null);
    updateTabs(state => activateTab(state, chatTab(chatId)));
    if (chatId !== storeRef.current.selectedChatId) dispatch({ type: 'select', chatId });
    if (tell) api.chats.activate(chatId).catch(report);
  }, []);
  // Shows a place in the main area, in the place of the one shown (no tab),
  // or the chat ('chat'). A place this platform lacks is not opened.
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
  // Where the browser or a document opens: beside the chat (or the place
  // over it) when the window has room for both (the sidebar gives way if it
  // must), otherwise in front, in the place of a place shown.
  const openSideTab = key => {
    const next = changeTabs(state => (fitsBesideChat(window.innerWidth, true) ? showBeside(state, key) : activateTab(state, key)));
    if (canSitBeside(next.active)) setPlace(null);
    return next;
  };
  const visible = () => visibleTabs(tabsRef.current, window.innerWidth, collapsedRef.current, placeRef.current);
  const showBrowser = useCallback(() => { if (!visible().includes(BROWSER_TAB)) openSideTab(BROWSER_TAB); }, []);
  // Wingman opened a page: the browser shows unless the user closed it; a
  // page that needs the user always shows.
  const followBrowser = useCallback(requested => { if (requested || readFlag(BROWSER_FOLLOW_KEY, true)) showBrowser(); }, []);
  // Closes a tab; the browser's tabs stay open, and a chat keeps going in the sidebar.
  const closeTabKey = useCallback(key => {
    if (key === BROWSER_TAB) writeFlag(BROWSER_FOLLOW_KEY, false);
    changeTabs(state => closeTab(state, key));
  }, []);
  // The browser button: shown, it closes; otherwise it opens.
  const toggleBrowser = useCallback(() => {
    if (visible().includes(BROWSER_TAB)) { closeTabKey(BROWSER_TAB); return; }
    writeFlag(BROWSER_FOLLOW_KEY, true);
    openSideTab(BROWSER_TAB);
  }, []);
  // A document of a chat, in its own tab.
  const showArtifact = useCallback((chatId, id) => {
    const chat = storeRef.current.chats[chatId];
    if (!chat) return;
    lastArtifact.current.set(chatId, id);
    const key = artifactTab(chatId, chat.conversation, id);
    if (!visible().includes(key)) openSideTab(key);
  }, []);
  const toggleArtifacts = useCallback(chatId => {
    const artifacts = storeRef.current.chats[chatId]?.artifacts ?? [];
    const toggle = artifactsToggle(visible(), chatId, artifacts, lastArtifact.current.get(chatId));
    if (toggle?.close) closeTabKey(toggle.close);
    else if (toggle?.show) showArtifact(chatId, toggle.show);
  }, []);
  // A chat that was settled loses its tab; settling the chat in front moves
  // to the most recent open chat (the main process picks it and the tabs follow).
  const closeChatTab = useCallback(chatId => {
    if (chatId === storeRef.current.selectedChatId) followSelection.current = true;
    updateTabs(state => closeTab(state, chatTab(chatId)));
  }, []);

  const toggleSidebar = useCallback(() => setCollapsed(value => !value), []);
  const showSidebar = useCallback(() => setCollapsed(false), []);
  const hideSidebar = useCallback(() => setCollapsed(true), []);
  const closeSidebarIfNarrow = useCallback(() => { if (window.matchMedia?.(NARROW).matches) setCollapsed(true); }, []);
  // A chat picked in the sidebar or a list.
  const select = useCallback(chatId => {
    showChat(chatId);
    closeSidebarIfNarrow();
  }, []);

  const { wantsBeside, sideInFront, besideShown, besideCovers, sideKey, solo } = sideLayout(tabs, windowWidth, collapsed, place);
  shownRef.current = { page, solo };
  const coversRef = useRef(false);
  coversRef.current = besideCovers;
  // A tab of the strip was clicked: a chat as if picked in the sidebar, the
  // browser or a document as it is. Either takes the place of a place shown.
  const activate = useCallback(key => {
    // The chat in front is covered (a narrow window): it comes back into view.
    if (key === tabsRef.current.active && coversRef.current) updateTabs(hideBeside);
    setPlace(null);
    const tab = parseTab(key);
    if (tab?.kind === 'chat') select(tab.chatId);
    else changeTabs(state => activateTab(state, key));
  }, []);
  // The tab a shortcut moves to (Ctrl+Tab, Ctrl+1..9), or null.
  const tabForShortcut = useCallback(move => tabAfterShortcut(tabsRef.current, move), []);
  // Ctrl+W: on a place, back to the chat; otherwise the tab in front closes.
  const closeFront = useCallback(() => {
    if (placeRef.current) back();
    else if (tabsRef.current.active) closeTabKey(tabsRef.current.active);
  }, []);

  // The sidebar makes room for the browser or a document beside, and comes
  // back when neither is on screen any more.
  const sidebarHiddenForPanel = useRef(false);
  useEffect(() => {
    const change = sidebarForPanel({ wantsBeside, sideInFront, collapsed, hiddenForPanel: sidebarHiddenForPanel.current, windowWidth: window.innerWidth });
    if (change === 'hide') { sidebarHiddenForPanel.current = true; setCollapsed(true); }
    else if (change === 'show') { sidebarHiddenForPanel.current = false; setCollapsed(false); }
  }, [wantsBeside, sideInFront]);

  const selectedId = store.selectedChatId;
  const chat = selectedId ? store.chats[selectedId] : null;
  // A notification was clicked: its chat is selected; bring its tab to the front.
  useEffect(() => { if (store.showChatRequest) openPage('chat'); }, [store.showChatRequest]);
  // The chat the main process makes active has a tab (tabsWithSelected).
  useEffect(() => {
    if (!selectedId) return;
    const follow = followSelection.current;
    followSelection.current = false;
    updateTabs(state => tabsWithSelected(state, selectedId, follow));
  }, [selectedId]);
  // Tabs of chats that were closed and of documents no longer in their chat
  // close (tabsToKeep).
  const listedChats = useRef(null);
  useEffect(() => {
    if (!launched) return;
    const open = new Set(store.list.map(item => item.id));
    const seen = listedChats.current;
    listedChats.current = new Set([...(seen ?? []), ...open]);
    const before = tabsRef.current;
    const next = updateTabs(state => pruneTabs(state, tabsToKeep({ open, seen, chats: store.chats })));
    // The chat in front closed: the main process picks the next one.
    if (tabKind(before.active) === 'chat' && before.active !== next.active) followSelection.current = true;
  }, [store.list, store.chats, launched]);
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

  // The browser or a document on screen.
  const browserShown = sideKey === BROWSER_TAB;
  const artifactTabShown = tabKind(sideKey) === 'artifact' ? parseTab(sideKey) : null;
  const artifactChat = artifactTabShown ? store.chats[artifactTabShown.chatId] ?? null : null;
  const artifact = shownArtifact(artifactTabShown, artifactChat);
  // The split button shows when the window has room for two panes and, in
  // front, there is a chat or page to go back beside.
  const canSplit = fitsBesideChat(windowWidth, true) && (!solo || Boolean(tabs.lastMain));

  // The side panels are memoized: these keep one identity.
  // Another of the chat's documents, in the place of the one shown.
  const pickArtifact = useStableCallback(id => {
    if (!sideKey || !artifactChat) return;
    lastArtifact.current.set(artifactChat.id, id);
    changeTabs(state => replaceSide(state, sideKey, artifactTab(artifactChat.id, artifactChat.conversation, id)));
  });
  const closeShownArtifact = useStableCallback(() => { if (sideKey) closeTabKey(sideKey); });
  const closeBrowser = useStableCallback(() => closeTabKey(BROWSER_TAB));
  const toggleWide = useStableCallback(() => { if (sideKey) changeTabs(state => toggleSideWide(state, sideKey)); });
  // A link a document asked to open goes to Wingman's browser.
  const openLink = useStableCallback(url => { api.browser.open(url).then(showBrowser, report); });

  return {
    tabs, page, place, collapsed, sideKey, solo, besideShown, browserShown, artifactChat, artifact, canSplit,
    showChat, select, openPage, back, activate, tabForShortcut, closeTabKey, closeFront, closeChatTab,
    followBrowser, toggleBrowser, closeBrowser, showArtifact, toggleArtifacts, pickArtifact, closeShownArtifact, toggleWide, openLink,
    toggleSidebar, showSidebar, hideSidebar, closeSidebarIfNarrow,
  };
}
