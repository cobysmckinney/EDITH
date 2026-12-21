# Bots and scheduled tasks

**Orion** is your main bot. Pick it in the sidebar and send a message. Every bot has its own conversations, personal skills and memory. You can use a bot whenever you like, with or without a schedule.

## Create a specialist

1. Choose **New bot** (Ctrl+N). Start with the blank Custom profile or pick Inbox, Writing, Research or Briefing. Switching templates keeps the name, instructions and face you tried for each one. If you leave to message a bot or check Settings, reopen **New bot** in the same window to resume. **Start over** clears the draft. **Cancel** clears it and leaves the editor.
2. Name the bot. Describe what it should do, what to leave out and what to report. An on-demand bot can start with just a name.
3. Pick a shape and color. Orion suggests a face that’s easy to tell apart from your other bots. Reusing a template also suggests a name with a free @handle, such as **Research 2**. Select the face to preview its expressions.
4. Check **Local computer** if you want to share Orion's folder or browser. Choose **Create bot** to start messaging. A bot can work entirely on demand.

**Briefing** includes a separate **Daily brief** task. Choose a local time (8 AM by default), or switch it off to ask for a brief on demand. It summarizes your connected sources and reports gaps. Change, pause or remove it later in **Tasks**.

Try a suggestion under the message box to get started. For example, **Compare sources** helps you ask Research a question. Choose another suggestion to replace it. Orion keeps what you typed and waits for you to send the message.

Pick a bot in the sidebar to open its chat. Right-click its name or point to it and select **⋯**. Choose **Bot settings**, **Scheduled tasks**, **Skills**, **Memory** or **Computer** to make changes for that bot.

In **Bot settings**, you can switch between **Profile**, **Skills**, **Memory** and the other tabs without losing unfinished edits. Save your changes before leaving the settings page or switching bots.

Specialists also have **Notebook** and **Duplicate bot**. A copy starts with the same instructions and appearance and a fresh notebook, personal skills and memory. Messages and scheduled tasks stay with the original bot.

## Invite bots to a message

Try “@Inbox find the latest quote. @Research check the warranty. Write a recommendation.” You can start with Orion or any specialist, including a bot with its own schedule.

1. Type **@** or select **@** beside the paper clip. Start typing a name. Pick a bot with the arrow keys and Enter or Tab. Escape closes the list.
2. Check the faces above the message. You can invite up to four other bots. Use **×** to remove one. To write a handle as plain text, put a backslash before it, as in `\@Inbox`.
3. Send the message. The invited bots can read connected sources, post findings and ask each other for a follow-up. The bot you started with combines their work into one answer and handles any changes under your usual approval rules. Open the steps beside the reply to read the board.

Only this message and the board posts are shared automatically. Files, browser hand-backs and earlier messages stay with the lead bot. Each invited bot uses its own instructions and notebook. It can use read-only web search, public pages and Microsoft 365 where connected. It cannot use your browser, change a file, send mail or invite more bots. The board runs inside Orion and uses your configured model service. Each bot can contribute once and reply once, so asking several bots can take more time and use more model requests.

**Stop** cancels the whole request. A follow-up you type while the bot is working closes outstanding invitations. Invite the bots again in a new message if needed. Slash commands, bot replies and scheduled tasks cannot start a board.

## Customize a face

Select the avatar beside the bot’s name above its messages. This works for Orion and specialists.

- Choose a starting shape. The **sliders** in the last tile open **Custom shape**. Adjust width, roundness, taper, slant or tilt. **Reset** restores the selected base shape.
- Pick a color or select the **rainbow dot**. Drag around the wheel for hue and toward the center for a softer color. Adjust **Brightness** or paste a hex code such as `#73D9C0`. Arrow keys move the picker. Hold Shift for bigger steps.
- Select **Use shape** or **Use color** to keep the edit in the preview. **Play all** shows the expressions. **Use this look** applies them to the bot. When creating or editing a profile, save the profile to finish.

For still faces, turn off **Animate bot avatars** in Settings, General, Appearance. Orion also follows your computer’s reduced motion preference.

## Local computers

New specialists start with a separate working folder and browser profile. Older bots keep their previous settings. Right-click the bot in the sidebar and choose **Computer** to change either setting. The bot and its scheduled tasks use the same computer.

