# Terminal

<!-- help: administrators -->

The terminal interface is a maintenance tool, for fixing the desktop app or working on a computer without a desktop. Start it with `npm start` in a checkout, or `wingman` where an installer added that command. It shares the agent, tools, configuration and saved conversations with the [desktop app](desktop.md).

## The screen

The welcome card shows your model, workspace and workflow shortcuts. The conversation goes into your terminal's own scrollback, so you scroll and copy it like any other output. Below it, a live area is redrawn in place: the reply being written, the running steps, the plan, any question or approval, the message box and a status bar with the current operation, the time so far, the number of finished actions, the model and the tool mode. Use `/save` to keep a conversation.

Replies render basic Markdown: headings, emphasis, links, lists and code. Tables become labeled lists. Code stays literal. While Wingman works, the last few steps show with a spinner, and a step with live output (a shell command, say) shows its last lines. When the request ends the steps fold into one summary line. Routine tool logs and reasoning are hidden by default; errors, driver warnings and approvals stay visible.

Each request ends with a short summary of time, actions and tokens. "Finished" means the request ended, not that the task was checked. A change nothing can check (a shell command, a saved memory, a notification) does not make a task "Partial"; only a change that failed, did not run, has an unknown effect, or could be checked and was not (an edit never read back, a click never verified) does, and the note then names it by tool and target.

`/activity` (Ctrl+O) shows the last 12 diagnostic entries and keeps detailed logging on until you turn it off. `/thinking` (Ctrl+T) shows reasoning when the model gives any. `NO_COLOR` turns colors off.

The full-screen interface needs a terminal of at least 40 columns and 12 rows. Piped or redirected input, `TERM=dumb` and `WINGMAN_CLASSIC_CLI=1` use the plain line-by-line interface instead, with the same commands. There, approvals are answered with a typed line (y, a or anything else to deny) and piped input is read in order, one submission per line.

## Commands and follow-ups

Type `/` to open the command picker with descriptions and argument hints. Keep typing to filter; Up and Down browse; Tab inserts the command; Enter runs a command that takes nothing, or inserts one that takes an argument; Esc closes the picker. Every command is in [Commands](commands.md).

Esc, `/stop` and Ctrl+C stop the running request at once; a second Ctrl+C while it is still stopping quits. `/status`, `/activity`, `/thinking`, `/task`, `/update <message>` and `/btw <question>` also work while busy. An update is a follow-up for the running task: it is queued and applied before the next action or final reply, but cannot undo what already ran. `/btw` asks a side question that is answered without interrupting the task. Other messages sent while busy are queued (shown above the message box) for when the task ends.

When a task did not finish (stopped, round limit or time budget, an error, a usage-limit pause, or open actions), your next message continues it: same task, plan and loaded workflow. `/task new` starts a new task instead; after a finished task a message starts a new one.

When Wingman needs one fact from you mid-task it shows the question above the message box. Type a choice's number, choose with Up and Down, or type your own answer; Enter with nothing typed (or Esc) skips it, and Wingman goes on with a stated assumption. Your answer goes back into the same task. Scheduled and bot runs, and subagents, are never asked.

## Prompts and approvals

An approval shows what will run and three buttons. y approves, n or Esc declines, a approves always (when offered); Left, Right and Enter work too, and No is chosen at first. A y, a or Enter on Yes within 0.6 seconds of the approval appearing is not counted. What you were typing stays in the message box, untouched, while you answer. Several requests wait their turn.

Password and API key questions are asked in the message box and answered only by what you type after they appear; a draft you had is put back afterwards. Secret input shows as dots and is never kept in the input history. The model and settings pickers filter as you type.

## Keys

| Keys | Action |
| --- | --- |
| Enter | Send (an empty message is ignored) |
| Alt+Enter, or \ then Enter | New line |
| Esc | Stop a request, close the command picker, decline or skip a question |
| Ctrl+C | Clear what you typed; stop a request; quit when idle |
| Ctrl+D | Quit from an empty message box |
| Up / Down | Recall earlier messages (move between lines in a long one) |
| Ctrl+Left / Ctrl+Right | Move by word |
| Home / End, Ctrl+A / Ctrl+E | Start or end of the line |
| Ctrl+W, Ctrl+U, Ctrl+K | Delete the word before, the line before, the line after |
| Ctrl+O | Activity log on or off |
| Ctrl+T | Show or hide reasoning |

A paste arrives whole, newlines included, and is never sent until you press Enter.
