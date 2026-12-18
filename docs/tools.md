# Tools

Wingman runs its tools on your computer with your own privileges. Commands are not sandboxed, and the path protections below are guards, not a sandbox: treat the shell and custom tools as code running as you. Whether a tool asks first is set by the chat's [approval mode](approvals.md).

Some tool groups load only when a task needs them: "browser", "bots", "graph" and the Windows admin groups.

## Files

### read_file(path, start_line, max_lines)

Reads and pages local text. Returns the SHA-256 revision of the complete raw file and its line endings (LF, CRLF, mixed, none), even on paged reads. Content keeps its original line terminators. While lines remain, `next_start` is the `start_line` of the next page. UTF-16 and windows-1252 files are read as text; a PDF or Office file gets a pointer to `extract_document`.

### list_files(path, sort, start, max_items)

Lists a folder: each entry's name, type (file, dir, link, other), `size_bytes` for files and modified time. `sort` is name (default), modified (newest first) or size (largest first). At most `max_items` entries are returned (200 by default, 500 at most); while more remain, `next_start` is the start of the next page.

Results of the file tools name their file as `path`, always absolute. Every paged result (`read_file`, `list_files`, `extract_document`, `read_document_excerpt`, `web_fetch`) carries `next_start` while more remains: pass it back as that tool's `start`.

### edit_file(path, old_str, new_str, expected_revision, overwrite)

Exact-match edit; an ambiguous or absent match changes nothing. An empty `old_str` creates a new file. Replacing an existing whole file needs `overwrite=true` and the matching `expected_revision` from `read_file`. Exact edits accept `expected_revision` too; without it Wingman warns that unrelated stale changes cannot be detected.

Files with uniform LF or CRLF endings keep their style; mixed-ending files need exact old text and keep the replacement verbatim. A UTF-8 byte order mark is kept; edits to windows-1252 files are refused rather than corrupting them. Writes go to a sibling temporary file that is then installed atomically; conflicts fail without truncating. Existing symlinks edit their target; dangling symlinks and files with several hard links are refused. POSIX mode and ownership are kept; Windows ACLs, extended attributes and security descriptors are not guaranteed to be. Revision checks reduce races, but are not an atomic compare-and-swap.

### search_files, find_files, file_info

Search text, find paths, or inspect metadata. Name matching supports exact names, wildcards and braces (`*.{js,ts}`). A missing or relative path means the chat's folder. Searches do not enter build, dependency and tool folders (.git, node_modules, dist, build, bin, obj, target, venv, coverage and similar); `search_files` also leaves out binary files and files over 4 MB. The result lists what was left out under `skipped` and is then not `complete`; `include_skipped: true` enters those folders. A file named as the path is searched up to 32 MB, and a file that cannot be searched is an error, not "no matches". Wingman's private configuration and session files are blocked from these tools.

### make_directory, move_path, copy_path, delete_path

`move_path` and `copy_path` never overwrite an existing destination. `copy_path` copies a file or a whole folder; it refuses Wingman's private files as a source, also inside a folder, and removes a folder copy that fails or is stopped. Wingman's own files and dangerous deletes or moves of a folder above them are refused. On Windows these tools and `edit_file` refuse a name with ":" after the drive (an NTFS alternate data stream such as `notes.txt:hidden`): it would change a file the name does not appear to mention.

## Shell

### run_shell(command, cwd, timeout_ms, fresh)

Runs PowerShell on Windows and bash on Linux and macOS, with your privileges, without a terminal and without profile scripts. The chat's folder is the starting directory. On Windows that is PowerShell 7 (`pwsh.exe` from `Program Files\PowerShell\7`) when it is installed, otherwise Windows PowerShell 5.1 (`powershell.exe` from System32); Wingman never starts a `pwsh` found on PATH or in your own folders. Where policy blocks Windows PowerShell 5.1, install PowerShell 7 (see [Installing and updating](installing.md#powershell-7)).

On Windows, the calls of one chat share one persistent PowerShell session. Variables, functions, imported modules, PSSessions and the location set by Set-Location or `cwd` carry over to later calls. A command therefore runs wherever an earlier one left the session: a relative path means relative to the session's current location, not the workspace. `fresh: true` runs one command in a separate one-off process instead. `/new` starts a new conversation with a clean session, and a command that could not be stopped restarts it; the result says so.

On Linux and macOS every call is a new bash process, so directory changes and variables do not persist between calls. Chain related statements with `;` or pass `cwd`.

