// What the window shows where, worked out from its tabs (tabs-view.js), the
// place open over the chat (Settings, History...), the window's width and the
// sidebar: plain functions, so they can be tested without React.
// useWorkspaceLayout (workspace-layout.js) holds the state.
import { fitsBesideChat } from './browser-panel-view.js';
import { EMPTY_TABS, activateTab, addTab, chatTab, closeTab, parseTab, restoredTabs, showBeside, tabKind } from './tabs-view.js';
import { isPlace, placeOffered } from './nav-view.js';

const isMain = key => tabKind(key) === 'chat';
const isSide = key => ['browser', 'artifact'].includes(tabKind(key));

// The tabs saved in this window's storage (JSON text), or none.
export function readTabs(text) {
  try { return restoredTabs(JSON.parse(text || 'null')); } catch { return EMPTY_TABS; }
}

export const sameTabs = (a, b) => a.active === b.active && a.beside === b.beside && a.lastMain === b.lastMain && a.lastBeside === b.lastBeside
  && a.keys.length === b.keys.length && a.keys.every((key, at) => key === b.keys[at]);

// The browser or a document beside the chat in front, or beside the place
// open over it: when the window has room for both, if need be without the
// sidebar. Too narrow for both: the one beside has the whole place (covers)
// until the window is wide enough again. A place covers a browser or
// document that was in front. sideKey: the browser or document on screen, in
// front of everything (solo) or beside.
export function sideLayout(tabs, windowWidth, collapsed, place = null) {
  const wantsBeside = Boolean(tabs.beside) && isMain(tabs.active);
  const sideInFront = isSide(tabs.active) && !place;
  const besideShown = wantsBeside && fitsBesideChat(windowWidth, collapsed);
  const besideCovers = wantsBeside && !besideShown;
  const sideKey = sideInFront ? tabs.active : wantsBeside ? tabs.beside : null;
  return { wantsBeside, sideInFront, besideShown, besideCovers, sideKey, solo: sideInFront || besideCovers };
}

// What is on screen: the tab in front, and the one beside it (which has the
// whole place instead when the window is too narrow for both). A place over
// a browser or document in front hides it.
export function visibleTabs(tabs, windowWidth, collapsed, place = null) {
  const { active, beside } = tabs;
  if (place && isSide(active)) return [];
  if (!beside || !isMain(active)) return [active];
  return fitsBesideChat(windowWidth, collapsed) ? [active, beside] : [beside];
}

// The sidebar gives way when the browser or a document wants to sit beside
// and only fits without it ('hide'), and comes back once neither is on
// screen, if it was hidden for that ('show'). null: it stays as it is.
export function sidebarForPanel({ wantsBeside, sideInFront, collapsed, hiddenForPanel, windowWidth }) {
  if (wantsBeside && !collapsed && !fitsBesideChat(windowWidth, false) && fitsBesideChat(windowWidth, true)) return 'hide';
  if (!wantsBeside && !sideInFront && hiddenForPanel) return 'show';
  return null;
}

// Which tabs stay open: not those of chats that were closed, or of documents
// no longer in their chat. open: the
// ids of the listed chats; seen: those listed before (null at launch, when
// the list is complete). A chat is closed when it left the list: one just
// made or opened may have its tab before the list names it.
export function tabsToKeep({ open, seen, chats }) {
  const closed = id => !open.has(id) && (!seen || seen.has(id));
  return key => {
    const tab = parseTab(key);
    if (tab.kind === 'chat') return !closed(tab.chatId);
    if (tab.kind !== 'artifact') return true;
    const owner = chats[tab.chatId];
    if (!owner || closed(tab.chatId) || owner.conversation !== tab.conversation) return false;
    return !owner.hydrated || owner.artifacts.some(item => item.id === tab.artifactId);
  };
}

// The chat the main process made active gets a tab: in front when a chat
// was in front (or nothing was, or follow: the chat in front was just closed
// or settled), otherwise behind the browser or document in front. A place
// open over the chat stays open.
export function tabsWithSelected(state, chatId, follow) {
  const key = chatTab(chatId);
  return follow || !state.active || tabKind(state.active) === 'chat' ? activateTab(state, key) : addTab(state, key);
}

// The place to show after a request for one (null: none). A place this
// platform does not offer (Scripts and Changes without the Windows admin
// pack) is not opened; featurePacks: the overview's, null until it arrives.
export function placeToShow(target, featurePacks) {
  return isPlace(target) && placeOffered(target, featurePacks) ? target : null;
}

// The header's Files button: with one of the chat's documents on screen
// it closes that tab ({ close }); otherwise it shows the last one shown, or
// the newest ({ show }). null: the chat has none.
export function artifactsToggle(visible, chatId, artifacts, lastShownId) {
  const shown = visible.find(key => parseTab(key)?.kind === 'artifact' && parseTab(key).chatId === chatId);
  if (shown) return { close: shown };
  const last = artifacts.find(item => item.id === lastShownId) ?? artifacts.at(-1);
  return last ? { show: last.id } : null;
}

// Another document in the place of the one shown (sideKey), beside or in front.
export function replaceSide(state, sideKey, key) {
  return closeTab(state.beside === sideKey ? showBeside(state, key) : activateTab(state, key), sideKey);
}

// The panel's split button: beside the chat, the browser or document comes
// to the front; in front, it goes beside the chat or page last in front.
export function toggleSideWide(state, sideKey) {
  return state.active === sideKey ? showBeside(state, sideKey) : activateTab(state, sideKey);
}

// The shown chat when it is empty, idle and not a bot's chat (which keeps to
// its bot): a new or resumed conversation may take it over. A chat still
// opening its saved conversation (sessionId) is not empty.
export function reusableChat({ chats, list, selectedChatId }) {
  const current = chats[selectedChatId];
  const listed = list.find(item => item.id === selectedChatId);
  const usable = current && !current.entries.length && !current.busy && !current.prompt && !listed?.botId && !listed?.sessionId;
  return usable ? current : null;
}

// A chat that can run a command now: the shown one if it is idle, otherwise
// the first idle one listed. undefined when every chat is busy or asking.
export function idleChatId({ chats, list, selectedChatId }) {
  const idle = id => chats[id] && !chats[id].busy && !chats[id].prompt;
  return idle(selectedChatId) ? selectedChatId : list.find(item => idle(item.id))?.id;
}
