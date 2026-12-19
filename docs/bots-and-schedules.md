# Bots and scheduled tasks

**Orion** is your main bot. Message it directly with any request. You can change its face in the sidebar with **⋯**. It uses your usual settings, memory and skills. It needs no schedule or setup of its own.

## Create a specialist

1. Choose **New bot** (Ctrl+N). Start with the blank Custom profile or pick Inbox, Writing, Research or Briefing. Switching templates keeps the name, instructions and face you tried for each one. If you leave to message a bot or check Settings, reopen **New bot** in the same window to resume. **Start over** clears the draft. **Cancel** clears it and leaves the editor.
2. Name the bot. Describe what it should do, what to leave out and what to report. An on-demand bot can start with just a name.
3. Pick a shape and color. Orion suggests a face that’s easy to tell apart from your other bots. Reusing a template also suggests a name with a free @handle, such as **Research 2**. Select the face to preview its expressions.
4. Check **Local computer** if you want to share Orion's folder or browser. Choose **Create bot** to start messaging. A bot can work entirely on demand.

**Briefing** includes a separate **Daily brief** task. Choose a local time (8 AM by default), or switch it off to ask for a brief on demand. It summarizes your connected sources and reports gaps. Change, pause or remove it later in **Tasks**.

Try a suggestion under the message box to get started. For example, **Compare sources** helps you ask Research a question. Choose another suggestion to replace it. Orion keeps what you typed and waits for you to send the message.

Pick a bot in the sidebar to return to it. **Manage** opens its profile, tasks, notebook, run history and computer settings. **Duplicate** copies the name, instructions and face. The copy starts with an empty notebook, no scheduled tasks and **Asks first** for unattended work.

## Invite bots to a message

Try “@Inbox find the latest quote. @Research check the warranty. Write a recommendation.” You can start with Orion or any specialist, including a bot with its own schedule.

1. Type **@** or select **@** beside the paper clip. Start typing a name. Pick a bot with the arrow keys and Enter or Tab. Escape closes the list.
2. Check the faces above the message. You can invite up to four other bots. Use **×** to remove one. To write a handle as plain text, put a backslash before it, as in `\@Inbox`.
3. Send the message. The invited bots can read connected sources, post findings and ask each other for a follow-up. The bot you started with combines their work into one answer and handles any changes under your usual approval settings. Open the steps beside the reply to read the board.

Only this message and the board posts are shared automatically. Files, browser hand-backs and earlier messages stay with the lead bot. Each invited bot uses its own instructions and notebook. It can use read-only web search, public pages and Microsoft 365 where connected. It cannot use your browser, change a file, send mail or invite more bots. The board runs inside Orion and uses your configured model service. Each bot can contribute once and reply once, so asking several bots can take more time and use more model requests.

**Stop** cancels the whole request. A follow-up you type while the bot is working closes outstanding invitations. Invite the bots again in a new message if needed. Slash commands, bot replies and scheduled tasks cannot start a board.

## Customize a face

Select the avatar beside the bot’s name above its messages. This works for Orion and specialists.

- Choose a starting shape. The **sliders** in the last tile open **Custom shape**. Adjust width, roundness, taper, slant or tilt. **Reset** restores the selected base shape.
- Pick a color or select the **rainbow dot**. Drag around the wheel for hue and toward the center for a softer color. Adjust **Brightness** or paste a hex code such as `#73D9C0`. Arrow keys move the picker. Hold Shift for bigger steps.
- Select **Use shape** or **Use color** to keep the edit in the preview. **Play all** shows the expressions. **Use this look** applies them to the bot. When creating or editing a profile, save the profile to finish.

For still faces, turn off **Animate bot avatars** in Settings, General, Appearance. Orion also follows your computer’s reduced motion preference.

## Local computers

New specialists start with a separate working folder and browser profile. Older bots keep their previous settings. Open **Manage → Computer** to change either setting. The bot and its scheduled tasks use the same computer.

