# Desktop chat protocol

The desktop runs several chats at once in the main process (`src/desktop/chats.js`).
Each chat owns one agent: its own conversation, recovery record, cancellation,
usage, approvals and staged attachments. The renderer talks to it only through
`window.orion` (`src/desktop/preload.cjs`); every call is an `ipcRenderer.invoke`
on `orion:<channel>` and the main process rejects requests from any other frame.

## Ids and validation

- `chatId`: `chat-` + 12 lowercase hex (`/^chat-[0-9a-f]{12}$/`). Checked in the
  preload and again in main; an unknown or closing chat rejects with
  `That chat is closed.`, a malformed one with `Invalid chat.`
- `requestId` (prompts): a safe integer, unique **within one chat only**. Always
  answer by `(chatId, requestId)`.
- `sessionId`: a saved session or recovery record id (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/`,
  the session store's own pattern; `src/desktop/ids.js`).
- Text input: at most 100,000 characters. Chat names: 1 to 80 characters.

## Startup

1. Subscribe: `orion.chats.onEvent(cb)` (all events of all chats).
2. `orion.ready()` -> `{ activeChatId }`. Restores the open-chat list saved in
   `~/.orion/desktop-chats.json` (or creates one chat) and starts the active chat
   only (first-run setup prompts appear in that chat). Every other chat shows its
   saved title with `ready: false` and starts when it is first activated, sent to
   (`submit` and the other chat methods wait for it), opened as a bot's chat or
   handed a task another process finished. A chat reopens its conversation with
   `/resume <sessionId>` when it starts. Calling `ready` again (renderer reload,
   setup finished) is safe and re-sends `chats:status`.
3. For each chat you show, `orion.chats.snapshot(chatId)` (or `activate`) gives
   its buffered events to rebuild the view (see Replay).

## Methods (`window.orion.chats`)

<!-- BEGIN GENERATED ipc chats: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Returns | Notes |
| --- | --- | --- |
| `changes(chatId)` | `{ actions, files, scope }` | Latest task receipts and retained local file changes for this conversation. The opaque scope binds confirmation to the same conversation. |
| `undoChange(chatId, scope, id)` | `{ id, undoneAt }` | After confirmation, reverse an eligible file edit or move if the target is unchanged. No paths come from the window. |
| `clearChanges(chatId, scope)` | count | After confirmation, discard this conversation’s retained restore copies. Does not remove the task evidence. |
| `list()` | `ChatsView` | Same payload as `chats:status`. |
| `create({ title?, activate? = true })` | `ChatSummary` | Starts the agent once Orion is configured. Up to 24 general sessions can be open, plus one for each specialist. |
| `close(chatId)` | `{ closed, sessionId, activeChatId }` | Cancels work (bounded, 5 s), saves a recovery checkpoint, quits the agent. Closing the active chat activates the most recently used remaining chat (open ones first); closing the last chat opens a new one. |
| `rename(chatId, title)` | `ChatSummary` | Sets a custom title (kept across restarts). |
| `settle(chatId, settled = true)` | `{ settled, activeChatId }` | Marks the work Done or, with `false`, brings it back (Undo). Completing the active session opens an empty one with Orion. Rejects for a specialist, while the session is busy or when it has no conversation. Sending a message in a finished session brings it back. When Orion needs room for more work, the oldest finished session closes if it is idle and off screen. |
| `inView(showing)` | `showing` | Whether the window shows the chat (`true`) or a page over it, such as Settings or Usage (`false`): a boolean, validated in the preload and main. Showing a page leaves the chat, which may let Orion mark it Done (see Done by Orion). |
| `delete(chatId)` | `{ deleted, activeChatId }` | Delete in the chat's menu, after the renderer has asked the user: closes the chat without saving it and deletes every saved record of its conversation. The active chat is replaced by a new chat first. Rejects for a bot's chat or while the chat works; rejects after closing when a record could not be deleted. |
| `activate(chatId)` | `Snapshot` | Marks the chat shown (clears `done`/unseen) and returns its snapshot. |
| `snapshot(chatId)` | `Snapshot` | Without changing the active chat. |
| `openSession(sessionId, here = false)` | `ChatSummary` | Opens a saved conversation in a new chat, or activates the chat that already has it open. Asked again while that chat is still opening, it resolves (or rejects) with the first call. `here` resumes a session from another workspace in this one (otherwise rejects with `...different workspace...`). |
| `submit(chatId, text, attachmentIds = [], invitees?)` | `undefined` | Starts a turn or slash command and resolves on acceptance. Watch events for completion. Optional invitees must match the @mentions in a plain message in order. They get the message text and the board for that request only. Plain messages including queued browser notes allow 50,000 characters. Send attachment ids only with messages, `/continue`, `/learn`, `/skills run` or `/author-skill`. A refusal leaves files staged. Rejects when the chat is busy or awaiting an answer, or when `maxWorking` chats are already working. |
| `cancel(chatId)` | `true` | Stop button: dismisses that chat's prompt and cancels its request only. |
| `setReasoning(chatId, visible)` | `visible` | "Show reasoning in replies": a boolean (validated in the preload and main). The main process owns the flag, which `/thinking` also toggles; the chat's `reasoning-visible` event reports it. |
| `pickDirectory(chatId)` | path or `null` | Shows a folder dialog in the main process and makes the chosen folder the chat's working folder: its relative paths, `run_shell`, approvals' workspace, and the model's `Workspace` use it (`src/workspace.js`). The renderer never supplies a path. Resolves the folder now in use; a cancelled dialog changes nothing. Rejects while the chat works or awaits an answer. The folder is `meta.directory`, is saved with the open-chat list and the conversation, and survives `/new`. Changing it ends the chat's shell (and Administrator) session. |
| `clearDirectory(chatId)` | `string | null` | Back to the bot’s working folder, or the default workspace if it uses Orion’s folder. Same rules as `pickDirectory`. |
| `openDirectory(chatId)` | `true` | Opens the chat's folder (`meta.directory`), or the default workspace without one, in the file manager. The folder is the chat's own; the renderer sends none. Rejects when it no longer exists. |
| `revealFile(chatId, fileId)` | `true` | "Show in folder" for a file a reply wrote: selects it in the file manager (`shell.showItemInFolder`), never opens it. `fileId` is an id from that chat's `turn-files` events; main looks the path up in the chat's own record. Rejects any id the chat did not record (`That file is not one this chat recorded.`) and a file that is gone. |
| `closeAdmin(chatId)` | `boolean` | Ends that chat's elevated (Administrator) PowerShell session (`true` if one was running). The header's "Admin session ×" button. |
| `answer(chatId, requestId, value)` | `boolean` | `value`: `null` (dismiss/deny), or a string. Confirm prompts take `'approve'`, `'always'` (when `allowAlways`), anything else denies. `false` if that prompt is no longer pending. |
| `answerCredential(chatId, requestId, value)` | `boolean` | Answers a `credential` prompt only. `value`: `{ username, password }` (strings, at most 256 / 1024 characters, no other keys) or `null` (cancel). Validated in the preload, in main and in the chat UI; the password stays in the main process (stored with DPAPI) and is never echoed back in any event. `answer()` cannot answer a credential prompt, and this cannot answer any other prompt. |
| `taskState(chatId)` | `{ taskId, status }` | For in-flight follow-ups. |
| `updateTask(chatId, taskId, text)` | `boolean` | A follow-up for the running task (`/update`): text of at most 50,000 characters, no attachments. `true` once it is queued; the chat then gets `follow-up` events (see Events). The agent keeps one unread follow-up per task, so one sent while an earlier one is still unread is combined with it (earlier text, blank line, new text) and neither is lost. |
| `sideQuestion(chatId, text)` | `true` | A side question (`/btw`): at most 4,000 characters, validated in the preload and main. Works whether or not the chat is working and changes neither its status, its conversation nor its task. The answer arrives as `side` events. A newer question replaces one still being answered. |
| `dismissSide(chatId, id)` | `boolean` | The side answer's panel was closed: stops question `id` if it is still being answered (`true` when it was). |
| `attachDialog(chatId)` / `attachFiles(chatId, files)` / `attachData(chatId, name, bytes)` | `[{ id, name, kind, size }]` | Staged per chat, at most 10 per message. Files attached in one call are staged together or not at all: when one cannot be attached (too large, a folder) or they do not all fit, the call rejects and stages nothing. |
| `removeAttachment(chatId, id)` | `boolean` | |
| `keep(chatId, kept)` | `ChatSummary` | Pin (in the chat's menu): `true` exempts the chat's conversation from the conversation storage limit, `false` lets it go again (clearing every record of it). Saves the idle conversation at once; a running task's next checkpoint carries it. Rejects for a chat with no conversation. |
| `resume(chatId, sessionId, here = false)` | `{ chatId }` | Resumes into the supplied general session. Specialists retain their own messages. If the saved work belongs to a bot or is already open, activates its owner and returns that id. |
| `usage(chatId)` | usage view | That chat's session usage plus totals for the last 24 hours, 7, 30 and 90 days. |
| `onEvent(cb)` | unsubscribe fn | Every event (chat events and global events). |
<!-- END GENERATED ipc -->

### Scheduled runs that need review

`review.list()` returns short summaries and an unreadable count across
the current tasks. An Outlook watch also carries `watch: { id, subject }`
for the user to open it. The subject stays out of the follow-up draft.
`review.detail(id, page = 0)` returns a page of the report, the page count
and errors. Pages start at zero and preserve whole Unicode characters. The
action receipts and session id are available only when the saved run's
job and owner match. `review.mark(id, done)` acknowledges one run or
undoes its acknowledgement. None of these methods executes a task.
The chat draft uses the owning bot and waits for the user to send it.

### Outlook reply watches

`outlook.threads(subject)` returns `{ account, rows }`. Each row has a
short-lived `choice`, the subject as `title`, the sender as `from` and the
received timestamp. A missing saved connection returns
`{ needsSignIn: true, rows: [] }`. Choices are held in main for at most
ten minutes and are bound to the sign-in that supplied the headers.

`outlook.watch(choice, botId, mode, minutes, deadline)` confirms a choice
once and returns the schedule view. A null bot id means Orion. The deadline
is an absolute time in milliseconds within 90 days. The permitted intervals
are 5, 15, 30, 60, 240 and 1440 minutes. A job's `watch` view contains
`account`, `mode`, `deadline`, the last successful `checked` time and any
`closed` outcome, `gap` or Outlook `link`. Only main resolves the conversation
and compares the saved identifiers. The window supplies no Graph path.

### Bot chats

A bot has its own profile and zero or more scheduled tasks.
Each specialist has a separate slot in the open session list. The first
24 entries stay in `chats`, with the active one and general work first
when the list overflows. `moreChats` holds up to 40 additional entries.
When an older desktop has reopened the same bot or session, the record
in `chats` wins.
`createScheduledTask(fields)` accepts an optional `botId` checked against
the schedule under its lock. A missing or null owner means Orion. A task
in `schedule().jobs` has its own id, timing and history. A
specialist's task has a `botId`, and its reports and notifications lead to
that bot. A `bots.action` of `profile` changes the name and instructions.
Existing task restrictions survive profile and schedule edits. A `timing` action changes only the original mission's schedule
(text, or null to stop scheduling it). Removing a profile stops and removes
its own tasks, retaining saved conversation records. The desktop sends
`remove` with `{ tasks, taskIds, clearBrowser }` after review. The count
and list include the bot’s id for a scheduled mission. Main compares the
list before closing, before clearing and under the schedule lock. A change
aborts deletion and the window refreshes the review. Older callers can
omit `taskIds` and get a count check followed by the same checks under lock.
`hasPrivateBrowser: true` means a dedicated profile exists, including one
left after switching to shared. Only an explicit `clearBrowser: true` also
clears that dedicated profile. Its key stays in main.

A profile has a `workspace` and `computer: { ownFolder, ownBrowser }`.
`folderUnavailable: true` means its managed folder cannot be used.
The user can restore the folder or reapply the settings to create an
empty one. A link in the path is never replaced.
`bots.create` can supply those two switches. An on-demand profile can also
supply `firstTask` with a name, prompt and schedule. The host
assigns its owner and folder and stores both records in one change. The
`computer` action accepts
the same switches when the bot and its tasks are idle. The main process
chooses the paths and browser session. `bots.openFolder(botId)` opens the
saved working folder, with null for Orion's workspace. Changing the
settings closes this bot's tabs and stops its browser downloads. Each
scheduled run has fresh tabs in its bot's browser profile. Sign-ins and
visit history stay with the profile. Bookmarks are shared.

Each bot has one chat, the conversation the user has with that bot.
`orion.bots.chat(botId)` resolves its `ChatSummary` (with `botId` set) and makes
it the active chat: the chat already open for the bot, else a new chat that
restores the bot's last conversation. It rejects for an unknown bot. The chat's
agent is bound to the bot (it answers as the bot, from its mission, notebook
and run reports; see docs/bots-and-schedules.md). Everything in the table above works
on it by `chatId`, except `settle`, which rejects (close it instead: the bot
keeps the conversation). `openSession`/`resume` of a conversation with a bot
open that bot's chat. The renderer shows a bot's chat on the bot's row, not in
the chat sections; a chat whose bot was deleted has `botId: null` again.

The report of every unattended run of a bot is placed in the bot's chat: a
`message` with role `RUN REPORT` (`**Unattended run: <outcome>** · <when>` and
the report, at most 2,000 characters). It is part of the chat's conversation
(`agent.postMessage`, src/agent/host-posts.js), so a restored chat shows it
again under the same role. `postMessage` returns false, placing and showing
nothing, when the conversation with the report in it could not be saved; the
report stays owed. Of the reports at the end of a conversation that nobody
replied to, only the newest 20 stay in it. An open chat gets it when the run ends (once it is
idle, when it is working) and, when it is not the active chat, then shows as
`done` (or `error` for a run that did not finish). A closed chat gets what it
missed when it opens, the newest five at most; until then `BotView.unreadReports`
counts the waiting reports and the bot's row shows them. A run that could not
report (timed out, crashed, failed to start, interrupted when its scheduler
stopped) is recorded by the scheduler in its place (src/scheduler.js), so it
reaches the chat the same way, open or closed; its report is one line saying
what happened. Only when that record cannot be written is the outcome kept in
memory for a chat that is open then.

Conversation storage and window preferences (`window.orion`)

<!-- BEGIN GENERATED ipc history: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Returns | Notes |
| --- | --- | --- |
| `historyStorage()` | `{ conversations, kept, bytes, unreadable: { count, folder }, limits: { conversations, bytes } }` | Conversation storage and limits in Settings, Data and transfer. Scheduled results also count toward storage. |
| `preferences()` | `{ autoDoneDays, showUsage, modelDone, theme, botLooks, animateBots }` | The window's own preferences, from `~/.orion/desktop-preferences.json` (not the config, which 6.4 reads). `autoDoneDays`: a chat idle this many days becomes Done by itself, checked hourly (0: never; one of 0, 1, 3, 7, 14, 30; default 7). Never a chat that is working, waiting on the user, has an unread result, is pinned, is a bot's or is shown. `showUsage`: tokens and cost under replies and in the chat's menu; off for a new install, on for one used before. `theme`: `system`, `light` or `dark` (Settings, General, Appearance), applied by main through `nativeTheme.themeSource` before the window opens, so every page that follows `prefers-color-scheme` (the splash too) has it. |
| `setPreferences(changes)` | the same view | Saves `{ autoDoneDays?, showUsage?, modelDone?, theme?, botLooks?, animateBots? }` after checking every value. Avatar choices in `botLooks` map a bot id or `main` to a shape and color. Motion uses a boolean. A read returns null for either field until set, so this window can migrate older choices. |
<!-- END GENERATED ipc -->

Also on `orion.bots`: `view()` (bots with mission, notebook, recent runs and
`unreadReports`), `create(fields)`, `action(id, action, payload)`,
`notebookHistory(id)`. Loading the view gives every open, idle bot chat the
reports it is still owed.

An editor keeps the bot’s `notebookRevision` from `view()`. It sends
`{ text, revision }` with `notebook`, `{ version, revision }` with
`restore-notebook-version`, and the revision alone with `restore-notebook`
(Undo). The host rechecks it under the notebook lock. A stale editor
keeps its draft and reviews the newer notes before retrying.

A bot's notebook keeps its last 30 versions. `notebookHistory(id)` resolves
them newest first: `{ version, at, by, run, from, chars, diff, text }`, where
`by` is `run` (an unattended run; `run` is its start time), `chat`,
`review`, `user`, `undo`, `restore` (`from`: the version put back) or
`earlier` (written before history was kept), and `diff` is a line diff
("  ", "- ", "+ " lines) from the version before it, or null. A bot's
`recentRuns` are newest first, each `{ started, finished, outcome,
session, report, errors, notebookVersion }`: `report` is the run's reply
('' when it gave none). A shortened reply includes `truncated: true` and
`reportKey`. Prefix the key with the owner id and a slash for `review.detail`.
`errors` is the list Orion recorded for the run
(src/run-records.js), and `notebookVersion` the version that run wrote, or
null. The tag colour of an `outcome` comes from src/outcomes.js.
`action(id, 'restore-notebook-version', n)` makes version n current again
(recorded as a new version). A run report placed in the bot's chat ends
with a line saying the notebook changed, with its version.

`schedule()` jobs (`JobView`) also carry `recentRuns` (as a bot's, without
`notebookVersion`) and `newResults`: runs not looked at yet.
`scheduleAction(id, action, payload)` takes `edit` (payload `{ name,
schedule, prompt }`, checked as on creation; a health check
takes `{ name, schedule }`; the id, run count and runs stay, and an
unchanged schedule keeps the next run), `seen` (the row was expanded: its
runs are no longer new) and `make-bot` (the task becomes a bot with the same
id, runs and saved reports. The view has `bot` with
its id). Health checks cannot become bots. The `schedule()` and bots views
also have `background`: `{ supported, enabled, running, current?,
switchedOffElsewhere?, reason? }`, whether scheduled tasks and bots run
while Orion is closed. Installed copies register at sign-in and respect
operating system startup settings. `autostart.status()` reads the current
status. `scheduler.role` says which kind of process
runs the scheduler: `desktop`, `terminal` or `background`.

`overview()` returns Orion's `memories` and `personalSkills` counts and, for a
managed installation, `policy`. The welcome screen derives the next scheduled
task and up to five recent results from the same bot and task views as the
sidebar. Selecting the next task opens its owner's schedule.

While the desktop app runs the scheduler, it raises each run's notification
itself; clicking one sends the global event `open-run` `{ jobId, botId,
sessionId }`: the renderer opens that bot's chat (`botId`), else that
task’s report (`sessionId`), else that task (`jobId`) or Orion’s schedule.

Global (not per chat) on `window.orion`: `getSettings()`,
`saveSettings(values)`, `providers()`, `saveProvider(fields)`, `deleteProvider(id)`,
`enableProvider(id)`, `setBalancing(enabled)`, `refreshProviderCatalogs()`,
`providerModels(id)`, `checkProvider(fields)`, `useModel(providerId, model, chatId)`, `usageReport(period)`,
`openExternal(url)`, `forceQuit()`, `debug()`,
`openFolder(name, botId?)`, `overview()`, `schedule()`, `createScheduledTask(fields)`,
`scheduleAction(id, action, payload)`, `autostart.status()`, `permissions()`, `addPermission(rule)`,
`removePermission(index, id)`, `movePermission(index, direction, id)`, `diagnostics()`, `debugPack(name, view)` and `reportRendererError(report)`.
`reportRendererError` takes `{ kind, area,
name, frames, components }`: `kind` `component` (an error boundary caught
it), `script` (a window error) or `rejection` (an unhandled rejection),
`area` the part of the window, `name` the error's type, and `frames` and
`components` up to 25 function and component names with their bundle
positions (`Name (index.js:12:345)`), never a message, props or page text.
Main checks each frame again, saves a `renderer_error` incident (at most ten
reports a minute) and resolves `true`, or `false` when over that limit.
Every method's rejection carries main's own sentence: the preload removes
Electron's "Error invoking remote method ..." prefix. `debugPack` takes a pack's `name` from
`diagnostics().packs` (never a path) and `view` `contents` (the plain-text
summary `node src/main.js debug --read` prints) or `file` (the pack file's
text, for Copy); both are plain text, never HTML. `customTools()` returns
`{ tools: [{ name, file, effect, error }], folder }` for the files in
~/.orion/tools (`name` and `effect` empty when `error` says why the file did not
load); `openFolder('tools')` opens that folder. The renderer never writes it.
`dataExport(includeKeys)` shows a folder dialog in main and exports into a new
`Orion export <date>` folder there: `{ folder, keysIncluded, removedKeys,
categories: [{ label, files }], notMoved }`, or `null` when cancelled.
`dataImportPreview()` opens a folder dialog and returns a review or `null` on cancellation.
The review includes `{ id, folder, createdAt, edith, keysIncluded, categories: [{ label, conflict }], command, terminal, notMoved, dataFolder }`.
The `edith` field identifies the source release. The terminal command is an optional
alternative for a closed installation. `dataImport(id)` rechecks the reviewed files
and conflicts before asking for native confirmation. After a clean shutdown a worker
checks again, backs up replaced items and applies the import before relaunch.
Main accepts only the current review id. The window cannot supply a folder or change
what gets replaced. Exporting plain-text keys also requires native confirmation.

`useModel` with a `chatId` changes that chat's
own provider and model, and only that chat must be idle; without one it changes
the process-wide default. `orion.chats.routing(chatId)` and
`orion.chats.context(chatId)` return the providers a chat's requests use and
its context-window numbers.

`openFolder(name, botId?)` opens one of Orion's own folders by name: `skills`,
`memory`, `debug`, `logs`, `attachments`, `runs`, `subagents`,
`tools`, `downloads` (documents
`web_fetch` saved) and `outputs` (full outputs of long commands). Only
`skills` and `memory` accept a bot id. An omitted id opens Orion's folder.

`help.topics(query = '')` lists the manual for the Help page: `[{ id, title,
headings }]`, the commands first (from the command catalog, without the
terminal-only ones), then the files of docs/ in README.md's index order; `headings` are the
`## ` headings of a file. With a `query` (at most 100 characters) only the topics
whose title, headings or text mention it, each with the headings that (or whose
text) do. `help.topic(id)` returns `{ id, title, markdown }` for an id from that
list and rejects any other (`Unknown help topic.`); render `markdown` with the
safe Markdown view. Only the program's own docs folder is read. The keyboard
shortcuts topic (`shortcuts`) is the renderer's own, from
`src/desktop/shortcuts.js`.

`zoom(direction)` changes the window's text size: `in`, `out` or `reset`, in
steps of half a zoom level between -2 and 3. Resolves `{ level, percent, size }`.
`textSize()` resolves the same view, and `setTextSize(size)` sets one of the four
steps Settings, General, Appearance offers: `small` (91 %), `default`, `large`
(120 %) or `larger` (144 %); `size` is that id, or null for a level between steps.
The level is kept in `~/.orion/desktop-zoom.json` (the format 6.4 reads), is the
window's first zoom factor and is applied again whenever the page loads; the browser panel's area (`browser.setBounds`, in page pixels) is
scaled by it in main, so the page still lines up with the panel.

`checkProvider(fields)` checks a provider form's unsaved fields (`id`, `kind`,
`name`, `apiUrl`, `apiKey`, `model`) before saving and resolves
`{ reachable, auth, models, nativeTools, toolMode, kind, message }`:
`reachable` is `true`, `false` or `"unknown"`, `auth` is `"ok"`, `"rejected"`
or `"unknown"`, `models` is the provider's model list, `nativeTools` is
`"pass"`, `"fail"` or `"unknown"` (checked only with a model: two small
requests), `toolMode` the mode it suggests or `null`, `kind` the failure kind
(`""` when none) and `message` the result in words. A blank key uses the
saved provider's key only for the address it was saved for. Nothing returned
contains a key; a newer check ends an older one. `saveProvider` also takes
`contextTokens`: the context window of the form's model in tokens (`""` clears
it), and each provider in `providers()` carries `windows`, `{ [modelId]: tokens }`.

