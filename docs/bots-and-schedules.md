# Bots and scheduled tasks

## Scheduled tasks

Ask Wingman to schedule something ("every weekday at 8, summarize my unread email") and it uses `schedule_task` (in the on-demand "bots" tool group) after confirming. Schedules use local time: cron (`0 8 * * 1-5`), intervals (`every 2h`) or once (`at 2026-09-26 09:00`). A repeating schedule, interval or cron, leaves at least 5 minutes between runs. Jobs are stored in `~/.edith/schedule.json` with the workspace they were created in. Every save also keeps `schedule.json.bak`: when the file cannot be read (a crash, a full disk, a hand edit), Wingman sets it aside as `schedule.json.unreadable-<time>`, runs your tasks and bots from that last good copy, and says so in a quiet notice on the Schedule and Bots pages.

A task can be changed in place (Edit on the Schedule page, or `update_scheduled_task`) without losing its runs; its row lists its recent runs and marks new ones, and "Make this a bot" turns a task into a bot with the same id and runs. `/schedule` lists, pauses, resumes, runs or removes jobs. Run now on a paused task (on the Schedule page, or `/schedule run`) runs it that once and leaves it paused; only Resume puts it back on its schedule. Removing a task while it runs stops that run: its process is ended, and it leaves no run record or notification.

### When tasks run

Jobs run while Wingman is open (terminal or desktop).

On Windows and macOS, closing the window keeps Wingman running in the notification area (the menu bar on macOS) while a task or bot is scheduled or a chat is working; with none, it quits. The first time, it says so. There the scheduler goes on in the desktop app, so a run uses Wingman's browser and shows its notification as it does with the window open. The icon's menu has Open, Pause scheduling (the same switch as Scheduled tasks in Settings, General) and Quit, which asks only while chats are working and stops every chat and a run in progress (that run is recorded as interrupted). Opening Wingman again, from the icon, a shortcut or a notification, shows the window as it was. To have Wingman there after signing in too, turn on "Start Wingman in the tray at sign-in" (Settings, General; off by default): a per-user sign-in entry that starts the desktop with no window (`src/main.js desktop --hidden`), a value under `HKCU\...\CurrentVersion\Run` on Windows and `~/Library/LaunchAgents/computer.ascii.edith.scheduler.plist` on macOS (from the next sign-in). It runs the install folder's launcher with the same desktop runtime as the shortcuts, so it keeps working after updates; an entry an earlier release wrote for the background scheduler is rewritten the next time Wingman starts. Started that way, Wingman stays in the tray even with nothing scheduled.

Updates never restart a Wingman whose window is open: Settings, Updates waits for your click. While the window is hidden and no chat is working, no run is in flight, and that has lasted two minutes, a downloaded update restarts Wingman into the new release by itself, still in the tray.

On Linux, turn on "Run scheduled tasks and bots when Wingman is closed" (Settings; off by default) instead. It adds a per-user sign-in entry, `~/.config/autostart/edith-scheduler.desktop`, that starts the headless scheduler (`node src/main.js scheduler --sign-in`) hidden; closing the window starts it too. Turning it off removes the entry; a background scheduler still running stops between runs. `SCHEDULER_ENABLED=0` pauses every job in every Wingman process.

`npm start scheduler` runs the same scheduler by hand (for a systemd user service, say); only one background scheduler runs at a time. A lock file prevents a second active runner. After a crash, a stale lock from a scheduler that exited uncleanly is reclaimed automatically unless a task process it started is still running; stop that process first, and check its uncertain effects. A claimed slot is not replayed on restart, and external writes have no exactly-once guarantee. A missed job may run at startup. An interrupted task is marked interrupted and never re-run automatically.

An unattended run may take as long as a request's time budget (`REQUEST_DEADLINE_MS`, 30 minutes unless changed), plus 5 minutes in which a step still running is stopped, plus 2 minutes to save its conversation and write its report: 37 minutes by default, and never less than 35. A run that reaches that limit stops itself a minute before, saves what it did, and reports "Timed out". A background scheduler started with `--detach` (the Windows sign-in entry did so before 27.1) is started again if it is killed or fails (at most 5 times an hour; each restart is in the event log as `scheduler_daemon_restart`), and an error inside it is logged without stopping it. After the computer wakes from sleep, a run that needs the model waits until the provider can be reached (a TCP connection to its address, nothing sent), for up to 15 minutes, before it starts; the slot is kept while it waits, so it runs once. While it waits, its row on the Schedule or Bots page (and `/schedule`) says "Waiting for the network". Run now never waits: you are watching, so the run starts at once and, if the provider cannot be reached, fails with the usual network error.

### What a run can do

Each run is a separate process in the job's workspace, with no one watching: approvals are denied, questions cannot be asked, and the clipboard tools are unavailable. Wingman does not control desktop apps: a task or bot from 6.4 or earlier that was allowed computer use is told so at the start of each run, and its report says plainly which steps needed a desktop app. Runs started by the desktop app, with its window open or from the tray, can use Wingman's browser, in tabs of their own; others (the terminal, the Linux background scheduler) cannot.

