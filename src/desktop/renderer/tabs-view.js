// The window's tabs, apart from React: which chats, pages, documents and the
// browser are open as tabs, the one in front (active) and the one shown
// beside it (beside). Pure functions over a plain state, unit-tested in Node.
//
// A tab is named by a key:
//   chat:<chat id>                          a chat (closing the tab only hides it)
//   page:<page id>                          a section page: Settings, History...
//   browser                                 Wingman's browser (its own page tabs inside)
//   artifact:<chat id>:<conversation>:<id>  a document a chat made
// Only the browser and artifacts can sit beside: each is one native view of
// the main process, laid over its pane, and the chat's controls have one
// place in the window.
import { NAV_PAGES } from './nav-view.js';

export const BROWSER_TAB = 'browser';
export const PAGE_IDS = Object.freeze([...NAV_PAGES.map(page => page.id), 'bots', 'settings']);
// lastMain: the chat or page last in front; lastBeside: what the side pane
// showed before the tab beside took its place, which comes back when that closes.
export const EMPTY_TABS = Object.freeze({ keys: [], active: null, beside: null, lastMain: null, lastBeside: null });
// More open tabs than this close the oldest hidden chat tab first.
export const MAX_TABS = 24;

const CHAT_ID = /^chat-[0-9a-f]{12}$/;
const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;

export const chatTab = chatId => `chat:${chatId}`;
export const pageTab = pageId => `page:${pageId}`;
export const artifactTab = (chatId, conversation, id) => `artifact:${chatId}:${conversation}:${id}`;

// A key's parts, or null when it names no tab.
export function parseTab(key) {
  if (key === BROWSER_TAB) return { kind: 'browser' };
  if (typeof key !== 'string') return null;
  const [kind, ...rest] = key.split(':');
  if (kind === 'chat' && rest.length === 1 && CHAT_ID.test(rest[0])) return { kind, chatId: rest[0] };
  if (kind === 'page' && rest.length === 1 && PAGE_IDS.includes(rest[0])) return { kind, page: rest[0] };
  if (kind === 'artifact' && rest.length === 3 && CHAT_ID.test(rest[0]) && /^(0|[1-9][0-9]{0,6})$/.test(rest[1]) && ARTIFACT_ID.test(rest[2])) {
    return { kind, chatId: rest[0], conversation: Number(rest[1]), artifactId: rest[2] };
  }
  return null;
}

export const tabKind = key => parseTab(key)?.kind ?? null;
// The browser and documents are native views: they can sit beside the chat.
export const canSitBeside = key => ['browser', 'artifact'].includes(tabKind(key));
// Chats and pages are drawn by the window itself, in the main pane.
const isMain = key => ['chat', 'page'].includes(tabKind(key));

// What the window calls the shown place, as the rest of the app knew it:
// 'chat', a page id, 'browser' or 'artifact'; null with no tab open.
export function pageOf(key) {
  const tab = parseTab(key);
  if (!tab) return null;
  return tab.kind === 'page' ? tab.page : tab.kind;
}

// Keeps the state's rules: keys known and unique, active and beside open,
// never the same tab twice on screen, and never two documents at once (the
// window has one view for documents).
function settle(state) {
  const keys = [...new Set(state.keys.filter(key => parseTab(key)))];
  let active = keys.includes(state.active) ? state.active : null;
  let beside = keys.includes(state.beside) && canSitBeside(state.beside) ? state.beside : null;
  if (beside === active) beside = null;
  if (beside && tabKind(beside) === 'artifact' && tabKind(active) === 'artifact') beside = null;
  if (!active && keys.length) active = keys[0];
  const lastMain = keys.includes(state.lastMain) && isMain(state.lastMain) ? state.lastMain : null;
  const lastBeside = keys.includes(state.lastBeside) && canSitBeside(state.lastBeside) && state.lastBeside !== beside ? state.lastBeside : null;
  return { keys, active, beside, lastMain, lastBeside };
}

