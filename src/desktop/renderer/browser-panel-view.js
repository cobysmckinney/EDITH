// What the Browser panel shows, apart from React: labels, the page area's
// bounds, and whether the panel fits beside the chat.

export const EMPTY_BROWSER_VIEW = Object.freeze({ tabs: [], activeTabId: null, downloads: [] });
// Below this much room for chat and browser together, the browser takes the
// whole pane instead of sitting beside the chat.
export const SIDE_BY_SIDE_MIN_WIDTH = 900;
export const SIDEBAR_WIDTH = 280;
const NARROW_WIDTH = 760;
const MIN_STAGE = 50;
const BOOKMARK_ID = /^b[1-9][0-9]{0,8}$/;
// From this many bookmarks on, the list has a field to narrow it.
export const BOOKMARK_FILTER_FROM = 8;

// The saved pages as the panel lists them, or [] when the payload is not a
// list. Titles and notes come from pages and the model: plain text only.
export function bookmarksOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(item => item && typeof item.id === 'string' && BOOKMARK_ID.test(item.id) && typeof item.url === 'string' && hostOf(item.url)).map(item => ({
    id: item.id, url: item.url, title: String(item.title ?? '').trim() || hostOf(item.url), note: String(item.note ?? ''), byAgent: item.by === 'agent',
  }));
}

// The line under a bookmark's title: where it leads, then why it was saved.
export function bookmarkDetail(bookmark) {
  return [hostOf(bookmark.url), bookmark.note].filter(Boolean).join(' · ');
}

