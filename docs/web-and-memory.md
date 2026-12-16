# Web, memory and plans

## Reading the web

`web_search` and `web_fetch` read the public web directly: search results come from `SEARCH_PROVIDER` (DuckDuckGo by default; Brave, Tavily or your SearXNG in Settings, Web search), and pages are converted to Markdown-like text. Long pages are paged with `start`; the converted text of the last eight pages is kept in memory for five minutes, so paging does not download again. PDF, DOCX, XLSX, PPTX and CSV/TSV files (up to 25 MB) are saved to `~/.wingman/downloads` (newest 40 files, 250 MB at most) and read with `extract_document`; images and other binaries are left to `run_shell`. These tools are read-only and much faster than a browser. Page text is marked as untrusted data.

DuckDuckGo limits automated searches, and many work and government networks throttle or block it. When it answers with a bot check instead of results, or with any status other than 200, `web_search` reports the search as blocked (with the status) rather than as "No results", and says that another search provider can be chosen in Settings, Web search (`SEARCH_PROVIDER` in `~/.wingman/config`). A page that really has no results still says "No results".

Sites that need a sign-in or interaction go to Wingman's own browser (the `browser` tool) in the desktop app and in the scheduled runs it starts. The terminal has no embedded browser and cannot open such pages: the instructions sent with every request, the `web_fetch` description and the built-in skills say so there. In the desktop app a message about website work (browser, website, web page, web app, Gmail, "sign in to ...") loads the browser tools from its first request. `web_fetch` adds a hint naming the browser tool (or, in the terminal, saying that the page needs a real browser) when a page comes back as a sign-in page, as almost no text from a large HTML document, with a "turn on JavaScript" notice, or as HTTP 401 or 403.

`web_fetch` runs without approval, so it reads public internet addresses only. Each hostname, including every redirect hop, is resolved first and refused when it points to a loopback, private, link-local (including cloud metadata), carrier-grade NAT, multicast or reserved address, or an IPv6 form of one. Node's fetch resolves the name again to connect, so a DNS-rebinding server could still answer differently in between; the check narrows that window but does not pin the address. Read local or intranet pages with `run_shell` or Wingman's browser instead.

## Memory

Memory lives in `~/.wingman/memory` as private Markdown, one file per memory; it is searched by keyword, not a semantic index. The default index includes active memories without a scope (their names and descriptions); memories scoped to a project or application need that exact scope in `memory_search`. Provenance and observation dates are declarations, not checked by Wingman. Use `memory_search` for details, `memory_save` to add or edit and `memory_delete` to remove. Text resembling credentials is refused.

A memory can replace another: an entry stays hidden while the one that replaced it exists, however long the chain. Deleting the current end of a chain makes the entry it replaced current again, and `memory_delete` says so; deleting an entry from the middle keeps the older ones hidden. Memories that contradict a new observation are not invalidated automatically.

The desktop Memory page marks each memory "You told Wingman" or "Wingman inferred", shows the project or application it applies to, and keeps replaced memories in a folded list. A memory the learning loop saved records the conversation it came from (`learned_from` in its file), which the page can open, and its chat notice has Undo. What you type or edit on the page is saved as your own statement.

Choose **Review inferred** to check what Wingman learned. Filter by source or scope, sort by date or summary, and expand an entry to confirm, correct, copy or forget it. Editing keeps the original file name, scope and replacement links. If another window changes a memory while you are editing, review the newer copy before saving. When forgetting a memory restores an older one, the notice lets you review or forget that entry too.

## Plans and notes

`update_plan` keeps a checklist for multi-step work: shown above the desktop composer, printed in the terminal, repeated to the model each step, and saved with the session.

`task_notes` keeps the chat's findings and their sources (at most 30 notes): repeated to the model each step, kept when older turns are compacted, saved with the session and cleared by `/new`.

`use_skill` loads a workflow from the skill index for the current task; `view_image` shows the model a PNG or JPEG file.

The current local date, time and timezone go with every request, and each message carries the time it was sent.
