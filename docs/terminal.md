# Terminal

The terminal interface is a maintenance tool, for fixing the desktop app or working on a computer without a desktop. Start it with `npm start` in a checkout, or `edith` where an installer added that command. It shares the agent, tools, configuration and saved conversations with the [desktop app](desktop.md).

## The screen

The welcome screen shows your model, workspace and workflow shortcuts. In an interactive terminal the input stays at the bottom while responses fill the area above it, and the command picker opens above the input. PageUp and PageDown browse recent output; Up and Down still recall input history. Long input scrolls sideways as you edit. The layout follows resizing and restores your shell screen on exit. Use `/save` to keep a conversation. Redirected output and terminals without usable dimensions stay line by line.

Replies render basic Markdown: headings, emphasis, links, lists and code. Tables become labeled lists. Code stays literal. While working, one live status line shows the current operation, the time so far and the number of finished actions. Routine tool logs and reasoning are hidden by default; errors, driver warnings and approvals stay visible.

Each request ends with a short summary of time, actions and tokens. "Finished" means the request ended, not that the task was checked. A change nothing can check (a shell command, a saved memory, a notification) does not make a task "Partial"; only a change that failed, did not run, has an unknown effect, or could be checked and was not (an edit never read back, a click never verified) does, and the note then names it by tool and target.

`/activity` shows the last 12 diagnostic entries and keeps detailed logging on until you turn it off. `/thinking` shows reasoning when the model gives any. A TTY is needed for the live status. `NO_COLOR` turns colors off; `TERM=dumb` turns interactive rendering off.

## Commands and follow-ups

Type `/` to open the command picker with descriptions and argument hints. Keep typing to filter, Up and Down browse, Tab or Enter inserts; press Enter again to run the command; Esc closes the picker. Every command is in [Commands](commands.md).

`/stop` and Ctrl+C stop the running request at once. `/status`, `/activity`, `/thinking`, `/task`, `/update <message>` and `/btw <question>` also work while busy. An update is a follow-up for the running task: it is queued and applied before the next action or final reply, but cannot undo what already ran. `/btw` asks a side question that is answered without interrupting the task. Other text typed while busy waits for the next message.

When a task did not finish (stopped, round limit or time budget, an error, a usage-limit pause, or open actions), your next message continues it: same task, plan and loaded workflow. `/task new` starts a new task instead; after a finished task a message starts a new one.

When Wingman needs one fact from you mid-task it prints a question line. Your answer goes back into the same task; skipping it lets Wingman go on with a stated assumption. Scheduled and bot runs, and subagents, are never asked.

## Prompts and approvals

An approval, password or API key prompt is answered only by what you type after it appears. Lines typed earlier stay queued for a new task, and a line you are still typing is queued when you press Enter, then the prompt asks. On an approval, y (or a, for "always") typed within 0.6 seconds of it appearing is not counted and the prompt asks again; anything else denies at once. Piped input is read in order, one submission per line; a bracketed multi-line paste is one submission. Secret input is never kept in the input history.

## Keys

| Keys | Action |
| --- | --- |
| Enter | Send (an empty line is ignored) |
| Ctrl+C | Stop a request, or quit when idle |
| Ctrl+D | Quit from an empty prompt |
| Up / Down | Recall earlier input |
| PageUp / PageDown | Browse recent output |
