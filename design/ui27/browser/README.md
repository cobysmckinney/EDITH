# Browser quality of life: three directions

Mockups for a large quality-of-life upgrade of Wingman's Browser panel,
for the owner to pick one direction. They build on board M12 (the Browser
panel per chat, [../m12-browser-per-chat.html](../m12-browser-per-chat.html)),
which stays the baseline: one panel per chat, Browser and Files, shared
profile and bookmarks, 8 Wingman-opened tabs per chat and 24 loaded.

The research behind them, with sources and what Electron 44.4.5 allows, is in
[RESEARCH.md](RESEARCH.md). Nothing here changes `src/`; no behaviour was
built or tested. Sites, people and chats are invented (`.example` domains).

## Viewing

Open [index.html](index.html) through a local web server from the repository
root (the boards load `../../../src/desktop/style.css`). Light or dark follows
the system; the switch at the top of each board overrides it. Each board has
the same nine scenes, numbered alike for comparison:

1. at rest, 2. bookmarks, 3. hovering a link, 4. the address bar,
5. find (and zoom), 6. many tabs and unloaded tabs, 7. downloads,
8. error pages, 9. Wingman driving and the hand-offs.

Screenshots (`screenshots/`), per direction: the whole board at 1280 px in
light and dark, and scene 1 alone at 1280 and 480 px in both:

| Direction | Board (1280) | Scene 1 (1280) | Scene 1 (480) |
|---|---|---|---|
| A Classic, made solid | [light](screenshots/a-classic-light-1280.png) · [dark](screenshots/a-classic-dark-1280.png) | [light](screenshots/a-classic-main-light-1280.png) · [dark](screenshots/a-classic-main-dark-1280.png) | [light](screenshots/a-classic-main-light-480.png) · [dark](screenshots/a-classic-main-dark-480.png) |
| B Compact | [light](screenshots/b-compact-light-1280.png) · [dark](screenshots/b-compact-dark-1280.png) | [light](screenshots/b-compact-main-light-1280.png) · [dark](screenshots/b-compact-main-dark-1280.png) | [light](screenshots/b-compact-main-light-480.png) · [dark](screenshots/b-compact-main-dark-480.png) |
| C Wingman-first | [light](screenshots/c-wingman-light-1280.png) · [dark](screenshots/c-wingman-dark-1280.png) | [light](screenshots/c-wingman-main-light-1280.png) · [dark](screenshots/c-wingman-main-dark-1280.png) | [light](screenshots/c-wingman-main-light-480.png) · [dark](screenshots/c-wingman-main-dark-480.png) |

To regenerate them (Node 22+ and Chrome; Chrome's path can be set in `CHROME`):

```
node design/ui27/browser/tools/shoot.mjs                       # every direction
node design/ui27/browser/tools/shoot.mjs c-wingman             # one
node design/ui27/browser/tools/shoot.mjs --scenes --out=<dir>  # also every scene, both widths
```

The boards use the desktop's real stylesheet and the kit of the UI 27
boards (`../kit.js`, `../ui27.css`); `bkit.js` and `browser.css` add the
browser pieces (classes start with `b-`), with the same colour tokens and
nothing new.

## The one constraint that separates them

The page is a native view above the app. Nothing the app draws can sit on
top of it, which is why every browser's floating details (the link bubble,
the address dropdown, the star popover) need a technique here
(RESEARCH.md, section 2). Each direction answers it differently:

- **A** keeps a status line under the page and opens popovers over a **still
  picture** of the page.
- **B** adds a **second view** that Wingman draws over the live page, as
  Chrome does.
- **C** draws **nothing over the page**: the Library takes the page's place,
  editors are strips that push it, an activity line sits under it.

## The directions

**A. Classic, made solid** ([a-classic.html](a-classic.html)). The browser
everyone knows, done properly at 530 px: readable tabs with a "+n" list,
the site shown plainly in the address, suggestions from this chat's tabs,
bookmarks and visited pages, a bookmarks bar with folders, a star that opens
an editor, a status line for link addresses, loading, zoom and downloads.

