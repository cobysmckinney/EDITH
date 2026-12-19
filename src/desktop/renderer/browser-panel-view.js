// What the Browser panel shows, apart from React: labels, the page area's
// bounds, and whether the panel fits beside the chat.

export const EMPTY_BROWSER_VIEW = Object.freeze({ tabs: [], activeTabId: null, downloads: [], maxAgentTabs: 8, waiting: [], paused: [] });
// Below this much room for chat and browser together, the browser (or a
// document) opens in front instead of beside the chat.
export const SIDE_BY_SIDE_MIN_WIDTH = 900;
export const SIDEBAR_WIDTH = 280;
export const COMPACT_SIDEBAR_WIDTH = 73;
export const NARROW_WIDTH = 760; // Matches the sidebar media query in style.css.
const MIN_STAGE = 50;
const BOOKMARK_ID = /^b[1-9][0-9]{0,8}$/;
// From this many bookmarks on, the list has a field to narrow it.
export const BOOKMARK_FILTER_FROM = 8;

// The saved pages as the panel lists them, or [] when the payload is not a
// list. Titles and notes come from pages and the model: plain text only.
export function bookmarksOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(item => item && typeof item.id === 'string' && BOOKMARK_ID.test(item.id) && typeof item.url === 'string' && hostOf(item.url)).map(item => ({
    id: item.id, url: item.url, title: String(item.title ?? '').trim() || hostOf(item.url), note: String(item.note ?? ''),
    folder: String(item.folder ?? '').trim(), byAgent: item.by === 'agent',
  }));
}

// The folders the bookmarks are in, by name (one level; '' is none).
export function bookmarkFolders(bookmarks) {
  return [...new Set(bookmarks.map(bookmark => bookmark.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// The chips above the bookmarks list: [key, label] pairs. All, each folder,
// and Saved by Orion when there are any. A folder's key is "folder:" and its
// name, so a folder named "all" or "agent" is a folder like any other (#997).
const FOLDER_CHIP = 'folder:';
export function bookmarkChips(bookmarks) {
  return [
    ['all', 'All'],
    ...bookmarkFolders(bookmarks).map(name => [`${FOLDER_CHIP}${name}`, name]),
    ...(bookmarks.some(bookmark => bookmark.byAgent) ? [['agent', 'Saved by a bot']] : []),
  ];
}

// What the bookmarks list shows for a chip's key (bookmarkChips): 'all',
// 'agent' (saved by Orion) or a folder's.
export function bookmarksIn(bookmarks, chip) {
  if (chip === 'agent') return bookmarks.filter(bookmark => bookmark.byAgent);
  if (typeof chip === 'string' && chip.startsWith(FOLDER_CHIP)) return bookmarks.filter(bookmark => bookmark.folder === chip.slice(FOLDER_CHIP.length));
  return bookmarks;
}

// The sentence after an import: what was added and what was not.
export function importSummary(counts) {
  if (!counts) return '';
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const parts = [counts.added ? `Imported ${plural(counts.added, 'bookmark')}.` : 'No bookmarks were added.'];
  if (counts.existing) parts.push(`${plural(counts.existing, 'page')} ${counts.existing === 1 ? 'was' : 'were'} already saved.`);
  if (counts.unusable) parts.push(`${plural(counts.unusable, 'link')} ${counts.unusable === 1 ? 'is not a web address' : 'are not web addresses'} and ${counts.unusable === 1 ? 'was' : 'were'} left out.`);
  if (counts.over_limit) parts.push(`${plural(counts.over_limit, 'link')} did not fit: Orion keeps at most 500 bookmarks.`);
  return parts.join(' ');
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
    byAgent: tab.byAgent === true, unloaded: tab.unloaded === true, link: linkOf(tab.link),
    zoom: Number.isFinite(tab.zoom) && tab.zoom > 0 ? Math.round(tab.zoom) : 100,
    loadStage: LOAD_STAGES.includes(tab.loadStage) ? tab.loadStage : null,
    activity: activityOf(tab.activity), lastAction: lastActionOf(tab.lastAction), openedAt: timeOf(tab.openedAt),
    takenOver: takenOverOf(tab.takenOver),
  }));
  const downloads = (Array.isArray(view.downloads) ? view.downloads : []).filter(item => item && typeof item.id === 'string').map(item => ({
    id: item.id, name: String(item.name ?? ''), state: String(item.state ?? ''), received: Number(item.received) || 0, total: Number(item.total) || 0,
    host: String(item.host ?? ''), byAgent: item.byAgent === true,
  }));
  const activeTabId = tabs.some(tab => tab.id === view.activeTabId) ? view.activeTabId : tabs[0]?.id ?? null;
  const maxAgentTabs = Number.isSafeInteger(view.maxAgentTabs) && view.maxAgentTabs > 0 ? view.maxAgentTabs : 8;
  const owner = typeof view.chatId === 'string' && WAITING_CHAT_ID.test(view.chatId) ? { chatId: view.chatId } : {};
  if (typeof view.ownBrowser === 'boolean') owner.ownBrowser = view.ownBrowser;
  return { ...owner, tabs, activeTabId, downloads, maxAgentTabs, waiting: waitingChatsOf(view.waiting), paused: pausedChatsOf(view.paused) };
}

// The chats with a tab the user has taken over (browser-view.js pausedChats): [chatId], checked.
function pausedChatsOf(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter(chat => typeof chat === 'string' && WAITING_CHAT_ID.test(chat)))].slice(0, 200);
}

