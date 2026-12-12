# Browser quality of life: research

What current browsers do with the everyday details, what Wingman's Browser
panel does today, and what fits a narrow panel beside a chat. It feeds the
three directions in this folder (see [README.md](README.md)). Nothing here
changes `src/`.

Electron is frozen at 44.4.5 (`src/desktop/electron-runtime.json`): every
feature below is checked against what that version already offers.

## Key findings

1. **The page is a native view, and that shapes everything.** Each tab is a
   `WebContentsView` laid over `.browser-stage`; anything the renderer draws
   over the stage is hidden under the page, so today the page is hidden
   while something covers it (`use-stage.js`). Link-hover bubbles,
   address suggestions and star popovers, which every browser draws over the
   page, need one of five techniques (section 2). The choice of technique is
   most of what separates the directions in cost.
2. **The hover status already exists in Electron, for free.** `webContents`
   emits `update-target-url` when the pointer or keyboard focus reaches a
   link. Wingman ignores it today. The same event fires when Wingman's own
   mouse moves over a link, so the panel can show what Wingman is about to
   click, which no other agent browser does.
3. **Electron keeps no browsing history.** It has each tab's back/forward
   list (`navigationHistory.getAllEntries()`), nothing profile-wide.
   Suggestions from history mean Wingman records its own visit list from
   navigation events, beside the bookmarks file. That reads no cookies or
   site data, but it is new data about the user's browsing: retention,
   clearing and whether the model may see it are owner decisions.
4. **Bookmarks need editing, not more storage.** The shared list (user's
   star and the browser tool) is right. Missing today: an edit popover
   (title, note), a visible way to reach bookmarks without the drawer, search
   in the address bar, import from Chrome or Edge, and folders (or tags).
   Chrome's and Firefox's star both open an editor on the second click.
5. **Tabs overflow invisibly today.** The strip is `overflow: hidden` with
   a 56 px minimum per tab: at eight tabs in a 550 px panel a title has
   about 17 px left, and from about nine on the last tabs are cut off and
   only Ctrl+PageDown reaches them. Every browser studied solves this with
   a tab list (Chrome's tab search, Edge's vertical tabs, Arc and Zen's
   sidebar).
6. **Agent browsers converge on the same three controls:** a visible "the
   agent is acting" state on the page, a Take control or pause button that
   the user can press at any time, and a Stop. Wingman has the first and a
   model-initiated hand-off; it lacks a user-initiated takeover.