- **Working folder** is where the bot starts work. **Open folder** shows its files. Browser downloads go in a Downloads subfolder. If you pick a different folder for your current session, that choice takes precedence for messages. Clear it to use the bot's folder again. Scheduled tasks keep their usual working folder. If a separate folder goes missing, restore it or use **Computer** → **Create folder** to create an empty replacement. Orion leaves existing files and links alone.
- **Browser profile** keeps website sign-ins and browsing history together. Open **Browser** while messaging the bot to sign in yourself. Sharing Orion's profile gives this bot and its tasks access to the same signed-in sites as Orion and any other bots using that profile. Bookmarks are shared by everyone. Each task gets fresh tabs and closes them when it finishes.
- **Permissions** come from the user account running Orion. These settings organize files and website sessions. All bots still run on your device and can access files allowed by your account and Orion's tools. They share system resources, connections and installed skills.

Finish any work in progress before switching. Saving closes the bot's tabs and stops its active browser downloads. Switching back restores its previous folder and browser profile. Renaming or deleting the bot leaves its files in place. Clearing data in a shared profile signs out everyone using it.

To remove a specialist, choose **Manage → Profile → Delete bot**. Expand **Review tasks** to see the names and schedules that would be removed. If a task is added or replaced during review, Orion stops the deletion and refreshes the list. If the bot has used a separate browser, you can clear its site data, cache and browsing history here, even after switching to shared sign-ins. Shared browser data stays in place.

## Scheduled tasks

Choose **Tasks** beside a bot's name, then **New task**. Give it a name, instructions, timing and approval mode. A researcher can check for new publications every Monday, compare prices each morning and prepare a briefing once before a meeting. Each task has its own history, timing and approval mode. They use the bot's working folder, preferences and notebook. Only the selected task runs.

**Manage bots** lists your profiles. Its **Tasks** tab shows every scheduled task and its owner. Create one here to choose a bot from the list. Earlier standalone tasks belong to Orion. **Upcoming** lists the next runs by day. Select one to see its details.

A bot's original schedule still runs its full instructions. **Remove schedule** stops that schedule and leaves the bot and other tasks in place. To schedule those instructions again, choose **Schedule the bot’s own instructions**. Pausing one task leaves its siblings alone. Deleting a bot removes its tasks, notebook and run records. Saved conversations move to History.

Ask Orion to schedule something ("every weekday at 8, summarize my unread email") and it uses `schedule_task` (in the on-demand "bots" tool group) after confirming. Schedules use local time: cron (`0 8 * * 1-5`), intervals (`every 2h`) or once (`at 2026-09-26 09:00`). A repeating schedule, interval or cron, leaves at least 5 minutes between runs. Jobs are stored in `~/.orion/schedule.json` with the workspace they were created in. Every save also keeps `schedule.json.bak`: when the file cannot be read (a crash, a full disk, a hand edit), Orion sets it aside as `schedule.json.unreadable-<time>`, runs your tasks and bots from that last good copy, and says so in a quiet notice on Manage bots.

Edit a task in place to keep its history. For a standalone Orion task, **Make this task a bot** turns it into a specialist with the same id, timing and past runs. That conversion is permanent. On desktop, `/schedule` opens **Tasks** for the selected bot. Use `/schedule list` for that bot’s task ids or `/schedule pause|resume|run|remove <id>` to manage a particular task. In the terminal you can manage tasks across all bots. Removing the schedule on a bot’s own instructions leaves the profile, notebook and other tasks in place. **Run now** on a paused task runs it once and leaves it paused. Removing a running task stops the process and leaves no run record or notification for that run.

### When tasks run

Jobs run while Orion is open (terminal or desktop).

On Windows and macOS, Orion stays in the notification area (the menu bar on macOS) when you close the window with scheduled or active work. Otherwise it quits. The scheduler keeps running in the desktop app, so tasks can use Orion's browser and send notifications. The icon's menu lets you open Orion, pause scheduling or quit. **Pause scheduling** controls the same switch as **Run scheduled tasks** in Settings, Bots and tasks. **Quit** asks before stopping active messages. It also stops any scheduled run in progress and marks it interrupted. Open Orion from the icon, a shortcut or a notification to pick up where you left off.

To have Orion there after signing in too, turn on "Start Orion in the tray at sign-in" (Settings, General; off by default): a per-user sign-in entry that starts the desktop with no window (`src/main.js desktop --hidden`), a value under `HKCU\...\CurrentVersion\Run` on Windows and `~/Library/LaunchAgents/computer.ascii.edith.scheduler.plist` on macOS (from the next sign-in). It runs the install folder's launcher with the same desktop runtime as the shortcuts, so it keeps working after updates; an entry an earlier release wrote for the background scheduler is rewritten the next time Orion starts. Started that way, Orion stays in the tray even with nothing scheduled.