// The bookmarks that have every word of the text in their title, address or note.
export function filterBookmarks(bookmarks, text) {
  const words = String(text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return bookmarks;
  return bookmarks.filter(bookmark => { const all = `${bookmark.title}\n${bookmark.url}\n${bookmark.note}`.toLowerCase(); return words.every(word => all.includes(word)); });
}

// Whether a tab shows a page that can be saved: a web page, not a blank or crashed tab.
export function canBookmark(tab) {
  return Boolean(tab) && !tab.crashed && /^https?:\/\//.test(tab.url);
}

// An event's browser view, or null when it is not one.
export function browserViewOf(view) {
  if (!view || typeof view !== 'object' || !Array.isArray(view.tabs)) return null;
  const tabs = view.tabs.filter(tab => tab && typeof tab.id === 'string').map(tab => ({
    id: tab.id, title: String(tab.title ?? ''), url: String(tab.url ?? ''), loading: tab.loading === true,
    canGoBack: tab.canGoBack === true, canGoForward: tab.canGoForward === true, agent: tab.agent === true, crashed: tab.crashed === true,
    bookmark: typeof tab.bookmark === 'string' && BOOKMARK_ID.test(tab.bookmark) ? tab.bookmark : null,
    dialog: dialogOf(tab.dialog), failed: failedOf(tab.failed), certificate: certificateOf(tab.certificate), handoff: handoffOf(tab.handoff),
  }));
  const downloads = (Array.isArray(view.downloads) ? view.downloads : []).filter(item => item && typeof item.id === 'string').map(item => ({
    id: item.id, name: String(item.name ?? ''), state: String(item.state ?? ''), received: Number(item.received) || 0, total: Number(item.total) || 0,
  }));
  const activeTabId = tabs.some(tab => tab.id === view.activeTabId) ? view.activeTabId : tabs[0]?.id ?? null;
  return { tabs, activeTabId, downloads };
}

// A page that could not be loaded: { error, url }, or null.
function failedOf(failed) {
  if (!failed || typeof failed.error !== 'string') return null;
  return { error: failed.error.slice(0, 80), url: typeof failed.url === 'string' ? failed.url.slice(0, 4096) : '' };
}

// What the panel says about a page that could not be loaded, by Chromium's
// error code: { title, detail }.
export function loadFailure(failed) {
  const code = String(failed?.error ?? '');
  if (/NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED/.test(code)) {
    return { title: "This site can't be found", detail: 'Check the address for a typo. If it is right, the site may be down, or your network may not reach it.' };
  }
  if (/INTERNET_DISCONNECTED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|NETWORK_ACCESS_DENIED/.test(code)) {
    return { title: 'No connection', detail: 'Check that this computer is online, then try again.' };
  }
  if (/CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|EMPTY_RESPONSE|CONNECTION_FAILED/.test(code)) {
    return { title: "This site didn't connect", detail: 'The site may be down, or it does not take connections at this address.' };
  }
  if (/TIMED_OUT/.test(code)) return { title: 'This site took too long to answer', detail: 'It may be busy or down. Try again in a moment.' };
  if (/CERT_|SSL_/.test(code)) {
    return { title: "This site's connection isn't secure", detail: "Its security certificate isn't valid, so Wingman's browser did not open the page." };
  }
  if (/TOO_MANY_REDIRECTS/.test(code)) {
    return { title: 'This page keeps redirecting', detail: 'Clearing browsing data (in the browser options) often fixes it; you will have to sign in again.' };
  }
  if (/BLOCKED/.test(code)) return { title: 'This page was blocked', detail: 'The site or your network does not let this page open here.' };
  return { title: "This page couldn't be opened", detail: code ? `The browser reported ${code}.` : 'Try again in a moment.' };
}

// The line under the find field: which match of how many, for this tab's
// latest search. result: { tab, active, matches } from a browser-find event.
export function findStatus(result, tabId, text) {
  if (!text || !result || result.tab !== tabId) return '';
  return result.matches > 0 ? `${Math.max(1, result.active)} of ${result.matches}` : 'No matches';
}

// The tab after (step 1) or before (step -1) the shown one, round the strip; null when there is no other.
export function neighborTab(view, step) {
  const at = view.tabs.findIndex(tab => tab.id === view.activeTabId);
  if (view.tabs.length < 2 || at < 0) return null;
  return view.tabs[(at + step + view.tabs.length) % view.tabs.length].id;
}

// A page dialog waiting for an answer, or null.
function dialogOf(dialog) {
  if (!dialog || !['alert', 'confirm', 'prompt'].includes(dialog.type)) return null;
  return { type: dialog.type, message: String(dialog.message ?? ''), defaultText: String(dialog.default_text ?? '') };
}

// Wingman handed the tab to the user: what it needs (model text, shown as
// plain text) and whether it waits for them to hand the tab back. Or null.
function handoffOf(handoff) {
  if (!handoff || typeof handoff.reason !== 'string') return null;
  return { reason: handoff.reason.slice(0, 200), waiting: handoff.waiting === true };
}

// A site's request for a client certificate waiting for the user's choice,
// or null. A choice is named by its place in `choices`.
function certificateOf(certificate) {
  if (!certificate || typeof certificate.id !== 'string' || !/^c[1-9][0-9]{0,8}$/.test(certificate.id) || !Array.isArray(certificate.choices)) return null;
  const choices = certificate.choices.slice(0, 50).map(choice => ({
    name: String(choice?.name ?? ''), issuer: String(choice?.issuer ?? ''), serial: String(choice?.serial ?? ''), expires: String(choice?.expires ?? ''),
    expired: choice?.expired === true, uses: (Array.isArray(choice?.uses) ? choice.uses : []).map(String),
  }));
  return { id: certificate.id, site: String(certificate.site ?? ''), choices };
}

// The line under a certificate's name: who issued it, what it is for and
// when it ends. A card's certificates often share a name and differ here.
export function certificateDetail(choice) {
  return [
    choice.issuer && `Issued by ${choice.issuer}`,
    choice.uses.join(', '),
    choice.expires && `${choice.expired ? 'Expired' : 'Expires'} ${choice.expires}`,
    choice.serial && `Serial ${choice.serial.length > 12 ? `…${choice.serial.slice(-8)}` : choice.serial}`,
  ].filter(Boolean).join(' · ');
}

// The certificate selected when the choices appear: the first that has not
// expired and is for signing in to websites, else the first not expired.
export function defaultCertificate(choices) {
  const usable = choices.map((choice, index) => ({ choice, index })).filter(({ choice }) => !choice.expired);
  const forSignIn = usable.find(({ choice }) => choice.uses.includes('Website sign-in') && !choice.uses.includes('Email'));
  return (forSignIn ?? usable[0])?.index ?? 0;
}

export function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

// A tab's name on the tab strip.
export function tabLabel(tab) {
  if (tab.crashed) return 'Page crashed';
  if (tab.failed) return hostOf(tab.failed.url) || 'Page not loaded';
  if (!tab.url || tab.url === 'about:blank') return 'New tab';
  return tab.title.trim() || hostOf(tab.url) || 'New tab';
}

// What the address bar holds for a tab: nothing for a blank one, the
// address that failed for a page that did not load.
export function addressOf(tab) {
  if (tab?.failed?.url) return tab.failed.url;
  return !tab || tab.url === 'about:blank' ? '' : tab.url;
}

// Whether the address is a secure page, for the lock in the address bar.
export function securityOf(url) {
  if (url.startsWith('https://')) return 'secure';
  if (url.startsWith('http://')) return 'insecure';
  return 'none';
}

// Whole-pixel bounds of the page area, or null when there is no room.
export function stageBounds(rect) {
  if (!rect) return null;
  const bounds = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.floor(rect.width), height: Math.floor(rect.height) };
  if (bounds.x < 0 || bounds.y < 0 || bounds.width < MIN_STAGE || bounds.height < MIN_STAGE) return null;
  return bounds;
}

