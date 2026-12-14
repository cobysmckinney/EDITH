# Commands

<!-- Generated from src/agent/command-catalog.js by npm run docs:build; edit the catalog, not this file. -->

Type a command in a chat's message box (desktop) or at the prompt (terminal). In the desktop app, type `/` to see them, everyday ones first, with what each takes. `/help` shows this list in the app.

## `/help`

Show this help. In the desktop app, opens Help on the commands.

## `/new`

Clear local conversation context and return to the Wingman splash screen. Saved configuration, AGENTS.md, selected model, and workspace files remain.

## `/task [new]`

Show the active task, its objective and its open actions (numbered for /scope-drop). After an unfinished task (stopped, a limit, an error, open actions) your next message continues it; /task new starts a new task instead.

## `/continue [message]`

Continue the active task, finished or not, with its plan and obligations.

## `/update <message>`

Queue a follow-up for the running task. Wingman reads it before its next action or final answer; prior effects cannot be undone. In the desktop app, just type while a task runs.

*Terminal only: the desktop app has a control for this instead.*

## `/btw <question>`

Ask a quick side question. Wingman answers from the conversation so far, without tools, while the running task keeps going. The answer is shown beside the conversation and is not added to it.

## `/scope-drop <number|all>`

Remove an open action (its number in /task, or all) from completion scope, retaining its historical outcome and unknown-effect retry protection.

## `/save`

Save the idle conversation privately in ~/.wingman/sessions and pin it: History never removes a pinned conversation to stay within its budget.

## `/sessions [delete <id> [<id> ...]]`

List saved conversations (pinned ones say so) and recovery checkpoints, or delete a saved record.

## `/resume <id> [--here]`

Restore idle history without running saved operations. --here explicitly accepts a different workspace; current endpoint/model stay unchanged. Inspect uncertain tool outcomes before continuing. Tool mode is restored for this conversation. Automatic atomic recovery is on by default at tool/turn boundaries. Every conversation is kept until you delete it, within History's budget (the oldest conversations not pinned go first; /save pins one). Set RECOVERY_ENABLED=0 in ~/.wingman/config to disable future checkpoints.

## `/settings`

Open Settings. Change API URL, API key, model, tool mode, and AGENTS.md.

## `/config [all|<KEY> [value|default]]`

Every setting in ~/.wingman/config is known to Wingman. /config lists the ones that differ from their defaults and where each comes from (the file or the environment), plus any problem with the file, such as a misspelt key. /config all lists every setting. /config `<KEY>` explains one: what it does, its value, default and range. /config `<KEY>` `<value>` checks the value and saves it; /config `<KEY>` default removes it. Secrets are never shown and are set in Settings; the model, endpoint and key are set with /model and Settings, AI model.

## `/model [model-id]`

Show or change the active model.

## `/models [filter]`

Fetch models from the configured endpoint and pick one by number.

## `/skills [list|show <name>|run <name> <task>|undo <name>|curate|path]`

Browse built-in and personal workflows, read one, or start a task with it. Includes ticket triage, research, inbox triage, data entry, weekly review and troubleshooting. Personal workflows live in ~/.wingman/skills. Wingman also learns skills from finished multi-step tasks (LEARNING=auto|suggest|off in ~/.wingman/config). /skills undo `<name>` restores a skill's previous version; /skills curate merges near-duplicate learned skills and archives unused ones.

## `/author-skill <name> [description]`

Teach Wingman a new reusable skill by describing the task in conversation instead of recording one. Wingman interviews you with follow-up questions (and may look at a website itself in its browser) until it understands the task, then writes `~/.wingman/skills/<name>.md`. The name is lowercase letters, digits and dashes (for example weekly-report). The skill passes the same safety checks as a learned one and keeps a history: /skills undo `<name>` removes it again. Keep answering normally; there is no separate stop step.

## `/learn <what to learn from>`

Have Wingman learn from something and save it as skills: a folder of SOPs or manuals, a single document (text, PDF, Word, Excel, PowerPoint), a web page, a workflow you describe, or what was just done in this conversation. Attached files count too. Examples:

