# Desktop app

Open the Wingman shortcut, or run `npm start desktop` from a checkout. The desktop shares configuration, workspace, tools, skills and saved work with the [terminal](terminal.md).

On first launch, choose a [model service](providers.md) and paste its key, or use Codex or Claude Code signed in on this computer. Choose **Asks first** (the default) or **Works on its own**. You can change the default in Settings, Asking and safety, or choose **Plans first** below the message box.

**I don't have a key** offers a request you can send to whoever runs the service. **Set up in Settings instead** opens AI model in Settings. The banner there offers **Set up step by step** to return.

## The window

Start by messaging **Wingman**. You can use this one bot for everything. If you want a specialist with its own instructions, notebook and optional schedule, choose **New bot** (Ctrl+N). See [Bots and scheduled tasks](bots-and-schedules.md).

- Select a bot to go straight to its messages. You can keep typing where you left off. **Find a bot** matches names and instructions. Enter opens the first match.
- Ctrl+1 through Ctrl+9 switch to bots in sidebar order, starting with Wingman. Ctrl+Tab and Ctrl+Shift+Tab move forward and back. **Compact bot list** leaves just the avatars.
- A bot's row shows what it's doing or when it runs next. Select **⋯** on the row to manage it. **Manage bots** lists the main bot, specialists and scheduled tasks.
- **History** keeps your earlier work. **Tools** opens search (Ctrl+K), **Upcoming**, [Skills](skills-and-subagents.md), [Memory](web-and-memory.md) and, on Windows, **Scripts** and **Changes**.
- **Help** and **Settings** sit above the update notice. Use the back arrow, Escape or Ctrl+W to return.

**Settings** has five tabs for everyday choices. **General** covers appearance, messages, the window, bots and dictation. **Asking and safety** sets the default approval mode and lists rules saved with Always allow. **AI model** manages providers, the default model, Claude Code and context windows Wingman cannot detect. **Accounts** connects Microsoft 365. **Updates** shows the running release, notes, channel and automatic updates.

Under **Advanced** you'll find **Model details** (long conversations, context windows, token counts and prices), **Subagents**, **Web search**, **Rules**, **Tools and folders** (storage, moving to another computer and custom tools), **Usage** (tokens used by each session, helper and scheduled run) and **Learning details**.

The arrow keys, Home and End move along the tabs. A link to a tab from before 27.1 still opens the right place (Models is AI model, Connections is Accounts, Permissions is Rules, System is Tools and folders). When the settings file (`~/.wingman/config`) has a value Wingman cannot use, a key it does not know, or could not be read, Settings lists the problems above every tab and the Settings button in the sidebar has a dot. Saved API keys are never sent back to the window.

**The update line**, at the foot of the sidebar under Settings, is where an update waits for you; nothing appears above the conversation. It says one of: **Wingman 27.2 is ready** with **Restart** ("Running tasks continue."), **Wingman 27.2 is available** ("An administrator needs to install it.") with **Install…**, or **Updating to Wingman 27.2…** with its step and percent. It never takes the keyboard. Its **×** ("Remind me in 3 days") hides it for three days; a release ready for two days turns the line amber, and after seven days it has no ×. With a window open Wingman never restarts without your click; with no window open and nothing working, Wingman in the notification area restarts into the update by itself.

Restart (here or in Settings, Updates) brings back the selected bot, the text in its message box and the side panel. After an update, a **What's new in Wingman 27.2** card on the welcome screen shows a few lines from the notes the release carries, with **Show me** when the release added tour steps and **All release notes** (Settings, Updates); × dismisses it for that release. No tour starts by itself: the very first launch offers the tour on the welcome screen instead. See [Updates](installing.md#updates) for how they arrive.

### Working with a bot

An empty message area shows the bot's face, a message box and a few ways to start. Wingman shows today's date, upcoming work, recent results, memories and skills. A specialist shows its instructions. Pick a suggestion to fill the message box, then edit it before sending. The optional tour covers messaging, watching work, answering questions and switching bots. Replay it in Settings, Updates, Take the tour.

The header shows the bot's name and status. **Stop** interrupts work. Under **⋯** you can copy messages, check activity and diagnostics or see usage. A specialist also has a **Notebook** and **Run history**. Its messages and reports stay with the bot, even after you end a session.

Open **Browser**, **Files** (when there are documents) or **RDP** (on Windows) beside the messages. Switch views at the top of the panel. **Expand** gives the panel the whole window. **Bot** brings the messages back. The panel fills a narrow window automatically. If a request needs an answer, the panel offers a way back to it.