- **Working folder** is where the bot starts work. **Open folder** shows its files. Browser downloads go in a Downloads subfolder. If you pick a different folder for your current session, that choice takes precedence for messages. Clear it to use the bot's folder again. Scheduled tasks keep their usual working folder. If a separate folder goes missing, restore it or use **Computer** → **Create folder** to create an empty replacement. Orion leaves existing files and links alone.
- **Browser profile** keeps website sign-ins and browsing history together. Open **Browser** while messaging the bot to sign in yourself. Sharing Orion's profile gives this bot and its tasks access to the same signed-in sites as Orion and any other bots using that profile. Bookmarks are shared by everyone. Each task gets fresh tabs and closes them when it finishes.
- **Permissions** come from the user account running Orion. These settings organize files and website sessions. All bots still run on your device and can access files allowed by your account and Orion's tools. They share system resources and connections. Each bot keeps its own personal skills and memories.

Finish any work in progress before switching. Saving closes the bot's tabs and stops its active browser downloads. Switching back restores its previous folder and browser profile. Renaming or deleting the bot leaves its files in place. Clearing data in a shared profile signs out everyone using it.

To remove a specialist, right-click it and choose **Bot settings → Delete bot**. Expand **Review tasks** to check what will be removed. If the task list changes during review, Orion stops the deletion and refreshes the list.

Deleting the specialist stops its work and removes its scheduled tasks, notebook, personal skills, memories and reports. Saved messages and files stay on your computer. If the bot has used a separate browser profile, you can also clear that profile’s sign-ins, cache and browsing history. Other bots’ shared sign-ins stay in place.

## Scheduled tasks

Right-click the bot that should do the work and choose **Scheduled tasks → New task**. Give it a name, instructions and timing. You can also choose **Tasks** beside the bot’s name in its chat. Older standalone tasks appear under Orion.

To repeat something you already asked, point to the completed reply or move keyboard focus to its controls. Open **Reply actions → Repeat on a schedule**. Check the bot, edit the original request and pick a time. Chat history, files, invitations and approvals stay in the chat. Replace references like “this spreadsheet” with details the bot can use each time. The editor flags likely missing context and asks you to confirm it. Review **Account, approvals and timing** before saving. **Cancel** discards the draft. Saving schedules the first run for the previewed time.

One research bot can check for new publications on Mondays and compare prices every morning. Each task has its own instructions and timing. Both use the bot’s working folder, personal skills, memory and notebook. Pausing one task leaves the other alone.

Choose **Schedule the bot’s own instructions** to run the whole mission on a schedule. **Remove schedule** stops that schedule and leaves the bot and its other tasks in place.

You can also ask your bot, “Every weekday at 8, summarize my unread email.” Orion uses `schedule_task`. Schedules use local time. You can use cron (`0 8 * * 1-5`), an interval (`every 2h`) or a single time (`at 2027-06-15 09:00`). Repeating schedules leave at least five minutes between automatic starts, even after catching up on a missed run. **Run now** can start sooner. The next automatic run of a repeating task still waits at least five minutes.

Orion saves each schedule and its workspace in `~/.orion/schedule.json` and keeps a backup in `schedule.json.bak`. If the file becomes unreadable, Orion sets it aside as `schedule.json.unreadable-<time>`, restores the last good copy when available and shows a notice in the bot’s task settings.

While you set a task's timing, the editor previews it before you save: its next three times on this computer's clock (with a note on any that a daylight saving change moves or repeats), the account and working folder its runs use, which browser serves its website steps (only the Orion app provides one; a run by the terminal or the background scheduler reports website steps as not done), what happens to steps that need approval, and what happens to times missed while Orion was closed or the computer was asleep. The preview runs nothing and asks no model. **Run now** stays in the task's row.

Edit a task in place to keep its past reports. For a standalone Orion task, **Make this task a bot** creates a specialist with the same id, timing and past reports. This conversion is permanent. **Run now** starts a paused task once and leaves it paused. Removing a task in progress stops it without recording or announcing an outcome.

On desktop, `/schedule` opens the selected bot’s tasks. Use `/schedule list` for that bot’s task ids or `/schedule pause|resume|run|remove <id>` to manage one. In the terminal you can manage tasks across all bots.

### Set up a daily brief

Choose **Tasks → Set up a daily brief** on any bot, or start a new **Briefing** bot. Adjust the time and instructions. The template asks the bot to check current meetings and threads, including sent replies, before listing decisions, meeting preparation and promises that still need attention. Keep the suggested headings for an interactive list. Your existing saved tasks keep their instructions.

Read the source and check time beside each item. **Could not check** lists gaps the bot found. For a suggested reply, **Draft in chat** reveals text you can copy or revise. If there is no suggested wording, it prepares a request in the message box for you to send to the bot. Neither action writes to your mailbox. **Dismiss** hides an item in the current view, with **Undo** to bring it back. **Watch for a reply** opens the Outlook picker. Reading a brief creates no follow-up tasks.