**B. Compact** ([b-compact.html](b-compact.html)). The page gets almost the
whole panel: tabs become a 44 px rail of site letters (titles on demand), and
one command field (Ctrl+L) finds addresses, tabs, bookmarks, history,
downloads and actions. The link bubble, find, the palette and Wingman's ring
and pill float over the live page.

**C. Wingman-first** ([c-wingman.html](c-wingman.html)). A classic toolbar,
but organised around the chat and the agent: tabs grouped into Wingman's
(with its budget) and yours, one Library for this chat's pages with a
timeline of what Wingman did, bookmarks, history and downloads, and an
activity line under the page that says what Wingman is doing and has
**Take over**.

## Comparison

| | A Classic | B Compact | C Wingman-first |
|---|---|---|---|
| **Bookmarks** | Bar with folders; star editor; All bookmarks with search; import | Star editor over the page; tags; palette scope; import | Star editor as a strip; folders as chips in the Library; "Saved by Wingman" filter; import |
| **Link hover** | Status line under the page | Chrome-style bubble over the page | Activity line under the page (shared with Wingman's status) |
| **Address bar** | Host shown plainly; grouped suggestions dropdown; "Not secure" in words; site controls | One command field: addresses, tabs, bookmarks, history, actions, "@" scopes | Host shown plainly; typing searches the Library in the page's place; "Ask Wingman" last row |
| **Tabs** | Readable minimum width, "+n" native list, unloaded in italics | 44 px rail, titles on demand, grouped Wingman / yours | Grouped Wingman (with "3/8") / yours; overflow in the Library |
| **Find, zoom** | Today's bar plus match case; per-site zoom | Floating find; zoom box | Today's bar; "Ask Wingman to find it" when nothing matches; per-site zoom |
| **Downloads** | Button with ring; list with pause, cancel, retry | Rail button; palette scope | Library section; progress and result in the activity line |
| **Wingman driving** | Action named in today's bar; its target in the status line | Ring on the target, pill with the action and Take over | Action and target in the activity line, Take over; timeline in the Library |
| **Hand-off** | Today's, unchanged | Today's, plus Take over and Hand back with a note | Today's, plus Take over and Hand back with a note |
| **Page height** | Least (bookmarks bar 30 px, status line 26 px) | Most | Middle (activity line 32 px) |
| **New technique** | Still picture under popovers (`capturePage`, an image scheme in the renderer's policy) | A second view over the page (spike needed) | None |
| **Rough build cost** | Low to medium: about 2 weeks | High: about 3 to 4 weeks, after a spike | Medium: about 3 weeks |
| **Risks** | A still picture can look stale for a moment; the most chrome in a short panel | The second view: z-order when tabs are added, clicks it must not take, memory, platform differences; least familiar for most users | The Library replaces the page while open (no glance at both); Take over needs a pause hook in the tool's dispatch; new stored visit list |

The costs are a designer's estimate for one developer, including tests, not
a plan. Every direction needs Wingman's own visit list for history
suggestions (RESEARCH.md, section 4), which is cheap to build but a privacy
decision.

### Common to all three (do these first, whichever is picked)

These come from the research and cost little; they are drawn in every board:

- Link addresses from Electron's `update-target-url`, including Wingman's own
  pointer ("Wingman →").
- Page zoom per site (Ctrl+=, Ctrl+-, Ctrl+0 in the page and the panel),
  instead of today's change of Wingman's text size.
- Back's history as a native menu (`navigationHistory.getAllEntries`).
- Tab overflow fixed (today tabs past the panel's width are cut off).
- Site letters in place of favicons; the host shown plainly; "Not secure" in
  words for HTTP; no padlock.
- Downloads: a list of the last 20 with pause, cancel, retry and "saved by
  Wingman" (Electron's `DownloadItem`).
- Error pages with the host, Go back and "Did you mean" from bookmarks and
  visited pages.
- Load progress as a hairline in stages; Shift+Reload without cache.
- Bookmarks: an editor for title, note and folder (or tags), Ctrl+D, and
  import from an exported file.

## Hard rules, checked in every direction

- Pages stay sandboxed with no preload or IPC bridge; web addresses only;
  one profile. B's second view is Wingman's own UI in its own locked
  session, never a page's.
- No cookies or stored site data are read. "Sign out of this site" clears a
  site's data without reading it. History suggestions come from Wingman's
  own visit list, built from navigation events (RESEARCH.md, section 4).
- No password field's value is returned. Proposed on top (A4, C4): on a
  "Not secure" page Wingman also does not fill passwords or card numbers.
- No native windows from pages; dialogs and certificate requests stay in the
  panel, chosen only by the user (unchanged, M12 scenes D and E).
- Input still goes through the tab's DevTools connection; Take over pauses
  Wingman's actions and never takes the user's keyboard.
- Bookmarks stay one list for the star and the browser tool: address without
  credentials, title, note (and folder or tags), never page content, host
  beside the title. Import keeps only those.
- Each chat has its own tabs; 8 Wingman-opened per chat, 24 loaded; tabs the
  user opens do not count against Wingman's 8 (M12 question 3).
- Nothing needs an Electron newer than 44.4.5.

## Flagged as costly or doubtful

- **B's overlay view**: works in principle in Electron 44 (a transparent
  view added after the tab's), not proven in this app; spike first.
- **A's still picture**: needs the renderer's image policy (`img-src 'self'`)
  opened to an app-owned scheme or `blob:`.
- **Real favicons**: requests in the shared profile and the same image
  policy; site letters instead for now.
- **Importing from Chrome or Edge directly**: reads another app's bookmarks
  file; only on the user's click and only that file. Importing an exported
  HTML file is the safe default.
- **Reader view, link previews (Arc's Peek), tab thumbnails**: left out;
  costly for little in a panel beside a chat that can summarise a page.
- **Giving the model the visit list**: not proposed; owner decision.

## Recommendation

**C, built in two steps.** First the common list above (it is most of the
day-to-day QoL the owner asked for, and every direction needs it), then C's
own pieces: the grouped tabs, the activity line with Take over, and the
Library.

Why C:

- It fixes what is specific to Wingman's browser and that no ordinary
  browser solves: seeing what Wingman is doing and where its click goes,
  taking over and handing back with a word, and finding where Wingman went
  (the timeline), next to bookmarks and history the agent shares.
- It draws nothing over the page, so it needs neither B's second view nor
  A's still pictures and image-policy change: the fewest new moving parts
  around the native page, which already needs special care today
  (`use-stage.js` hides it whenever something covers it).
- The activity line removes today's bar that appears above the page each
  time Wingman acts and makes the page jump.
- It stays black and white and functional; no tints or glows.

Take from A if the owner prefers a bookmarks bar (it fits C as an option).
Keep B's rail and command field in reserve for a later "compact" setting if
the second view proves cheap in a spike.

## Questions for the owner

1. **Which direction?** Recommendation: C, after the common list.
2. **Folders or tags for bookmarks?** A and C draw folders (one level), B
   tags. Recommendation: one level of folders; tags only if the palette (B)
   is chosen.
3. **Record visited pages for suggestions** in Wingman's own list (90 days,
   cleared with browsing data, never in diagnostics, not given to the
   model)? Recommendation: yes.
4. **Take over** (B and C): pause Wingman in a tab on the user's click, with
   Hand back and an optional note? Recommendation: yes.
5. **Replace the purple bar above the page** with a line under it (C)?
   Recommendation: yes.
6. **"Ask Wingman" in the address suggestions** (C), only filling the
   message box? Recommendation: yes; drop it if it ever acts by itself.
7. **Import bookmarks straight from Chrome or Edge** (reading their
   bookmarks file on click), or only from an exported file? Recommendation:
   exported file first; direct import later if asked for.