`permissions()`, `addPermission`, `removePermission` and `movePermission` return
`{ rules, warnings, details, tools }`: `rules` as written in approvals.json,
`details[i]` is `{ id, exactCommand }` for `rules[i]` (`exactCommand` is the
command an exact rule stands for, else `null`), and `tools` the tool names a rule
can name today (an unknown name gets a warning, not a refusal). `movePermission`
moves an allow or ask rule `'up'` or `'down'` past the next allow or ask rule;
block rules apply wherever they are and are not moved. `removePermission` and
`movePermission` both need `id`, the listed `details[index].id`: a call without
it is rejected, and so is a removal or a move from an out-of-date list. Rules added
here get a dated `note` ("Added in Settings, YYYY-MM-DD"); "Always allow" adds
"From an approval, YYYY-MM-DD". The renderer never writes a note itself.

The library methods take a bot id first. Pass `null` for Orion and the
profile id for another bot. Main rejects an absent or unknown id before
accessing files. `skills(botId)` includes the built-in skills and that
bot's personal skills. `memories(botId)`, `saveMemory(botId, fields)` and
`deleteMemory(botId, name, revision?)` return that bot's memories, newest first:
`{ name, description, type, updated, content, provenance, project, application,
observedAt, status, replaces, replacedBy, learnedFrom }`. `provenance` is
`user-explicit` (the user said or typed it), `inferred` (Orion's guess) or
`legacy` (not recorded); `saveMemory` always stores `user-explicit`, and with
`create: true` (the Add form) refuses a name that is taken instead of replacing
that memory. `status` is
`active` or `replaced` (a newer memory, `replacedBy`, took its place; show these
apart, folded). `learnedFrom` is `null` or `{ sessionId, title }`, the
conversation the learning loop took the memory from; `sessionId` is `null` when
it is no longer saved, otherwise `chats.resume`/`openSession` open it.
`undoMemory(botId, name, version)` deletes a memory the learning loop created, with the
`version` of its `learned` notice; it rejects when the memory changed since. If
the memory had replaced another, that one is current again. Memory text is
model-influenced: render it as plain text.

### Browser (`window.orion.browser`)

Orion's own browser (`src/desktop/browser-view.js`). Its tabs are native views
owned by the main process; the renderer draws the panel around the shown tab
and tells main where the page area is. A page in the browser has no preload
and cannot call any of this. Operations that do not name a tab take the
panel's `chatId` when they open a page, read history or clear browsing
data. Main rejects a stale id after a bot switch. An id can never select
a different bot's browser.

<!-- BEGIN GENERATED ipc browser: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `state()` | `BrowserView` | Same payload as the `browser-state` event. |
| `open(address = '', chatId?)` | tab id | A new tab, shown. Empty: a blank tab. `address` is a web address or text to search for (at most 4,096 characters). It belongs to the chat in view. The user's tabs have no per-chat limit (Orion's 8 per chat do not count them). |
| `navigate(tabId, address)` | the URL opened | Only `http`, `https` and `about:blank` are ever loaded; anything else becomes a search. |
| `back(tabId)` / `forward(tabId)` / `reload(tabId)` / `stop(tabId)` / `close(tabId)` / `activate(tabId)` | `true` | `activate` makes the tab the shown one. `reload` of a tab whose page did not load (`failed`) tries that address again. |
| `reloadFresh(tabId)` | `true` | Reloads without the browser's cache (Shift with Reload, Ctrl+Shift+R or Shift+F5 in a page). |
| `zoom(tabId, direction)` | percent | Zooms the page `'in'`, `'out'` or `'reset'` (to 100 %), in the steps other browsers use (25 % to 500 %). Chromium keeps the level per site in the browser's profile while Orion runs, so every tab of that site follows; it is not kept after Orion quits. Ctrl+= / Ctrl+- / Ctrl+0 (and Ctrl with the mouse wheel) in a page zoom the page, not Orion's text. |
| `historyMenu(tabId, direction)` | number | Opens a native menu of the tab's pages before (`'back'`) or after (`'forward'`) the shown one, nearest first, at most 15; choosing one goes there. Resolves how many it lists (`0`: no menu opened). |
| `tabMenu(chatId?)` | number | Opens a native menu of every tab of the chat in view (title, host, `· Orion` for Orion's, "(reloads when opened)" for an unloaded one), the shown one checked; choosing one shows it. The panel opens it on a right-click of "+n" (a click opens the Library). |
| `reopen(chatId?)` | tab id or `null` | Opens the tab closed last again (the last 10 closed are remembered while Orion runs). `null` when none is left. |
| `find(tabId, text, forward = true, next = false)` | `true` | Find in page (at most 200 characters, case ignored). `next` moves to the next (`forward`) or previous match of the same text; otherwise a new search starts. Matches arrive as `browser-find` events. |
| `stopFind(tabId)` | `true` | Ends find in page, keeping the match selected. |
| `setBounds(bounds)` | `true` | `{ x, y, width, height }` (whole pixels inside the window's content, at least 50 x 50): where the shown tab's page is drawn. `null` hides it; the tab keeps running out of sight. The page is a native layer above the app's own content, so send `null` while anything is drawn over the page area. |
| `answerDialog(tabId, dialogId, accept, text = null)` | boolean | Answers the displayed page dialog with OK (`true`) or Cancel and up to 2,000 characters of prompt text. Returns `false` if `dialogId` no longer matches the waiting dialog. |
| `chooseCertificate(tabId, requestId, index = null)` | boolean | Answers a site's request for a client certificate (a smart card's, or one installed on this computer): `index` is the chosen one's place in the request's `choices`, `null` continues without a certificate. `false` when that request is no longer waiting. Only the user answers; the browser tool cannot. |
| `handoff(tabId, done)` | boolean | Hands back a tab Orion handed to the user (`tab.handoff`): `done` `true` is "Done, continue", `false` is "I can't do this". `false` when no hand-off is waiting there. |
| `takeOver(tabId)` | boolean | Take over (#848): Orion pauses in the tab; its next operations there (and `close_tab`, `show`) wait until `handBack`, the hand-off limit (10 minutes, then they report that nothing was done), the tab closing or Stop. Its other tabs go on. `false` when the tab is already the user's or a hand-off waits there. |
| `handBack(tabId, note = '')` | boolean | Ends a take-over. `note` is an optional plain line of at most 500 characters. A waiting operation gets it in `taken_over` (`{ by, handed_back, paused_ms, note? }`). Otherwise `chats.handBackNote` delivers it to this tab’s chat. A running task reads it before its next step (a `follow-up` event, as `updateTask`). An idle chat queues up to five notes (`follow-up` with `next: true`) for the user’s next message. A rejected note leaves the take-over and draft open. Notes never reach diagnostics. Returns `false` when the tab is not taken over. |
| `clearData(chatId?, ownBrowser?)` | `true` | Clears the selected browser profile's site data, cache, history and timelines, then reloads its tabs. Other profiles are unaffected. |
| `history(query = '', limit = 50, chatId?)` | `Visit[]` | Pages visited in the active browser profile (#848, `src/browser/visits.js`, `~/.orion/browser-visits.json` for the shared profile or `visits.json` beside a bot's profile), newest first, one entry a page, with every word of `query` (at most 200 characters) in the title or address; `limit` 1 to 200. Built from navigation events in the chats' tabs (not a run's), never from the profile's stored site data; kept 90 days. For the Library and the address bar's suggestions only: the browser tool cannot read it and diagnostics never get it. |
| `clearHistory(chatId?, ownBrowser?)` | `true` | Forgets visited pages and timelines for the active profile, including recently closed tabs. Site sign-ins stay. |
| `timeline(chatId?)` | `TimelineEntry[]` | The chat in view's browsing, newest first (at most 60, in memory only; it goes with the chat and with `clearData`/`clearHistory`). |
| `showDownload(downloadId)` | `true` | Shows a finished download in its folder. The renderer never sees or sends a path. |
| `cancelDownload(downloadId)` | boolean | Stops a download of this chat's that is still in progress. `false` when it had already ended. |
| `bookmarks()` | `Bookmark[]` | The pages saved for later (`src/browser/bookmarks.js`, `~/.orion/bookmarks.json`), newest first, at most 500. Same payload as the `browser-bookmarks` event. |
| `addBookmark(tabId)` | `Bookmark` | Saves the page the tab shows (its address without any user name or password, and its title). Rejects for a blank tab. Saving a saved page again keeps its bookmark. |
| `updateBookmark(bookmarkId, fields)` | `Bookmark` | The star's editor: `fields` is `{ title?, note?, folder? }`, plain text of at most 200, 300 and 60 characters; one left out stays as it was, an empty title becomes the site's host, an empty folder is none. |
| `importBookmarks()` | `{ added, existing, unusable, over_limit }` or `null` | Opens main's file window for an exported bookmarks file (HTML, the format every browser exports; at most 10 MB) and adds its links: address without user name or password, web addresses only, title and folder; nothing else in the file is kept. Addresses already saved are skipped (`existing`), as are other schemes (`unusable`) and those past 500 bookmarks (`over_limit`). `null` when the user chose no file. The path never reaches the renderer. |
| `removeBookmark(bookmarkId)` | boolean | `false` when that bookmark is no longer saved. |
| `openBookmark(bookmarkId, chatId?)` | tab id | Opens the bookmark's address, in the shown tab while that is a blank tab of the user's, else in a new tab. The address comes from the saved list, not from the renderer. |
<!-- END GENERATED ipc -->

```
BrowserView = { chatId, // selected conversation, null before selection. Ignore stale views after switching bots.
                ownBrowser?, // once bound, true for a separate profile, false for shared. Clear requests can require this value to still match.
                tabs: Tab[], activeTabId,
                maxAgentTabs, // how many tabs Orion may have open in a chat (8); the user's do not count
                downloads: [{ id, name, state, received, total, // this chat's, newest first (at most 20 in all chats)
                              host,       // the site it came from, or ''
                              byAgent }],  // Orion's action started it
                waiting: [{ chat, kind }], // every chat whose browser waits on the user: 'certificate', 'handoff' or 'dialog'
                waitingTabs: [{ chat, tab, kind, since }], // each waiting tab, including 'paused' while work waits for hand-back, with start time in ms
                paused: [chatId] }         // every chat with a tab the user took over (#848): while it works,
                                           // its status line and sidebar row say "Paused: you have the browser"
Tab = { id, title, url, loading, canGoBack, canGoForward,
        agent,      // Orion acted in this tab moments ago
        activity,   // while agent: what Orion is doing there (#848), or null:
                    // { operation, host?, count?, key?, download?, target? }. operation is a
                    // browser tool operation; target a control's name (one line, at most 80
                    // characters, page text: render it as text). Never typed text or form values.
        lastAction, // what Orion did there last, or null: { operation, at } (milliseconds)
        openedAt,   // when the tab was opened (milliseconds)
        crashed,
        failed,     // the page did not load: { error, url } (a Chromium error name such as
                    // 'ERR_NAME_NOT_RESOLVED', and the address it tried), or null.
                    // The page is not shown while it is set; reload(tabId) tries again.
        bookmark,   // the id of this page's bookmark, or null when it is not saved
        dialog,     // { type: 'alert'|'confirm'|'prompt', message, default_text? } waiting for an answer, or null
        certificate, // a site waiting for the user's client certificate, or null:
                    // { id, site, choices: [{ name, issuer, serial, expires, expired, uses: string[] }] }
        byAgent,    // Orion opened it (it counts toward Orion's 8 in the chat)
        unloaded,   // its page was unloaded to save memory; it loads again when shown
        link,       // the link under the pointer, or null: { url, agent } (agent: Orion's own
                    // pointer, while its action runs). A web address without credentials.
        zoom,       // the page's zoom in percent (100: none)
        loadStage,  // how far a load has come: 'start', 'response', 'dom', or null
        takenOver,  // the user took the tab over (takeOver), or null: { since, waiting }
                    // (waiting: an operation of Orion's waits for handBack)
        handoff }   // Orion handed this tab to the user, or null: { reason, waiting, since? }
                    // (since: when Orion started waiting, in milliseconds).
                    // reason is model text (at most 200 characters): render it as text.
                    // waiting: Orion holds its work (show with wait) until handoff() or
                    // 10 minutes; otherwise it is a notice that goes when Orion acts there.
Visit = { url,      // a web address without user name, password or #fragment
          title,    // the page's title (one plain line, page text: render it as text), or ''
          at,       // when, an ISO time
          by,       // who browsed there: 'user' or 'agent'
          here }    // it was in the chat in view
TimelineEntry = { at, // milliseconds
                  kind,  // 'visited' (a page loaded in a tab) or 'closed' (a tab closed)
                  by, tab, url, title,
                  open }  // the tab is still open
Bookmark = { id, url, title, note,   // note: one line on why it was saved, or ''
             folder,                 // one level of folders: a name, or '' for none
             by }                    // who saved it: 'user' (the panel) or 'agent' (the browser tool)
```

The view and every method cover only the tabs of the chat in view: main
decides which chat that is from the chat list (`chats:activate`, a chat
settled or closed), and sends `browser-state` again when it changes. No
browser call carries a chat; a tab id of another chat is refused (`That tab
is not open in this chat.`). Each chat has its own `activeTabId`, and
`reopen()` reopens only the chat in view's closed tabs. A tab of an idle chat
out of view may be unloaded (#810); it loads again when its chat is viewed.
A chat's tabs close when it is settled or closed.

Tabs a scheduled or bot run opened (`src/browser/run-channel.js`) are never
listed here: they open without raising the panel and close when the run
ends. The chats' browser tool does not see them, and the run sees only them.

Tab ids match `/^t[1-9][0-9]{0,5}$/`, download ids `/^d[1-9][0-9]{0,8}$/`,
certificate request ids `/^c[1-9][0-9]{0,8}$/`, bookmark ids
`/^b[1-9][0-9]{0,8}$/`; all are checked in the preload
and again in main. Titles, addresses, dialog messages and certificate names
come from web pages or certificates, and a bookmark's title and note from a
page or the model: render them as plain text, and show a bookmark's host
beside its title (the title alone does not say where it leads).

Bookmarks are one list for the user and Orion: the browser tool's
`bookmark`, `bookmarks` and `remove_bookmark` operations read and write the
same file. They are apart from the browser's profile, so `clearData()` leaves
them. A folder is a field of the bookmark (one level); the file stays
version 1 and has `folder` only where one is set, so 6.4 still reads it.

A site that asks for a client certificate (`src/browser/client-certificates.js`)
waits until the user picks one of `choices` (at most 50, from the operating
system's certificate store, a smart card's among them) or continues without
one. The renderer sees only these descriptions; the certificate and its key
stay in the main process and the store. Chromium remembers the answer for
that site until Orion restarts. The request disappears when the tab loads
something else, stops or closes.

Global events: `browser-state` `{ view }` whenever tabs, loading, titles,
dialogs, certificate requests or downloads change; `browser-bookmarks`
`{ bookmarks }` (a `Bookmark[]`) when the user or Orion saved or removed
one; `browser-show` `{ tab, requested }` when Orion
opened a page (`requested: false`; open the panel unless the user closed it)
or asks the user to look at a tab (`requested: true`; always open it);
`browser-focus-address` when Ctrl+L was pressed in a page; `browser-shortcut`
`{ action }` when a browser key was pressed in a page (`new-tab` Ctrl+T,
`reopen` Ctrl+Shift+T, `find` Ctrl+F, `bookmark` Ctrl+D (save the page and
open its editor), `next-tab` / `previous-tab`
Ctrl+PageDown / PageUp; Cmd works as Ctrl): run it as the panel would;
`browser-find` `{ tab, active, matches }` with find in page's count (`active`
is the shown match, from 1); `app-shortcut`
`{ action, index? }` when one of the app's own shortcuts was pressed while a
page had the keyboard (`action` is an id from `src/desktop/shortcuts.js`,
`index` 0-8 for Ctrl+1..9). The app's page has the keyboard by then; run the
action as if the key had been pressed there.

The agent's side of the browser is the `browser` tool (`src/features/browser.js`),
whose steps arrive as ordinary `step-start`/`step-finish` events.

### Artifacts (`window.orion.artifacts`)

Documents a chat created or showed (`create_artifact`, `show_artifact`,
`src/features/artifacts.js`; a workbook from `write_document`): an HTML
page, a PDF, a presentation or a workbook, each a real file. The Artifacts panel shows one in a native view
owned by the main process (`src/desktop/artifact-view.js`), like a browser
tab: the renderer draws the panel around it and tells main where the page
area is. An artifact is named by its chat and its id (`/^a[1-9][0-9]{0,5}$/`,
checked in the preload and again in main); a file's path never crosses to
the renderer, in either direction.

<!-- BEGIN GENERATED ipc artifacts: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `show(chatId, id)` | `ArtifactView` | Loads the artifact into the panel's page. Rejects for an id the chat does not list. |
| `reload()` | `ArtifactView` or `null` | Reads the shown artifact's file again. |
| `clear()` | `true` | The panel closed: the page shows nothing. |
| `setBounds(bounds)` | `true` | As `browser.setBounds`: where the page is drawn, or `null` to hide it. |
| `saveAs(chatId, id)` | file name or `null` | The main process shows a save dialog and copies the file there; `null` when cancelled. |
| `open(chatId, id)` / `reveal(chatId, id)` | `true` | The file in its own app, or selected in its folder. |
<!-- END GENERATED ipc -->

```
Artifact = { id, kind: 'html' | 'pdf' | 'pptx' | 'xlsx', title, name, bytes, version, updatedAt }
ArtifactView = { chatId, id, kind, version,
                 note,      // a sentence when the page is a simplified preview of the file
                 problem }  // a sentence when the file could not be shown (the page says so too)
```

`title` and `name` (the file's name) come from the model or the file system:
render them as plain text. A new version of a file keeps its `id` and counts
`version` up.

The page runs in its own in-memory session with no network
(`src/desktop/artifact-session.js`): it is served from the
`orion-artifact:` scheme, every other request is cancelled, and it has no
preload. An HTML artifact is served as written, with a content security
policy that allows only its own inline scripts and styles; a PDF is shown by
Chromium's PDF viewer; a presentation or workbook is a preview page without
scripts built by a cancellable worker (`src/artifacts/preview-worker.js`).
The main process confirms display only after the same chat, file and version
have loaded in a visible native view. A tool without confirmation reports a
preview request and the saved path. Closing or replacing the page cancels
its outstanding preview.

Per-chat event `artifact` (see Events) announces one. Global events:
`artifact-link` `{ url }` when the page tried to open a web link (an http or
https address of at most 2,048 characters; the page stayed where it was: show
the address and let the user open it in Orion's browser with
`browser.open`); `artifact-view` `{ state }` (an `ArtifactView`)
when the shown page stopped working.

### Subagents (`window.orion.subagents`)

Settings, Subagents. Overrides live in `~/.orion/subagents/settings.json`
(`src/subagents/settings.js`); the engine re-reads them every model round.

<!-- BEGIN GENERATED ipc subagents: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `view()` | `{ enabled, profiles, warnings, limits }` | Every built-in and personal subagent with its effective model and budget, its defaults, and whether it is on. |
| `save(settings)` | `view()` result | `{ enabled, profiles: { name: { enabled, model, maxRounds, maxToolCalls } } }`. Values equal to a subagent's defaults are dropped. |
| `create(fields)` | `view()` result | `{ name, description, access: 'read-only'\|'act', tools: 'read-only'\|'all'\|'list', toolList, instructions }`; writes `~/.orion/subagents/<name>.md`, never over an existing file. |
| `remove(name)` | `view()` result | Personal subagents only; built-in ones can only be switched off. |
<!-- END GENERATED ipc -->

`openFolder('subagents')` opens the personal subagents folder.

### Updates (`window.orion.updates`)

Settings, Updates (`src/desktop/updates.js`). Every method resolves the same
`UpdateView`; the `update-status` event (see Events) carries it whenever it
changes.

```
UpdateView = { phase: 'idle' | 'checking' | 'downloading' | 'installing' | 'updating' | 'error', available, needsAdmin, automatic, blocker, progress, error, checkedAt,
               channel, channels, current: { version, commit, releasedAt, checkout },
               latest: { version, commit, releasedAt, channel, notes } | null,
               ready: { version, commit, releasedAt } | null,
               fallback: { from: { version, commit }, notice } | null, server, last }
```

<!-- BEGIN GENERATED ipc updates: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Notes |
| --- | --- |
| `status()` | The current view. |
| `check()` | Checks the chosen channel now and resolves at once. A newer release is downloaded in the background (`phase: 'downloading'`, `progress`); follow `update-status`. While a check or download runs it only resolves the view. |
| `setChannel(channel)` | `'stable'` or `'beta'`; anything else is rejected in the preload. Rejects while a check or download runs, or with `blocker`. A channel whose release is already on disk is `ready` at once. |
| `install()` | Only while `available` and `needsAdmin` are set; rejects otherwise. Runs the install folder's `src/main.js update` as an administrator (Windows asks first; `phase: 'installing'`) and resolves when it ends: then `ready`, or `error` (also when nobody approved). |
| `turnOnAutomatic()` | Only where installing needs an administrator (`automatic` is not null); rejects otherwise, or with `blocker`. Runs the install folder's `src/main.js update-task on` as an administrator (Windows asks once; `phase: 'installing'` with `progress: { phase: 'turning-on' }`) and resolves when it ends: `automatic` is then `'on'`, and a release already `available` is installed through the task (`phase: 'updating'`), or `error` (also when nobody approved). |
| `restart(restore?)` | Rejects unless `ready` is set, and while a chat is working or waiting for the user. Otherwise closes this window as a user would (see Closing the window) and starts the new release. `restore`, `{ chatId, text }` or null, is what the next window gets once from `ready()`. |
| `retry(restore?)` | Rejects unless `fallback` is set, and while a chat is working or waiting for the user. Otherwise forgets that the active release did not start, closes this window as `restart()` does and starts that release again, with `restore` as `restart()` takes it. |
| `dismissFallback()` | Closes the fallback notice (`fallback.notice` becomes false); Settings, Updates still offers `retry()`. |
<!-- END GENERATED ipc -->

`blocker` is a sentence when this copy cannot update itself (a git checkout,
for example): show it instead of the controls. `needsAdmin` is
`'install-folder'` when only administrators can change the install folder
(Orion under Program Files), a newer release is available and the Orion
Update task cannot install it: nothing downloads by itself, so offer
`install()`; `setChannel` there also runs as an administrator. `automatic`
is that task's state there (`'on'`, `'off'` when an administrator turned it
off, `'missing'`), and `null` where Orion updates itself or before the
first check. While it is `'on'` a newer release needs no administrator: it is
downloaded into the task's inbox and the task installs it (`phase:
'updating'`; `progress` is `{ phase: 'downloading', received, total }`, then
`{ phase: 'updating', step, percent }` as the task reports it). While it is
`'missing'`, offer `turnOnAutomatic()` beside `install()`; while it is
`'off'`, say an administrator turned it off. `ready` is the release the
launcher will start next when it differs from the one running. `error` is a
sentence for the user; `last` is the result of the previous update attempt.
`fallback` is set while this release runs because the active one (`from`)
did not start (src/update/boot-guard.js); `ready` is then never that
release. `notice` is true in the first window that learns of it: show
"Orion <from> did not start, so you are on <current>" once, with Try again
(`retry()`).

### Feature tour (`window.orion.tour`)

<!-- BEGIN GENERATED ipc tour: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `status()` | `{ version, seenVersion, notes }` | The installed release, the release whose tour or What's new was last finished or dismissed (`null` if none), from `~/.orion/desktop-tour.json`, and the installed release's notes (`""` if none). |
| `markSeen()` | `{ version, seenVersion }` | Records the installed release as seen. Takes no arguments: the main process picks the version. |
<!-- END GENERATED ipc -->

The renderer decides what to show (`renderer/tour-steps.js`): the full tour
when `seenVersion` is null, "What's new" when the installed release added
steps since `seenVersion`, otherwise nothing. It starts once per launch,
after setup, when the shown chat is ready and no question is waiting.
Settings, Updates replays the tour or the newest release's "What's new".
To announce a feature, add a step whose `since` is the release version.

### Unclean exit (`window.orion.uncleanExit`)

When the run before this one ended without a clean quit (killed, crashed
hard, or the computer lost power), the boot guard's launch record says so
(`src/update/boot-guard.js`); the main process reports it once as a
`previous_run_unclean` incident pack (`src/desktop/unclean-exit.js`) and
keeps a notice for the window until it is closed.

<!-- BEGIN GENERATED ipc unclean-exit: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `notice()` | `{ at, pack, restored }` or `null` | `at`: when the last run was last known to be alive (ISO time); `pack`: the name of the incident pack (or of the newest pack when it could not be saved), for `debugPack(pack, 'contents')`, or `null`; `restored`: chats were open and opened again. |
| `dismiss()` | `true` | Closes the notice for the rest of this run. |
<!-- END GENERATED ipc -->

Show "Orion closed unexpectedly at <time>." (and "Your chats were
restored." when `restored`) once, with Details opening the pack. There is no
report action: nothing is sent anywhere.

### Connections (`window.orion.connections`)

Settings, Accounts uses `src/desktop/connections.js` and `src/graph/connection.js` for Microsoft 365.
The same sign-in serves the `graph_*` tools of every chat. The nested `github` methods
use the installed GitHub CLI. Switching accounts or signing out there also affects
the user's terminal. The window receives no access token, code verifier or refresh token.

<!-- BEGIN GENERATED ipc connections: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `status()` | `{ microsoft }` | See the view below. Poll it (the page uses 700 ms) while `phase` is not `idle`. |
| `signIn(options)` | `status()` result | `{ cloud: 'Global'\|'USGov'\|'USGovDedicated', tenant?, method?: 'browser'\|'device_code', grantedOnly? }`; the previous identifier for the dedicated cloud is also accepted. Starts the sign-in and resolves at once with `phase: 'signing-in'`. The client id and permissions are never taken from the renderer. |
| `cancelSignIn()` | `status()` result | Ends a sign-in started here. One started by `graph_sign_in` in a chat belongs to that chat. |
| `signOut()` | `status()` result | Removes the sign-in from this computer. |
| `refresh()` | `status()` result | "Check now": renews the sign-in at once. |
| `github.status()` | `{ installed, accounts, problem, phase, code, url, error }` | `accounts`: `[{ host, login, active, ok, source, protocol, scopes, problem }]`, as gh reports them. Runs `gh auth status`; while `phase` is `signing-in` it returns the waiting sign-in without asking gh again. |
| `github.signIn()` | `github.status()` result | Starts `gh auth login --web` for github.com and resolves at once with `phase: 'signing-in'` and, once gh prints them, the one-time `code` and the `url` to enter it at. |
| `github.cancelSignIn()` | `github.status()` result | Stops a waiting GitHub sign-in. |
| `github.switchAccount(host, login)` | `github.status()` result | Makes an account gh is already signed in to the active one for its host (`gh auth switch`). Main checks the host and login again. |
| `github.signOut(host, login)` | `github.status()` result | Removes gh's sign-in for that account on this computer (`gh auth logout`); the account on GitHub is untouched. |
<!-- END GENERATED ipc -->

`microsoft`: `{ signedIn, account: { username, name, cloud, tenant, permissions, abilities, signedInAt } | null, problem, saved, phase, method, code, error, refreshedAt, refreshHours, refreshError, clouds, cloud }`.
`abilities` says in plain words what each granted permission lets Orion do
(display only: the page never chooses permissions).
`phase` is `idle`, `signing-in` (started here), `signing-in-chat` or
`refreshing`. `code` is `{ userCode, verificationUri }` during a device-code
sign-in (the address is https or empty; the page opens it with
`openExternal`). `problem` says why a saved sign-in stopped working
(`account` set and `signedIn` false: expired). `saved` is false where the
sign-in lives only in memory. `refreshedAt` is when this process last
renewed the sign-in; main renews it every `refreshHours` on its own.

### Dictation (`window.orion.dictation`)

The composer's microphone and Settings, General, Dictation
(`src/desktop/dictation.js` over `src/dictation/`). Speech becomes text on
this computer with Parakeet Unified English 0.6B (sherpa-onnx, in a utility
process); audio and text never leave it, and diagnostics keep only lengths
and timings. The window may use the microphone only while the model is
installed, only from Orion's own page and only for audio; every other
permission (camera, screen, notifications, ...) is refused.

<!-- BEGIN GENERATED ipc dictation: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Resolves to | Notes |
| --- | --- | --- |
| `status()` | `DictationView` | Poll it (the page uses 500 ms) while `phase` is `downloading`. |
| `download()` | `DictationView` | Starts the one-time model download (files pinned by size and SHA-256 in `src/dictation/parakeet-model.json`, from the `model-<id>` GitHub release, or the website's `models/<id>/` where it lacks a file) and resolves at once. |
| `cancel()` | `DictationView` | Stops a download; files already verified are kept for the next try. |
| `remove()` | `DictationView` | Deletes the model from `~/.orion/models`. Refused while it downloads or transcribes. |
| `prepare()` | `boolean` | A recording started: loads the model while the user speaks. False when it is not installed. |
| `transcribe(samples, { draft })` | `string` | `samples`: a `Float32Array` of 16 kHz mono audio, 0.2 s to 5 min, values within ±1.5; checked by the preload and again in main. The text, trimmed (empty when nothing was heard). `draft: true` marks a live preview of an utterance still being spoken: it is not recorded in diagnostics. |
<!-- END GENERATED ipc -->

The page dictates live (`renderer/dictation-stream.js`): it splits the
microphone's audio into utterances at short pauses, sends drafts of the one
being spoken and each finished one once more for its final text, one
request at a time. Filler sounds (um, uh, ...) are removed in the page, and
the microphone, filler and pause choices live in the window's own storage
(`renderer/dictation-prefs.js`); main never sees them.

`DictationView`: `{ supported, installed, phase, progress, error, transcribing, model: { name, license, licenseUrl, size }, sampleRate, maxSeconds }`.
`supported` is false where npm did not install sherpa-onnx's package for
this platform; the composer then shows no microphone (nor does the website
demo, which has no `dictation`). `phase` is `idle`, `downloading` (with
`progress: { received, total }`) or `error` (with `error`).

### Settings while chats work

Model, provider, endpoint, key and tool mode are process-wide. `saveSettings`,
`useModel` and saving the active provider reject with
`Finish or stop the tasks in every chat first.` while any chat is working or
awaiting an answer; when they succeed they apply to every chat (each chat's
tool mode and `meta` are refreshed). The same rule holds inside chats: `/model`,
`/models`, `/tools <mode>` and `/settings` edits in one chat are refused with
`Another task is running...` while another chat works. Memory, schedule, skills
and permissions can change at any time.

The window saves `maxWorkingChats` (1–16, default 8, `MAX_WORKING_CHATS`),
`notifyChats` (`NOTIFY_CHATS`, see Telling the user) and `onClose`
(`'ask' | 'background' | 'stop'`, `ON_CLOSE`, see
Closing the window). A request that also changes any other setting follows
the rule above.

## Events

All arrive on `onEvent`. Chat events carry `chatId` and `seq` (per chat,
strictly increasing; ordering within a chat is preserved, streamed text is
batched per chat). Events without `chatId` are global.

### Global

- `done-by-orion` -> `{ id, title }`: Orion marked that chat Done (it is
  `settled` with `settledByModel` in the next `chats:status`). The window
  shows the Done notice with Undo (`settle(id, false)`). Done by Orion: the
  model calls `mark_done` with its final reply (src/agent/mark-done.js; only
  desktop chats that are not a bot's are offered it, and only while
  Settings has "Orion may mark finished chats Done" on). The chat moves
  only after the reply was on screen (the chat shown, the window visible
  and not minimized, no page over it) and the user then left it (another
  chat or page shown, or the window closed); never while it is pinned,
  working, waiting on the user (a prompt, its browser), unread or a bot's.
  A new message or any run in the chat before then cancels it, and so does
  a prompt after the signal. Pending signals are kept in memory only.
- `chats:status` -> `ChatsView`, sent whenever a chat's status, phase, title,
  prompt kind or the active chat changes:
  ```
  ChatsView = { chats: ChatSummary[], activeChatId, maxWorking, working, awaitingApproval }
  ChatSummary = { id, title, customTitle, status, phase, promptKind, promptSince?, outcome, unseen, active,
                  createdAt, lastActivity, sessionId, conversationId, ready, admin,
                  settled, settledAt, // Done (and when); the sidebar leaves it out of Chats
                  settledAuto,  // it became Done by itself after days idle
                  settledByModel, // Orion marked it Done (see Done by Orion)
                  kept,         // pinned and exempt from automatic conversation pruning
                  background,   // true while another Orion process finishes this chat's task
                  selection,    // the chat's own { providerId, model }, or null
                  botId }       // the bot this chat is with (see Bot chats), or null
  status: 'idle' | 'working' | 'awaiting_approval' | 'error' | 'done'
  ```
  A `background` chat has `status: 'working'` and `phase: 'Finishing in the
  background'` (see Closing the window).
  `admin` is `true` while the chat has an elevated (Administrator) PowerShell
  session (`run_shell_elevated`); the header shows "Admin session" with a close
  button (`closeAdmin`).
  `awaitingApproval` is the badge count. `done`/`error` are unseen results of a
  chat that finished while not active (`error` = an outcome that failed or did
  not end properly (`isFailure` in `src/outcomes.js`: `Needs attention`,
  `Failed`, `Timed out` and the others it rates as bad, and any word it does
  not know), or a failed start); `activate` returns it to `idle`, and so does becoming the
  active chat because the one shown was settled or closed. `working` counts
  working + awaiting chats. `sessionId` is the chat's current recovery record
  (null until it has a conversation); for a chat not started since launch
  (`ready: false`, `status: 'idle'`) it is the session it will reopen.
  `conversationId` links saves and checkpoints for the same conversation.
  `createdAt` and `lastActivity` (ms since the epoch) are saved with the
  open-chat list, so the order of the chats and their ages survive a restart.
  Renaming a chat also updates the saved conversation title. See Telling the user for the taskbar
  flash and notifications.
- `transfer-closing` tells the window to show that closing will wait for the
  current setup transfer to finish.
- `dictation-stop` is sent when the user closes the window to the tray.
  The composer releases the microphone and discards unfinished dictation.
- `schedule-changed`, `setup-required`, `activity` `{ text, level, at }` (scheduler,
  debug packs; the fields are those of the per-chat `activity` event).
- `update-status` `{ view }`: the `UpdateView` changed (a check started or
  ended, download progress, a release became ready). See Updates.
- `show-chat` `{ id }`: a notification about chat `id` was clicked; main
  has activated it and brought the window forward. The renderer shows the
  chat page on it.

### Per chat (`chatId`, `seq`)

| type | payload |
| --- | --- |
| `initialize` | `{ commands: [{ command, description, usage, desktop? }] }` the slash commands, everyday ones first, each subcommand after its command. `desktop: false` marks one the app has a control for (or `/exit`): leave it out of the command menu, but still treat it as a command (while a task runs it is refused, not sent as a follow-up). |
| `meta` | `{ meta: { toolMode, approvalMode, directory, skillCount? }, model }`. Interactive chats always report `auto` in `approvalMode`. `directory`: the folder the chat works in (a full path), or `null` for the default workspace; show it as plain text. |
| `state` | `{ phase, busy }` live status line |
| `run-start` / `finished` | `finished: { outcome, done?, hasActions? }` with an outcome such as `Finished`, `Stopped`, `Needs attention`, `Verified`, `Partial` or `Paused`. The optional `done` flag records the request to mark this chat done. With `hasActions`, offer Action history on the latest reply. Read the records only when requested. |
| `message` | `{ entry: { id, role, text, retry? } }` (`YOU`, `ORION`, `THINKING`, `ERROR`, `SYSTEM`, `HISTORY`, `RUN REPORT`, ...); `retry: true` on an `ERROR` marks a chat turn that failed (not one that was stopped or paused): while the chat is idle and it is the last message, offer Try again, which submits `/continue` (the ordinary request path, with its own retries). `ORION` is Orion's reply; `EDITH`, which releases before 27.1 sent, means the same (src/ui-roles.js). Render as text/safe Markdown, never raw HTML. After a `reset` from `/resume`, the saved conversation arrives as `HISTORY` (the user's messages) and `ORION` (replies, without their host requests) entries outside any run, with host results and notes as `TOOL HISTORY` (diagnostics), then one `SESSION` entry: `Conversation resumed. Nothing from it was run again.`, followed by a line each only when the saved model, workspace or tool mode differs. Show `SESSION` as a quiet divider. |
| `follow-up` | `{ status, text }` a follow-up sent while the task runs (`updateTask`). `queued`: show `text` as waiting; a newer `queued` replaces it. `applied`: Orion read it; remove the waiting copy (the same text follows as a `YOU` message). `cancelled`: the task stopped first; remove it and put `text` back in the message box if that is empty. A `finished` with one still waiting does the same, except for outcome `Paused` (the task continues by itself and still reads it). Replayed with the chat; a replayed `cancelled` must not refill the message box. `next: true` marks a note the user handed back with a browser tab while the chat was idle (#848): it waits for the user's next message, not a step of a task, so a `finished` leaves it, and its `applied` comes as that message is sent (the message, notes first, follows as a `YOU` message). |
| `side` | `{ id, phase, question?, text? }` the answer to a side question (`sideQuestion`). `start` (`question`) opens the answer panel, `delta` (`text`, batched like `append`) adds to it, `done` ends it, `error` (`text`) ends it with a message. `id` is unique within the chat; ignore events whose `id` is not the question shown. Render as safe Markdown in a panel over the message box, never in the conversation. Not replayed (see Replay). |
| `append` | `{ id, text }` streamed text for a message entry |
| `step-start` / `step-finish` | `{ id, label, target?, parent?, agent?, speaker? }` / `{ id, ok, summary, detail, duration_ms }`. `label` is `<action> · <target>`, where a file or folder shows by its name; `target` (at most 2,000 characters) is then the whole path or address, for the step's details. `update_plan` has no step (the plan has its own panel). A bot board post carries `speaker` (a bot id or `main`) for its avatar. Its detail is plain text. A subagent's steps carry `parent` (the id of its `delegate_task` step, labelled `Subagent <name> · <task>`) and `agent` (the subagent's name): render them nested under that step. They never change the `state` line. A message outside the run (`SYSTEM`, `ERROR`, a `learned` notice) can arrive while a step is running, for example a subagent's approval saved as a rule: place it after the running steps have finished, so the reply is not cut in two between a step and the steps nested under it. A `delegate_task` step finishes with `summary` `<status> · <first line of its report>`; `ok` is false when the subagent failed or was stopped. |
| `step-progress` | `{ id, text }` output a running step produced since the last event (`run_shell`, `run_shell_elevated`, `run_remote` over ssh; several hosts' lines start with `[host] `). At most one per step every 100 ms and at most 8,192 characters, ANSI sequences and control characters removed; the preload drops malformed ones. Append it to the step's live tail, keep the last 4,096 characters / 40 lines (`appendTail` in `step-progress.js`), render as plain text, and replace it with the result on `step-finish`. It is shown to the user only: never part of the model's history or diagnostics. A snapshot carries one combined `step-progress` per still-running step, after the other events. |
| `plan` | `{ plan: [{ text, status }] }` |
| `context-window` | `{ unknown: { providerId, provider, model, assumedTokens } }` when the chat's model does not report its context window and none is saved (Orion assumes `assumedTokens`), or `{ unknown: null }` once it is known. Sent before each of the chat's requests; replayed with the chat. Never a message in the conversation: mark the model picker ("Set context window") and list the model in Settings, Models, where `window.orion.setModelWindow(providerId, model, tokens)` saves it. |
| `continuation` | `{ continuation: { objective, outcome, manual? } }` or `{ continuation: null }`. The unfinished task has an objective of at most 200 characters and an outcome such as `Stopped` or `Partial`. The next message normally continues it, with `/task new` to start over. After an incoming report, `manual: true` offers **Resume previous task** (`/continue`) and a plain reply starts a new task. Replayed with the chat. |
| `usage` | `{ text, sessionText }` |
| `turn-files` | `{ files: [{ id, name, folder, kind }], more }` just before a run's `finished`, when its tools reported files they wrote. `kind`: `created`, `changed`, `moved`, `copied` or `saved` (a document `web_fetch` or Graph downloaded). At most 20 files; `more` counts the rest. List them under the finished reply as plain text with "Show in folder" (`revealFile(chatId, id)`); the paths stay in the main process. |
| `open-help` | `{ topic, query }` `/help` or `/docs [topic]` was typed: show the Help page on `topic` (an id from `help.topics()`, or `null`) and search for `query` (`''` when a topic matched). Nothing is added to the conversation. Not replayed. |
| `open-schedule` | `{}` `/schedule` was typed with nothing after it: show the Bots page's Upcoming view, the bots and scheduled tasks by their next run. Nothing is added to the conversation. Not replayed. |
| `prompt` | `{ id, kind: 'confirm'|'input'|'choice'|'credential'|'question', title, label?, items?, secret?, initial?, allowAlways?, alwaysScope?, alwaysUnavailable?, ... }`. A `question` is Orion asking the user mid-task (`ask_user`): `label` is the question (at most 2,000 characters) and `items` up to 6 choices `{ key, label }`. Show the choices and a line for a typed answer; answer with `answer(chatId, id, text)` (a choice's `key`, or the typed text) or `null` to skip. The task goes on either way. With `allowAlways`, `alwaysScope` (at most 2,000 characters) says what the rule "Always allow" saves covers, completing "skips this prompt from now on for ...": show it next to the button before the click. Without it, `alwaysUnavailable` (at most 500 characters) may say why no rule can be saved for this call. An approval's `label` is the text to approve: first the lines that say `agent`, `targets` and `risk` in words, then a blank line, then the request itself (a command starts `$ `). A card that shows those three from their fields may drop that leading block only; every line after it is the request, which the model wrote, and must be shown even when it reads like one of them. An approval's `risk` is rebuilt as bounded plain data, never passed through: `risk: { findings: [{ category, label, reason }] }`, present only when there are findings (at most 20 of them; 40, 200 and 500 characters per field). An approval Orion can describe carries `effect: { kind, title, what, where, undo, undoable, count? }`, built by Orion's code from the call's arguments and the risk findings, never from text the model wrote (src/approval-effect.js): `kind` is one of a fixed list and `title` the fixed headline for it ("Orion wants to delete files"); `what` (at most 300 characters) says what happens, naming only the files, folders or pages acted on; `where` (at most 400) the folder, site or account; `undo` (at most 200) whether and how it can be undone, with `undoable` `'yes'`, `'no'` or `'unknown'`; `count` the number of items when known. Every field is one line of plain text with control and direction-changing characters removed (src/approval-wording.js `effectView`, applied again in the renderer). Show What, Where and Undo first, as plain text, with `title` as the heading. With an `effect` comes `reason` (at most 400 characters): the model's own explanation, the prose of the reply that made the call. Show it last, quoted and labelled "Orion's own explanation", never as the heading or merged into the effect. An approval without `effect` keeps `title`, `description` and `label` as before. `agent` (at most 40 characters) names the subagent that asked: show it on the card ("Requested by the worker subagent"). `elevated: true` marks a command that runs as Administrator: show a prominent "Runs as Administrator" badge, default to Deny; such prompts never have `allowAlways`. Approvals that concern inventory hosts (`run_remote`; `health_check_run` and `health_baseline` with a host; `health_schedule` with hosts; `host_update` and `host_add` when they would take protection away) carry `targets: { count, hosts: [{ name, production, read_only }], reasons }`: show the count and hosts prominently; `reasons` (production hosts, fan-out, a host losing its read-only or production protection, a changed address or account) mean the approval can never be skipped and `allowAlways` is false. `credential` prompts carry `{ host, address, title, label }` only; answer them with `answerCredential`. |
| `dismiss-prompt` | `{ id }` |
| `learned` | `{ notice: { id, botId, kind, status, action, name, version, suggestionId, text } }` from the background learning loop, after `finished`. Use `botId` to open or undo changes in the bot that learned them. `kind`: `skill`, `memory`, `merge`, `archive`, `curator`, or `notebook` (a bot's notebook, updated from the chat with it: `name` is the bot's id, `version` identifies the notebook the update produced, View opens that bot on the Bots page and Undo is `bots.action(name, 'restore-notebook', version)`, which rejects once the notebook has changed again; the Bots page's own Undo last change sends no version and always undoes the last change); `status`: `applied` or `queued`. Show as text with View (Skills page) and, for an applied skill, Undo (`learning.undo(botId, name, version)`). For `memory`, View opens the Memory page on `name` (a queued one is in its Suggested section), `action` is `created` or `updated`, and a `created` one carries a `version` for Undo (`undoMemory(botId, name, version)`); a memory the loop rewrote in place has no Undo. |
| `artifact` | `{ artifact, show, card }` a document the chat created or showed (`Artifact`, see Artifacts). Keep the chat's list of artifacts by `id` (a later event for the same `id` is its new version). `card: true`: add its card to the reply in progress, shown under the answer; one card per artifact in a reply, with its newest version. `show: true`: open the Artifacts panel on it, for a live event only (not one from a snapshot). After a `/resume`, the conversation's artifacts arrive again with `show` and `card` false. A `reset` empties the list. |
| `admin-session` | `{ active }` the chat's elevated session started (`true`) or ended (`false`); also reflected in `ChatSummary.admin` |
| `reset` | conversation replaced (`/new`, `/resume`); clear the chat view |
| `activity` | `{ text, level, at }` a line of the Activity log (`activity-event.js`). `level`: `detail` (startup paths, tool calls, raw usage: folded away), `info`, `warning` or `error` (the last two are counted as problems); anything else reads as `info`. `at`: when it happened, in milliseconds since the epoch; a line without it takes its arrival time. Render `text` as plain text. |
| `activity-visible`, `reasoning-visible`, `restore-input`, `focus`, `follow` | view hints, as before. `restore-input` `{ text }` replaces the message box's text. |

## Replay

`Snapshot = { chatId, seq, events, truncated }`: the chat's buffered events since
its last `reset`, oldest first, preceded by the chat's `initialize` event (its
command list is sent once, at start) (consecutive `append`s merged; one-off hints
`restore-input`, `focus`, `follow`, `activity-visible`, `open-help`, `open-schedule` and `side` answers omitted). Bounded to 5000
events / ~3M characters; `truncated` means the oldest were dropped. What the
dropped events left in effect still comes first, so a truncated snapshot
rebuilds the same state: the latest `initialize`, `meta`, `state`, `plan`,
`usage`, `reasoning-visible` and `continuation`; the `run-start` of a run whose `finished` was
not dropped (every step in a snapshot follows its `run-start`) and the
`step-start` of its steps still running (at most 64); a `prompt` not yet
dismissed; and a `follow-up` still `queued`. To switch
views without gaps: buffer live events for the chat, apply the snapshot, then
apply buffered events with `seq > snapshot.seq` (the renderer's chat store does this).

## Limits and process-wide resources

- Working chats: `MAX_WORKING_CHATS` in `~/.orion/config` (default 8, range 1–16).
  When the limit is reached the message points to Settings, Behavior, Concurrent tasks.
- The clipboard tools use Electron's clipboard in this process
  (`src/clipboard.js`); each call reads or writes at once.
- `/exit` in any chat closes the window as its close button does (see Closing
  the window): the chat is not ended before that is decided, so it goes on
  working when the question is answered Cancel. `forceQuit()` stops every chat
  and exits.

## Telling the user

While the window is not in front (unfocused, minimized or hidden) or gone
(chats finishing in the background), `src/desktop/attention.js` flashes the
taskbar entry and raises one OS notification per chat per run when a chat
starts waiting for an approval, answer, browser hand-off or certificate
choice, or its task ends. A notification carries the chat's title and the
kind of help needed or how the task ended. It omits replies, prompt text,
web addresses and certificate details. Clicking it brings the
window forward on that chat (`show-chat`); with no window it opens Orion
again. Nothing fires while the window is focused; focusing it resets what was
already told. Bots' unattended runs never reach it (the scheduler notifies
for them). `notifyChats: false` turns all of it off. On Windows, Electron's
notifications are used once a Start Menu shortcut carries Orion's
AppUserModelID (`src/desktop/app-identity.js`); until then the notification
comes from `src/notify.js` and a click does nothing.

## Closing the window

Closing the window while a chat has a task running asks what to do (a native
message box naming the chats that wait on an approval): keep them working in
the background, stop them and quit, or cancel. "Don't ask again" saves the
answer as `ON_CLOSE` (Settings, General). `ON_CLOSE=stop` takes the quit path
below (no background record is written). `updates.restart()`, Ctrl+C or the
launcher's quit, and `forceQuit()` never ask: a restart keeps tasks working,
the others stop them. Otherwise closing the window does not stop work.

- No chat has a task running: every chat quits (bounded, 15 s) and the
  process exits. A chat that only shows a prompt outside a task
  (a `/settings` or `/model` picker or first-run setup)
  has no task: its prompt is dismissed and it reopens as an ordinary chat.
- A chat has a task running: the process keeps running without a window
  (`src/desktop/main.js`, `chats.drain`). The other chats quit at once. A
  task that is waiting for an approval or an answer is stopped instead of
  left waiting. The process exits when the last task ends. It
  publishes which chats it is finishing in `~/.orion/background` (chat and
  recovery ids only) and releases the single-instance lock, so Orion can be
  opened again meanwhile. Its browser stays with it: tabs only the user used
  are closed, tabs Orion opened or worked in stay for the tasks still
  running, muted.

Only one process can have the browser's profile open
(`src/browser/profile-owner.js`). While a process that is finishing chats
holds it (it does once it has opened a tab), `browser.open()` and
`browser.clearData()` in a window opened meanwhile reject with a message
that says so, `browser.state()` has no tabs, and the browser tool reports
the same with `not_executed`. The browser works again once that process has
exited. The reverse holds for a task finishing without a window when the new
window opened the browser first.

A window opened while another process is finishing chats restores them with
`ChatSummary.background: true`:

- `status` is `'working'` and `phase` is `'Finishing in the background'`.
  There is no live transcript: this window has no agent for the chat yet.
- `submit`, `command`, `sideQuestion`, `setModel`, `setDirectory`, `settle`
  and `close` reject with "The bot is finishing its task in the
  background. Wait for it to finish or choose Stop."
- `cancel` (Stop) asks the other process to end the task and resolves
  `true`; the chat stays `background` until that process reports it.
- When the task ends, `background` becomes `false`, the conversation is
  restored from its recovery record, and the chat is `unseen` unless it is
  the active one. A SYSTEM message says why if it did not simply finish:
  it needed an answer after the window closed, it was stopped, or the other
  process exited first. Those cases (other than a stop) set `outcome` to
  `Needs attention`.
- The other process rewrites its record every 5 s while it works (its
  heartbeat). A record that stays unchanged for a minute is taken as left by
  a process that is gone, even when its PID still answers (the PID may now
  belong to another program): the chat stops being `background` as if that
  process had exited. A record from a release that wrote no heartbeat is
  judged by its PID alone.

`forceQuit()`, and Ctrl+C in the launcher's console, still stop everything.

## Learning loop (`window.orion.learning`)

After a qualifying task (see `src/learning/digest.js`) each chat runs one background
reflection model call and sends a `learned` event when it created, updated or
queued something. Every method takes that bot's id first (`null` for Orion).
The preload and main validate arguments. The bot's chat and scheduled tasks
share its skills, memories, version history, suggestions and usage counts.

<!-- BEGIN GENERATED ipc learning: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Returns | Notes |
| --- | --- | --- |
| `pstackCatalog()` | skill names | Only on request, from the public Cursor pstack repository. |
| `pstackPreview(botId, name)` | review | Checks the Markdown and returns the source, text, any problem and a one-use review id. Never executes plugin code. |
| `pstackInstall(botId, id)` | skill name and version | Creates only the reviewed skill for its original bot. Refuses an existing name. |
| `view(botId)` | `{ mode, dailyLimit, suggestions, memorySuggestions, archived, skillWarnings }` | `mode`: `auto`, `suggest` or `off` (`LEARNING` in `~/.orion/config`). `suggestions` are for the Skills page; suggested memories are in `memorySuggestions` (`{ id, kind: 'memory', createdAt, reason, name, title, preview }`), reviewed on the Memory page with `decide`. `skillWarnings`: `[{ file, reason }]`, one per file in this bot's skills folder that did not load (too long, a malformed metadata block, unreadable): the file's name and the reason, never its text. The same lines go to Activity once per change; the Skills page does not show them yet. |
| `history(botId, name)` | `[{ version, current, updated, text, diff }]` | Newest first; `diff` is plain text against the version it replaced. |
| `undo(botId, name, version?)` | `{ action, name, version }` | Restores the version that change replaced (after an earlier undo that is not always the number below), or removes a newly learned skill (its text stays in `.history`). Rejects when the skill changed since `version`. |
| `restore(botId, name, version)` | `{ action, name, version }` | An earlier version's text becomes a new version. Version numbers are never reused and no history file is written over. |
| `archive(botId, name, version?)` / `unarchive(botId, name)` | `{ action, name }` | Moves to or from `.archive` in this bot's skills folder; never deletes. `unarchive` takes a `name` from the view's `archived` list: the skill's name, or `<name>.<number>` for a further archived skill of the same name (it comes back as `<name>`). |
| `decide(botId, suggestionId, decision, text?, revision?)` | view | Use `approve` or `reject` for a queued suggestion. With `approve`, pass the `revision` from the skill comparison. If the skill changed, approval is refused and stays pending. An optional `text` for an editable suggestion replaces the proposal after the usual checks. Check `warning` in the returned view for an incomplete archive. |
| `source(botId, name)` | `{ name, version, text, revision }` | A personal skill's Markdown for the editor, without the learning front matter. Rejects for built-in skills. |
| `edit(botId, name, text, version, revision?)` | `{ action, name, version, previousVersion }` | Saves the edited Markdown as the skill's next version (Versions and Undo work as for any change). `version` is the one `source` returned; the edit is refused when the skill changed since. Main refuses text a learned skill may not contain (a credential, instructions to skip approvals, changes to Orion's settings), text over the size limit, and an `edith-skill-metadata` block added to a skill that had none. The renderer never writes skill files. |
<!-- END GENERATED ipc -->

A suggestion in `view(botId).suggestions` is `{ id, kind, createdAt, reason, name, title, preview }`, plus `mode` for a
skill. A suggested skill (new, update or merge) also has `editable: true` and `diff`: a plain-text line diff of
`preview` against the skill it would change (`- ` removed, `+ ` added, two spaces unchanged), empty for a new skill.
Show `diff` and `preview` as text, never as markup: they are written by the model.

In chat, the `update_skill` tool (on-demand tool group `skills`) corrects a personal skill through the same check
and versioned save. Its approval text shows the changed lines; it is refused in unattended runs.

## Every method

Each method of `window.orion` is declared once, in the tables in
`src/desktop/ipc/` (#772): `npm run build:ipc` writes `src/desktop/preload.cjs`
and the method tables of this document from them, and main's `handle()`
checks every call against the same declaration before the handler runs.
A method is invoked on `orion:<channel>`. A call whose arguments fail a check
rejects with the refusal below, in the preload and again in main; a malformed
chat, tab or artifact id is refused as `Invalid chat.`, `Invalid tab.` or
`Invalid artifact.`. An argument not listed is checked only by its handler
in main.

<!-- BEGIN GENERATED ipc index: npm run build:ipc writes it from src/desktop/ipc/; edit the table there, not this part -->
| Method | Channel | Arguments checked in the preload and in main | Refused as |
| --- | --- | --- | --- |
| `chats.changes(chatId)` | `chats:changes` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.undoChange(chatId, scope, id)` | `chats:undo-change` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `scope`: text of at most 160 characters, not blank; `id`: text of at most 64 characters, not blank | Invalid change. |
| `chats.clearChanges(chatId, scope)` | `chats:clear-changes` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `scope`: text of at most 160 characters, not blank | Invalid conversation. |
| `chats.list()` | `chats:list` | none | |
| `chats.create({ title?, activate? = true })` | `chats:create` | none | |
| `chats.close(chatId)` | `chats:close` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.rename(chatId, title)` | `chats:rename` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.settle(chatId, settled = true)` | `chats:settle` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `settled`: a boolean (default `true`) | Invalid settle request. |
| `chats.inView(showing)` | `chats:in-view` | `showing`: a boolean | Invalid view state. |
| `chats.delete(chatId)` | `chats:delete` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.activate(chatId)` | `chats:activate` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.snapshot(chatId)` | `chats:snapshot` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.openSession(sessionId, here = false)` | `chats:open-session` | none | |
| `chats.submit(chatId, text, attachmentIds = [], invitees?)` | `chats:submit` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `invitees`: up to 4 distinct bot ids (including `main` for Orion) (optional) | |
| `chats.cancel(chatId)` | `chats:cancel` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.setReasoning(chatId, visible)` | `chats:set-reasoning` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `visible`: a boolean | Invalid reasoning setting. |
| `chats.pickDirectory(chatId)` | `chats:pick-directory` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.clearDirectory(chatId)` | `chats:clear-directory` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.openDirectory(chatId)` | `chats:open-directory` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.revealFile(chatId, fileId)` | `chats:reveal-file` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `fileId`: a safe integer, at least 1 | Invalid file. |
| `chats.closeAdmin(chatId)` | `chats:close-admin` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.answer(chatId, requestId, value)` | `chats:answer` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.answerCredential(chatId, requestId, value)` | `chats:answer-credential` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `value`: `{ username, password }` (text) or `null` | Invalid credential answer. |
| `chats.taskState(chatId)` | `chats:task-state` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.updateTask(chatId, taskId, text)` | `chats:task-update` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.sideQuestion(chatId, text)` | `chats:side-question` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `text`: text of at most 4000 characters, not blank | Type a question of at most 4,000 characters after /btw. |
| `chats.dismissSide(chatId, id)` | `chats:side-dismiss` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `id`: a safe integer | Invalid side question. |
| `chats.attachDialog(chatId)` | `chats:attach-dialog` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.attachFiles(chatId, files)` | `chats:attach-paths` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `files`: dropped files, sent as their paths | |
| `chats.attachData(chatId, name, bytes)` | `chats:attach-data` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.removeAttachment(chatId, id)` | `chats:remove-attachment` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.keep(chatId, kept)` | `chats:keep` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `kept`: a boolean | Invalid keep request. |
| `chats.resume(chatId, sessionId, here = false)` | `chats:resume` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.usage(chatId)` | `chats:usage` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.onEvent(cb)` | `event` (subscription) | none | |
| `chats.routing(chatId)` | `chats:routing` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `chats.context(chatId)` | `chats:context` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) | |
| `historyStorage()` | `sessions:storage` | none | |
| `preferences()` | `preferences:get` | none | |
| `setPreferences(changes)` | `preferences:set` | `changes`: an object | Invalid preferences. |
| `browser.state()` | `browser:state` | none | |
| `browser.open(address = '', chatId?)` | `browser:open` | `address`: text of at most 4096 characters (default `''`); `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | Invalid address. |
| `browser.navigate(tabId, address)` | `browser:navigate` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `address`: text of at most 4096 characters | Invalid address. |
| `browser.back(tabId)` | `browser:back` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.forward(tabId)` | `browser:forward` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.reload(tabId)` | `browser:reload` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.stop(tabId)` | `browser:stop` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.close(tabId)` | `browser:close` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.activate(tabId)` | `browser:activate` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.reloadFresh(tabId)` | `browser:reload-fresh` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.zoom(tabId, direction)` | `browser:zoom` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `direction`: `'in'`, `'out'` or `'reset'` | Invalid page zoom. |
| `browser.historyMenu(tabId, direction)` | `browser:history-menu` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `direction`: `'back'` or `'forward'` | Invalid history direction. |
| `browser.tabMenu(chatId?)` | `browser:tab-menu` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | |
| `browser.reopen(chatId?)` | `browser:reopen` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | |
| `browser.find(tabId, text, forward = true, next = false)` | `browser:find` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `text`: text of 1 to 200 characters; `forward`: a boolean (default `true`); `next`: a boolean (default `false`) | Invalid find. |
| `browser.stopFind(tabId)` | `browser:find-stop` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.setBounds(bounds)` | `browser:bounds` | `bounds`: `{ x, y, width, height }` (whole numbers from 0 to 20000) or `null` | Invalid browser bounds. |
| `browser.answerDialog(tabId, dialogId, accept, text = null)` | `browser:dialog` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `dialogId`: a safe integer, at least 1; `accept`: a boolean; `text`: `null` or text of at most 2000 characters (default `null`) | Invalid dialog answer. |
| `browser.chooseCertificate(tabId, requestId, index = null)` | `browser:certificate` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `requestId`: a certificate request id (`/^c[1-9][0-9]{0,8}$/`); `index`: `null` or a safe integer, from 0 to 49 (default `null`) | Invalid certificate choice. |
| `browser.handoff(tabId, done)` | `browser:handoff` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `done`: a boolean | Invalid hand-off answer. |
| `browser.takeOver(tabId)` | `browser:take-over` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.handBack(tabId, note = '')` | `browser:hand-back` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`); `note`: text of at most 500 characters (default `''`) | Invalid note. |
| `browser.clearData(chatId?, ownBrowser?)` | `browser:clear-data` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional); `ownBrowser`: a boolean (optional) | Invalid browser profile. |
| `browser.history(query = '', limit = 50, chatId?)` | `browser:history` | `query`: text of at most 200 characters (default `''`); `limit`: a safe integer, from 1 to 200 (default `50`); `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | Invalid history request. |
| `browser.clearHistory(chatId?, ownBrowser?)` | `browser:history-clear` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional); `ownBrowser`: a boolean (optional) | Invalid browser profile. |
| `browser.timeline(chatId?)` | `browser:timeline` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | |
| `browser.showDownload(downloadId)` | `browser:show-download` | `downloadId`: a download id (`/^d[1-9][0-9]{0,8}$/`) | Invalid download. |
| `browser.cancelDownload(downloadId)` | `browser:cancel-download` | `downloadId`: a download id (`/^d[1-9][0-9]{0,8}$/`) | Invalid download. |
| `browser.bookmarks()` | `browser:bookmarks` | none | |
| `browser.addBookmark(tabId)` | `browser:bookmark-add` | `tabId`: a tab id (`/^t[1-9][0-9]{0,5}$/`) | |
| `browser.updateBookmark(bookmarkId, fields)` | `browser:bookmark-update` | `bookmarkId`: a bookmark id (`/^b[1-9][0-9]{0,8}$/`); `fields`: `{ title?, note?, folder? }`: text of at most 200, 300, 60 characters | Invalid bookmark change. |
| `browser.importBookmarks()` | `browser:bookmark-import` | none | |
| `browser.removeBookmark(bookmarkId)` | `browser:bookmark-remove` | `bookmarkId`: a bookmark id (`/^b[1-9][0-9]{0,8}$/`) | Invalid bookmark. |
| `browser.openBookmark(bookmarkId, chatId?)` | `browser:bookmark-open` | `bookmarkId`: a bookmark id (`/^b[1-9][0-9]{0,8}$/`); `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | Invalid bookmark. |
| `artifacts.show(chatId, id)` | `artifacts:show` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `id`: an artifact id (`/^a[1-9][0-9]{0,5}$/`) | |
| `artifacts.reload()` | `artifacts:reload` | none | |
| `artifacts.clear()` | `artifacts:clear` | none | |
| `artifacts.setBounds(bounds)` | `artifacts:bounds` | `bounds`: `{ x, y, width, height }` (whole numbers from 0 to 20000) or `null` | Invalid artifact bounds. |
| `artifacts.saveAs(chatId, id)` | `artifacts:save-as` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `id`: an artifact id (`/^a[1-9][0-9]{0,5}$/`) | |
| `artifacts.open(chatId, id)` | `artifacts:open` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `id`: an artifact id (`/^a[1-9][0-9]{0,5}$/`) | |
| `artifacts.reveal(chatId, id)` | `artifacts:reveal` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`); `id`: an artifact id (`/^a[1-9][0-9]{0,5}$/`) | |
| `getSettings()` | `get-settings` | none | |
| `saveSettings(values)` | `save-settings` | none | |
| `providers()` | `providers` | none | |
| `saveProvider(fields)` | `provider-save` | none | |
| `deleteProvider(id)` | `provider-delete` | none | |
| `enableProvider(id)` | `provider-enable` | none | |
| `setModelWindow(id, model, tokens)` | `provider-window` | `id`: text; `model`: text; `tokens`: `null` or a safe integer | Invalid context window. |
| `providerModels(id)` | `provider-models` | none | |
| `checkProvider(fields)` | `provider-check` | none | |
| `setBalancing(enabled)` | `provider-balance` | none | |
| `refreshProviderCatalogs()` | `provider-refresh-catalogs` | none | |
| `useModel(providerId, model, chatId?)` | `use-model` | `chatId`: a chat id (`/^chat-[0-9a-f]{12}$/`) (optional) | |
| `permissions()` | `permissions` | none | |
| `addPermission(rule)` | `permission-add` | none | |
| `removePermission(index, id)` | `permission-remove` | `index`: a safe integer; `id`: a rule id (`/^[0-9a-f]{16}$/`) | Invalid rule removal. |
| `movePermission(index, direction, id)` | `permission-move` | `index`: a safe integer; `direction`: `'up'` or `'down'`; `id`: a rule id (`/^[0-9a-f]{16}$/`) | Invalid rule move. |
| `subagents.view()` | `subagents` | none | |
| `subagents.save(settings)` | `subagents-save` | none | |
| `subagents.create(fields)` | `subagent-create` | none | |
| `subagents.remove(name)` | `subagent-delete` | `name`: text | Invalid subagent. |
| `customTools()` | `custom-tools` | none | |
| `memories(botId)` | `memories` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`) | |
| `relatedMemories(botId, query)` | `memory-related` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `query`: text of at most 512 characters, not blank | Invalid memory query. |
| `saveMemory(botId, fields)` | `memory-save` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `fields`: an object | Invalid memory. |
| `deleteMemory(botId, name, revision?)` | `memory-delete` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text of 1 to 64 characters; `revision`: text of 64 to 64 characters (optional) | Invalid memory. |
| `undoMemory(botId, name, version)` | `memory-undo` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text; `version`: a safe integer | Invalid memory. |
| `skills(botId)` | `skills` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`) | |
| `learning.pstackCatalog()` | `pstack-catalog` | none | |
| `learning.pstackPreview(botId, name)` | `pstack-preview` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text of 1 to 57 characters | Invalid pstack skill. |
| `learning.pstackInstall(botId, id)` | `pstack-install` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `id`: text of 36 to 36 characters | Invalid pstack review. |
| `learning.view(botId)` | `learning` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`) | |
| `learning.history(botId, name)` | `learning-history` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text | Invalid skill. |
| `learning.undo(botId, name, version?)` | `learning-undo` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text; `version`: `null` or a safe integer (default `null`) | Invalid skill. |
| `learning.restore(botId, name, version)` | `learning-restore` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text; `version`: a safe integer | Invalid version. |
| `learning.archive(botId, name, version?)` | `learning-archive` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text; `version`: a safe integer, at least 1 (optional) | Invalid skill. |
| `learning.unarchive(botId, name)` | `learning-unarchive` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text | Invalid skill. |
| `learning.decide(botId, suggestionId, decision, text?, revision?)` | `learning-suggestion` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `suggestionId`: text; `decision`: `'approve'` or `'reject'`; `text`: `null` or text (default `null`); `revision`: text of 64 to 64 characters (optional); `text` other than `null` only when `decision` is `'approve'` | Invalid suggestion. |
| `learning.source(botId, name)` | `learning-source` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text | Invalid skill. |
| `learning.edit(botId, name, text, version, revision?)` | `learning-edit` | `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `name`: text; `text`: text; `version`: a safe integer; `revision`: text of 64 to 64 characters (optional) | Invalid skill edit. |
| `review.list()` | `review-list` | none | |
| `review.detail(id, page = 0)` | `review-detail` | `id`: text of at most 160 characters, not blank; `page`: a safe integer, at least 0 (default `0`) | Invalid run. |
| `review.mark(id, done)` | `review-mark` | `id`: text of at most 160 characters, not blank; `done`: a boolean | Invalid review. |
| `schedule()` | `schedule` | none | |
| `outlook.threads(subject)` | `outlook-threads` | `subject`: text of at most 120 characters | Invalid Outlook subject. |
| `outlook.watch(choice, botId, mode, minutes, deadline)` | `outlook-watch` | `choice`: text of at most 64 characters, not blank; `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`); `mode`: `'reply'` or `'deadline'`; `minutes`: a safe integer, from 5 to 1440; `deadline`: a safe integer, at least 1 | Invalid Outlook watch. |
| `createScheduledTask(fields)` | `schedule-create` | none | |
| `scheduleAction(id, action, payload = null)` | `schedule-action` | `id`: text; `action`: text | Invalid scheduled task action. |
| `bots.view()` | `bots` | none | |
| `bots.create(fields)` | `bot-create` | none | |
| `bots.openFolder(id)` | `bot-folder` | `id`: `null` or a bot id (`/^[a-f0-9]{8}$/`) | Invalid bot. |
| `bots.action(id, action, payload = null)` | `bot-action` | `id`: text; `action`: text | Invalid bot action. |
| `bots.notebookHistory(id)` | `bot-notebook-history` | `id`: a bot id (`/^[a-f0-9]{8}$/`) | Invalid bot. |
| `bots.chat(id)` | `bot-chat` | `id`: a bot id (`/^[a-f0-9]{8}$/`) | Invalid bot. |
| `ready()` | `ready` | none | |
| `forceQuit()` | `force-quit` | none | |
| `debug()` | `debug` | none | |
| `openFolder(name, botId = null)` | `open-folder` | `name`: text; `botId`: `null` or a bot id (`/^[a-f0-9]{8}$/`) (default `null`) | Invalid folder. |
| `openExternal(url)` | `open-external` | `url`: text of at most 2048 characters | Invalid link. |
| `overview()` | `overview` | none | |
| `help.topics(query = '')` | `help:topics` | `query`: text of at most 100 characters (default `''`) | Invalid help search. |
| `help.topic(id)` | `help:topic` | `id`: a Help topic id (`/^[a-z0-9-]{1,64}$/`) | Unknown help topic. |
| `zoom(direction)` | `zoom` | `direction`: `'in'`, `'out'` or `'reset'` | Invalid text size change. |
| `textSize()` | `text-size:get` | none | |
| `setTextSize(size)` | `text-size:set` | `size`: `'small'`, `'default'`, `'large'` or `'larger'` | Choose a text size. |
| `usageReport(period)` | `usage-report` | `period`: `'24h'`, `'7d'`, `'30d'` or `'90d'` | Invalid period. |
| `diagnostics()` | `diagnostics` | none | |
| `reportRendererError(report)` | `renderer-error` | `report`: `{ kind, area, name, frames, components }`: kind `component`, `script` or `rejection`, area `/^[a-z][a-z-]{0,29}$/`, a name of at most 40 characters, at most 25 frames and components of at most 200 characters each | Invalid error report. |
| `debugPack(name, view)` | `debug-pack` | `name`: text of at most 240 characters; `view`: `'contents'` or `'file'` | Invalid debug pack. |
| `uncleanExit.notice()` | `unclean-exit` | none | |
| `uncleanExit.dismiss()` | `unclean-exit-dismiss` | none | |
| `dataExport(includeKeys)` | `data-export` | `includeKeys`: a boolean | Invalid export. |
| `dataImportPreview()` | `data-import-preview` | none | |
| `dataImport(id)` | `data-import` | `id`: text of 36 to 36 characters | Invalid import review. |
| `tour.status()` | `tour-status` | none | |
| `tour.markSeen()` | `tour-seen` | none | |
| `updates.status()` | `update-status` | none | |
| `updates.check()` | `update-check` | none | |
| `updates.setChannel(channel)` | `update-channel` | `channel`: `'stable'` or `'beta'` | Invalid channel. |
| `updates.install()` | `update-install` | none | |
| `updates.turnOnAutomatic()` | `update-automatic` | none | |
| `updates.restart(restore?)` | `update-restart` | `restore`: `{ chatId, text }`: a chat id (`/^chat-[0-9a-f]{12}$/`) and text of at most 100000 characters, or `null` (default `null`) | Invalid restart request. |
| `updates.retry(restore?)` | `update-retry` | `restore`: `{ chatId, text }`: a chat id (`/^chat-[0-9a-f]{12}$/`) and text of at most 100000 characters, or `null` (default `null`) | Invalid restart request. |
| `updates.dismissFallback()` | `update-dismiss-fallback` | none | |
| `connections.status()` | `connections` | none | |
| `connections.signIn(options)` | `connection-sign-in` | `options`: `{ cloud, tenant?, method?, grantedOnly? }`: cloud `Global`, `USGov`, `USGovDedicated` or `USGovDoD`; tenant text of at most 253 characters; method `browser` or `device_code`; grantedOnly a boolean (default `{}`) | Invalid sign-in request. |
| `connections.cancelSignIn()` | `connection-cancel` | none | |
| `connections.signOut()` | `connection-sign-out` | none | |
| `connections.refresh()` | `connection-refresh` | none | |
| `connections.github.status()` | `github-accounts` | none | |
| `connections.github.signIn()` | `github-sign-in` | none | |
| `connections.github.cancelSignIn()` | `github-cancel` | none | |
| `connections.github.switchAccount(host, login)` | `github-switch` | `host`: text of 1 to 253 characters; `login`: text of 1 to 39 characters | Invalid GitHub account. |
| `connections.github.signOut(host, login)` | `github-sign-out` | `host`: text of 1 to 253 characters; `login`: text of 1 to 39 characters | Invalid GitHub account. |
| `dictation.status()` | `dictation-status` | none | |
| `dictation.download()` | `dictation-download` | none | |
| `dictation.cancel()` | `dictation-cancel` | none | |
| `dictation.remove()` | `dictation-remove` | none | |
| `dictation.prepare()` | `dictation-prepare` | none | |
| `dictation.transcribe(samples, { draft })` | `dictation-transcribe` | `samples`: a `Float32Array` of 1 to 4800000 samples | Invalid recording. |
<!-- END GENERATED ipc -->