### Watch for an Outlook reply

1. Sign in to [Microsoft 365](microsoft-365.md) in **Settings → Accounts** with a connection Orion can save on this computer.
2. Choose **Tasks → Watch for a reply** or use that action on a brief. Review the account and choose a recent conversation. Search by subject if needed. Each search lists conversations from up to 50 messages.
3. Choose **Reply received** or **Still waiting at deadline**, an interval from five minutes to one day and a local deadline within 90 days. Review the next time and maximum number of checks, then confirm. The initial read establishes which messages are already there.

Orion reads headers and compares message identifiers locally, without calling a model or changing mail. It ignores drafts and sent copies. Each successful check updates **Last checked**. An incoming reply or the deadline ends the watch. The final report includes a link when Outlook provides one. Only the chosen event or a problem sends a notification.

Checks need scheduling on and the computer awake. **Pause** keeps the history. On resume Orion can still recognize a reply received during the pause. If a deadline was missed, Orion reports the delay and the last successful check. A failed or incomplete read creates a review item. Choose **Needs review → Open watch** to check the mailbox before resuming. A different sign-in requires a new watch. If the thread is too large to check in full (over five pages of up to 100 messages), Orion reports the gap.

### When tasks run

The terminal and desktop app both run the scheduler. In **Settings → Behavior**, turn off **Run scheduled tasks** to pause all schedules. You can still message your bots. You can also set `SCHEDULER_ENABLED=0` in the configuration file.

On Windows and macOS, installed copies of Orion start at sign-in in the notification area or menu bar. A startup block in Windows still applies. The desktop scheduler can use Orion’s browser and show notifications. The icon’s menu lets you open Orion, pause scheduling or quit.

Closing the window keeps Orion available in the tray when you have active or scheduled work. **Quit** asks before stopping active messages. It also stops any scheduled task in progress and marks it interrupted. Open Orion from the tray icon, a shortcut or a notification to pick up where you left off.

In **Settings → Updates**, you choose when to restart while the window is open. If the window is hidden and both chats and scheduled tasks have been idle for two minutes, a downloaded update can restart Orion automatically in the tray.

On Linux, the background scheduler starts at sign-in through `~/.config/autostart/edith-scheduler.desktop`. Closing the desktop window also starts the scheduler. You can pause all schedules from **Settings → Behavior**.

`npm start scheduler` runs the same scheduler by hand (for a systemd user service, say); only one background scheduler runs at a time. A lock file prevents a second active runner. After a crash, a stale lock from a scheduler that exited uncleanly is reclaimed automatically unless a task process it started is still running; stop that process first, and check its uncertain effects. A claimed slot is not replayed on restart, and external writes have no exactly-once guarantee. A missed job may run at startup. An interrupted task is marked interrupted and never re-run automatically.

An unattended run may take as long as a request's time budget (`REQUEST_DEADLINE_MS`, 30 minutes unless changed), plus 5 minutes in which a step still running is stopped, plus 2 minutes to save its conversation and write its report: 37 minutes by default, and never less than 35. A run that reaches that limit stops itself a minute before, saves what it did, and reports "Timed out". A background scheduler started with `--detach` (the Windows sign-in entry did so before 27.1) is started again if it is killed or fails (at most 5 times an hour; each restart is in the event log as `scheduler_daemon_restart`), and an error inside it is logged without stopping it. After the computer wakes from sleep, a run that needs the model waits until the provider can be reached (a TCP connection to its address, nothing sent), for up to 15 minutes, before it starts; the slot is kept while it waits, so it runs once. While it waits, its task row (and `/schedule list`) says "Waiting for the network". Run now never waits: you are watching, so the run starts at once and, if the provider cannot be reached, fails with the usual network error.

### What a run can do

Each scheduled task runs in a separate process in its working folder. If the folder has been renamed, deleted or disconnected, Orion reports a failure and sends a notification. The task has no clipboard access and cannot ask questions or control desktop apps. The desktop app can give it separate tabs in Orion’s browser, even from the tray. The terminal and Linux background scheduler have no browser access.

### Approvals