Updates never restart an Orion whose window is open: Settings, Updates waits for your click. While the window is hidden and no chat is working, no run is in flight, and that has lasted two minutes, a downloaded update restarts Orion into the new release by itself, still in the tray.

On Linux, turn on "Run scheduled tasks when Orion is closed" (Settings, General, off by default) instead. It adds a per-user sign-in entry, `~/.config/autostart/edith-scheduler.desktop`, that starts the headless scheduler (`node src/main.js scheduler --sign-in`) hidden; closing the window starts it too. Turning it off removes the entry; a background scheduler still running stops between runs. `SCHEDULER_ENABLED=0` pauses every job in every Orion process.

`npm start scheduler` runs the same scheduler by hand (for a systemd user service, say); only one background scheduler runs at a time. A lock file prevents a second active runner. After a crash, a stale lock from a scheduler that exited uncleanly is reclaimed automatically unless a task process it started is still running; stop that process first, and check its uncertain effects. A claimed slot is not replayed on restart, and external writes have no exactly-once guarantee. A missed job may run at startup. An interrupted task is marked interrupted and never re-run automatically.

An unattended run may take as long as a request's time budget (`REQUEST_DEADLINE_MS`, 30 minutes unless changed), plus 5 minutes in which a step still running is stopped, plus 2 minutes to save its conversation and write its report: 37 minutes by default, and never less than 35. A run that reaches that limit stops itself a minute before, saves what it did, and reports "Timed out". A background scheduler started with `--detach` (the Windows sign-in entry did so before 27.1) is started again if it is killed or fails (at most 5 times an hour; each restart is in the event log as `scheduler_daemon_restart`), and an error inside it is logged without stopping it. After the computer wakes from sleep, a run that needs the model waits until the provider can be reached (a TCP connection to its address, nothing sent), for up to 15 minutes, before it starts; the slot is kept while it waits, so it runs once. While it waits, its row on Manage bots and in the sidebar (and `/schedule list`) says "Waiting for the network". Run now never waits: you are watching, so the run starts at once and, if the provider cannot be reached, fails with the usual network error.

### What a run can do

Each run is a separate process in the job's workspace, with no one watching: approvals are denied (see [Approval mode](#approval-mode)), questions cannot be asked, and the clipboard tools are unavailable. Orion does not control desktop apps: a task or bot from 6.4 or earlier that was allowed computer use is told so at the start of each run, and its report says plainly which steps needed a desktop app. Runs started by the desktop app, with its window open or from the tray, can use Orion's browser, in tabs of their own; others (the terminal, the Linux background scheduler) cannot. When the job's workspace folder is gone (renamed, deleted, or on a drive that is not connected), the run does not start: it is recorded as Failed and you are notified.

### Approval mode

An unattended run uses the bot or task's approval mode. The **Default approval mode** setting (`CONFIRM_TOOLS`) controls interactive work.

- **Works on its own**: a run carries out its steps without asking. What always asks is still refused, because nobody is there to approve it: commands Orion flags as risky, Administrator actions, Microsoft 365 writes that reach other people or cannot be undone, and tools that ask before every call. Deny rules and allow rules in `~/.orion/approvals.json` apply as always.
- **Asks first**: every step that would ask is refused and reported.

Plans first requires someone to review a plan. A new scheduled task defaults to **Asks first**. Running a new bot's own instructions defaults to **Works on its own**. You can change either mode later. When you ask Orion to create a bot or task, it inherits the current session's mode, with Plans first mapped to Asks first. The approval shows the mode and the model cannot change it. Converting a task to a bot keeps its mode. Jobs saved before 27.1 without a mode continue to work on their own regardless of `CONFIRM_TOOLS`.

The run is saved as a session titled "[Scheduled] <name>" (the newest 5 per job are kept), logged in `~/.orion/schedule-runs/<id>`, and announced with a desktop notification: the outcome and the opening of the report (at most 200 characters). While the desktop app runs the scheduler, also from the tray, it raises them itself, and clicking one opens that bot's messages or that task's run. A run that ends without reporting (timed out, crashed, failed to start, or interrupted when its scheduler stopped) is logged and announced by the scheduler instead, with its outcome and what to check.

## Bots

