// window.orion.browser: Orion's browser (the Browser panel). Tab ids,
// addresses and bounds are checked here and again in main; a page in the
// browser has no bridge at all.
import { arg, chat, method, tab, v } from './declare.js';

// The panel names the bot it was drawn for when an action has no tab id.
// An older caller can still address the current view without that check.
const inView = chat({ optional: true });
const clearProfile = [inView, arg('ownBrowser', v.boolean(), { optional: true })];

export default [
  // { tabs: [{ id, title, url, loading, canGoBack, canGoForward, agent, crashed, bookmark, dialog,
  // failed, certificate, handoff, byAgent, unloaded, link, zoom, loadStage }], activeTabId,
  // downloads }
  method('browser.state', 'browser:state', {
    doc: { table: 'browser', returns: '`BrowserView`', notes: 'Same payload as the `browser-state` event.' },
  }),
  // A new tab; an empty address opens a blank one. Resolves the tab id.
  method('browser.open', 'browser:open', {
    params: [arg('address', v.string({ max: 4096 }), { default: '' }), inView],
    invalid: 'Invalid address.',
    doc: {
      table: 'browser',
      returns: 'tab id',
      notes: 'A new tab, shown. Empty: a blank tab. `address` is a web address or text to search for (at most 4,096 characters). It belongs to the chat in view. The user\'s tabs have no per-chat limit (Orion\'s 8 per chat do not count them).',
    },
  }),
  // A web address, or text to search for.
  method('browser.navigate', 'browser:navigate', {
    params: [tab(), arg('address', v.string({ max: 4096 }))],
    invalid: 'Invalid address.',
    doc: {
      table: 'browser',
      returns: 'the URL opened',
      notes: 'Only `http`, `https` and `about:blank` are ever loaded; anything else becomes a search.',
    },
  }),
  method('browser.back', 'browser:back', {
    params: [tab()],
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: '`activate` makes the tab the shown one. `reload` of a tab whose page did not load (`failed`) tries that address again.',
    },
  }),
  method('browser.forward', 'browser:forward', {
    params: [tab()],
    doc: { table: 'browser', joinPrevious: true },
  }),
  method('browser.reload', 'browser:reload', {
    params: [tab()],
    doc: { table: 'browser', joinPrevious: true },
  }),
  method('browser.stop', 'browser:stop', { params: [tab()], doc: { table: 'browser', joinPrevious: true } }),
  method('browser.close', 'browser:close', {
    params: [tab()],
    doc: { table: 'browser', joinPrevious: true },
  }),
  method('browser.activate', 'browser:activate', {
    params: [tab()],
    doc: { table: 'browser', joinPrevious: true },
  }),
  // Reloads without the browser's cache (Shift with Reload).
  method('browser.reloadFresh', 'browser:reload-fresh', {
    params: [tab()],
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: 'Reloads without the browser\'s cache (Shift with Reload, Ctrl+Shift+R or Shift+F5 in a page).',
    },
  }),
  // Zooms the page ('in', 'out' or 'reset'); the level is kept per site. Resolves the percent.
  method('browser.zoom', 'browser:zoom', {
    params: [tab(), arg('direction', v.oneOf('in', 'out', 'reset'))],
    invalid: 'Invalid page zoom.',
    doc: {
      table: 'browser',
      returns: 'percent',
      notes: 'Zooms the page `\'in\'`, `\'out\'` or `\'reset\'` (to 100 %), in the steps other browsers use (25 % to 500 %). Chromium keeps the level per site in the browser\'s profile while Orion runs, so every tab of that site follows; it is not kept after Orion quits. Ctrl+= / Ctrl+- / Ctrl+0 (and Ctrl with the mouse wheel) in a page zoom the page, not Orion\'s text.',
    },
  }),
  // The tab's Back or Forward history as a native menu. Resolves how many pages it lists.
  method('browser.historyMenu', 'browser:history-menu', {
    params: [tab(), arg('direction', v.oneOf('back', 'forward'))],
    invalid: 'Invalid history direction.',
    doc: {
      table: 'browser',
      returns: 'number',
      notes: 'Opens a native menu of the tab\'s pages before (`\'back\'`) or after (`\'forward\'`) the shown one, nearest first, at most 15; choosing one goes there. Resolves how many it lists (`0`: no menu opened).',
    },
  }),
  // Every tab of the chat in view as a native menu (the "+n" past the strip's room).
  method('browser.tabMenu', 'browser:tab-menu', {
    params: [inView],
    doc: {
      table: 'browser',
      returns: 'number',
      notes: 'Opens a native menu of every tab of the chat in view (title, host, `· Orion` for Orion\'s, "(reloads when opened)" for an unloaded one), the shown one checked; choosing one shows it. The panel opens it on a right-click of "+n" (a click opens the Library).',
    },
  }),
  // Opens the tab closed last again. Resolves its tab id, or null.
  method('browser.reopen', 'browser:reopen', {
    params: [inView],
    doc: {
      table: 'browser',
      returns: 'tab id or `null`',
      notes: 'Opens the tab closed last again (the last 10 closed are remembered while Orion runs). `null` when none is left.',
    },
  }),
  // Finds text in a tab's page: a new search (next false), or the next match forward or back.
  // Matches arrive as browser-find events.
  method('browser.find', 'browser:find', {
    params: [tab(), arg('text', v.string({ min: 1, max: 200 })), arg('forward', v.boolean(), { default: true }), arg('next', v.boolean(), { default: false })],
    invalid: 'Invalid find.',
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: 'Find in page (at most 200 characters, case ignored). `next` moves to the next (`forward`) or previous match of the same text; otherwise a new search starts. Matches arrive as `browser-find` events.',
    },
  }),
  method('browser.stopFind', 'browser:find-stop', {
    params: [tab()],
    doc: { table: 'browser', returns: '`true`', notes: 'Ends find in page, keeping the match selected.' },
  }),
  // Where the panel shows the active tab, in window coordinates; null hides it.
  method('browser.setBounds', 'browser:bounds', {
    params: [arg('bounds', v.bounds(), { shape: ['bounds'] })],
    invalid: 'Invalid browser bounds.',
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: '`{ x, y, width, height }` (whole pixels inside the window\'s content, at least 50 x 50): where the shown tab\'s page is drawn. `null` hides it; the tab keeps running out of sight. The page is a native layer above the app\'s own content, so send `null` while anything is drawn over the page area.',
    },
  }),
  // Answers a page's alert, confirm or prompt: OK (true) or Cancel, with a prompt's text. Resolves
  // false when that dialog is no longer waiting.
  method('browser.answerDialog', 'browser:dialog', {
    params: [tab(), arg('accept', v.boolean()), arg('text', v.nullOr(v.string({ max: 2000 })), { default: null })],
    invalid: 'Invalid dialog answer.',
    doc: {
      table: 'browser',
      returns: 'boolean',
      notes: 'Answers the tab\'s waiting page dialog: OK (`true`) or Cancel, with a prompt\'s text (at most 2,000 characters). `false` when none is waiting.',
    },
  }),
  // Answers a site's request for a client certificate (a smart card, or one installed on this
  // computer): the place of the chosen one among the request's choices, or null to continue without
  // one. Resolves false when that request is no longer waiting.
  method('browser.chooseCertificate', 'browser:certificate', {
    params: [tab(), arg('requestId', v.string({ pattern: 'CERTIFICATE_REQUEST_ID' })), arg('index', v.nullOr(v.integer({ min: 0, max: 49 })), { default: null })],
    invalid: 'Invalid certificate choice.',
    doc: {
      table: 'browser',
      returns: 'boolean',
      notes: 'Answers a site\'s request for a client certificate (a smart card\'s, or one installed on this computer): `index` is the chosen one\'s place in the request\'s `choices`, `null` continues without a certificate. `false` when that request is no longer waiting. Only the user answers; the browser tool cannot.',
    },
  }),
  // Hands back a tab Orion handed to the user: done (true) or "I can't do this" (false). Resolves
  // false when no hand-off is waiting there.
  method('browser.handoff', 'browser:handoff', {
    params: [tab(), arg('done', v.boolean())],
    invalid: 'Invalid hand-off answer.',
    doc: {
      table: 'browser',
      returns: 'boolean',
      notes: 'Hands back a tab Orion handed to the user (`tab.handoff`): `done` `true` is "Done, continue", `false` is "I can\'t do this". `false` when no hand-off is waiting there.',
    },
  }),
  // The user takes a tab over: Orion's operations there wait (#848).
  method('browser.takeOver', 'browser:take-over', {
    params: [tab()],
    doc: {
      table: 'browser',
      returns: 'boolean',
      notes: 'Take over (#848): Orion pauses in the tab; its next operations there (and `close_tab`, `show`) wait until `handBack`, the hand-off limit (10 minutes, then they report that nothing was done), the tab closing or Stop. Its other tabs go on. `false` when the tab is already the user\'s or a hand-off waits there.',
    },
  }),
  // The user hands it back, with an optional note for Orion (at most 500 characters).
  method('browser.handBack', 'browser:hand-back', {
    params: [tab(), arg('note', v.string({ max: 500 }), { default: '' })],
    invalid: 'Invalid note.',
    doc: {
      table: 'browser',
      returns: 'boolean',
      notes: 'Ends a take-over. `note`: optional, one plain line of at most 500 characters, for Orion: the operation that waited gets it in its result\'s `taken_over` (`{ by, handed_back, paused_ms, note? }`). When none waited, it is the user\'s message in the tab\'s own chat and no other (`chats.handBackNote` in main): a running task reads it before its next step (a `follow-up` event, as `updateTask`); an idle chat shows it queued (`follow-up` with `next: true`) and sends it in front of the user\'s next message, without starting a turn by itself. It never reaches diagnostics. `false` when the tab is not taken over.',
    },
  }),
  // Signs out of every site in the active profile.
  method('browser.clearData', 'browser:clear-data', {
    params: clearProfile,
    invalid: 'Invalid browser profile.',
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: 'Clears the selected browser profile\'s site data, cache, history and timelines, then reloads its tabs. Other profiles are unaffected.',
    },
  }),
  // Orion's list of visited pages, newest first: [{ url, title, at, by, here }] (#848).
  method('browser.history', 'browser:history', {
    params: [arg('query', v.string({ max: 200 }), { default: '' }), arg('limit', v.integer({ min: 1, max: 200 }), { default: 50 }), inView],
    invalid: 'Invalid history request.',
    doc: {
      table: 'browser',
      returns: '`Visit[]`',
      notes: 'Pages visited in the active browser profile (#848, `src/browser/visits.js`, `{dataDir}/browser-visits.json` for the shared profile or `visits.json` beside a bot\'s profile), newest first, one entry a page, with every word of `query` (at most 200 characters) in the title or address; `limit` 1 to 200. Built from navigation events in the chats\' tabs (not a run\'s), never from the profile\'s stored site data; kept 90 days. For the Library and the address bar\'s suggestions only: the browser tool cannot read it and diagnostics never get it.',
    },
  }),
  // Forgets the visited pages.
  method('browser.clearHistory', 'browser:history-clear', {
    params: clearProfile,
    invalid: 'Invalid browser profile.',
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: 'Forgets visited pages and timelines for the active profile, including recently closed tabs. Site sign-ins stay.',
    },
  }),
  // The chat in view's browsing, newest first: [{ at, kind, by, tab, url, title, open }].
  method('browser.timeline', 'browser:timeline', {
    params: [inView],
    doc: {
      table: 'browser',
      returns: '`TimelineEntry[]`',
      notes: 'The chat in view\'s browsing, newest first (at most 60, in memory only; it goes with the chat and with `clearData`/`clearHistory`).',
    },
  }),
  method('browser.showDownload', 'browser:show-download', {
    params: [arg('downloadId', v.string({ pattern: 'DOWNLOAD_ID' }))],
    invalid: 'Invalid download.',
    doc: {
      table: 'browser',
      returns: '`true`',
      notes: 'Shows a finished download in its folder. The renderer never sees or sends a path.',
    },
  }),
  // Stops a download still in progress. Resolves false when it had already ended.
  method('browser.cancelDownload', 'browser:cancel-download', {
    params: [arg('downloadId', v.string({ pattern: 'DOWNLOAD_ID' }))],
    invalid: 'Invalid download.',
    doc: {
      table: 'browser',
      returns: 'boolean',
      notes: 'Stops a download of this chat\'s that is still in progress. `false` when it had already ended.',
    },
  }),
  // Bookmarks: pages saved for later, by the user or by Orion, newest first: [{ id, url, title,
  // note, folder, by: 'user'|'agent' }].
  method('browser.bookmarks', 'browser:bookmarks', {
    doc: {
      table: 'browser',
      returns: '`Bookmark[]`',
      notes: 'The pages saved for later (`src/browser/bookmarks.js`, `{dataDir}/bookmarks.json`), newest first, at most 500. Same payload as the `browser-bookmarks` event.',
    },
  }),
  // Saves the page a tab shows. Resolves the bookmark.
  method('browser.addBookmark', 'browser:bookmark-add', {
    params: [tab()],
    doc: {
      table: 'browser',
      returns: '`Bookmark`',
      notes: 'Saves the page the tab shows (its address without any user name or password, and its title). Rejects for a blank tab. Saving a saved page again keeps its bookmark.',
    },
  }),
  // The star's editor: { title?, note?, folder? } as plain text. Resolves the bookmark.
  method('browser.updateBookmark', 'browser:bookmark-update', {
    params: [arg('bookmarkId', v.string({ pattern: 'BOOKMARK_ID' })), arg('fields', v.bookmarkFields())],
    invalid: 'Invalid bookmark change.',
    doc: {
      table: 'browser',
      returns: '`Bookmark`',
      notes: 'The star\'s editor: `fields` is `{ title?, note?, folder? }`, plain text of at most 200, 300 and 60 characters; one left out stays as it was, an empty title becomes the site\'s host, an empty folder is none.',
    },
  }),
  // Imports an exported bookmarks file the user chooses in Orion's file window. Resolves { added,
  // existing, unusable, over_limit }, or null.
  method('browser.importBookmarks', 'browser:bookmark-import', {
    doc: {
      table: 'browser',
      returns: '`{ added, existing, unusable, over_limit }` or `null`',
      notes: 'Opens main\'s file window for an exported bookmarks file (HTML, the format every browser exports; at most 10 MB) and adds its links: address without user name or password, web addresses only, title and folder; nothing else in the file is kept. Addresses already saved are skipped (`existing`), as are other schemes (`unusable`) and those past 500 bookmarks (`over_limit`). `null` when the user chose no file. The path never reaches the renderer.',
    },
  }),
  // Resolves false when that bookmark is no longer saved.
  method('browser.removeBookmark', 'browser:bookmark-remove', {
    params: [arg('bookmarkId', v.string({ pattern: 'BOOKMARK_ID' }))],
    invalid: 'Invalid bookmark.',
    doc: { table: 'browser', returns: 'boolean', notes: '`false` when that bookmark is no longer saved.' },
  }),
  // Opens a bookmark in the tab on display when that is blank, else in a new tab. Resolves the tab
  // id.
  method('browser.openBookmark', 'browser:bookmark-open', {
    params: [arg('bookmarkId', v.string({ pattern: 'BOOKMARK_ID' })), inView],
    invalid: 'Invalid bookmark.',
    doc: {
      table: 'browser',
      returns: 'tab id',
      notes: 'Opens the bookmark\'s address, in the shown tab while that is a blank tab of the user\'s, else in a new tab. The address comes from the saved list, not from the renderer.',
    },
  }),
];