Closing the panel with × or Ctrl+W keeps pages and remote desktops connected. Switching bots disconnects Remote Desktop and shows the selected bot's panel. Wingman remembers the size and visibility of Browser and Files across launches. Remote Desktop starts closed.

### Returning to earlier work

Use **Done** when Wingman has finished a request. Your work stays in **History** and Wingman is ready for something else. Choose Undo on the notice or reopen the entry and send another message to continue. **Pin** keeps the work in History. **Rename in History** changes its title without changing the bot's name. **Delete** removes the saved conversation after confirmation. Files saved in your folders stay.

**History** puts work that needs you first, including approvals, questions, browser requests and errors. Work in progress, new results and drafts appear above pinned and dated entries. This includes work left open by older versions. Select an entry to return to it in Wingman. You can search by title or by words in the messages. Matches inside a message show a short excerpt.

Each saved entry shows its folder, model and message count when available. A clock marks scheduled runs. Resuming the same work keeps one entry and deleting it removes all its recovery records. Only the bot on screen loads its messages at launch. The others load when you open or use them.

In Settings, General, **Messages and History**, change **Mark idle work Done** (seven days by default) or turn it off. **Let Wingman mark finished work Done** lets Wingman mark a request complete after you read the reply in the focused window and leave it. Sending a message before you leave cancels that. The notice offers Undo, and History records **Done by Wingman**.

Neither setting moves a specialist's messages, pinned work, work on screen, a running request, an unread result or anything waiting for you.

Help (at the foot of the sidebar, or `/help` and `/docs`) opens on a home page: a search box, six "How do I…" cards (ask for research, use a website, check my inbox each morning, teach it a procedure, undo something, what it can and cannot see), the other short guides, then Reference (commands, keyboard shortcuts and this manual by topic) and, folded at the end, the pages for administrators and developers. Type to narrow the topics and headings; **Help home** brings the home page back. The guides are the files in [docs/guide](guide/README.md).

In Settings, General, **Appearance**, choose System, Light or Dark, change text size or turn off **Animate bot avatars**. Reduced motion on your computer also keeps the faces still. The theme and size apply from the splash screen onward. The message box and header become more compact when space is tight.

## Writing a message

After the first message, the composer stays at the bottom. Enter sends, Shift+Enter adds a line. Type `/` for the [commands](commands.md), everyday ones first, each with what it takes; typing narrows them ("/sch", or a word from a description), arrows select, Tab or Enter inserts. Up in an empty message box brings back the message you last sent to that bot. Down goes forward.

The model picker beside Send switches provider and model for the next message (it is hidden only when there is one provider and its full model list, once loaded, has one model; a provider whose list was never loaded keeps it): it lists each provider's recent models, loads a provider's full list on request, and accepts a typed model ID. Each session keeps its own provider and model.

Attach files with the paperclip's Attach files…, by dropping them on the composer, or by pasting an image. Text files up to 20,000 characters are included in the message; images are shown to the model with it; every file is copied to `~/.wingman/attachments` (day folders older than 90 days are removed).

The microphone under the message box dictates on this computer once you have downloaded the dictation model; audio and transcripts never leave the machine.

The mode chip under the message box sets the [approval mode](approvals.md), also while a task runs: **Asks first** (Ask), **Works on its own** (Auto) or **Plans first** (Plan); its menu says what each does.

## Working in a folder

"Work in a folder…" in the paperclip's menu chooses a folder for the bot, and the folder shows as a chip under the message box. Wingman then works there: relative paths, `run_shell`, the model's workspace and AGENTS.md guidance all use the folder. The chip's × goes back to the default workspace, the directory Wingman was started from, which is also where bots without a folder work.

The folder stays with the saved conversation across restarts and `/new`. You can only change it while the bot is idle. Changing it ends the current shell session, so the next command starts in the new folder. Open (the folder's name, or Open Wingman's workspace without a chosen folder) in the paperclip's menu shows that folder in the file manager.

## While Wingman works

Each reply shows the work as it happens: one row per tool call with its status, result and duration from a second up (click for details), and a live status line that says "Thinking" while the model reasons. A file or folder shows by its name; its whole path is in the details. With "Show reasoning" on, each stretch of reasoning gets a row you can open. The plan has its own checklist, so updating it is not a row. When the reply finishes, the work folds into one line such as "Worked for 9s · 2 steps" above the answer; click it to review each step. Failed steps stay marked. For multi-step tasks, the model's plan shows as a checklist above the composer.

