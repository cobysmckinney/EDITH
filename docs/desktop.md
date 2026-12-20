# Desktop app

Open the Orion shortcut, or run `npm start desktop` from a checkout. The desktop shares configuration, workspace, tools, skills and saved work with the [terminal](terminal.md).

On first launch, choose a [model service](providers.md). Enter the address and key if your service needs them. Choose from the available models or type a model ID when the service can’t list them. You can also use a local Codex or Claude Code sign-in.

**I don't have a key** offers a request you can send to whoever runs the service. **Set up in Settings instead** opens AI model in Settings. The banner there offers **Set up step by step** to return.

## The window

Start by messaging **Orion**. You can use this one bot for everything. If you want a specialist with its own instructions, notebook and optional schedule, choose **New bot** (Ctrl+N). See [Bots and scheduled tasks](bots-and-schedules.md).

- Select a bot to go straight to its messages. You can keep typing where you left off. **Find a bot** (Ctrl+Shift+K) matches names, @handles and instructions, even with the sidebar hidden. Enter opens the first match. Use ↑ and ↓ to choose a different bot.
- Ctrl+1 through Ctrl+9 switch to bots in sidebar order, starting with Orion. Ctrl+Tab and Ctrl+Shift+Tab move forward and back. **Compact bot list** leaves just the avatars.
- Right-click a bot or point to it and select **⋯**. Open **Bot settings**, **Scheduled tasks**, [Skills](skills-and-subagents.md), [Memory](web-and-memory.md) or **Computer** for that bot. Specialists also have **Notebook** and **Duplicate bot**.
- Choose **Usage** in the sidebar to review tokens and cost across conversations, helpers and scheduled tasks. To find earlier work, ask the bot you worked with to recall it.
- **Help** and **Settings** sit above the update notice. Use the back arrow, Escape or Ctrl+W to return.

Use **Find a setting** in **Settings**. Try “notifications”, “schedule”, “backup” or a key such as `MAX_WORKING_CHATS`. Press Enter for the first match, use the arrow keys to pick another or press Escape to clear your search. Search jumps directly to common controls and includes Advanced settings. The search uses a built-in list of names and terms. Saved values stay out of the search.