```
/learn the SOPs in C:\Company\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

Wingman reads the source one document at a time and saves one skill per procedure in ~/.wingman/skills, each naming the document it came from. It keeps the source's order, roles, thresholds and required approvals, and adds nothing the source does not say. Learning again from a changed source updates the same skills; earlier versions stay in their history (/skills undo `<name>)`. Each save follows the chat's approval mode: in ask mode you see every skill first. Skills with passwords or keys, or that tell Wingman to skip approvals, are refused. Afterwards Wingman follows a learned skill when a task matches it, or start one with /skills run `<name>` `<task>`.

## `/mode [ask|auto|plan]`

ask (Asks first): every change waits for your approval. auto (Works on its own): changes run without asking. plan (Plans first): read-only. Wingman investigates and presents a plan; approve it and this chat switches to auto and carries the plan out. In every mode, risky commands and Administrator actions still ask. Works while a task runs. Without a choice the chat follows CONFIRM_TOOLS (ask when set, else auto). Saved with the conversation.

## `/subagents [list|show <name>|path]`

Wingman hands self-contained work to subagents with delegate_task. Each works in its own context with its own tools and budget and returns a checked report. Built in: researcher and verifier (read-only) and worker (can make changes; every change goes through your usual approvals). Several run at once. Add your own as `~/.wingman/subagents/<name>.md`: front matter (description, tools: read-only | all | names, access: read-only | act, model, max_rounds, max_tool_calls) followed by the subagent's instructions. In the desktop app, Settings, Subagents switches delegation or single subagents off and changes their model and budget (~/.wingman/subagents/settings.json).

## `/agents [status|edit|on|off|path]`

Inspect or manage the current workspace AGENTS.md. /notes remains as a compatibility alias and points here.

*Also typed as `/notes`.*

## `/tools [status|bridge|native|test|new <name>]`

Inspect/change the host protocol or run a read-only connection test. Bridge mode asks the Wingman client for local operations using machine-readable text; it does not require the provider to attach filesystem functions to the model. Built-in tools include run_shell, which executes PowerShell on Windows or bash on Unix with your own privileges. Wingman does not control desktop apps: web work goes to its own browser in the desktop app. Custom user tools located in ~/.wingman/tools (*.js) are automatically loaded; /tools new `<name>` writes a commented template there (never over a file).

## `/activity`

Toggle diagnostic detail and show recent activity. Off by default.

## `/attach <path> | /attach clear`

Attach a file to your next message. Text files are included directly, images are shown to the model, and every file is copied into ~/.wingman/attachments. In the desktop app, use the paperclip, drag files in, or paste an image.

*Terminal only: the desktop app has a control for this instead.*

## `/schedule [list | pause <id> | resume <id> | run <id> | remove <id>]`

Manage scheduled tasks. Ask Wingman in plain words to schedule one. Tasks run while Wingman is open, or headless with npm start scheduler. Each run is saved as a session, logged in ~/.wingman/schedule-runs and announced by notification. A stale lock from a scheduler that exited uncleanly is reclaimed automatically, unless a task process it started is still running; stop that process first. An interrupted task is marked interrupted and never re-run automatically. /schedule lists, pauses, resumes, runs or removes jobs. In the desktop app, /schedule alone opens Upcoming on the Bots page; /schedule list prints the jobs.

## `/usage`

Token counts (and cost estimates when PRICE_* is set) for the last request, this conversation, today and recent days. Totals are kept in ~/.wingman/usage.json.

## `/context [window <tokens>|window clear]`

The model's context window and where it comes from, how much of the request budget the conversation uses (instructions and tools, conversation, tool results), and how often older turns were compacted. /context window `<tokens>` saves the window of this chat's model on its provider when Wingman cannot detect it (also in Settings, AI model); CONTEXT_TOKENS sets one for every model.

## `/debug [save]`

List debug packs saved in ~/.wingman/debug, or take a snapshot now. Wingman saves one automatically whenever a request, tool or the app itself fails.

## `/thinking`

Show or hide model reasoning (THINKING blocks). Hidden by default.

## `/status`

Show the current action, elapsed time, model, and tool mode.

## `/stop`

Cancel the active request.

## `/docs [topic]`

List the manual's topics, or show one (/docs bots). In the desktop app this opens the Help page, where topics and headings can be searched.

## `/bye  /exit  /quit`

Exit Wingman. Ctrl+C stops a request, or quits when idle. Ctrl+D on an empty prompt quits too.

*Also typed as `/bye` or `/quit`. Terminal only: the desktop app has a control for this instead.*

# Command line

The `wingman` command (and `edith`, its name before) runs Wingman from a terminal; in a checkout, `node src/main.js` does the same. `wingman --help` prints:

```
Usage: wingman [mode]    (or: node src/main.js [mode])

  (no mode)              the terminal interface
  desktop                the desktop app
  desktop --detach       the desktop app, without keeping this console open
  scheduler              run scheduled tasks until stopped
  run-job <id>           run one scheduled task now
  check                  unpack the desktop runtime and test that it starts
  debug                  save a debug pack: metadata only, for reporting a problem
  debug --read [file]    show what a debug pack holds (debug --help lists every option)
  export <folder>        copy your data (no API keys unless --with-keys) to move it to another computer
  import <folder>        bring an export into this computer's Wingman (--replace for existing data)
  data-folder            where your data is; --revert moves it back to its old name (support)
  uninstall [--data]     remove this installed copy; --data also deletes ~/.wingman
  update [--channel X]   bring this installed copy up to date now (stable or beta)
  update-task on|off     Windows installs updates by itself (a copy under Program Files; as an administrator)
  --version              the version, commit, channel and kind of copy
  --help                 this text

The edith command, Wingman's name before, still works the same way.
```

## `wingman data-folder [--revert | --move]`

Says where your data is. Wingman 27.1 moves it from ~/.edith to ~/.wingman at a start with no other Wingman running, and leaves ~/.edith as a link to it, so earlier releases still find everything; see [Where Wingman keeps things](files.md#the-folder-before-wingman-271).

--revert, for support, with Wingman closed: moves the data back to ~/.edith and leaves a link at ~/.wingman. Wingman then leaves it there until --move, which moves it to ~/.wingman now.
