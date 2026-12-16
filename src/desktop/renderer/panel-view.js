// The right panel (board M1, #754): one panel beside the chat that shows the
// chat in view's browser, files or remote desktop with a switch,
// or has the whole place (wide). There is no tab strip: the sidebar is the
// only list of chats, and Ctrl+Tab and Ctrl+1..9 walk its order. Pure
// functions over a plain state, unit-tested in Node; useWorkspaceLayout
// (workspace-layout.js) holds the state.
//
// The panel: { open, kind: 'browser' | 'files' | 'rdp', wide }.
import { fitsBesideChat } from './browser-panel-view.js';
import { sidebarSections } from './chat-store.js';
import { chatsWithoutBots } from './bots-view.js';

export const PANEL_KINDS = Object.freeze(['browser', 'files', 'rdp']);
export const CLOSED_PANEL = Object.freeze({ open: false, kind: 'browser', wide: false });

const panelOf = ({ open, kind, wide }) => ({ open: open === true, kind: PANEL_KINDS.includes(kind) ? kind : 'browser', wide: open === true && wide === true });

export const samePanel = (a, b) => a.open === b.open && a.kind === b.kind && a.wide === b.wide;

// The panel saved in this window's storage (JSON text, written by
// storedPanel), or, before there was one, the browser's place in the tabs
// an earlier release saved (legacyTabs: their JSON text, { keys, active,
// beside, ... }): beside the chat, or in front (wide). Documents were never
// saved with the tabs. Anything unreadable gives a closed panel.
export function readPanel(text, legacyTabs = null) {
  const parsed = parse(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed.kind === 'rdp' ? CLOSED_PANEL : panelOf(parsed);
  const tabs = parse(legacyTabs);
  if (!tabs || typeof tabs !== 'object' || !Array.isArray(tabs.keys) || !tabs.keys.includes('browser')) return CLOSED_PANEL;
  if (tabs.beside === 'browser') return { open: true, kind: 'browser', wide: false };
  if (tabs.active === 'browser') return { open: true, kind: 'browser', wide: true };
  return CLOSED_PANEL;
}

function parse(text) {
  try { return JSON.parse(text || 'null'); } catch { return null; }
}

// The state worth keeping across launches, as JSON text.
export const storedPanel = panel => JSON.stringify(panel.kind === 'rdp' ? CLOSED_PANEL : panelOf(panel));

// A header button (Browser or Files): the panel on that kind closes; closed
// or on the other kind, it opens on this one.
export function togglePanel(panel, kind) {
  if (panel.open && panel.kind === kind) return closePanel(panel);
  return showPanel(panel, kind);
}

// The panel open on a kind (the switch, Wingman opening a page or a document).
export const showPanel = (panel, kind) => ({ ...panel, open: true, kind: PANEL_KINDS.includes(kind) ? kind : panel.kind });

// Closing forgets the whole window: it opens beside the chat next time.
export const closePanel = panel => (panel.open ? { ...panel, open: false, wide: false } : panel);

// The expand button: the panel takes the whole place, or goes back beside the chat.
export const toggleWide = panel => (panel.open ? { ...panel, wide: !panel.wide } : panel);

// "Chat" in a panel that has the whole place: the chat comes back. The
// panel goes beside it when the window has room for both (fits: without
// the sidebar, which gives way), and closes otherwise.
export function backToChat(panel, fits) {
  if (!panel.open) return panel;
  return fits ? { ...panel, wide: false } : { ...panel, open: false, wide: false };
}

// What is on screen, from the panel, the window's width, the sidebar and the
// place open over the chat (Settings, History...; null for the chat).
// shown: the panel is drawn; solo: it has the whole place (wide, or the
// window too narrow for two panes); beside: it sits beside the chat or the
// place. A place covers a panel that has the whole place, until the user
// goes back. wantsBeside: the panel would sit beside if there were room.
export function panelLayout(panel, { windowWidth, collapsed, place = null }) {
  const wantsBeside = panel.open && !panel.wide;
  const solo = panel.open && (panel.wide || !fitsBesideChat(windowWidth, collapsed));
  const shown = panel.open && !(place && solo);
  return { shown, solo: shown && solo, beside: shown && !solo, wantsBeside, inFront: shown && panel.wide };
}

// The sidebar gives way when the panel wants to sit beside and only fits
// without it ('hide'), and comes back once the panel is closed or has the
// whole place, if it was hidden for that ('show'). null: it stays as it is.
export function sidebarForPanel({ wantsBeside, collapsed, hiddenForPanel, windowWidth }) {
  if (wantsBeside && !collapsed && !fitsBesideChat(windowWidth, false) && fitsBesideChat(windowWidth, true)) return 'hide';
  if (!wantsBeside && hiddenForPanel) return 'show';
  return null;
}

// Ctrl+W: on a place, back to the chat ('back'); with the panel on screen,
// it closes ('close-panel'); otherwise nothing (null). Done stays a
// deliberate click.
export function closeFrontAction({ place, panelShown }) {
  if (place) return 'back';
  if (panelShown) return 'close-panel';
  return null;
}

// The chats in the sidebar's order, for Ctrl+Tab and Ctrl+1..9: Needs you,
// then Chats (sidebarSections). Settled chats and bots' chats are left out.
export function sidebarChatOrder(list, bots) {
  const { attention, chats } = sidebarSections(chatsWithoutBots(list, bots));
  return [...attention, ...chats].map(summary => summary.id);
}

// The chat Ctrl+Tab (step 1), Ctrl+Shift+Tab (step -1) or Ctrl+1..9 (index)
// goes to, in the sidebar's order, wrapping around; null when there is none.
export function chatForShortcut(order, selectedId, { step = 0, index = null } = {}) {
  if (!order.length) return null;
  if (index !== null) return order[index] ?? null;
  const at = order.indexOf(selectedId);
  if (at < 0) return order[step < 0 ? order.length - 1 : 0];
  return order[(at + step + order.length) % order.length];
}

// The document the Files panel shows for a chat: the one last shown in this
// conversation of the chat (picked: its id, or null), else the newest; null
// when the chat has none.
export function filesArtifact(chat, picked) {
  const artifacts = chat?.artifacts ?? [];
  return artifacts.find(item => item.id === picked) ?? artifacts.at(-1) ?? null;
}

// Where the chat's last shown document is remembered: per conversation, as
// a new conversation (/new, /resume) numbers its documents from a1 again.
export const pickedKey = chat => (chat ? `${chat.id}:${chat.conversation}` : '');