- **General** changes the theme, avatar motion, text size, notifications, dictation and what happens when you close the window.
- **Data and transfer** shows storage totals and includes **Move to another computer**. Use **Export…** to save your setup, then **Import…** on the destination computer to review what will change.
- **Rules** controls which actions require your approval and which to block.
- **AI model** manages providers, the default model, Claude Code and context windows Orion cannot detect.
- **Accounts** manages Microsoft 365 and the [GitHub CLI accounts](guide/getting-started.md#connect-github) shared with your terminal.
- **Updates** shows the running release, notes, channel and automatic updates.

Expand **Advanced** for **Behavior**, **Model details**, **Web search** and **Extensions**. **Behavior** lets you pause all scheduled tasks, change the default limit of eight concurrent tasks, set how Orion learns and show usage under replies. Pausing schedules leaves your bots available for messages.

Use the arrow keys, Home or End to move between tabs. If Orion detects a problem in `~/.orion/config`, a dot appears on **Settings** and a warning explains what needs attention. The window never receives saved API keys.

**The update line**, at the foot of the sidebar under Settings, is where an update waits for you; nothing appears above the conversation. It says one of: **Orion 27.2 is ready** with **Restart** ("Restart after tasks finish."), **Orion 27.2 is available** ("An administrator needs to install it.") with **Install…**, or **Updating to Orion 27.2…** with its step and percent. It never takes the keyboard. Its **×** ("Remind me in 3 days") hides it for three days; a release ready for two days turns the line amber, and after seven days it has no ×. With a window open Orion never restarts without your click; with no window open and nothing working, Orion in the notification area restarts into the update by itself.

Restart (here or in Settings, Updates) brings back the selected bot, the text in its message box and the side panel. After an update, a **What's new in Orion 27.2** card on the welcome screen shows a few lines from the notes the release carries, with **Show me** when the release added tour steps and **All release notes** (Settings, Updates); × dismisses it for that release. No tour starts by itself: the very first launch offers the tour on the welcome screen instead. See [Updates](installing.md#updates) for how they arrive.

### Working with a bot

An empty message area shows the bot's face, a message box and a few ways to start. Orion shows today's date, upcoming work, recent results, memories and skills. A specialist shows its instructions. Pick a suggestion to fill the message box, then edit it before sending. The optional tour covers messaging, watching work, answering questions and switching bots. In Settings, open Updates and choose **Take the tour** to replay it or **Feature guide** to explore individual topics.

The header shows the bot’s name and status. **Stop** interrupts work. The **⋯** menu lets you copy messages, check activity and diagnostics, see usage or open this bot’s skills and memory. A specialist’s messages, notebook and reports stay with it when you end a session.

Open **Browser** or **Files** beside the bot’s messages. Use the switch at the top of the panel to change views. **Expand** fills the window, and the back arrow returns to the bot. If a request needs an answer, the panel offers a way back to it.

Closing the panel with × or Ctrl+W keeps the pages open. Switching bots shows the selected bot's panel. Orion remembers the size and visibility of Browser and Files across launches.

### Returning to earlier work

Open the bot that handled the request and ask about the topic. For example, “Find the travel options we compared last week. Which one was refundable?” The bot can search its own saved conversations and scheduled work.

A bot waiting for an answer shows it in the sidebar. If a bot has other work open, use **⋯** on its row to switch to it. Open **Scheduled tasks** on that bot to check task reports.

Open **Needs review** in the sidebar. **Waiting now** shows each live question, approval or browser request with its bot, chat and waiting time. **Open chat** goes to the question. **Open browser** brings the waiting tab into view. You still decide what to answer or approve. Answering or cancelling removes that request automatically.

Below the live requests are scheduled runs that failed, skipped work or left a result uncertain. Filter by bot and choose **View report** for the saved result and any available action records. **Review in chat** drafts a question for the bot that owns the task. Orion uses a blank chat for a review. A specialist uses its own chat and leaves a draft or active task alone. Check the draft before sending it. **Mark reviewed** clears just that report, with an option to undo. The list covers the last 50 retained reports per task. If a report arrives during a break in an unfinished task, choose **Resume previous task** above the message box to continue it. A plain reply starts new work.

On a completed reply, open **Reply actions → Repeat on a schedule** to turn the original request into an editable task. You can also [set up a daily brief or watch one Outlook conversation](bots-and-schedules.md#scheduled-tasks) from **Tasks**.

Choose **Action history** under the latest reply or in the chat’s **⋯** menu for the latest task’s recorded changes and any recent file edits or moves you can undo. Submitted means the tool reported the action. Verified means Orion also checked its effect. When the result is uncertain, inspect the target before trying again. See [Undo something](guide/undo-something.md).

Orion saves progress automatically. For conversations with Orion, use **Pin** in the chat’s **⋯** menu to protect messages from cleanup. **Rename conversation** changes the title, and **Delete** removes the saved conversation after confirmation. Files you saved in your folders stay there. See [Automatic recovery](context-and-recovery.md#automatic-recovery).

Help (at the foot of the sidebar, or `/help` and `/docs`) opens on a home page: a search box, six "How do I…" cards (ask for research, use a website, check my inbox each morning, teach it a procedure, undo something, what it can and cannot see), the other short guides, then Reference (commands, keyboard shortcuts and this manual by topic) and, folded at the end, the pages for administrators and developers. Type to narrow the topics and headings; **Help home** brings the home page back. The guides are the files in [docs/guide](guide/README.md).

In Settings, General, **Appearance**, choose System, Light or Dark, change text size or turn off **Animate bot avatars**. Reduced motion on your computer also keeps the faces still. The theme and size apply from the splash screen onward. The message box and header become more compact when space is tight.

## Writing a message

After the first message, the composer stays at the bottom. Enter sends, Shift+Enter adds a line. Type `/` for the [commands](commands.md), everyday ones first, each with what it takes; typing narrows them ("/sch", or a word from a description), arrows select, Tab or Enter inserts. Up in an empty message box brings back the message you last sent to that bot. Down goes forward.

The model picker beside Send switches provider and model for the next message (it is hidden only when there is one provider and its full model list, once loaded, has one model; a provider whose list was never loaded keeps it): it lists each provider's recent models, loads a provider's full list on request, and accepts a typed model ID. Each session keeps its own provider and model.

Attach files with the paperclip's Attach files…, by dropping them on the composer, or by pasting an image. Text files up to 20,000 characters are included in the message; images are shown to the model with it; every file is copied to `~/.orion/attachments` (day folders older than 90 days are removed).

The microphone under the message box turns your speech into a draft on this computer once you download the dictation model. Review or edit the draft before sending it. Your model provider receives the message you send.

Orion works on its own. For steps that need your approval, a card appears above the message box. You can review [how approvals work](approvals.md) or open **Settings → Rules** to set limits.

## Working in a folder

Choose **Work in a folder…** from the paperclip menu. The folder appears under the message box. Relative paths and shell commands then start there. Use **×** to return to the bot’s usual working folder.

The folder stays with the saved conversation across restarts and `/new`. You can only change it while the bot is idle. Changing it ends the current shell session, so the next command starts in the new folder. Open (the folder's name, or Open Orion's workspace without a chosen folder) in the paperclip's menu shows that folder in the file manager.

## While Orion works

Each reply shows the work as it happens: one row per tool call with its status, result and duration from a second up (click for details), and a live status line that says "Thinking" while the model reasons. A file or folder shows by its name; its whole path is in the details. With "Show reasoning" on, each stretch of reasoning gets a row you can open. The plan has its own checklist, so updating it is not a row. When the reply finishes, the work folds into one line such as "Worked for 9s · 2 steps" above the answer; click it to review each step. Failed steps stay marked. For multi-step tasks, the model's plan shows as a checklist above the composer.

Text typed while a task runs is sent as a follow-up (`/update`, without attachments): it shows as queued until Orion reads it before its next action, several unread follow-ups are combined, and one the task never read (it was stopped first) goes back to the message box. `/btw <question>` asks a side question: the answer slides up from the message box (Esc or × closes it, which also stops a question still being answered) and is not added to the conversation.

If Orion needs information, it asks in the chat and marks the bot as waiting for you. Answer the card above the message box. Skipping a question lets the bot continue with a stated assumption. If you choose **Always allow…** on an approval, review the permission before saving it as a [rule](approvals.md#approval-rules).

Stop cancels a task. Cancelling does not undo an action already sent, or prove it did not happen: check uncertain effects.

A reply whose tools created, changed, moved, copied or downloaded files lists them under the answer, with Show in folder, which selects the file in the file manager (it never opens it). Copy under a reply, a run report or your own message copies its Markdown; Copy messages in the bot's ⋯ menu copies your messages and the answers (not the work steps). Right-click in the window for Cut, Copy, Paste and Select all, spelling suggestions on a misspelled word in the message box, and Copy link address on a link.

## Activity and usage

Activity and diagnostics, in the bot's ⋯ menu, opens a drawer: what Orion did (the live log) first, then how full the context window is, token usage for the conversation, today and recent days, and debug packs. "Show reasoning in replies" there (or `/thinking`) opens reasoning by default. Debug packs save themselves when something fails; Save snapshot adds one now and Open shows `~/.orion/debug` (see [Troubleshooting](troubleshooting.md)).

Choose **Usage** in the sidebar for totals across your work. To see token counts under replies and in a bot’s **⋯** menu, turn on **Show usage and cost** in **Settings → Advanced → Behavior → Replies**. This setting starts off.

Add token prices in **Settings → Advanced → Model details** for estimates. A dash means some requests in the total had no prices. A complete estimate of zero shows $0.00. The `/usage` command shows tokens for the last request, the conversation, today and the last 7 and 30 days, including the cached share. Daily totals are kept in `~/.orion/usage.json`.

## Orion's browser

Open **Browser** in the selected bot’s header to browse beside your messages. On a narrow window, use the back arrow to return to the bot. Closing the panel leaves its tabs open. Switching bots changes which tabs you see.

- **Find a page.** Enter a URL or a web search. Suggestions include the bot’s open tabs, shared bookmarks and pages visited in this profile. Choose **Ask** to put your words in the message box for review.
- **Work on a page.** Choose **Ask about this page** below an idle page, finish your request and send it. The draft references the tab without copying its URL or text. Keep the tab open until the bot finishes.
- **Take over.** Click or type in the page yourself. Use **Take over** to pause the bot on that tab, then **Hand back** with an optional note. When the bot asks you to sign in, select **Done, continue** or **I can’t do this**. A banner links to a request in another tab. Only you can choose a client certificate. For a smart card, the operating system asks for the PIN.
- **Manage sign-ins.** Click the bot’s name at the top of Browser. New specialists start with separate profiles. **Computer settings** lets a specialist use the shared profile instead. **Clear browsing data** signs out of sites and clears history for every bot using the selected profile.
- **Save a page.** Press the star to bookmark the current page or edit its name, note and folder. A new tab shows the four most recently saved pages. Search all bookmarks in the address bar or choose **Bookmarks** to filter by folder or by **Saved by a bot**. **Library** also holds tabs, history and downloads. The **Bot** label marks bookmarks saved by a bot. Check the site beneath each title. Bookmarks survive clearing a profile. A bot with its own folder keeps downloads in its Downloads subfolder. Other downloads go to your usual Downloads folder.

Each bot sees its own tabs. Popups stay with their opener. Each session can have eight bot-created tabs plus the ones you open. After 24 loaded pages, Orion can unload idle background tabs. A tab with work, a request for help or an active download stays loaded. Unloaded tabs keep their address and title, but reloading can lose unsaved entries. Finishing a task with **Done**, ending a session, deleting it or restarting Orion closes its tabs.

Scheduled tasks use their bot’s sign-ins in fresh tabs when the open desktop app runs them. These tabs close when the run ends. The terminal and scheduler daemon have no browser. See [Tools](tools.md#browser).

| Action | Shortcut |
| --- | --- |
| New, close or reopen tab | Ctrl+T, Ctrl+W or Ctrl+Shift+T |
| Next or previous tab | Ctrl+PageDown or Ctrl+PageUp |
| Go to the address | Ctrl+L |
| Back or forward | Alt+Left or Alt+Right |
| Reload | Ctrl+R or F5 |
| Find in page | Ctrl+F, then Enter or Shift+Enter. Esc closes Find. |
| Bookmark or open Library | Ctrl+D or Ctrl+H |
| Take over or hand back | Ctrl+Shift+P |

On macOS, use Cmd for Ctrl. Middle-click a tab to close it. The last ten closed tabs can be reopened during this session. Right-click a page for link, image, text, search and navigation commands. If a page fails to load, check the address and press **Try again**.

### Browser hardening

Orion's browser is the Chromium inside Orion's desktop runtime. That is Electron 44.4.5 with Chromium 152, which stays as it is on computers that allow only that approved build (see [Maintaining](maintaining.md#the-pinned-desktop-runtime)), so it falls behind Chromium's security fixes. It is meant for the work you do with Orion. For sites you do not trust, use an up-to-date browser when you have one.

To leave a page less to attack, Orion's browser tabs and artifact pages go without web features Orion does not use (`src/desktop/page-hardening.js`). Measured on Electron 44.4.5 (Chromium 152) on Windows 11, from a page on a local test server:

| Option | Measured | Taken |
| --- | --- | --- |
| Sandbox and site isolation | Both on already: each page's renderer and a cross-site frame's own process report sandboxed, and the cross-site frame runs in a separate process. Every renderer is now sandboxed whatever its settings (`app.enableSandbox`). Nothing turns site isolation off, and a test checks that no code does. | Yes (kept, enforced) |
| WebUSB, WebHID, Web Serial, Web Bluetooth, WebXR | Turned off per page (`disableBlinkFeatures`): `navigator.usb`, `.hid`, `.serial`, `.bluetooth` and `.xr` are gone. Device requests were already refused. | Yes |
| WebGPU | Cannot be turned off per page: `navigator.gpu` stays with `disableBlinkFeatures` or `--disable-blink-features`. Without Chromium's WebGPU service (`--disable-features=WebGPUService`, set as the desktop starts) `requestAdapter()` finds no adapter, so sites fall back to WebGL, which still works. This applies to the whole app; Orion's own window does not use WebGPU. | Yes |
| JavaScript without the JIT (`--js-flags=--jitless`) | Applies to every renderer, Orion's own window included; Electron cannot set it per page. Median of three runs: recursive fib(27) 4 → 29 ms, a 20-million-step loop 90 → 665 ms, regular expressions 115 → 630 ms, sorting 300,000 numbers 171 → 310 ms. JSON parsing and building 20,000 DOM nodes were unchanged. `WebAssembly` is undefined, which many sites need. | No |

## Files

Saving a file and opening its preview are separate steps. If a preview takes a while or fails, Orion gives you the file path. Use **Reload from the file** to try the preview again without repeating the save. Switching files or closing the panel cancels a preview that is still loading.

Orion makes documents for you as real files (artifacts) and shows them beside the messages in the Files panel: an HTML page, a PDF, a PowerPoint presentation, or an Excel workbook. Ask for a report, a one-pager or a slide deck; the reply that made one shows a card for it, and the document opens in the panel's Files, beside the messages when there is room (the Files button in the bot header, which appears once the bot has documents and counts them, or the panel's switch). A row at the top of Files lists the documents for the current session. A workbook Orion saves with `write_document` opens there too.

A page is shown live, a PDF in the built-in PDF viewer, and a presentation or workbook as a preview drawn from the file: slides with their text, tables, charts and pictures, or sheets as a grid with number formats and the results stored for formulas. The preview is simplified; Open shows a presentation, workbook or PDF in PowerPoint, Excel or your PDF reader; a page is shown only in the panel, never opened in another program. The panel also reloads the file, saves a copy where you choose, shows it in its folder, and lists every artifact of this session. Ask Orion to change a document and the panel shows the new version.

The panel's page is offline and separate from the app: it cannot load anything from the internet, reach Orion or leave for another address. A link it follows is offered to you to open in Orion's browser. Use the switch at the top of the panel to return to Browser or Files.

Files are saved in `~/.orion/artifacts` unless you name a place or the bot works in a folder you chose, and they stay there after the session ends. The terminal and scheduled runs create the same files and say where they are. A resumed conversation lists its artifacts again in the panel, without their cards. What the tools take is in [Tools](tools.md#artifacts).

## How replies are shown

Replies render basic Markdown as safe text: headings, emphasis, links, lists, inline code and fenced code. It is a lightweight renderer, not a full Markdown engine. Each request describes its limits so the model writes for it: short paragraphs and one-level lists, no Markdown tables, wide layouts, ASCII diagrams or emoji, headings and emphasis used sparingly, exact code and commands in code blocks, concise answers with only the detail that is needed. Unless you ask for a longer explanation, the model is asked to stay well under about 30 lines and to write long findings to a file instead.

Model reasoning (streamed by providers that expose it) is shown for inspection only, hidden by default, and never treated as a tool request.

## Closing the window while bots work

If you close the window during a task, Orion asks whether to keep working in the background, stop and quit, or cancel. "Don't ask again" saves the answer as `ON_CLOSE` (Settings changes it). Restarting into an update does not ask.

On Windows and macOS, keeping them working hides the window and Orion waits in the notification area (the menu bar on macOS), also when no bot is working but a task or bot is scheduled ([Bots and scheduled tasks](bots-and-schedules.md#when-tasks-run)). Everything goes on in the same process. A bot that needs an approval or an answer waits for it and notifies you, and opening Orion shows the window as it was. The rest of this section is about Linux, and about Restart to update, whose new window takes over while the old process finishes its tasks.

In the background, running tasks continue without a window and idle sessions close at once. Orion exits when the last one finishes. The next window (an update, or Orion opened again) shows them as "Finishing in the background" and opens each conversation when its task ends, ready to continue. Stop there ends the task. A task that needs an approval or an answer stops instead of waiting, with a note to continue it. `~/.orion/background` holds session and recovery ids only. Ctrl+C in the launcher's console and Force quit still stop everything; to stop one task, press Stop above its messages.

Orion's browser stays with the process that is finishing: tabs only you used close with the window, the tabs Orion opened or worked in stay for its tasks, muted. Only one Orion process can use the browser's sign-ins at a time, so if that process has used the browser, the next window's Browser panel says so and opens no tab until those tasks have finished.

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
| Ctrl+Shift+K | Find a bot |
| Ctrl+, | Settings |
| Ctrl+/ | The list of shortcuts (Help) |
| Ctrl+= / Ctrl+- | Larger or smaller text (kept across launches; also Settings, General, Appearance) |
| Ctrl+0 | Text at its usual size |

The terminal's keys are in [Terminal](terminal.md#keys).