Orion works on its own. An unattended task skips any step that requires approval and reports it. This includes Administrator actions, commands that need review and Microsoft 365 changes such as sending a message. Your [approval rules](approvals.md#approval-rules) still apply.

Older tasks that required approval for changes keep that restriction, even if you edit the task or convert it to a bot. You can ask the bot to complete a skipped step while you’re there to review it.

After a task finishes, Orion sends a notification with the outcome and up to 200 characters from the report. If a task times out, crashes, fails to start or is interrupted, the scheduler records what happened and what to check. Orion keeps the five newest scheduled sessions per task and stores reports under `~/.orion/schedule-runs/<id>`.

## Working with a specialist

You can ask Orion, “Make a bot that checks the supplier portal every weekday at 9 and lists new orders.” Agree on the instructions and timing. To run a specialist’s instructions on demand, open the **⋯** menu above its messages and choose **Run instructions now**, ask Orion to start it, or enter `/schedule run <id>`.

### Mission and notebook

A specialist starts with the instructions you give it and keeps a notebook of useful steps, pitfalls, corrections and where its work left off. Its scheduled work starts with those instructions, the notebook and the last three results. The bot can save up to 8,000 characters in the notebook. Orion refuses text that looks like a password, token or key.

Right-click a specialist and choose **Notebook** to read or edit it. If the notebook changes while the bot is working, Orion refuses to replace your edits so the bot can merge its notes. **Undo last change** restores the previous version. **Versions** shows what changed and lets you restore an older version. Orion keeps 30 versions in `~/.orion/bots/<id>.history` until you delete the bot.

### Messaging a specialist

Ask the bot what it found, tell it what to do differently or have it work while you watch. Each message gives the bot its mission, notebook, schedule and recent reports, including up to 12,000 characters of the newest one. Orion marks shortened reports. Open **Recent reports** in **Tasks** to read the full text while the run is still in history, even if it has no saved conversation.

“Skip newsletters from now on” can update the notebook. “Run every weekday at 9 instead” can change the schedule. Unattended runs start from the mission and notebook, so corrections need to reach the notebook.

To teach the bot, ask it to follow its instructions with you watching. Answer its questions and correct anything it should do differently. You can also tell Orion, “Tell the inbox bot to skip newsletters.” The usual approval rules apply to notebook edits in chat.

**End session** closes a specialist’s chat while keeping its messages. Opening that bot again picks up where you left off, even after a restart. Orion protects its latest conversation from automatic cleanup.

### Finding earlier work

Look in the bot’s chat for reports from its scheduled tasks. Reports arrive after a reply in progress or the next time you open the bot. You can reply directly to a report. Open a scheduled task for its **Recent reports**.

To revisit earlier work, ask that bot to recall it. For example, “Which supplier did we recommend last Thursday? Find the quote we used.” The bot can search its own saved conversations and scheduled work. There’s no separate **Runs** list for the bot or **History** page to search.

A specialist’s chat keeps its newest 20 reports without replies and reports you answered. Orion marks a report as delivered in `~/.orion/bots/<id>.reported` once its message is saved. It tries again if saving fails. The first delivery includes the most recent report. When many reports are waiting, the bot shows the newest five and a count of earlier ones.

### Learning from messages

Each exchange with a specialist is queued in `~/.orion/bots/<id>.chat.json` (the last 12, each side cut to 1500 characters, with anything that looks like a credential redacted). Once the bot has been quiet for 90 seconds, one background model request reads the queue against the notebook and answers either NO CHANGE or with the complete updated notebook. An update is checked like any notebook write, keeps the previous version, and shows in its messages as "<bot> updated its notebook: ..." with View and Undo. Undo puts back the notebook that update replaced (an empty one, for a bot's first lesson); once the notebook has changed again it is refused, and you can review earlier versions under **Notebook → Versions**.

The review is told to keep only what should change future runs (corrections, preferences, what to skip, where things are) and to ignore small talk and one-off requests. It never runs alongside a turn of that chat, never replaces a notebook that changed while it worked, skips a turn in which the bot already saved its notebook, and does not run with `LEARNING=off`. Whatever is still queued when an unattended run starts is included in that run's first message, so the run follows it and records it when it rewrites the notebook; the queue is cleared once the run has done so.

### How scheduled work is stored

When a specialist runs its own instructions on a schedule, it uses the same process isolation, approvals and notifications as other tasks. Orion keeps the five newest sessions for those instructions and stores reports in `~/.orion/schedule-runs/<id>`. Unattended tasks cannot create, change, run or delete bots. A specialist can update its own notebook. Subagents cannot manage bots.

For compatibility, each specialist has a profile in `~/.orion/schedule.json` with kind `bot`. Its additional tasks are stored under the profile. Earlier releases can still use the original profile and skip those additional tasks.
