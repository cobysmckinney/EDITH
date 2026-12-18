# Web, memory and plans

## Reading the web

`web_search` and `web_fetch` read the public web directly: search results come from `SEARCH_PROVIDER` (DuckDuckGo by default; Brave, Tavily or your SearXNG in Settings, Web search), and pages are converted to Markdown-like text. Long pages are paged with `start`; the converted text of the last eight pages is kept in memory for five minutes, so paging does not download again. PDF, DOCX, XLSX, PPTX and CSV/TSV files (up to 25 MB) are saved to `~/.wingman/downloads` (newest 40 files, 250 MB at most) and read with `extract_document`; images and other binaries are left to `run_shell`. These tools are read-only and much faster than a browser. Page text is marked as untrusted data.

DuckDuckGo limits automated searches, and many work and government networks throttle or block it. When it answers with a bot check instead of results, or with any status other than 200, `web_search` reports the search as blocked (with the status) rather than as "No results", and says that another search provider can be chosen in Settings, Web search (`SEARCH_PROVIDER` in `~/.wingman/config`). A page that really has no results still says "No results".

Sites that need a sign-in or interaction go to Wingman's own browser (the `browser` tool) in the desktop app and in the scheduled runs it starts. The terminal has no embedded browser and cannot open such pages: the instructions sent with every request, the `web_fetch` description and the built-in skills say so there. In the desktop app a message about website work (browser, website, web page, web app, Gmail, "sign in to ...") loads the browser tools from its first request. `web_fetch` adds a hint naming the browser tool (or, in the terminal, saying that the page needs a real browser) when a page comes back as a sign-in page, as almost no text from a large HTML document, with a "turn on JavaScript" notice, or as HTTP 401 or 403.

`web_fetch` runs without approval, so it reads public internet addresses only. Each hostname, including every redirect hop, is resolved first and refused when it points to a loopback, private, link-local (including cloud metadata), carrier-grade NAT, multicast or reserved address, or an IPv6 form of one. Node's fetch resolves the name again to connect, so a DNS-rebinding server could still answer differently in between; the check narrows that window but does not pin the address. Read local or intranet pages with `run_shell` or Wingman's browser instead.

## Memory

Memory lives in `~/.wingman/memory` as private Markdown, one file per memory. Wingman includes names and summaries of active general memories in the conversation index. It lists scoped memories by project or application and count. Use `memory_search` for details, `memory_save` to add or edit and `memory_delete` to remove. Wingman refuses text that matches known credential patterns.

When you ask a question, Wingman can bring up to three relevant excerpts into the turn. For example, one memory might say that the Harbor office uses printer PRN01. Another might say that PRN01 takes violet toner. Asking “Which toner do we use at Harbor?” can bring back both. Each must match part of the question and share a distinctive identifier or two-word name in the same scope. A shared name is a clue, not proof. Wingman looks for the matching passage even in a long note.

For automatic recall, mention the project or application by name (both if the memory has both). A query with `memory_search` can explore all scopes. Giving project or application filters narrows the search to matching and general memories. An exact memory name can still open a replaced record.

Use “latest” or “earliest” to order equally complete matches by observation date, falling back to the edit date. A date such as `2026-03` or `2026-03-12` matches the observation date or text in a note. Wingman shows the recorded source and any observation date alongside recalled text. These are declarations that Wingman has not independently verified.

Wingman can also find memories by meaning. For example, “When is the garbage collected?” can find a note about trash pickup. If the Memory page finds no active records matching the words you typed, **Related by meaning** shows up to three suggestions within your filters. In chat, Wingman labels a close match “similar meaning” and skips automatic suggestions when two candidates are too close to call.

This works best with short English phrases. Queries containing numbers or longer than 512 characters use word search alone. Related phrases can have different meanings, especially when one says the opposite of the other. Check the original note when the distinction matters.

Retrieval runs locally using a small model included with Wingman. It makes no additional model request and writes no index to disk. As with the memory index, the excerpts selected for a chat go to your configured chat model. See [the design comparison](memory-recall.md) for the tradeoffs.

A memory can replace another: an entry stays hidden while the one that replaced it exists, however long the chain. Deleting the current end of a chain makes the entry it replaced current again, and `memory_delete` says so; deleting an entry from the middle keeps the older ones hidden. Memories that contradict a new observation are not invalidated automatically.

The desktop Memory page marks each memory "You told Wingman" or "Wingman inferred", shows the project or application it applies to, and keeps replaced memories in a folded list. A memory the learning loop saved records the conversation it came from (`learned_from` in its file), which the page can open, and its chat notice has Undo. What you type or edit on the page is saved as your own statement.

Choose **Review inferred** to check what Wingman learned. Filter by source or scope, sort by date or summary, and expand an entry to confirm, correct, copy or forget it. Editing keeps the original file name, scope and replacement links. If another window changes a memory while you are editing, review the newer copy before saving. When forgetting a memory restores an older one, the notice lets you review or forget that entry too.

## Plans and notes

`update_plan` keeps a checklist for multi-step work: shown above the desktop composer, printed in the terminal, repeated to the model each step, and saved with the session.

`task_notes` keeps the chat's findings and their sources (at most 30 notes): repeated to the model each step, kept when older turns are compacted, saved with the session and cleared by `/new`.

`use_skill` loads a workflow from the skill index for the current task; `view_image` shows the model a PNG or JPEG file.

The current local date, time and timezone go with every request, and each message carries the time it was sent.