Text typed while a task runs is sent as a follow-up (`/update`, without attachments): it shows as queued until Wingman reads it before its next action, several unread follow-ups are combined, and one the task never read (it was stopped first) goes back to the message box. `/btw <question>` asks a side question: the answer slides up from the message box (Esc or × closes it, which also stops a question still being answered) and is not added to the conversation.

When Wingman needs one fact from you mid-task it asks with a question card, and the bot's status reads "Needs your answer". While a question or an approval waits, the status line says "Waiting for your answer" and the message box has no Send: answer the card above. Your answer goes back into the same task; skipping it lets Wingman go on with a stated assumption. Approval cards offer "Always allow", which saves a rule in `~/.wingman/approvals.json` (see [Approvals and modes](approvals.md)).

Stop cancels a task. Cancelling does not undo an action already sent, or prove it did not happen: check uncertain effects.

A reply whose tools created, changed, moved, copied or downloaded files lists them under the answer, with Show in folder, which selects the file in the file manager (it never opens it). Copy under a reply, a run report or your own message copies its Markdown; Copy messages in the bot's ⋯ menu copies your messages and the answers (not the work steps). Right-click in the window for Cut, Copy, Paste and Select all, spelling suggestions on a misspelled word in the message box, and Copy link address on a link.

## Activity and usage

Activity and diagnostics, in the bot's ⋯ menu, opens a drawer: what Wingman did (the live log) first, then how full the context window is, token usage for the conversation, today and recent days, and debug packs. "Show reasoning in replies" there (or `/thinking`) opens reasoning by default. Debug packs save themselves when something fails; Save snapshot adds one now and Open shows `~/.wingman/debug` (see [Troubleshooting](troubleshooting.md)).

**Show usage and cost** (Settings, General, Messages and History) adds token figures to each finished reply's summary line and to Usage in the bot's ⋯ menu. It is off in a new installation and on in one that had Wingman before; when it is off, token and cost figures appear only in Settings and the Activity drawer. `/usage` shows tokens for the last request, the conversation, today and the last 7 and 30 days, with the cached share and cost estimates when the `PRICE_*` keys are set. Daily totals are kept in `~/.wingman/usage.json`.

## Remote Desktop on Windows

Choose **RDP** in the bot header. Select a Windows computer from your inventory or enter its full name and port. You can also ask Wingman to open Remote Desktop for an inventory host. Check the destination before you connect. The remote computer can use your redirected smart card during the connection.

Select your CAC in Windows Security and enter your PIN only there. You control the live desktop. A dot beside RDP means there is an active session or sign-in. When the panel is hidden, the bar above the workspace shows the destination and status. Choose **Show desktop**, **Cancel** or **Disconnect** there. To end your Windows session, sign out on the remote computer first.