// Adds a tab if it is not open yet: after `after` (by default the active
// tab), or at the end. Too many tabs close the oldest hidden chat tab.
function withTab(state, key, after = state.active) {
  if (state.keys.includes(key)) return state;
  const keys = [...state.keys];
  const at = keys.indexOf(after);
  keys.splice(at < 0 ? keys.length : at + 1, 0, key);
  if (keys.length > MAX_TABS) {
    const spare = keys.find(item => item !== key && item !== state.active && item !== state.beside && tabKind(item) === 'chat');
    if (spare) keys.splice(keys.indexOf(spare), 1);
  }
  return { ...state, keys };
}

// Opens a tab (if needed) and brings it to the front. A tab shown beside
// moves to the front, leaving the side pane empty.
export function activateTab(state, key) {
  if (!parseTab(key)) return state;
  const next = withTab(state, key);
  return settle({ ...next, active: key, beside: next.beside === key ? null : next.beside, lastMain: isMain(key) ? key : next.lastMain });
}

// Opens a tab (if needed) without bringing it to the front.
export function addTab(state, key) {
  if (!parseTab(key)) return state;
  return settle(withTab(state, key));
}

// Shows the browser or a document beside the tab in front, in place of the
// one there (which comes back when this one closes). With one of them in
// front, the chat or page last in front comes back there.
export function showBeside(state, key) {
  if (!canSitBeside(key)) return state;
  let next = withTab(state, key);
  if (!isMain(next.active)) {
    if (!next.lastMain) return activateTab(state, key);
    next = { ...next, active: next.lastMain };
  }
  return settle({ ...next, beside: key, lastBeside: next.beside && next.beside !== key ? next.beside : next.lastBeside });
}

// The side pane closes; its tab stays open.
export function hideBeside(state) {
  return state.beside ? { ...state, beside: null } : state;
}

// Closes a tab. The front goes back to the chat or page last in front, else
// to the neighbouring tab; the side pane, to what it showed before.
export function closeTab(state, key) {
  const at = state.keys.indexOf(key);
  if (at < 0) return state;
  const keys = state.keys.filter(item => item !== key);
  let { active } = state;
  if (active === key) {
    const back = state.lastMain !== key && keys.includes(state.lastMain) ? state.lastMain : null;
    const neighbours = [keys[at], keys[at - 1]].filter(item => item && item !== state.beside);
    active = back ?? neighbours[0] ?? keys[at] ?? keys[at - 1] ?? null;
  }
  const beside = state.beside === key ? (state.lastBeside !== key ? state.lastBeside : null) : state.beside;
  return settle({ ...state, keys, active, beside, lastMain: state.lastMain === key ? null : state.lastMain, lastBeside: state.beside === key ? null : state.lastBeside });
}

// Closes every tab that `keep` turns down (a chat that was closed, a
// document that is no longer the chat's).
export function pruneTabs(state, keep) {
  let next = state;
  for (const key of state.keys) if (!keep(key)) next = closeTab(next, key);
  return next;
}

// The tab Ctrl+Tab (step 1), Ctrl+Shift+Tab (step -1) or Ctrl+1..9 (index)
// goes to, in strip order, wrapping around; null when there is none.
export function tabAfterShortcut(state, { step = 0, index = null } = {}) {
  const { keys, active } = state;
  if (!keys.length) return null;
  if (index !== null) return keys[index] ?? null;
  const at = keys.indexOf(active);
  if (at < 0) return keys[step < 0 ? keys.length - 1 : 0];
  return keys[(at + step + keys.length) % keys.length];
}

// The state worth keeping across launches, as plain JSON. Documents are left
// out: their keys count conversations of this window only.
export function storedTabs(state) {
  const keep = key => tabKind(key) !== 'artifact';
  const kept = key => (keep(key) ? key : null);
  return { keys: state.keys.filter(keep), active: kept(state.active), beside: kept(state.beside), lastMain: state.lastMain, lastBeside: kept(state.lastBeside) };
}

// A stored state, checked: anything not a known tab is dropped.
export function restoredTabs(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.keys)) return EMPTY_TABS;
  const keys = value.keys.filter(key => typeof key === 'string' && tabKind(key) && tabKind(key) !== 'artifact').slice(0, MAX_TABS);
  return settle({ keys, active: value.active, beside: value.beside, lastMain: value.lastMain, lastBeside: value.lastBeside });
}