7. **Small things are missing that users expect:** page zoom (Ctrl+= in a
   page changes Wingman's text size instead), a back-button history list,
   download progress and cancel, more than the latest download, a load
   progress line, and plain-language security states.

## 1. What exists today (origin/next, 4653445)

| Area | Today | Where |
|---|---|---|
| Tabs | Horizontal strip, middle-click closes, Ctrl+T, Ctrl+Shift+T (10 closed tabs), Ctrl+PageUp/Down. Overflow is cut off. 12 tabs in all (M12 plans 8 Wingman-opened per chat, 24 loaded). Each tab knows who opened it (`owner`: user or agent). | `BrowserPanel.jsx` TabStrip; `browser-view.js` (`MAX_TABS`, `setWindowOpenHandler`) |
| Toolbar | Back, Forward, Reload/Stop, address, Find, Star, Bookmarks drawer, Options drawer (Clear browsing data). Tooltips are native `title` attributes. | `BrowserPanel.jsx` |
| Address bar | Free text; `https`/`http` lock or globe; suggestions are the first 50 bookmarks in a native `<datalist>`. Shows the whole URL. | `AddressBar` |
| Bookmarks | One list (`~/.edith/bookmarks.json`, 500 max), title, note, who saved it. Star toggles save/remove (no editor). Drawer lists them, with a filter from 8 on. Host shown beside the title. Browser tool: `bookmarks`, `bookmark`, `remove_bookmark`. | `src/browser/bookmarks.js` |
| Find | Find bar with "n of m", Enter, Shift+Enter, Escape. | `FindBar` |
| Downloads | Straight to Downloads, unique name, no dialog. The panel shows only the latest, one line, Show in folder, dismiss. No cancel. 20 kept. | `trackDownload`, `Downloads` |
| Error pages | Panel's own page by Chromium error code (not found, offline, refused, timeout, certificate, redirects, blocked) with Try again. Crashed page note. | `loadFailure`, `LoadFailed` |
| Right-click | Native menu: open link or image in new tab, copy link/image, edit field, copy, search for selection, back/forward/reload, copy page address. | `src/browser/page-menu.js` |
| Dialogs, certificates | Held in the panel; user chooses certificates. | `page-dialogs.js`, `client-certificates.js` |
| Agent | "Wingman is working in this tab" bar for 4 s after each action; purple dot on the tab; hand-off bar (model-initiated `show` with `wait`) with "I can't do this" and "Done, continue". | `browser-view.js`, `Handoff` |
| Missing | Hover status, page zoom, history, back-history list, load progress, tab list, favicons, download list and cancel, bookmark editing/import, reader view, user-initiated takeover. | |

Two facts that matter for cost:

- The renderer's Content Security Policy is `img-src 'self'`
  (`src/desktop/index.html`). Favicons or page pictures in the panel need a
  policy change or an app-owned image scheme.
- Wingman's input reaches pages through the DevTools protocol
  (`Input.dispatchMouseEvent` in `browser-driver.js`), so Wingman's pointer
  moves fire the same hover events as the user's.

## 2. The overlay problem and its five answers

Every browser draws the link bubble, the omnibox dropdown and the star
popover over the page. In Wingman the page is a native view above the
renderer, so the renderer cannot. The options, cheapest first:

| Technique | How | Good for | Cost and risk |
|---|---|---|---|
| **In-flow strip** | A row above or below the page that pushes it. | Status line, find bar, drawers. | Cheap. Costs page height; a strip that appears and disappears resizes the page, so it must be permanent or appear only on deliberate actions. |
| **Native menu** | Electron `Menu.popup` (already used for right-click). OS-drawn, floats above the page. | Back/forward history list, tab overflow list, bookmark folder menus, the "…" menu. | Cheap. Plain text rows only (no inputs, no second line). |
| **Native popup widgets** | `<select>` and `<datalist>` popups are drawn by Chromium as separate popup windows, so they already float above the page (why today's datalist works). | Today's suggestions. | Free, but unstyled and cannot group or explain rows. |
| **Freeze frame** | When a popover opens, `capturePage()` the tab, show the picture in the stage and take the live page away; restore on close. | Address suggestions, star popover, downloads list, tab list. | Moderate. Needs `img-src` for the picture (a blob or app scheme); the page does not update while the popover is open (fine for seconds). Not usable for the hover bubble (the pointer is in the live page). |
| **Overlay view** | A second, Wingman-owned `WebContentsView` with a transparent background (`setBackgroundColor('#00000000')`), added after the tab view so it draws on top, sized to just the popover. | The hover bubble (Chrome-style, bottom left), any popover over a live page. | Medium to high. One more renderer process and a narrow IPC; must size exactly to the popover so it never takes clicks meant for the page; z-order must be re-asserted whenever a tab view is added. Works in Electron 44 (`addChildView` order, transparent views); needs a spike on Windows and macOS. |

Tooltips are the special case. A native `title` tooltip is drawn by the
operating system and floats above the page, so the toolbar's tooltips can
stay native; a custom HTML tooltip under the toolbar would vanish beneath
the page. The fix for tooltips is their text (name and shortcut: "Back
(Alt+Left). Hold for history") and keyboard access (WCAG 1.4.13: dismissible,
hoverable, persistent). Page `title` tooltips are Chromium's own and appear
over the page; check them in the app on Windows and macOS, since `WebContentsView`
moved to Chromium's views in Electron 30 and no issue was found either way.

## 3. Area by area

### Bookmarks

- **Best browsers.** Chrome and Firefox: the star saves at once and a second
  click opens an editor (name, folder; Firefox adds tags); the editor closes
  when focus leaves ([Chromium bookmarks UX](https://www.chromium.org/user-experience/bookmarks/),
  [Firefox bookmarks](https://support.mozilla.org/kb/bookmarks-firefox),
  [Firefox tags](https://support.mozilla.org/kb/categorizing-bookmarks-make-them-easy-to-find)).
  Chrome's side panel lists bookmarks with a sort menu that changes only the
  view ([Chrome Unboxed](https://chromeunboxed.com/chrome-power-bookmarks-will-give-you-more-ways-to-sort-your-bookmarks-than-before/)).
  The address bar searches bookmarks (`@bookmarks` since Chrome 108,
  [9to5Google](https://9to5google.com/2022/12/06/chrome-search-history-bookmarks/)).
  Import takes another browser's bookmarks or an HTML file in the Netscape
  format every browser exports ([Chrome import](https://support.google.com/chrome/answer/96816),
  [format](https://msdn.microsoft.com/en-us/ie/aa753582(v=vs.85))).
- **Fits the panel.** A bookmarks bar costs 30 px of a short panel; it is
  worth it only for a handful of favourites. Search through the address bar
  serves more people with no extra row. Folders are heavy in a narrow panel;
  a single level of folders, or tags in the note, is enough.
- **Wingman specifics.** The agent shares the list, so the note matters more
  than in a browser: "Room bookings; sign in with the work account" tells
  Wingman when to use a site. Show who saved each bookmark (exists) and let
  the user edit Wingman's notes. "Recently saved" is the list's natural
  order (newest first).
- **Rules.** Import must keep only address (without credentials), title and
  folder; never cookies or passwords, even when the source browser offers
  them. Reading Chrome's or Edge's `Bookmarks` JSON file from the user's
  profile is reading another app's data: do it only on the user's click,
  parse only the bookmarks file, and prefer the exported HTML file. Folder
  support changes `bookmarks.json` (version 2) and the browser tool's
  `bookmark` operation (an optional folder).

### Link hover, tooltips and menus

- **Best browsers.** Chrome, Edge, Arc and Zen: a bubble at the bottom left
  of the page with the link's address, moving to the right when the pointer
  nears it. Safari: an optional status bar ([Apple](https://support.apple.com/guide/safari/ibrw1012/mac)).
  Vivaldi: a status bar or overlay with the link, the page's load state
  ("Connecting", "Waiting for…") and a zoom control ([Vivaldi](https://help.vivaldi.com/status-bar/)).
  Arc's Peek previews a link without leaving the page
  ([Arc](https://resources.arc.net/hc/en-us/articles/19335302900887-Peek-Preview-Sites-From-Pinned-Tabs)).
  Tab hover cards in Chrome show the title, host and memory use
  ([9to5Google](https://9to5google.com/2023/11/07/chrome-tab-memory-usage/)).
- **Fits the panel.** The address is what matters, especially the host:
  show the host in ink and the path in the muted colour, truncated in the
  middle, never the end of the host. A status line under the page (Vivaldi,
  Safari) is the cheap way; the floating bubble needs the overlay view.
- **Wingman specifics.** Show where Wingman's pointer is going too ("Wingman
  is clicking → facilities.example/bookings/new"), distinguished from the
  user's hover. A link that leaves the site, or one whose text names a
  different host than its address, can be flagged in words ("Opens
  other.example").
- **Electron.** `update-target-url` (all versions). Peek-style previews
  would need a temporary extra tab: doubtful value in a panel already beside
  a chat.

### Address bar

- **Best browsers.** One field for addresses and searches to remove a
  decision ([Chromium omnibox](https://chromium.org/user-experience/omnibox)).
  Suggestions from history, bookmarks and open tabs ("Switch to tab").
  Safari and Chrome show the host only until the field is focused
  ([Safari "Show full website address"](https://support.apple.com/guide/safari/ibrw1075/mac));
  Firefox long debated trimming `https://` ([bug 1067293](https://bugzilla.mozilla.org/show_bug.cgi?id=1067293)).
  Chrome replaced the padlock with a neutral "tune" icon in Chrome 117
  because the padlock was read as "trustworthy" while most phishing pages use
  HTTPS; it still says "Not secure" for HTTP
  ([9to5Google](https://9to5google.com/2023/05/02/chrome-https-lock-icon/),
  [Scott Helme](https://scotthelme.co.uk/goodbye-old-friend/)).
- **Fits the panel.** Show the host plainly at rest (a 550 px panel cannot
  show long URLs anyway), the full address on focus. Drop the green padlock;
  say "Not secure" in words for HTTP and for certificate errors. Group
  suggestions: open tabs of this chat, bookmarks, recent pages, then "Search
  for …". Each row: title and host, like bookmarks.
- **Wingman specifics.** A row "Ask Wingman: …" for text that is not an
  address is tempting; keep it out of the browser's bar in directions A and
  B (it blurs where the typing goes), offer it in C only as the last row.
- **Electron and rules.** See section 4 for history. Open-tab suggestions
  are this chat's tabs only (#808).

### Tabs in a narrow panel

- **Best browsers.** Edge's vertical tabs collapse to a favicon rail and show
  titles on hover ([Edge](https://www.microsoft.com/edge/features/vertical-tabs),
  [preview notes](https://techcommunity.microsoft.com/t5/articles/vertical-tabs-preview-now-available-in-the-canary-and-dev/m-p/1823751)).
  Zen's compact mode hides the sidebar and toolbar until the pointer reaches
  the edge ([Zen](https://docs.zen-browser.app/user-manual/compact-mode)).
  Chrome's tab search lists open and recently closed tabs
  ([Chrome Unboxed](https://chromeunboxed.com/chrome-tab-search-recently-closed)).
  Memory Saver unloads background tabs, which stay on the strip and reload
  on click ([Chrome developers](https://developer.chrome.com/blog/memory-and-energy-saver-mode)).
- **Fits the panel.** At 550 px, six horizontal tabs of 90 px are the
  limit. Above that, either a "+3" overflow button that opens the list (a
  native menu is enough), or vertical tabs. Vertical tabs take 160 to 200 px
  of a 550 px panel: only worth it collapsed to an icon rail, which without
  favicons is a column of letters. Unloaded tabs (M12) keep their title in
  italics and say "Reloads when opened" in the list.
- **Wingman specifics.** Tabs already know who opened them. Since the 8-tab
  budget is Wingman's, the list can show "Wingman's tabs 5 of 8" and "Yours".
- **Electron.** Favicons: `page-favicon-updated` gives the icon's address,
  but fetching it is a request in the shared profile and the renderer may
  not load images (CSP). A monochrome letter tile from the host costs
  nothing and fits the black-and-white look; real favicons are a later,
  flagged step (main process fetches without cookies, `nativeImage`
  re-encodes, an app scheme serves it).

### Find, zoom, reader view

- **Find.** Exists and is good. Add: match case, and keep the field's text
  per tab. Chrome-style tick marks on the scrollbar are Chromium's own and
  already appear.
- **Zoom.** Every browser has per-site zoom (Ctrl+=, Ctrl+-, Ctrl+0) with a
  magnifier in the address bar while not at 100 %. Wingman today sends
  Ctrl+= in a page to the app's text size. `webContents.setZoomLevel` and
  the `zoom-changed` event exist; Chromium keeps zoom per host within a
  session. Cheap, and the most-asked-for missing basic.
- **Reader view.** Safari and Firefox have it; Chrome puts reading mode in
  its side panel beside the page ([Chrome](https://support.google.com/chrome/answer/14218344)).
  Wingman would need Readability (a pure-JS library) in an isolated world,
  and a place to show the text (the artifact session is the safe one).
  Costly for a feature the agent largely replaces ("summarise this page").
  Marked doubtful.

### Downloads

- **Best browsers.** Chrome replaced the bottom bar with a toolbar button
  and a list of the last 24 hours, with pause, resume, cancel and retry
  ([9to5Google](https://9to5google.com/2023/08/02/chrome-download-tray-bar/),
  [MacRumors](https://www.macrumors.com/2023/08/02/chrome-mac-downloads-revamp/)).
- **Fits the panel.** A toolbar button with a ring while a download runs,
  opening a short list (the last 20 already kept): name, size, from which
  host, Open, Show in folder, Cancel, and "Saved by Wingman" when the agent
  downloaded it.
- **Electron.** `DownloadItem` has `pause`, `resume`, `cancel`. Opening a
  downloaded file runs another program: keep "Open" to file types Windows
  considers documents, or only "Show in folder" (safer default).

### Back/forward, reload, progress, error pages

- **Back history.** Firefox and Chrome open the tab's history on a long
  press or right-click of Back ([Mozilla support](https://support.mozilla.org/questions/1297458)).
  Electron 44 has `navigationHistory.getAllEntries()` and `goToIndex()`
  ([Electron](https://electronjs.org/docs/latest/tutorial/navigation-history));
  a native menu shows it. Cheap.
- **Progress.** Electron reports start, DOM ready and stop, not a percentage.
  A thin line under the toolbar that moves in stages (start, response, DOM
  ready, done) is honest; Vivaldi turns the address field into the bar.
- **Reload states.** Reload becomes Stop while loading (exists). Add "Reload
  without cache" on Shift+click (`reloadIgnoringCache`).
- **Error pages.** Wingman's own pages exist and are good. Add the host in
  large type, a "Go back" beside "Try again", and for Wingman's tabs, what
  Wingman will do ("Wingman will try another source"). A certificate error
  never gets a "Proceed anyway" (unchanged rule).

### Keyboard shortcuts

Today: Ctrl+L, Ctrl+T, Ctrl+Shift+T, Ctrl+W, Ctrl+F, Ctrl+R/F5,
Alt+Left/Right, Ctrl+PageUp/Down. Add: Ctrl+= / Ctrl+- / Ctrl+0 for page zoom
while the page or panel has focus (the app's text size keeps its keys
elsewhere), Ctrl+D to bookmark (opens the editor), Ctrl+Shift+A for the tab
list, Ctrl+Shift+O for bookmarks, Shift+F5 for a hard reload, Esc to stop a
load. Help lists them with the app's (`src/desktop/shortcuts.js`).

### Wingman driving the page, and the hand-off

- **Agent products.** Atlas: a notice with "Take control" and "Stop" while
  the agent acts, and the user can pause, take over and hand back at any
  time ([OpenAI](https://openai.com/index/introducing-chatgpt-atlas/),
  [Simon Willison](https://simonwillison.net/b/9060),
  [MIT AI Agent Index](https://aiagentindex.mit.edu/2025/chatgpt-atlas)).
  Comet tints the browser while the agent runs, shows its action trace in
  the sidebar and has a Stop ([MIT AI Agent Index](https://aiagentindex.mit.edu/2025/comet),
  [Perplexity](https://hub-prod.perplexity.ai/hub/blog/comet-assistant-puts-you-in-control)).
  Edge's Copilot Mode promises "clear visual cues" when it acts
  ([Microsoft](https://blogs.windows.com/msedgedev/2025/07/28/introducing-copilot-mode-in-edge-a-new-way-to-browse-the-web/)).
  Claude in Chrome works in its own tab group and asks before risky actions
  ([Anthropic](https://support.claude.com/en/articles/12012173-using-claude-in-chrome-safely)).
- **Fits the panel and the look.** No tints or glows (the owner rejects
  flashy). The existing purple dot and bar are enough to say "working";
  what is missing is *what* it is doing ("Typing in Email", "Clicking Book
  08:00–12:00") and a **Take over** button that pauses Wingman in that tab
  until the user hands it back with a note. A ring around the element
  Wingman acts on would be drawn inside the page (an isolated-world style),
  which is visible to the page's own layout: keep it out, or use the
  overlay view.
- **Electron and rules.** Take over needs a pause in the browser tool's
  dispatch for that tab (a frame-policy hook, not a second loop); input
  still flows through DevTools, so the user's keyboard is never taken.

## 4. History suggestions: how, without stored site data

Electron documents only per-tab navigation history
([Electron](https://electronjs.org/docs/latest/tutorial/navigation-history)); the
profile has no history database Wingman could query, and reading Chromium's
files in `~/.edith/browser` would be reading stored browser data in any case.

Proposal, the same for every direction:

- On each `did-navigate` of a top-level page, Wingman appends
  `{ url without credentials, title (plain line), host, time, chat id, who navigated }`
  to its own visit list, `~/.edith/browser-visits.json`, beside
  `bookmarks.json` (same atomic writer, same plain-line cleaning). Nothing is
  read from the page, cookies or storage.
- Capped (for example 5,000 visits or 90 days, whichever is smaller);
  "Clear browsing data" clears it with the profile (bookmarks stay).
- Suggestions rank by visits and recency (Firefox's "frecency"); the panel
  asks the main process for matches; the list never reaches the renderer
  whole.
- Never in diagnostics. Not given to the model in this proposal; whether the
  browser tool may search it (and only its own chat's visits, or all) is an
  owner question, since profile sharing makes history cross chats.
- Flag: this is new stored data about the user's browsing. Cheap to build;
  the cost is the privacy decision, not the code.

## 5. Feasibility in Electron 44.4.5

| Feature | API | Verdict |
|---|---|---|
| Hover status | `update-target-url` | Cheap |
| Back history list | `navigationHistory.getAllEntries`, `goToIndex`, `Menu.popup` | Cheap |
| Page zoom | `setZoomLevel`, `zoom-changed` | Cheap |
| Download cancel/pause | `DownloadItem` | Cheap |
| Hard reload | `reloadIgnoringCache` | Cheap |
| Load progress (stages) | `did-start-loading`, `did-navigate`, `dom-ready`, `did-stop-loading` | Cheap, not a true percentage |
| Freeze frame | `capturePage` + CSP `img-src` for an app scheme or blob | Moderate |
| Overlay view | transparent `WebContentsView`, `addChildView` order | Medium-high, needs a spike |
| Favicons | `page-favicon-updated`, main-process fetch without cookies, `nativeImage` | Medium, flagged (requests in the profile, CSP) |
| Tab thumbnails | `capturePage` | Moderate; little value in a panel |
| History | Wingman's own visit list | Cheap code, owner decision |
| Bookmark import | parse exported HTML; optionally Chrome/Edge `Bookmarks` JSON on click | Moderate, flagged |
| Reader view | Readability in an isolated world, shown in the artifact session | Costly, doubtful |
| Link preview (Peek) | an extra temporary tab | Doubtful in a panel |
| User takeover | pause in tool dispatch for a tab (frame policy) | Medium |

None needs a newer Electron.

## Sources

- Chromium, bookmarks UX: https://www.chromium.org/user-experience/bookmarks/
- Chromium, omnibox UX: https://chromium.org/user-experience/omnibox
- Google, Chrome bookmarks help: https://support.google.com/chrome/answer/188842
- Google, import bookmarks: https://support.google.com/chrome/answer/96816
- Microsoft, Netscape bookmark file format: https://msdn.microsoft.com/en-us/ie/aa753582(v=vs.85)
- 9to5Google, @bookmarks @history @tabs in Chrome 108: https://9to5google.com/2022/12/06/chrome-search-history-bookmarks/
- 9to5Google, Chrome drops the lock icon: https://9to5google.com/2023/05/02/chrome-https-lock-icon/
- Scott Helme, goodbye padlock: https://scotthelme.co.uk/goodbye-old-friend/
- Chrome Unboxed, bookmarks side panel sorting: https://chromeunboxed.com/chrome-power-bookmarks-will-give-you-more-ways-to-sort-your-bookmarks-than-before/
- Chrome Unboxed, tab search with recently closed: https://chromeunboxed.com/chrome-tab-search-recently-closed
- Chrome developers, Memory and Energy Saver: https://developer.chrome.com/blog/memory-and-energy-saver-mode
- Chrome developers, tab discarding: https://developer.chrome.com/blog/tab-discarding/
- 9to5Google, tab hover cards with memory: https://9to5google.com/2023/11/07/chrome-tab-memory-usage/
- 9to5Google, Chrome download tray: https://9to5google.com/2023/08/02/chrome-download-tray-bar/
- MacRumors, Chrome downloads revamp: https://www.macrumors.com/2023/08/02/chrome-mac-downloads-revamp/
- Google, Chrome reading mode: https://support.google.com/chrome/answer/14218344
- Microsoft, Edge vertical tabs: https://www.microsoft.com/edge/features/vertical-tabs
- Microsoft Tech Community, vertical tabs preview: https://techcommunity.microsoft.com/t5/articles/vertical-tabs-preview-now-available-in-the-canary-and-dev/m-p/1823751
- Mozilla, bookmarks in Firefox: https://support.mozilla.org/kb/bookmarks-firefox
- Mozilla, bookmark tags: https://support.mozilla.org/kb/categorizing-bookmarks-make-them-easy-to-find
- Mozilla support, back button history: https://support.mozilla.org/questions/1297458
- Mozilla, omit https:// (bug 1067293): https://bugzilla.mozilla.org/show_bug.cgi?id=1067293
- Apple, Safari status bar: https://support.apple.com/guide/safari/ibrw1012/mac
- Apple, Safari full website address: https://support.apple.com/guide/safari/ibrw1075/mac
- MacRumors, Safari compact tab bar: https://www.macrumors.com/how-to/safaris-compact-tab-bar-back-on-mac-and-ipad/
- Vivaldi, status bar: https://help.vivaldi.com/status-bar/
- Arc, Peek: https://resources.arc.net/hc/en-us/articles/19335302900887-Peek-Preview-Sites-From-Pinned-Tabs
- Arc, multitasking and the command bar: https://start.arc.net/master-multitasking
- Zen, compact mode: https://docs.zen-browser.app/user-manual/compact-mode
- OpenAI, ChatGPT Atlas: https://openai.com/index/introducing-chatgpt-atlas/
- Simon Willison on Atlas agent mode: https://simonwillison.net/b/9060
- MIT AI Agent Index, Atlas: https://aiagentindex.mit.edu/2025/chatgpt-atlas
- MIT AI Agent Index, Comet: https://aiagentindex.mit.edu/2025/comet
- Perplexity, Comet assistant controls: https://hub-prod.perplexity.ai/hub/blog/comet-assistant-puts-you-in-control
- Microsoft, Copilot Mode in Edge: https://blogs.windows.com/msedgedev/2025/07/28/introducing-copilot-mode-in-edge-a-new-way-to-browse-the-web/
- Anthropic, using Claude in Chrome safely: https://support.claude.com/en/articles/12012173-using-claude-in-chrome-safely
- Electron, webContents (`update-target-url`): https://www.electronjs.org/docs/latest/api/web-contents
- Electron, navigation history: https://electronjs.org/docs/latest/tutorial/navigation-history
- Electron, migrating to WebContentsView (transparent backgrounds): https://electronjs.org/blog/migrate-to-webcontentsview
- Electron, BaseWindow (child view order): https://electronjs.org/docs/latest/api/base-window
- W3C, WCAG 2.2 Understanding 1.4.13 Content on Hover or Focus: https://www.w3.org/WAI/WCAG22/Understanding/content-on-hover-or-focus

Where a source is press coverage of a feature launch, current behaviour may
have moved on; the design conclusions do not depend on the exact version.