To have Wingman do work on the computer, choose **Draft task**, keep the destination line, finish the request in the message box and send it. Commands use a separate WinRM or SSH connection with its own permissions. Review the destination and account type before approving each command. For a computer outside your inventory, **Draft setup** helps you get started. See [Remote Desktop and CAC sign-in](tools.md#remote-desktop-and-cac-sign-in) for requirements.

## Wingman's browser

Browser in the bot header opens the bot's browser in the panel on the right, beside its messages, or with the whole window when it is narrow. It has its own page tabs, an address bar (a web address, or words to search for; your bookmarks are suggested as you type), back, forward and reload.

Keys in the browser: Ctrl+T opens a new tab, Ctrl+W closes the tab, Ctrl+Shift+T opens the tab closed last again (the last 10 are remembered while Wingman runs), Ctrl+PageDown and Ctrl+PageUp go to the next and previous tab, Ctrl+L goes to the address bar, Ctrl+R or F5 reloads, Alt+Left and Alt+Right go back and forward, and Ctrl+F finds text in the page (Enter and Shift+Enter go to the next and previous match, Esc closes it; the magnifier in the panel does the same). On macOS, Cmd works as Ctrl. A middle click on a tab closes it. Right-click in a page for its menu: open a link in a new tab or copy its address, copy or open an image, cut, copy and paste in a field (with spelling suggestions), search the web for the selected text, or back, forward, reload and copy the page's address. When a page cannot be opened (no connection, a site that does not exist or refuses, a certificate problem) the panel says why, keeps the address, and "Try again" loads it again.

Each session has its own tabs. Switching bots changes the visible tabs. A popup belongs to its opener's session. Bots cannot read or type into another session's tabs. Work in the background leaves the visible panel alone. If a browser needs your help with a hand-off, dialog or certificate, check the bot's status or **Needs you** in History. Wingman can open up to eight tabs per session. Tabs you open yourself do not count toward that limit.

Wingman keeps up to 24 pages loaded before it starts unloading the least recently used tabs from idle sessions in the background. Unloaded tabs keep their address and title. They reload on use and may lose unsaved form entries. Active tasks, hand-offs, page dialogs, certificate requests and downloads keep their tabs loaded. Marking work Done, ending a session or deleting it closes its tabs. Reopening it or restarting Wingman does not restore them.

Sign in to a site there once and Wingman can work on it: the browser keeps its own profile in `~/.wingman/browser`, apart from your other browsers. All bots share this profile, site sign-ins and bookmarks. Signing out of a site signs every bot out of it. Wingman works in the same tabs with the `browser` tool and you can watch it, and click and type yourself at any time; a tab Wingman is working in is marked. When the selected bot opens a page the Browser panel appears. Closing the panel leaves the tabs open and the bot can keep working. A page's own alert, confirm or prompt appears in the panel, for you or Wingman to answer. Downloads go to your Downloads folder. Browser options has "Clear browsing data", which signs you out of every site.

The star beside the address bar bookmarks the page you are on (press it again to remove the bookmark), and Bookmarks next to it lists the saved pages; with no tab open the list is on the panel itself. Opening one uses the tab you are on while it is blank, otherwise a new tab. Wingman saves pages to the same list when you ask it to keep a site for later, and can open them again; those are marked "Wingman". Each bookmark shows the site it leads to under its title. Bookmarks are kept in `~/.wingman/bookmarks.json`, apart from the sign-ins, so clearing browsing data keeps them.

When Wingman needs you in a tab (a sign-in, a CAPTCHA, a code) it shows the tab with a banner saying what it needs and waits; press "Done, continue" when you have done it, or "I can't do this". A site that asks for a client certificate (a smart card such as a CAC) waits for you to choose it in the panel; Wingman never chooses one, and the card's PIN is asked by the operating system.

The browser exists only in the desktop app. Scheduled tasks and bots the open desktop app runs use it too, in tabs of their own that close when the run ends; runs started by the terminal or the scheduler daemon do not have it. What the tool can do is in [Tools](tools.md#browser).

### Browser hardening

Wingman's browser is the Chromium inside Wingman's desktop runtime. That is Electron 44.4.5 with Chromium 152, which stays as it is on computers that allow only that approved build (see [Maintaining](maintaining.md#the-pinned-desktop-runtime)), so it falls behind Chromium's security fixes. It is meant for the work you do with Wingman. For sites you do not trust, use an up-to-date browser when you have one.

To leave a page less to attack, Wingman's browser tabs and artifact pages go without web features Wingman does not use (`src/desktop/page-hardening.js`). Measured on Electron 44.4.5 (Chromium 152) on Windows 11, from a page on a local test server:

| Option | Measured | Taken |
| --- | --- | --- |
| Sandbox and site isolation | Both on already: each page's renderer and a cross-site frame's own process report sandboxed, and the cross-site frame runs in a separate process. Every renderer is now sandboxed whatever its settings (`app.enableSandbox`). Nothing turns site isolation off, and a test checks that no code does. | Yes (kept, enforced) |
| WebUSB, WebHID, Web Serial, Web Bluetooth, WebXR | Turned off per page (`disableBlinkFeatures`): `navigator.usb`, `.hid`, `.serial`, `.bluetooth` and `.xr` are gone. Device requests were already refused. | Yes |
| WebGPU | Cannot be turned off per page: `navigator.gpu` stays with `disableBlinkFeatures` or `--disable-blink-features`. Without Chromium's WebGPU service (`--disable-features=WebGPUService`, set as the desktop starts) `requestAdapter()` finds no adapter, so sites fall back to WebGL, which still works. This applies to the whole app; Wingman's own window does not use WebGPU. | Yes |
| JavaScript without the JIT (`--js-flags=--jitless`) | Applies to every renderer, Wingman's own window included; Electron cannot set it per page. Median of three runs: recursive fib(27) 4 → 29 ms, a 20-million-step loop 90 → 665 ms, regular expressions 115 → 630 ms, sorting 300,000 numbers 171 → 310 ms. JSON parsing and building 20,000 DOM nodes were unchanged. `WebAssembly` is undefined, which many sites need. | No |

## Files

Wingman makes documents for you as real files (artifacts) and shows them beside the messages in the Files panel: an HTML page, a PDF, a PowerPoint presentation, or an Excel workbook. Ask for a report, a one-pager or a slide deck; the reply that made one shows a card for it, and the document opens in the panel's Files, beside the messages when there is room (the Files button in the bot header, which appears once the bot has documents and counts them, or the panel's switch). A row at the top of Files lists the documents for the current session. A workbook Wingman saves with `write_document` opens there too.

A page is shown live, a PDF in the built-in PDF viewer, and a presentation or workbook as a preview drawn from the file: slides with their text, tables, charts and pictures, or sheets as a grid with number formats and the results stored for formulas. The preview is simplified; Open shows a presentation, workbook or PDF in PowerPoint, Excel or your PDF reader; a page is shown only in the panel, never opened in another program. The panel also reloads the file, saves a copy where you choose, shows it in its folder, and lists every artifact of this session. Ask Wingman to change a document and the panel shows the new version.

The panel's page is offline and separate from the app: it cannot load anything from the internet, reach Wingman or leave for another address. A link it follows is offered to you to open in Wingman's browser. Use the switch at the top of the panel to return to Browser or Files.

Files are saved in `~/.wingman/artifacts` unless you name a place or the bot works in a folder you chose, and they stay there after the session ends. The terminal and scheduled runs create the same files and say where they are. A resumed conversation lists its artifacts again in the panel, without their cards. What the tools take is in [Tools](tools.md#artifacts).

## How replies are shown

Replies render basic Markdown as safe text: headings, emphasis, links, lists, inline code and fenced code. It is a lightweight renderer, not a full Markdown engine. Each request describes its limits so the model writes for it: short paragraphs and one-level lists, no Markdown tables, wide layouts, ASCII diagrams or emoji, headings and emphasis used sparingly, exact code and commands in code blocks, concise answers with only the detail that is needed. Unless you ask for a longer explanation, the model is asked to stay well under about 30 lines and to write long findings to a file instead.

Model reasoning (streamed by providers that expose it) is shown for inspection only, hidden by default, and never treated as a tool request.

## Closing the window while bots work

If you close the window during a task, Wingman asks whether to keep working in the background, stop and quit, or cancel. "Don't ask again" saves the answer as `ON_CLOSE` (Settings changes it). Restarting into an update does not ask.

On Windows and macOS, keeping them working hides the window and Wingman waits in the notification area (the menu bar on macOS), also when no bot is working but a task or bot is scheduled ([Bots and scheduled tasks](bots-and-schedules.md#when-tasks-run)). Everything goes on in the same process. A bot that needs an approval or an answer waits for it and notifies you, and opening Wingman shows the window as it was. The rest of this section is about Linux, and about Restart to update, whose new window takes over while the old process finishes its tasks.

In the background, running tasks continue without a window and idle sessions close at once. Wingman exits when the last one finishes. The next window (an update, or Wingman opened again) shows them as "Finishing in the background" and opens each conversation when its task ends, ready to continue. Stop there ends the task. A task that needs an approval or an answer stops instead of waiting, with a note to continue it. `~/.wingman/background` holds session and recovery ids only. Ctrl+C in the launcher's console and Force quit still stop everything; to stop one task, press Stop above its messages.

Wingman's browser stays with the process that is finishing: tabs only you used close with the window, the tabs Wingman opened or worked in stay for its tasks, muted. Only one Wingman process can use the browser's sign-ins at a time, so if that process has used the browser, the next window's Browser panel says so and opens no tab until those tasks have finished.

## Keyboard shortcuts

Use Cmd instead of Ctrl on a Mac, except for Ctrl+Tab. Each works anywhere in the window, also while a page in the browser has the keyboard; none approves or denies a request. Help lists them too.

| Keys | Action |
| --- | --- |
| Ctrl+N | New bot |
| Ctrl+Tab | Next bot (Ctrl+Shift+Tab goes back one bot) |
| Ctrl+1 … Ctrl+9 | Switch directly to a bot in sidebar order |
| Ctrl+W | Return to the bot or close the side panel. Running work continues. |
| Ctrl+J | Go to the message box |
| Ctrl+. | Stop the current task |
| Ctrl+B | Show or hide the sidebar |
| Ctrl+Shift+B | Open or close the bot’s browser |
| Ctrl+K | Search history |
| Ctrl+, | Settings |
| Ctrl+/ | The list of shortcuts (Help) |
| Ctrl+= / Ctrl+- | Larger or smaller text (kept across launches; also Settings, General, Appearance) |
| Ctrl+0 | Text at its usual size |

The terminal's keys are in [Terminal](terminal.md#keys).
