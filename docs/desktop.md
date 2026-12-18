# Desktop app

The desktop app is Wingman's main interface: `npm start desktop` from a checkout, or the Wingman shortcut an installer made. It uses the same configuration, workspace, tools, skills and saved conversations as the [terminal](terminal.md). The first launch takes three short screens: what Wingman is, connecting a model (pick a service and paste its key, or use Codex or Claude Code signed in on this computer; see [Providers and models](providers.md)), and how much it asks before acting: **Asks first** (chosen for you) or **Works on its own**, the same choices as Settings' "New chats start in"; **Plans first** is chosen in each chat's message box. **I don't have a key** shows a request you can copy and send to whoever runs the service, and **Set up in Settings instead** opens the full form in Settings, AI model; the banner it leaves offers **Set up step by step** to come back.

## The window

The sidebar on the left holds, from the top:

- **Search chats** (Ctrl+K), which opens History with its search ready, and **New chat**.
- **Needs you**: chats waiting for your approval or answer, or stopped by a problem, and chats whose browser waits for you (a hand-off, a page's dialog, a certificate to choose). It shows only while one waits.
- **Chats**: every other chat you are working with, pinned ones first, then newest. A spinner shows a chat at work and a check a result you have not read yet. Right-click a chat for Done, Pin and Rename.
- **Bots**: each bot with what it is doing or when it runs next, and the scheduled tasks after them, marked with a clock. Click a bot to chat with it, or a task to see it on the Bots page; **All bots** opens the Bots page (create bots and scheduled tasks, run or teach them, read and edit what bots learned, and read recent runs) and **Upcoming** its list of what runs next. See [Bots and scheduled tasks](bots-and-schedules.md).
- **Places**, each a labelled row: **Skills** (read every workflow, start one, or teach a new one; see [Skills and subagents](skills-and-subagents.md)), **Memory** (review, search, add, edit and forget memories; see [Web, memory and plans](web-and-memory.md)) and **History** (saved conversations, below), plus **Scripts** and **Changes** on Windows.
- **Help** and **Settings** at the foot, and under them the update line when an update needs you (below).

**Settings** has five tabs for everyday choices: **General** (appearance, chats, the window, bots and dictation), **Asking and safety** (how much a new chat asks, and the rules Always allow saved), **AI model** (model providers, the model new chats use, Claude Code, and the window of a model Wingman cannot detect), **Accounts** (Microsoft 365) and **Updates** (the running release, its notes, the channel and automatic updates). Under **Advanced**: **Model details** (long conversations, the context window for every model, token counts and prices), **Subagents**, **Web search**, **Rules** (the rule editor), **Tools and folders** (storage folders, moving to another computer, custom tools), **Usage** (tokens used by every chat, helper and scheduled run) and **Learning details**.

The arrow keys, Home and End move along the tabs. A link to a tab from before 27.1 still opens the right place (Models is AI model, Connections is Accounts, Permissions is Rules, System is Tools and folders). When the settings file (`~/.wingman/config`) has a value Wingman cannot use, a key it does not know, or could not be read, Settings lists the problems above every tab and the Settings button in the sidebar has a dot; the chat no longer shows them. Saved API keys are never sent back to the window.

**The update line**, at the foot of the sidebar under Settings, is where an update waits for you; nothing appears above the conversation. It says one of: **Wingman 27.2 is ready** with **Restart** ("Working chats keep going."), **Wingman 27.2 is available** ("An administrator needs to install it.") with **Install…**, or **Updating to Wingman 27.2…** with its step and percent. It never takes the keyboard. Its **×** ("Remind me in 3 days") hides it for three days; a release ready for two days turns the line amber, and after seven days it has no ×. With a window open Wingman never restarts without your click; with no window open and nothing working, Wingman in the notification area restarts into the update by itself.

Restart (here or in Settings, Updates) brings back the open chat, the text in its message box and the side panel. After an update, a **What's new in Wingman 27.2** card on the welcome screen shows a few lines from the notes the release carries, with **Show me** when the release added tour steps and **All release notes** (Settings, Updates); × dismisses it for that release. No tour starts by itself: the very first launch offers the tour on the welcome screen instead. See [Updates](installing.md#updates) for how they arrive.

A place opens in the middle of the window, in the chat's stead, and replaces the place shown before it. **Back to chat** at its top left, Escape or Ctrl+W bring the chat back.

**Chats, Done, Pin, History and Delete.** A *chat* is a conversation you are working with; Needs you and Chats in the sidebar list them. *Done* (in the chat's header, or right-click it in the sidebar) says its work is finished: the chat leaves the sidebar, its conversation stays in History, and Wingman shows a new chat; Undo on the notice, or sending the Done chat a message, brings it back. A chat left idle for 7 days becomes Done by itself, never while it works, waits for you, has a result you have not read, is on screen or is pinned; Settings, General, Chats changes the days or turns it off. When Wingman judges that it has finished what you asked and nothing is pending, it may mark the chat Done too, but only after you have seen its reply (the chat was shown while Wingman's window was in front and focused) and then left the chat (picked another chat or a page, or closed the window); a notice offers Undo, which brings the chat back to Chats and leaves you where you are, and History says Done by Wingman.

It never does so for a pinned chat, a bot's chat, or one that is working, waits for you (an approval, a question, its browser) or has a reply you have not read, and a new message to the chat before you leave it cancels it. Settings, General, Chats has the switch "Wingman may mark finished chats Done". *Pin* (in the chat's ⋯ menu, the sidebar or History) keeps a chat at the top of Chats and its conversation in History for good. *History* lists every saved conversation; a row still in Chats says In Chats. *Delete* (in the chat's ⋯ menu, or in History) removes a conversation for good once you confirm; files Wingman saved in your folders stay. A bot's chat has none of these: it stays with its bot.

Pick a chat in the sidebar to see its conversation. The panel on the right can show that chat’s **Browser**, **Files** (documents Wingman made in it), or **RDP** (Remote Desktop on Windows). Use the buttons in the chat header to open or close the panel. Switch views at the top of the panel. Expand gives the panel the whole window, and **Chat** brings the conversation back. In a narrow window the panel always takes the whole window.

Closing the panel with × or Ctrl+W keeps browser pages and remote desktops connected. Switching chats disconnects Remote Desktop and shows the new chat’s own panel. Wingman remembers the size and visibility of Browser and Files across launches. Remote Desktop always starts closed.

The chat's header shows its title and state, **Done**, **Browser**, **RDP** (on Windows), **Files** (once the chat has documents, with how many), the **⋯** menu (Copy conversation, Pin, Rename, Activity and diagnostics, Usage, Delete) and, while it works, **Stop**. In a narrow window the buttons keep their names for screen readers and show only their icons.

Saved conversations are listed in History, pinned ones first, then by period, each with its folder, model and length; scheduled runs are marked with a clock. Search matches titles at once and, a moment later, words inside conversations, with a snippet of where they appear. A row can be renamed (renaming a chat names its conversation too), pinned or deleted; a row whose chat is still in Chats says In Chats, one that became Done by itself says so, and one Wingman marked Done says Done by Wingman. A resumed conversation is listed once, however many recovery records continue it; deleting it removes them all. Only the chat on screen starts at launch; the others open their conversation when you first show or use them.

An empty conversation greets you with the date and a short brief: the next scheduled task, what Wingman remembers and how many skills of your own you have (or a link to browse them), plus starters that fill the composer. Until you have taken it or said Not now, it also offers a one-minute tour of four steps: the message box, watching Wingman work, answering when it asks, and the sidebar. The tour never starts by itself; Settings, Updates, Take the tour replays it.

Help (at the foot of the sidebar, or `/help` and `/docs`) opens on a home page: a search box, six "How do I…" cards (ask for research, use a website, check my inbox each morning, teach it a procedure, undo something, what it can and cannot see), the other short guides, then Reference (commands, keyboard shortcuts and this manual by topic) and, folded at the end, the pages for administrators and developers. Type to narrow the topics and headings; **Help home** brings the home page back. The guides are the files in [docs/guide](guide/README.md).

**Appearance.** Settings, General, Appearance chooses the theme (System follows your computer's light or dark setting; Light or Dark keeps one) and the text size (Small, Default, Large, Larger; Ctrl+= and Ctrl+- step between them). Both are kept across launches and apply from the splash screen on. When the chat is narrow, beside the browser or the sidebar as well as in a small window, its header and message box take their compact form.

## Writing a message

The composer stays at the bottom. Enter sends, Shift+Enter adds a line. Type `/` for the [commands](commands.md), everyday ones first, each with what it takes; typing narrows them ("/sch", or a word from a description), arrows select, Tab or Enter inserts. Up in an empty message box brings back the message you sent before in that chat; Down goes forward.

The model picker beside Send switches provider and model for the next message (it is hidden only when there is one provider and its full model list, once loaded, has one model; a provider whose list was never loaded keeps it): it lists each provider's recent models, loads a provider's full list on request, and accepts a typed model ID. Each chat keeps its own provider and model.

Attach files with the paperclip's Attach files…, by dropping them on the composer, or by pasting an image. Text files up to 20,000 characters are included in the message; images are shown to the model with it; every file is copied to `~/.wingman/attachments` (day folders older than 90 days are removed).

The microphone under the message box dictates on this computer once you have downloaded the dictation model; audio and transcripts never leave the machine.

The mode chip under the message box sets the chat's [approval mode](approvals.md), also while a task runs: **Asks first** (Ask), **Works on its own** (Auto) or **Plans first** (Plan); its menu says what each does.

## Working in a folder

"Work in a folder…" in the paperclip's menu chooses a folder for that chat, and the folder shows as a chip under the message box. Wingman then works there: relative paths, `run_shell`, the model's workspace and AGENTS.md guidance all use the folder. The chip's × goes back to the default workspace, the directory Wingman was started from, which is also where a chat without a folder works.

Each chat has its own folder; it is kept across restarts, `/new` and with the saved conversation, and it can change only while the chat is idle. Changing it ends the chat's shell session, so the next command starts in the new folder. Open (the folder's name, or Open Wingman's workspace without a chosen folder) in the paperclip's menu shows that folder in the file manager.

## While Wingman works

Each reply shows the work as it happens: one row per tool call with its status, result and duration from a second up (click for details), and a live status line that says "Thinking" while the model reasons. A file or folder shows by its name; its whole path is in the details. With "Show reasoning" on, each stretch of reasoning gets a row you can open. The plan has its own checklist, so updating it is not a row. When the reply finishes, the work folds into one line such as "Worked for 9s · 2 steps" above the answer; click it to review each step. Failed steps stay marked. For multi-step tasks, the model's plan shows as a checklist above the composer.

Text typed while a task runs is sent as a follow-up (`/update`, without attachments): it shows as queued until Wingman reads it before its next action, several unread follow-ups are combined, and one the task never read (it was stopped first) goes back to the message box. `/btw <question>` asks a side question: the answer slides up from the message box (Esc or × closes it, which also stops a question still being answered) and is not added to the conversation.

When Wingman needs one fact from you mid-task it asks with a question card, and the chat shows "Needs your answer". While a question or an approval waits, the status line says "Waiting for your answer" and the message box has no Send: answer the card above. Your answer goes back into the same task; skipping it lets Wingman go on with a stated assumption. Approval cards offer "Always allow", which saves a rule in `~/.wingman/approvals.json` (see [Approvals and modes](approvals.md)).

Stop cancels a task. Cancelling does not undo an action already sent, or prove it did not happen: check uncertain effects.

A reply whose tools created, changed, moved, copied or downloaded files lists them under the answer, with Show in folder, which selects the file in the file manager (it never opens it). Copy under a reply, a run report or your own message copies its Markdown; Copy conversation in the chat's ⋯ menu copies your messages and the answers (not the work steps). Right-click in the window for Cut, Copy, Paste and Select all, spelling suggestions on a misspelled word in the message box, and Copy link address on a link.

## Activity and usage

Activity and diagnostics, in the chat's ⋯ menu, opens a drawer: what Wingman did (the live log) first, then how full the context window is, token usage for the conversation, today and recent days, and debug packs. "Show reasoning in replies" there (or `/thinking`) opens reasoning by default. Debug packs save themselves when something fails; Save snapshot adds one now and Open shows `~/.wingman/debug` (see [Troubleshooting](troubleshooting.md)).

**Show usage and cost** (Settings, General, Chats) adds token figures to each finished reply's summary line and to Usage in the chat's ⋯ menu. It is off in a new installation and on in one that had Wingman before; when it is off, token and cost figures appear only in Settings and the Activity drawer. `/usage` shows tokens for the last request, the conversation, today and the last 7 and 30 days, with the cached share and cost estimates when the `PRICE_*` keys are set. Daily totals are kept in `~/.wingman/usage.json`.

## Remote Desktop on Windows

Choose **RDP** in the chat header. Select a Windows computer from your inventory or type its full name and press Enter. The default port is 3389. For a different port, paste a destination like `pc.example.org:3391` or `[2001:db8::1]:3391`. You can also ask Wingman to open Remote Desktop for an inventory host.

Check the computer and port before confirming. The remote computer can use your redirected smart card during the connection. If the connection drops, the panel keeps the destination ready for another attempt. Each attempt requires your confirmation.

Select your CAC in Windows Security and enter your PIN only there. You control the live desktop. A dot beside RDP means there is an active session or sign-in. When the panel is hidden, the bar above the workspace shows the destination and status. Choose **Show desktop**, **Cancel** or **Disconnect** there. To end your Windows session, sign out on the remote computer first.

To have Wingman do work on the computer, choose **Draft task**, keep the destination line, finish the request in the message box and send it. Commands use a separate WinRM or SSH connection with its own permissions. Review the destination and account type before approving each command. For a computer outside your inventory, **Draft setup** helps you get started. See [Remote Desktop and CAC sign-in](tools.md#remote-desktop-and-cac-sign-in) for requirements.

## Wingman's browser

Browser in the chat header opens the chat's own browser in the panel on the right, beside the chat, or with the whole window when it is narrow. It has its own page tabs, an address bar (a web address, or words to search for; your bookmarks are suggested as you type), back, forward and reload.

Keys in the browser: Ctrl+T opens a new tab, Ctrl+W closes the tab, Ctrl+Shift+T opens the tab closed last again (the last 10 are remembered while Wingman runs), Ctrl+PageDown and Ctrl+PageUp go to the next and previous tab, Ctrl+L goes to the address bar, Ctrl+R or F5 reloads, Alt+Left and Alt+Right go back and forward, and Ctrl+F finds text in the page (Enter and Shift+Enter go to the next and previous match, Esc closes it; the magnifier in the panel does the same). On macOS, Cmd works as Ctrl. A middle click on a tab closes it. Right-click in a page for its menu: open a link in a new tab or copy its address, copy or open an image, cut, copy and paste in a field (with spelling suggestions), search the web for the selected text, or back, forward, reload and copy the page's address. When a page cannot be opened (no connection, a site that does not exist or refuses, a certificate problem) the panel says why, keeps the address, and "Try again" loads it again.

Each chat has its own browser: the panel shows the tabs of the chat you are viewing, and switching chats switches them. A tab you open belongs to the chat you are viewing, a tab Wingman opens to the chat that opened it, and a page's popup to its opener's chat; a chat never sees, reads or types into another chat's tabs. Wingman opening a page in a chat you are not viewing does not change what the panel shows. When such a chat needs you in its browser (a hand-off, a page's dialog, a certificate to choose), it moves to Needs you in the sidebar and waits there until you view it. Wingman opens at most 8 tabs in a chat; tabs you open yourself do not count toward that and are never refused by it.

To keep memory in check, at most 24 pages are loaded at once: past that, the least recently used tabs of chats that are idle and not in view are unloaded, keeping their address and title, and load again when you view that chat or Wingman uses them (what a page held, such as text typed into a form, is lost). A tab with a hand-off, a page dialog, a certificate request or a download in progress is never unloaded, nor are the tabs of a chat that is working. Marking a chat Done, closing or deleting it closes its tabs, and bringing it back does not reopen them. Tabs are not restored after Wingman restarts.

Sign in to a site there once and Wingman can work on it: the browser keeps its own profile in `~/.wingman/browser`, apart from your other browsers. The profile is one for all chats, so are the sign-ins and bookmarks: a site's account state is shared, and signing out of a site in one chat signs every chat out of it. Wingman works in the same tabs with the `browser` tool and you can watch it, and click and type yourself at any time; a tab Wingman is working in is marked. Wingman opening a page in the chat you are viewing opens the browser until you close the panel on it; the page tabs stay open either way and Wingman keeps working in them out of sight. A page's own alert, confirm or prompt appears in the panel, for you or Wingman to answer. Downloads go to your Downloads folder. Browser options has "Clear browsing data", which signs you out of every site.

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

Wingman makes documents for you as real files (artifacts) and shows them beside the chat in the Files panel: an HTML page, a PDF, a PowerPoint presentation, or an Excel workbook. Ask for a report, a one-pager or a slide deck; the reply that made one shows a card for it, and the document opens in the panel's Files, beside the chat when there is room (the Files button in the chat header, which appears once a chat has documents and counts them, or the panel's switch). A row at the top of Files lists the chat's documents; Files always shows the chat in view's. A workbook Wingman saves with `write_document` opens there too.

A page is shown live, a PDF in the built-in PDF viewer, and a presentation or workbook as a preview drawn from the file: slides with their text, tables, charts and pictures, or sheets as a grid with number formats and the results stored for formulas. The preview is simplified; Open shows a presentation, workbook or PDF in PowerPoint, Excel or your PDF reader; a page is shown only in the panel, never opened in another program. The panel also reloads the file, saves a copy where you choose, shows it in its folder, and lists every artifact of the chat. Ask Wingman to change a document and the panel shows the new version.

The panel's page is offline and separate from the app: it cannot load anything from the internet, reach Wingman or leave for another address. A link it follows is offered to you to open in Wingman's browser. Use the switch at the top of the panel to return to Browser or Files.

Files are saved in `~/.wingman/artifacts` unless you name a place or the chat works in a folder you chose, and they stay there when a chat is closed. The terminal and scheduled runs create the same files and say where they are. A resumed conversation lists its artifacts again in the panel, without their cards. What the tools take is in [Tools](tools.md#artifacts).

## How replies are shown

Replies render basic Markdown as safe text: headings, emphasis, links, lists, inline code and fenced code. It is a lightweight renderer, not a full Markdown engine. Each request describes its limits so the model writes for it: short paragraphs and one-level lists, no Markdown tables, wide layouts, ASCII diagrams or emoji, headings and emphasis used sparingly, exact code and commands in code blocks, concise answers with only the detail that is needed. Unless you ask for a longer explanation, the model is asked to stay well under about 30 lines and to write long findings to a file instead.

Model reasoning (streamed by providers that expose it) is shown for inspection only, hidden by default, and never treated as a tool request.

## Closing the window while chats work

Closing the window while chats have tasks running asks first: keep them working in the background, stop them and quit, or cancel. "Don't ask again" saves the answer as `ON_CLOSE` (Settings changes it). Restarting into an update does not ask.

On Windows and macOS, keeping them working hides the window and Wingman waits in the notification area (the menu bar on macOS), also when no chat works but a task or bot is scheduled ([Bots and scheduled tasks](bots-and-schedules.md#when-tasks-run)). Everything goes on in the same process: a chat that needs an approval or an answer waits for it and notifies you, and opening Wingman shows the window as it was. The rest of this section is about Linux, and about Restart to update, whose new window takes over while the old process finishes its chats.

In the background, working chats keep going in that process without a window; idle ones close at once. Wingman exits when the last one finishes. The next window (an update, or Wingman opened again) shows them as "Finishing in the background" and opens each conversation when its task ends, ready to continue. Stop there ends the task. A task that needs an approval or an answer stops instead of waiting, with a note to continue it. `~/.wingman/background` holds chat and recovery ids only. Ctrl+C in the launcher's console and Force quit still stop everything; to stop one task, press Stop in its chat.

Wingman's browser stays with the process that is finishing: tabs only you used close with the window, the tabs Wingman opened or worked in stay for its tasks, muted. Only one Wingman process can use the browser's sign-ins at a time, so if that process has used the browser, the next window's Browser panel says so and opens no tab until those tasks have finished.

## Keyboard shortcuts

Use Cmd instead of Ctrl on a Mac, except for Ctrl+Tab. Each works anywhere in the window, also while a page in the browser has the keyboard; none approves or denies a request. Help lists them too.

| Keys | Action |
| --- | --- |
| Ctrl+N | New chat |
| Ctrl+Tab | Next chat in the sidebar, Needs you first (Ctrl+Shift+Tab: previous) |
| Ctrl+1 … Ctrl+9 | The first … ninth chat in the sidebar |
| Ctrl+W | Go back to the chat from a place, or close the panel beside the chat (the chat keeps going); otherwise nothing |
| Ctrl+J | Go to the message box |
| Ctrl+. | Stop the shown chat's task |
| Ctrl+B | Show or hide the sidebar |
| Ctrl+Shift+B | Open or close this chat's browser |
| Ctrl+K | Search chats (History) |
| Ctrl+, | Settings |
| Ctrl+/ | The list of shortcuts (Help) |
| Ctrl+= / Ctrl+- | Larger or smaller text (kept across launches; also Settings, General, Appearance) |
| Ctrl+0 | Text at its usual size |

The terminal's keys are in [Terminal](terminal.md#keys).