// What a chat's browser waits on the user for (browser-view.js waitingChats).
export const BROWSER_WAITS = Object.freeze(['certificate', 'handoff', 'dialog']);
const WAITING_CHAT_ID = /^chat-[0-9a-f]{12}$/;
// The chats whose browser waits on the user: [{ chat, kind }], checked.
function waitingChatsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(item => item && WAITING_CHAT_ID.test(item.chat) && BROWSER_WAITS.includes(item.kind)).slice(0, 200).map(({ chat, kind }) => ({ chat, kind }));
}

// The operations the activity line names (src/browser/activity.js).
const ACTIVITY_OPERATIONS = new Set(['open', 'navigate', 'back', 'forward', 'reload', 'snapshot', 'read', 'screenshot', 'click', 'hover',
  'type', 'press', 'select', 'fill', 'scroll', 'upload', 'wait_for', 'dialog']);
const plain = (value, max) => String(value ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const text = (value, max) => (typeof value === 'string' ? plain(value, max) : '');
// A time in milliseconds since 1970, or null.
const timeOf = value => (Number.isSafeInteger(value) && value > 0 ? value : null);

// What Orion is doing in a tab: { operation, target, host, count, key,
// download }, or null. target is a control's name (from the page).
function activityOf(activity) {
  if (!activity || !ACTIVITY_OPERATIONS.has(activity.operation)) return null;
  return {
    operation: activity.operation, target: text(activity.target, 80), host: text(activity.host, 253),
    count: Number.isSafeInteger(activity.count) && activity.count > 0 ? activity.count : 0, key: text(activity.key, 40), download: activity.download === true,
  };
}

// The user took the tab over: { since, waiting } (waiting: an operation of
// Orion's waits for it to be handed back), or null.
function takenOverOf(takenOver) {
  if (!takenOver || !timeOf(takenOver.since)) return null;
  return { since: takenOver.since, waiting: takenOver.waiting === true };
}

// The longest note a hand-back carries (src/desktop/browser-view.js).
export const MAX_HAND_BACK_NOTE_CHARS = 500;

// Whether the user can take the tab over now: Orion works there, and the
// tab is not theirs already (taken over, or handed to them by Orion).
export function canTakeOver(tab) {
  return Boolean(tab) && tab.agent && !tab.takenOver && !tab.handoff?.waiting && !tab.unloaded;
}

// The last operation Orion ran in a tab and when: { operation, at }, or null.
function lastActionOf(action) {
  if (!action || !ACTIVITY_OPERATIONS.has(action.operation) || !timeOf(action.at)) return null;
  return { operation: action.operation, at: action.at };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const named = (target, otherwise) => (target ? `"${target}"` : otherwise);

// The activity line's words for what Orion is doing: "Orion is reading
// this page", 'Orion is clicking "Save"'.
export function activityText(activity, name = 'Orion') {
  if (!activity) return `${name} is working in this tab. You can still click and type.`;
  const { operation, target, host, count, key, download } = activity;
  const doing = {
    open: `opening ${host || 'a page'}`, navigate: `going to ${host || 'a page'}`, back: 'going back a page', forward: 'going forward a page',
    reload: 'reloading the page', snapshot: 'reading this page', read: 'reading this page', screenshot: 'looking at this page',
    click: `clicking ${named(target, 'on the page')}`, hover: `pointing at ${named(target, 'the page')}`,
    type: `typing into ${named(target, 'the page')}`, press: `pressing ${key || 'a key'}`, select: `choosing in ${named(target, 'a list')}`,
    fill: `filling in ${count ? plural(count, 'field') : 'a form'}`, scroll: 'scrolling the page', upload: `attaching ${count ? plural(count, 'file') : 'a file'}`,
    wait_for: download ? 'waiting for a download' : 'waiting for the page', dialog: "answering the page's dialog",
  }[operation];
  return `${name} is ${doing}`;
}

// What Orion did, in the past tense, for a tab's tooltip.
const DONE = { open: 'opened it', navigate: 'went to a page', back: 'went back', forward: 'went forward', reload: 'reloaded it', snapshot: 'read it', read: 'read it',
  screenshot: 'looked at it', click: 'clicked', hover: 'pointed', type: 'typed', press: 'pressed a key', select: 'chose an option', fill: 'filled in a form',
  scroll: 'scrolled', upload: 'attached files', wait_for: 'waited', dialog: "answered the page's dialog" };

// A time of day as the user's clock shows it ("10:03").
export function clockTime(at) {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// A tab's tooltip: its name, its site, who opened it and when, what Orion
// last did there, and whether it reloads when opened.
export function tabTooltip(tab, label, name = 'Orion') {
  const host = hostOf(tab.url);
  const opened = tab.byAgent ? `Opened by ${name}${tab.openedAt ? ` at ${clockTime(tab.openedAt)}` : ''}` : '';
  const last = tab.lastAction ? `${name} ${DONE[tab.lastAction.operation]} at ${clockTime(tab.lastAction.at)}` : '';
  return [label, host && host !== label ? host : '', opened, last, tab.unloaded ? 'reloads when opened' : '', tab.agent ? `${name} is working here` : '']
    .filter(Boolean).join(' · ');
}

// How long Orion has waited for the user, as "1:05".
export function waitedFor(since, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// A site's letter, in place of a favicon (which would mean a request in the
// shared profile): the host's first letter without "www.".
export function siteLetter(url) {
  const host = hostOf(url).replace(/^www\./, '');
  return host ? host[0].toUpperCase() : '';
}

const LOAD_STAGES = ['start', 'response', 'dom'];
// How far the loading line under the toolbar reaches at each stage, in
// percent: honest stages, not a measured progress.
export const LOAD_STAGE_WIDTH = Object.freeze({ start: 15, response: 45, dom: 80 });

// The link under the pointer: { url, agent }, or null. Web addresses only.
function linkOf(link) {
  if (!link || typeof link.url !== 'string' || !/^https?:\/\//.test(link.url) || !hostOf(link.url)) return null;
  return { url: link.url.slice(0, 2048), agent: link.agent === true };
}

// An address in two parts for the line under the page: the host (which
// says where it leads, never cut) and the rest (cut when long).
export function addressParts(url) {
  try {
    const parsed = new URL(url);
    const rest = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`;
    return { host: parsed.host, rest };
  } catch { return { host: '', rest: String(url ?? '') }; }
}

// What the line under the page says, most pressing first: the link under
// the user's pointer, where Orion's pointer is, that Orion is working
// here, a load, a download of this chat's, the page's zoom. null: nothing.
// Returns { kind, ... }: link { url, host, rest, other } (other: the link
// leaves the shown page's site), agent-link { url, host, rest }, working,
// yours { since, waiting, link } (the user took the tab over),
// waiting { since } (Orion handed the tab to the user and waits),
// working { activity }, loading { host }, download { download }, zoom { percent }.
export function statusOf(tab, downloads = []) {
  if (!tab) return null;
  const site = hostOf(tab.url);
  // Taken over: the line stays the user's, with Hand back; the link under
  // their pointer is shown in it.
  if (tab.takenOver) return { kind: 'yours', ...tab.takenOver, link: tab.link && !tab.link.agent ? { url: tab.link.url, ...addressParts(tab.link.url) } : null };
  if (tab.link) {
    const parts = addressParts(tab.link.url);
    if (tab.link.agent) return { kind: 'agent-link', url: tab.link.url, ...parts };
    return { kind: 'link', url: tab.link.url, ...parts, other: Boolean(site) && parts.host !== site };
  }
  if (tab.handoff?.waiting) return { kind: 'waiting', since: tab.handoff.since };
  if (tab.agent) return { kind: 'working', activity: tab.activity };
  if (tab.loading && !tab.failed) return { kind: 'loading', host: hostOf(tab.url) };
  const active = downloads.find(download => download.state === 'progressing');
  if (active) return { kind: 'download', download: active };
  if (tab.zoom !== 100) return { kind: 'zoom', percent: tab.zoom, host: site };
  return null;
}

// The strip's two groups (#848): the tabs Orion opened, then the user's,
// each in its order, with the ones there is room for in `room` places, and
// how many tabs have no room. The shown tab always has a place; then loaded
// tabs, Orion's first, then unloaded ones; and while the user has tabs, one
// of theirs keeps a place so their group stays in view. room: at least 1.
export function groupedTabs(tabs, activeTabId, room) {
  const orion = tabs.filter(tab => tab.byAgent);
  const yours = tabs.filter(tab => !tab.byAgent);
  const places = Math.max(1, Math.floor(room) || 1);
  if (tabs.length <= places) return { orion, yours, hidden: 0 };
  const ordered = [...orion, ...yours];
  const active = ordered.find(tab => tab.id === activeTabId) ?? null;
  const rest = ordered.filter(tab => tab !== active);
  let chosen = [active, ...rest.filter(tab => !tab.unloaded), ...rest.filter(tab => tab.unloaded)].filter(Boolean).slice(0, places);
  const ownTab = active && !active.byAgent ? active : yours.find(tab => !tab.unloaded) ?? yours[0];
  if (ownTab && places > 1 && !chosen.includes(ownTab)) chosen = [...chosen.slice(0, places - 1), ownTab];
  const kept = new Set(chosen);
  return { orion: orion.filter(tab => kept.has(tab)), yours: yours.filter(tab => kept.has(tab)), hidden: tabs.length - kept.size };
}
// The narrowest a tab gets before the strip lists the rest under "+n", the
// room the "+n" and new-tab buttons take, and the room of the groups' labels
// (Orion's with its count, and "Yours" after a line).
export const MIN_TAB_WIDTH = 96;
export const TAB_STRIP_BUTTONS_WIDTH = 76;
export const TAB_GROUP_LABELS_WIDTH = Object.freeze({ orion: 48, yours: 56 });

// For a site that could not be found: an address the user probably meant,
// from this chat's tabs and the bookmarks (a host one or two letters off),
// or ''. candidates: addresses.
export function didYouMean(failedUrl, candidates) {
  const failed = hostOf(failedUrl).replace(/^www\./, '');
  if (!failed) return '';
  let best = '', bestDistance = 3;
  for (const url of candidates) {
    const host = hostOf(url).replace(/^www\./, '');
    if (!host || host === failed || Math.abs(host.length - failed.length) > 2) continue;
    const distance = editDistance(host, failed);
    if (distance < bestDistance) { best = new URL(url).origin; bestDistance = distance; }
  }
  return best;
}

// Letters to change, add, remove or swap to turn one word into the other
// (Damerau-Levenshtein, the restricted form).
function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}

// The kind of a load failure, for its icon and whether "Did you mean" helps:
// 'not-found', 'offline', 'insecure', 'blocked' or 'other'.
export function failureKind(failed) {
  const code = String(failed?.error ?? '');
  if (/NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED/.test(code)) return 'not-found';
  if (/INTERNET_DISCONNECTED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|NETWORK_ACCESS_DENIED/.test(code)) return 'offline';
  if (/CERT_|SSL_/.test(code)) return 'insecure';
  if (/BLOCKED/.test(code)) return 'blocked';
  return 'other';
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
    return { title: "This site's connection isn't secure", detail: "Its security certificate isn't valid, so Orion's browser did not open the page." };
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

// A page dialog waiting for an answer, or null. id: the tab's own number
// for it, new each time the page asks (0 when missing).
function dialogOf(dialog) {
  if (!dialog || !['alert', 'confirm', 'prompt'].includes(dialog.type)) return null;
  return { id: Number.isSafeInteger(dialog.id) && dialog.id > 0 ? dialog.id : 0, type: dialog.type, message: String(dialog.message ?? ''), defaultText: String(dialog.default_text ?? '') };
}

// Orion handed the tab to the user: what it needs (model text, shown as
// plain text) and whether it waits for them to hand the tab back. Or null.
function handoffOf(handoff) {
  if (!handoff || typeof handoff.reason !== 'string') return null;
  const since = handoff.waiting === true ? timeOf(handoff.since) : null;
  return { reason: handoff.reason.slice(0, 200), waiting: handoff.waiting === true, ...(since ? { since } : {}) };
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
export function fitsBesideChat(windowWidth, sidebarCollapsed, compact = false) {
  const sidebar = sidebarCollapsed || windowWidth <= NARROW_WIDTH ? 0 : compact ? COMPACT_SIDEBAR_WIDTH : SIDEBAR_WIDTH;
  return windowWidth - sidebar >= SIDE_BY_SIDE_MIN_WIDTH;
}

export function downloadLabel(download) {
  if (download.state === 'completed') return `${download.name} saved to Downloads`;
  if (download.state === 'progressing') {
    const percent = download.total > 0 ? ` ${Math.min(99, Math.floor((download.received / download.total) * 100))}%` : '';
    return `Downloading ${download.name}${percent}`;
  }
  return `${download.name}: download ${download.state === 'cancelled' ? 'cancelled' : 'failed'}`;
}

// A size in words: "48 KB", "2.4 MB".
export function byteSize(bytes) {
  if (!(bytes > 0)) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

// The line under a download's name in the list: how far it is, or how it
// ended, and the site it came from.
export function downloadDetail(download, name = 'Orion') {
  const state = download.state === 'progressing'
    ? (download.total > 0 ? `${byteSize(download.received)} of ${byteSize(download.total)}` : byteSize(download.received))
    : download.state === 'completed' ? `${byteSize(download.received || download.total)} · in Downloads`
      : download.state === 'cancelled' ? 'Cancelled' : 'Failed';
  return [state, download.host, download.byAgent ? `${name} downloaded it` : ''].filter(Boolean).join(' · ');
}

// How much of a download is done, 0 to 100; null when its size is unknown.
export function downloadPercent(download) {
  if (!(download.total > 0)) return null;
  return Math.min(100, Math.floor((download.received / download.total) * 100));
}

// --- The Library and the address bar's suggestions (#848) ----------------------

// The Library's sections, in their order: this chat's tabs and timeline, the
// bookmarks, Orion's list of visited pages, this chat's downloads.
export const LIBRARY_SECTIONS = Object.freeze([['chat', 'Open tabs'], ['bookmarks', 'Bookmarks'], ['history', 'History'], ['downloads', 'Downloads']]);
const isoTime = value => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);
const webAddress = value => (typeof value === 'string' && /^https?:\/\//.test(value) && hostOf(value) ? value.slice(0, 4096) : '');

// Visited pages as the panel lists them: [{ url, title, at, byAgent, here }].
export function visitsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(item => item && webAddress(item.url) && isoTime(item.at)).slice(0, 200).map(item => ({
    url: item.url, title: text(item.title, 200) || hostOf(item.url), at: item.at, byAgent: item.by === 'agent', here: item.here === true,
  }));
}

// A chat's timeline as the panel lists it, newest first: [{ at, kind, byAgent, tab, url, title, open }].
export function timelineOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(item => item && ['visited', 'closed'].includes(item.kind) && timeOf(item.at)).slice(0, 60).map(item => ({
    at: item.at, kind: item.kind, byAgent: item.by === 'agent', tab: typeof item.tab === 'string' ? item.tab : '',
    url: webAddress(item.url), title: text(item.title, 200), open: item.open === true,
  }));
}

// One timeline entry in words: "Orion opened Fabrikam pricing", "You closed G2 reviews".
export function timelineText(entry, { botName = 'Orion' } = {}) {
  const who = entry.byAgent ? botName : 'You';
  const page = entry.title || hostOf(entry.url) || 'a page';
  return entry.kind === 'closed' ? `${who} closed ${page}` : `${who} opened ${page}`;
}

// The day a time falls on, for History's groups: "Today", "Yesterday", or the date.
export function dayLabel(at, now = Date.now()) {
  const day = new Date(at); const today = new Date(now);
  const start = date => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((start(today) - start(day)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return day.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}

// Items grouped by the day of their time (newest first): [{ day, items }].
export function byDay(items, now = Date.now()) {
  const groups = [];
  for (const item of items) {
    const day = dayLabel(item.at, now);
    if (groups.at(-1)?.day === day) groups.at(-1).items.push(item); else groups.push({ day, items: [item] });
  }
  return groups;
}

// Whether every word of the text is in one of the fields.
function matchesWords(fields, words) {
  const all = fields.join('\n').toLowerCase();
  return words.every(word => all.includes(word));
}

// The suggestions for what is typed in the address bar, in the order the
// panel shows them: this chat's tabs, bookmarks, visited pages (none that is
// already a tab or a bookmark), searching the web, and asking Orion (which
// only puts the text in the message box). Each row: { kind, key, ... }.
export function suggestionRows(typed, { tabs = [], bookmarks = [], visits = [] } = {}) {
  const query = String(typed ?? '').trim();
  if (!query) return [];
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = tabs.filter(tab => tab.url && tab.url !== 'about:blank' && matchesWords([tabLabel(tab), tab.url], words)).slice(0, 4)
    .map(tab => ({ kind: 'tab', key: `tab:${tab.id}`, id: tab.id, title: tabLabel(tab), url: tab.url, byAgent: tab.byAgent }));
  const saved = filterBookmarks(bookmarks, query).slice(0, 4)
    .map(bookmark => ({ kind: 'bookmark', key: `bookmark:${bookmark.id}`, id: bookmark.id, title: bookmark.title, url: bookmark.url, note: bookmark.note, byAgent: bookmark.byAgent }));
  const known = new Set([...shown, ...saved].map(row => row.url));
  const visited = visits.filter(visit => !known.has(visit.url) && matchesWords([visit.title, visit.url], words)).slice(0, 5)
    .map(visit => ({ kind: 'visited', key: `visited:${visit.url}`, title: visit.title, url: visit.url, at: visit.at, here: visit.here }));
  return [...shown, ...saved, ...visited, { kind: 'search', key: 'search', text: query }, { kind: 'ask', key: 'ask', text: query }];
}

// The suggestion groups' headings, by row kind.
export const SUGGESTION_GROUPS = Object.freeze({ tab: 'Open tabs', bookmark: 'Bookmarks', visited: 'Visited', search: 'More', ask: 'More' });

// An address at rest in the bar: the host, shown plainly, and the rest.
export function addressAtRest(url) {
  if (!/^https?:\/\//.test(url)) return null;
  const { host, rest } = addressParts(url);
  return host ? { host, rest } : null;
}