The run is saved as a session titled "[Scheduled] <name>" (the newest 5 per job are kept), logged in `~/.edith/schedule-runs/<id>`, and announced with a desktop notification: the outcome and the opening of the report (at most 200 characters). While the desktop app runs the scheduler, also from the tray, it raises them itself, and clicking one opens that bot's chat or that task's run. A run that ends without reporting (timed out, crashed, failed to start, or interrupted when its scheduler stopped) is logged and announced by the scheduler instead, with its outcome and what to check.

## Bots

A bot is a task Wingman keeps doing and gets better at: "make a bot that checks the supplier portal every weekday at 9 and lists new orders." Create one on the Bots page or in a chat (`bot_create`, after agreeing its mission and schedule). Its schedule is optional; an on-demand bot waits until it is run from the Bots page, a chat (`bot_run`) or `/schedule run <id>`.

### Mission and notebook

Each bot has a mission (set by you) and a notebook (written by the bot): where things are, steps that worked, pitfalls, your corrections, and where the last run left off. Every run starts from the mission, the notebook and the last three run results, and ends by rewriting the notebook with `bot_notebook` (at most 8000 characters; text that looks like a password, token or key is refused). You can edit the notebook directly.

The previous notebook version is kept, and Undo last change on the Bots page swaps back to it. The last 30 versions are kept in `~/.edith/bots/<id>.history` with who wrote each (a run, the chat, the chat review, you, undo or restore): History on the Bots page shows each version's line diff and restores any of them, and each of the bot's recent runs says whether it changed the notebook, with its diff. Deleting a bot deletes its history.

### The bot's chat

Every bot has its own chat. Click a bot in the sidebar (or Chat on the Bots page) to talk to it: ask what it found on its last run, tell it what to do differently, or have it do the task right there while you watch. In that chat Wingman answers as the bot. Each turn it is given the bot's mission, notebook, schedule and recent run reports (the newest in full), and the bots tools are loaded, so "skip newsletters from now on" is written to the notebook and "run every weekday at 9 instead" changes the schedule. Unattended runs start from the mission and notebook, not the conversation, which is why the bot saves what you teach it there.

Teach in chat opens the bot's chat with a request to run the mission with you watching, so the bot can ask questions and take corrections before it works alone. Telling Wingman in any other chat how a bot should work ("tell the inbox bot to skip newsletters") also updates its notebook.

A bot has one chat and keeps its conversation: closing the chat (the × beside Notebook and settings) and opening the bot again continues where you left off, also after a restart. The newest conversation of each bot is exempt from History's budget. History lists neither a bot's conversation nor the saved sessions of its runs while the bot exists: they are with the bot, and Recent runs on the Bots page opens everything a run did as a chat of its own. Deleting a bot closes its chat; its conversation and the saved sessions of its runs then appear in History as ordinary ones. A run in progress is stopped with it and leaves no run record or notification.

### Run reports

What a bot does unattended comes back to its chat. Every run still announces itself with a notification, and its report is placed in the bot's chat as a Run report: at once when the chat is open (after the reply, when the bot is busy there), otherwise when the chat next opens. Until then the bot's sidebar row says "New report"; in an open chat you are not looking at, it says "New in chat".

A report is part of the conversation: it is still there after a restart, and when you reply to one the bot has it as its own earlier message. A chat you only read keeps the newest 20 reports nobody replied to (older ones stay under Recent runs), so it does not grow until it can no longer be saved; a report you replied to is kept. A report is placed only once the conversation holding it has been saved; when that fails it stays owed and is placed later. A chat that missed many runs gets the newest five and says how many it left out (a chat that was never given a report gets the newest one). `~/.edith/bots/<id>.reported` records the newest run the chat was given.

A run that could not report (it was stopped at its time limit, its process crashed or could not start, or the scheduler stopped while it ran) is recorded by the scheduler instead, with a line saying what happened: it reaches the chat and sends its notification like any other run.

### Learning from the chat

Bots also learn from their chat without being told to. Each exchange in a bot's chat is queued in `~/.edith/bots/<id>.chat.json` (the last 12, each side cut to 1500 characters, with anything that looks like a credential redacted). Once the chat has been quiet for 90 seconds, one background model request reads the queue against the notebook and answers either NO CHANGE or with the complete updated notebook. An update is checked like any notebook write, keeps the previous version, and shows in the chat as "<bot> updated its notebook: ..." with View and Undo. Undo puts back the notebook that update replaced (an empty one, for a bot's first lesson); once the notebook has changed again it is refused, and Undo last change on the Bots page is the way.

The review is told to keep only what should change future runs (corrections, preferences, what to skip, where things are) and to ignore small talk and one-off requests. It never runs alongside a turn of that chat, never replaces a notebook that changed while it worked, skips a turn in which the bot already saved its notebook, and does not run with `LEARNING=off`. Whatever is still queued when an unattended run starts is included in that run's first message, so the run follows it and records it when it rewrites the notebook; the queue is cleared once the run has done so.

### How bots run

Bots run through the scheduler, exactly like scheduled tasks (same process isolation, approvals denied, no clipboard, notifications). Runs are saved as "[Bot] <name>" sessions (the newest five per bot) and logged in `~/.edith/schedule-runs/<id>`. An unattended run cannot create, change, run or delete bots, and may write only its own notebook. Subagents cannot manage bots. Bots are stored in `~/.edith/schedule.json` as jobs of kind "bot" and do not appear on the Schedule page.