// Points of the page area to probe for something drawn over it (a drawer, a
// dialog, the tour): the native page would otherwise cover them.
export function probePoints(bounds) {
  const points = [];
  for (const fx of [0.08, 0.5, 0.92]) for (const fy of [0.08, 0.5, 0.92]) {
    points.push({ x: bounds.x + Math.floor(bounds.width * fx), y: bounds.y + Math.floor(bounds.height * fy) });
  }
  return points;
}

// Whether chat and browser fit side by side in a window this wide.
export function fitsBesideChat(windowWidth, sidebarCollapsed) {
  const sidebar = sidebarCollapsed || windowWidth <= NARROW_WIDTH ? 0 : SIDEBAR_WIDTH;
  return windowWidth - sidebar >= SIDE_BY_SIDE_MIN_WIDTH;
}

// Whether the browser has the whole pane: the chat and every page are
// hidden behind it. panel: { open, wide }; fits: fitsBesideChat for the window.
export function isBrowserSolo(panel, fits) {
  return panel.open && (panel.wide || !fits);
}

// What the panel does when the user asks for something that shows in the
// main pane (a chat, a new chat, Settings) while the browser covers it:
// { open, wide, collapseSidebar }. The browser moves beside the chat when
// there is room, hiding the sidebar if that makes the room (as it does when
// the panel opens); in a window too narrow for both it closes, tabs kept.
export function panelShowingMain(panel, windowWidth, sidebarCollapsed) {
  const beside = { open: true, wide: false, collapseSidebar: false };
  if (!panel.open) return { open: false, wide: panel.wide, collapseSidebar: false };
  if (fitsBesideChat(windowWidth, sidebarCollapsed)) return beside;
  if (fitsBesideChat(windowWidth, true)) return { ...beside, collapseSidebar: true };
  return { open: false, wide: false, collapseSidebar: false };
}

export function downloadLabel(download) {
  if (download.state === 'completed') return `${download.name} saved to Downloads`;
  if (download.state === 'progressing') {
    const percent = download.total > 0 ? ` ${Math.min(99, Math.floor((download.received / download.total) * 100))}%` : '';
    return `Downloading ${download.name}${percent}`;
  }
  return `${download.name}: download ${download.state === 'cancelled' ? 'cancelled' : 'failed'}`;
}