Results include stdout, stderr and the process exit code, which is the shell's result: PowerShell keeps the last native program's exit code and escalates cmdlet errors. Native stderr alone does not mean failure. Output is cut at 60,000 characters per stream, keeping the head and the tail. `timeout_ms` defaults to 60000 and is capped at 300000. A timeout or Stop ends the process tree, but cannot prove every descendant died: inspect state before retrying. Before running a PowerShell command Wingman parses it, in the same PowerShell, and refuses one that would not parse.

### shell_session(action)

Windows only. `status` reports whether the chat's persistent PowerShell session is running, its location, PowerShell version, loaded modules, open PSSessions and age. `reset` ends it; the next `run_shell` call starts a clean session in the workspace.

## Clipboard

Wingman does not control desktop apps: it does not click, type or take screenshots in other programs. Websites go to its own [browser](#browser).

### read_clipboard, write_clipboard(text)

Read or replace text on the clipboard, in the desktop app only (Electron's clipboard). A read returns at most 25,000 characters and says how long the text was; `write_clipboard` is limited to 4,000 characters; use `edit_file` for larger content. The terminal and scheduled runs do not have these tools.

## Browser

### browser(operation, ...)

Wingman's own browser, built into the desktop app (tool group "browser"; not in the terminal). See [Desktop app](desktop.md#wingmans-browser) for the panel.

`open` returns a tab id; `snapshot` returns the page as an outline in which every control has a ref such as `[e12]`; `click`, `type`, `press`, `select` and `upload` act on a ref. Refs belong to one page: after a navigation a new snapshot is needed, and a stale ref is refused. Ref numbers are not reused within a tab, so a ref kept from an earlier page never names a control of a later one. A control inside another control (an item of a tree, the field of a combobox, a link in a clickable row) has its own ref. A click on a control that something covers (a cookie banner, a dialog) is refused with what covers it.

An action returns once the page has stopped changing: no change to its elements and no request the page made for data (fetch or XMLHttpRequest) still running for 0.3 s, waiting at most 2 s; a page still busy after that is left to `wait_for`. Embedded frames are part of the page: a frame of another site (a card form, a sign-in, a map) shows in the snapshot between `frame "..."` and `end of frame` with refs of its own, which every operation takes like any other, so typing a card number into a payment provider's frame needs no screenshot. A frame Wingman cannot read is a line that says to use `screenshot` and click by `x`, `y`; frames under 4 pixels (trackers) are left out. `select` picks from a native dropdown, and also from a site's own: a list of options (`listbox`), a field that lists matches as you type (a combobox: the text is typed, then the option clicked), or a button that opens a list.

An option is matched by its text, then ignoring case, then as the only one that starts with what was given; a pick that matches nothing closes the list again and says which options there are. `read` returns the page text in pages; `screenshot` sends the page as an image for one model request, and `click` by `x`, `y` takes a point from it. `hover` moves the pointer onto a ref or a point without pressing anything, for menus and tips that open on hover. `wait_for` waits for text, for text to go (`text_gone`, such as "Loading"), part of the address, or the page to settle (at most 15 s; a timeout means "not seen", not absent). `navigate`, `back`, `forward`, `reload`, `close_tab`, `tabs` and `downloads` manage the tabs; `dialog` answers a page's alert, confirm or prompt.

`bookmark` saves a page for later: the page of a `tab`, or a `url`, with an optional `title` (default: the page's title) and a one-line `note` on why it was saved. `bookmarks` lists the saved pages (id, title, address, note, who saved it), newest first, optionally only those with the words of `query`; `remove_bookmark` removes one by its `bookmark_id`. It is the same list the star and Bookmarks in the Browser panel show, at most 500 pages, and it holds addresses without any user name or password. Saving a bookmark never asks, like saving a memory; removing one follows the approval mode. To open a saved page Wingman uses `open` or `navigate` with its address.

`show` brings a tab to your Browser panel, which Wingman uses to hand you a sign-in, a CAPTCHA or a verification code: `reason` (at most 200 characters) is shown in a banner over the tab, and `wait: true` holds the call until you press "Done, continue" or "I can't do this" (`handed_back` true or false, with where the page is now and `navigated`), or for 10 minutes (`timed_out`). Meanwhile Wingman does nothing in that tab. An unattended run cannot hand a tab to anyone: `show` is refused there with `not_executed`, and the run reports which site needs you instead.

Every result says where the page is now; when an action closes its own tab (a sign-in window closes itself when it is done) the result says so, with the tabs still open. Looking (`snapshot`, `read`, `screenshot`, `scroll`, `hover`, `wait_for`, `tabs`, `downloads`, `bookmarks`, `show`) never asks; in ask mode each change asks, described by the control and page it acts on rather than a bare ref. Input is delivered to the page itself, so it does not take your keyboard or mouse and works while the panel is closed.

Each chat has a browser of its own: `tabs`, `status`, `downloads` and every tab operation cover only the tabs that chat opened (and those the user opened while viewing it), a page's new tab or popup belongs to its opener's chat, and another chat's tab id is refused as "no such tab" before anything is done. Subagents use their chat's tabs. Wingman may have at most 8 tabs of its own open in a chat (`status` gives `tabs`, `opened_by_wingman` and `max_tabs`); tabs the user opens do not count. `open` at the limit is refused with `not_executed` and the chat's own tabs, so one can be closed or reused, and a new tab a page opens because of Wingman's action is refused too. When the panel is showing another chat, Wingman's `open` and `show` do not take it over: the tab is shown when you view that chat. A tab of an idle chat may be unloaded to save memory (`tabs` marks it `unloaded`, with its address and title); it loads again when used. The sign-ins (cookies and site data in one profile) and the bookmarks are shared by every chat, so a site's account state is too: signing out of a site in one chat signs the others out of it.

A scheduled or bot run started by the open desktop app uses the desktop's browser over the run's own channel: it sees and acts only on the tabs it opened, which close when the run ends, and they open without raising the panel. A run started without the desktop app gets `not_executed` saying so.

What the browser keeps private: Wingman never reads the browser's cookies or stored site data and never returns what a password field holds; the model sees a page's content when Wingman reads that page. Sign-in cookies are stored in `~/.wingman/browser` by Chromium without extra encryption: they are as private as the rest of your user profile. Camera, microphone, location and notification requests are refused. Dialogs raised inside another site's embedded frame are declined, as are dialogs on sites that forbid blocking requests. A page cannot open a window of the operating system.

Printing from a page prints nothing, and a file field shows a file window only for your own click on it in the Browser panel; when Wingman's action made the page ask, no window opens, the result says so, and Wingman attaches files with `upload`. A client certificate is chosen only by you, in the panel. A tab belongs to whoever opened it, also when a page opened it: one that Wingman's click opened is Wingman's to close, one that your click opened is left to you. A new tab the page asked for and did not get (Wingman has its 8 tabs open in the chat, or 24 pages are loaded in all) is reported with the action's result. The newest 12 screenshots are kept, in a temporary folder of that Wingman process that is removed when Wingman closes.

## Documents and batches

### extract_document(path, max_items), read_document_excerpt(handle, start, offset, max_items)

Read-only, bounded reading of text, CSV and TSV, the PDF text layer and strict subsets of DOCX, XLSX and PPTX, with the source hash and line, page, section, cell or slide locations. Handles belong to this Wingman process; excerpts recheck the source. A page holds up to about 40,000 characters of items (`max_items` is an optional cap) and gives `next_start` when more follows. A spreadsheet comes one row per item, `{sheet, row, cells}` with cells by column letter and formulas as `{formula, cached_value}`. The method and warnings are on the first page only. An item larger than a page (a very wide row) comes as slices of its JSON text (`item_json`); `next_offset` continues inside it, so nothing is cut off or skipped. Scanned PDFs have no OCR; graphics and unsupported Office structures are partial or refused, not invented. The PDF worker limits its V8 heap and time, not the process's total memory; file reads and ZIP inflation cannot be interrupted.

### batch_begin, batch_interpret, batch_read, batch_report

Exact accounting of CSV rows by ID (up to 100 rows, 20 per page); source and method revisions are rechecked. Counts keep proposed apart from applied and verified. A `batch_link` ties one `edit_file` (its exact file destination), browser or `graph_request` call to a proposed row under normal approval, receipt and read-back; uncertain writes are not retried. `batch_export` writes the results as a CSV file. This is not a graphical batch.

## Artifacts

### create_artifact(type, title, path, overwrite, html, page, slides, theme)

Creates a document as a file and shows it in the desktop app's Files panel (tool group `artifacts`, loaded on demand, or with a turn that asks for a PDF, a page or slides).

- `html`: `html` is one complete, self-contained page (inline CSS and JavaScript, images as `data:` URIs).
- `pdf`: `html` written for print, printed by Chromium. `page` sets the size (Letter, A4, Legal, Tabloid, A3, A5), `landscape` and `margin_mm`; CSS `@page` rules win. The desktop app prints it; the terminal and scheduled runs start the desktop runtime without a window for the print.
- `pptx`: `slides`, each with a title and any of subtitle, bullets (a text starting with `- ` is a sub-point), text, columns, notes and one visual: an image (a local PNG, JPEG or GIF), a table or a chart (bar, bar_horizontal, stacked_bar, line, area, pie, doughnut). Wingman lays the slides out in a 16:9 design; `theme` sets an accent color, a dark variant and the font. Charts stay editable in PowerPoint.

A page is offline in the panel and when it is printed: its own scripts run, nothing loads from the internet, and the result names what the page refers to that did not load. The file goes to `path` (its folder must exist), or to `~/.wingman/artifacts` (the chat's working folder when one is chosen) under a name made from the title. An existing file is replaced only with `overwrite: true`, which is also how a document is revised; a protected file, or one with several hard links, never is. The request is checked completely before anything is written, and a refused request changed nothing. In Ask mode the approval names the document and its file, not its content. Limits: 100 slides, 3,000,000 characters of HTML.

Word and Excel files are `write_document`'s; a workbook it saves is shown as an artifact too. `extract_document` reads a PDF or a presentation made this way: a deck's slide text, tables and notes, with a warning that its charts were left out. `show_artifact` reads a deck back with its chart data.

### show_artifact(path, title)

Shows an existing `.html`, `.pdf`, `.pptx` or `.xlsx` file (up to 64 MB) in the Files panel, or brings an earlier artifact back into view. Read-only: it changes nothing on disk. For a presentation the result also carries an outline of what the slides say (text, tables, chart data, notes; at most 20,000 characters), read with the same reader as the preview.

## Notifications

### notify(title, message)

Shows a desktop notification: a Windows toast, notify-send on Linux, or osascript on macOS. Title and message are limited to 500 characters each.

## Other tools

- `web_search`, `web_fetch`, `memory_save`, `memory_search`, `memory_delete`, `update_plan`, `task_notes`, `use_skill`, `view_image`: see [Web, memory and plans](web-and-memory.md).
- `delegate_task`, `save_skill`, `session_search`: see [Skills and subagents](skills-and-subagents.md).
- `ask_user` asks you one question within the task; see [Desktop app](desktop.md#while-wingman-works).
- `bot_create`, `bot_list`, `bot_get`, `bot_update`, `bot_run`, `bot_notebook`, `bot_delete`, `schedule_task`, `list_scheduled_tasks`, `update_scheduled_task`, `cancel_scheduled_task` (tool group "bots"; unattended runs cannot change schedules): see [Bots and scheduled tasks](bots-and-schedules.md). A bot's own run saves its notebook (`bot_notebook`) without asking; from a chat, a notebook write follows the chat's approval mode.
- `graph_status`, `graph_sign_in`, `graph_sign_out`, `graph_request` (tool group "graph"): see [Microsoft 365](microsoft-365.md).

## Windows admin pack

Windows only; the tool groups load on demand: scripts (the script library and `check_script`), health (health checks, baselines and model-free scheduled health jobs), eventlog, changes (recorded, reversible system changes), admin (`run_shell_elevated`, whose Administrator session closes after `ADMIN_IDLE_MINUTES` unused) and hosts (inventory hosts, `run_remote`). On Linux and macOS the pack is not loaded: its groups, tools and the desktop Scripts page are absent, and a saved health job fails instead of running.

### Remote Desktop and CAC sign-in

On Windows, open **RDP** beside the chat. Choose a saved Windows host or enter its DNS name. Prefer the full name on its server certificate. The default port is 3389. An inline port in `pc.example.org:3391` or `[2001:db8::1]:3391` overrides the port field. Without brackets, an IPv6 address is always treated as the entire computer address.

Wingman can also request this panel for an inventory host with `open_remote_desktop` in the foreground chat. It waits up to five minutes for sign-in. Scheduled runs and subagents cannot request a session.

Check the destination in the confirmation window. Connecting redirects your smart card to that computer. Select the CAC sign-in certificate in Windows Security and enter the PIN there. The Windows client controls the available sign-in methods. Enforcing smart-card-only sign-in requires host policy. Wingman does not collect the PIN, read the desktop or type into it.

The computer needs the Microsoft Remote Desktop ActiveX control and permission to load its Windows Forms host through PowerShell. The reader, card middleware, domain, trusted server certificate and remote logon policy must support smart-card sign-in. If Windows offers no smart card, cancel and check with your administrator. A failed client start can also mean application control blocked the host.

Use the expand button for a larger desktop. Closing the panel hides the session. **Disconnect**, switching chats or closing Wingman ends the connection. Sign out inside Windows to end the remote login. **Draft setup** helps you add a computer to inventory. **Draft task** adds a request to the message box when exactly one inventory host matches the address. Review and send it to use `run_remote` through WinRM or SSH with its own identity and approval rules. Commands run separately from the graphical session.

Keep the **Remote Desktop target** line in the draft. It identifies the inventory entry and limits the task to that computer. A confirmed chat request to open the desktop sets the same limit. Wingman checks the saved destination and account settings again before dispatch and asks you to approve each `run_remote` call. The task cannot change inventory or switch to local shell commands, scripts, health checks, event queries or recorded changes. Closing the panel leaves the task limit in place. If the inventory changes, or you want another computer, use `/task new` and draft a fresh request.

When a command stops before its result arrives, check the computer's state before trying again. A recorded change interrupted during apply needs `change_verify`. If the check fails, review the difference, then decide whether to roll back or plan a new change.

One Wingman process at a time can work on a recorded change. If a rollback stops before it finishes, take a fresh `change_snapshot` with phase `after`. Wingman compares each target to the original snapshot. If everything matches, the rollback is complete. If differences remain, review them before approving another attempt. An incomplete comparison keeps the retry on hold.

## Bridge and native tool modes

`TOOL_MODE` (or `/tools bridge|native`) sets how the model asks for tools. `/tools test` runs a read-only connection test.

**Bridge mode** (the default, recommended): the model writes a machine-readable directive,

```
wingman: tool_name({"arg": "val"})
```

(`edith:`, which releases before 27.1 taught, and `tool:` are read the same way) and Wingman parses it, runs the tool locally, and returns the result as a user-role host-result message. The endpoint only has to pass the text through; it does not need to support function declarations. A reply may open with a short note and must end with its directives, one per line: read-only ones run together, state-changing ones run in the order written. The note streams to the conversation; the directives are hidden. Fenced or inline-code directives, empty `()` arguments and pretty-printed JSON are accepted. A directive in any other position is rejected with a correction the model retries within the same turn; nothing runs. The request explains that Wingman, on your computer, performs each operation, with a worked example, and repeats a short reminder at the end of every request. If the model still declines because it runs in the cloud before any operation has run, Wingman explains once more within the same turn and lets it answer again.

**Native mode** uses the API's tool_calls and role=tool results, which the provider or proxy must support. Calls run one after another in the order returned, with a matching result for every accepted call even on cancellation. A call with invalid JSON or arguments that break the schema gets an error result the model can correct.

In both modes, when a state-changing operation fails (or is denied), the rest of that reply's operations are not run and are reported as not executed, since they were planned on the assumption it succeeded. Host-only effect metadata is removed from all tool definitions sent to the provider.

## Custom tools

Custom tools are `.js` or `.mjs` modules in `~/.wingman/tools`, loaded at startup. Each exports `default { name, description, parameters, execute, effect }`:

- `effect` is optionally "read-only" or "mutating"; unspecified means it may change something. A read-only declaration is trusted, not enforced.
- `execute(args, { signal, workspace, onOutput, requestId, generation })` should honor `signal` for cancellation; `workspace` is the chat's working folder (use it instead of `process.cwd()`), and `onOutput(text)` shows live progress in the step, for you only. Ignoring `signal` may allow side effects after Wingman stops waiting for the tool; late results cannot change replaced history or UI.
- Names must be valid and unique, and not built-in or reserved names. A description and an `execute` function are required.
- `parameters` use a bounded JSON Schema subset: explicit single types, properties, required, boolean additionalProperties, array items, enum, numeric bounds, string and item length bounds, and annotations. References, unions, compositions and unsupported keywords are rejected.

A module that fails to load is left out of the model's tools and reported once as an Activity warning naming the file and the error; `/tools status` and Settings, Tools and folders, Custom tools list every file with its status. `/tools new <name>` writes a commented template (`<name>.mjs`) that loads as it is; it never overwrites a file. No package or dependency is needed to register a tool.