You can also say “Make a bot that checks the supplier portal every weekday at 9 and lists new orders.” Orion uses `bot_create` after you agree on instructions and timing. To start an on-demand bot, use **Run now**, ask Orion (`bot_run`) or enter `/schedule run <id>`.

### Mission and notebook

Each bot has a mission (set by you) and a notebook (written by the bot): where things are, steps that worked, pitfalls, your corrections, and where the last run left off. Every run starts from the mission, the notebook and the last three run results, and ends by rewriting the notebook with `bot_notebook` (at most 8000 characters; text that looks like a password, token or key is refused). You can edit the notebook directly. If it changes while a run is working (a correction you gave in a message to the bot, an edit on Manage bots), the run's save is refused and it merges its notes into the current notebook instead of replacing it.

The previous notebook version is kept, and Undo last change on Manage bots swaps back to it. The last 30 versions are kept in `~/.orion/bots/<id>.history` with who wrote each (a run, the chat, the chat review, you, undo or restore): History on Manage bots shows each version's line diff and restores any of them, and each of the bot's recent runs says whether it changed the notebook, with its diff. Deleting a bot deletes its history.

### Messaging a specialist

Ask the bot what it found, tell it what to do differently or have it work while you watch. Each message gives the bot its mission, notebook, schedule and recent reports, including the newest in full. “Skip newsletters from now on” can update the notebook. “Run every weekday at 9 instead” can change the schedule. Unattended runs start from the mission and notebook, so corrections need to reach the notebook.

**Teach bot** prepares a request to run the mission with you watching. The bot can ask questions and take corrections before it works alone. You can also tell Orion “Tell the inbox bot to skip newsletters.” Notebook changes follow the current session's approval mode. Only a specialist's own unattended runs save its notebook without asking.

**End session** closes a specialist without deleting its saved messages. Opening the bot again picks up where you left off, even after a restart. Its latest conversation is exempt from the History budget. While the specialist exists, its messages and run details stay with it. **Runs** shows what each run did. After deleting a specialist you can find its saved messages and runs in History. Deleting a specialist stops a run in progress without a run record or notification.

### Run reports

After each unattended run you get a notification and a report in the bot's messages. A report arrives after any reply in progress, or the next time you open the bot. Its row flags unread results. You can reply directly to a report, even after restarting Orion.

The bot retains the newest 20 reports without replies and keeps reports you answered. Older reports stay under Recent runs. Orion records a report as delivered in `~/.orion/bots/<id>.reported` only once its message is saved. If saving fails, Orion tries again later. When many reports are waiting you get the newest five plus a count of earlier ones. The first delivery includes just the most recent report.

The scheduler reports timeouts, a process that could not start or crashed, and interrupted runs the same way.

### Learning from messages

Each exchange with a specialist is queued in `~/.orion/bots/<id>.chat.json` (the last 12, each side cut to 1500 characters, with anything that looks like a credential redacted). Once the bot has been quiet for 90 seconds, one background model request reads the queue against the notebook and answers either NO CHANGE or with the complete updated notebook. An update is checked like any notebook write, keeps the previous version, and shows in its messages as "<bot> updated its notebook: ..." with View and Undo. Undo puts back the notebook that update replaced (an empty one, for a bot's first lesson); once the notebook has changed again it is refused, and Undo last change on Manage bots is the way.

The review is told to keep only what should change future runs (corrections, preferences, what to skip, where things are) and to ignore small talk and one-off requests. It never runs alongside a turn of that chat, never replaces a notebook that changed while it worked, skips a turn in which the bot already saved its notebook, and does not run with `LEARNING=off`. Whatever is still queued when an unattended run starts is included in that run's first message, so the run follows it and records it when it rewrites the notebook; the queue is cleared once the run has done so.

### How bots run

Bots run through the scheduler, exactly like scheduled tasks (same process isolation, approvals denied, no clipboard, notifications). Runs are saved as "[Bot] <name>" sessions (the newest five per bot) and logged in `~/.orion/schedule-runs/<id>`. An unattended run cannot create, change, run or delete bots, and may write only its own notebook. Subagents cannot manage bots. Bots are stored in `~/.orion/schedule.json` as jobs of kind "bot". Each bot's additional tasks are stored under its profile. An older release can still use the original job. It skips those extra tasks until you return to a version that supports them.
