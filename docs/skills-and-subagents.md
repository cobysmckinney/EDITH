# Skills and subagents

## Skills

A skill (workflow) is Markdown instructions Wingman follows for a kind of task. Six ship with Wingman: ticket-triage, browser-research, inbox-triage, data-entry, weekly-review and troubleshooting. Personal skills are files in `~/.wingman/skills`. Browse them on the Skills page or with `/skills`, and start one with `/skills run <name> <task>`:

```
/skills run ticket-triage Review the unassigned queue; propose changes only.
```

The Skills page names each skill for people: a title and a one-line summary, with the skill's id beside a title that does not already say it. A skill file can give its own in front matter at its very start:

```
---
title: Month-end close
summary: Reconciles the ledger and sends the close report.
---
```

Without them the title is the skill's first `# heading`, else its id, and the summary is its description, else its first paragraph. Both are worked out on this computer, never by the model, and only the Skills page shows them; Wingman keeps them when it updates a learned skill but never writes them itself. A skill saved by `/learn` also shows the source it was learned from.

Matching task words select the relevant built-in instructions; naming a workflow selects it too, and the model can load any workflow from the skill index with `use_skill`. Other workflows appear as short catalog entries to save context; personal skills too, until their names match the task or `/skills run` selects them. Selected skills get the prompt budget first. Each request carries at most 6,000 characters of selected workflow text: one workflow at a time, those loaded with `use_skill` first; one that does not fit is named instead, and a personal skill longer than that is read from its file when the task needs it. Built-in names are reserved: choose a different name for a personal variant. A file in `~/.wingman/skills` that cannot be loaded (longer than 32,000 characters, or with a malformed `edith-skill-metadata` block) is left out; Activity names it with the reason once, and `/skills` lists it under Skipped files. Skills are instructions for the model, not app integrations or enforced timers; give them your application, rubric and permitted changes.

## Learning skills from your work

Wingman learns from its own work. After a finished task with at least five tool calls, a correction from you, a skill whose steps failed and were then fixed, or "remember how to do this", one background model call (same provider and model, at most 2,000 output tokens) reviews a redacted record of the task and may create or update a skill in `~/.wingman/skills` or save a memory.

Learned skills carry their origin, version and usage counts in front matter; earlier versions stay in `~/.wingman/skills/.history`. Skills containing secrets, approval bypasses or Wingman settings are rejected; built-in skills are never changed. `/skills undo <name>` restores a skill's previous version. `/skills curate` merges near-duplicate learned skills and archives those unused for 60 days in `~/.wingman/skills/.archive` (nothing is deleted). A merge is written from the full text of the skills it replaces; when they are too long together to send in one pass, the merge is queued for review on the Skills page instead of applied.

`LEARNING` (auto, suggest or off; in the desktop app, Settings, General, which the Skills page links to) and the `LEARNING_*` keys in [Configuration](configuration.md#learning) set how much it learns. `session_search` lets Wingman recall earlier conversations by keyword (its index is in `~/.wingman/index`, brought up to date at each search; a deleted or pruned session leaves it at once).

## Learning from documents: /learn

`/learn <what to learn from>` has Wingman learn from something and save it as skills, so it can do that work the way the source says:

```
/learn the SOPs in C:\Company\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

The source is whatever you describe: a folder of SOPs or manuals, one document (text, PDF, Word, Excel, PowerPoint), a web page, a workflow you spell out, what was just done in the conversation, or attached files. There is no separate import step: `/learn` starts an ordinary task, and Wingman reads the source with its usual tools, one document at a time, and saves one skill per procedure (usually one per SOP) in `~/.wingman/skills` with `save_skill`.

Each skill has the built-in workflows' shape (When to use, Before starting, Procedure, Pitfalls, Verification), ends with the document it came from, and keeps the source's order, roles, thresholds and required approvals as steps where Wingman stops and asks; nothing the source does not say is added. Wingman then follows a learned skill whenever a task matches it.

Saves follow the chat's approval mode: in ask mode every skill is shown first; in auto mode they are saved and listed in the report. Skills are saved only while the `/learn` task runs (`/continue` keeps it; any other message ends it); outside it, `save_skill` always asks. Learning a changed source again updates the same skills, and earlier versions stay in their history (`/skills undo <name>`). The background learning loop never rewrites a `/learn` skill (it may suggest a change for your review) and `/skills curate` never merges or archives one. In the desktop app, Skills, Learn from documents starts the command.

## Teaching a skill: /author-skill

`/author-skill <name> [description]` teaches Wingman a new skill by describing the task in conversation. Wingman asks follow-up questions (and may explore a live application or website itself) until it understands the task, then saves `~/.wingman/skills/<name>.md` with `save_skill`, with your approval. The name is lowercase letters, digits and dashes. Like a learned skill, it is refused if it holds a password, key or token, tells Wingman to skip approvals, or changes Wingman's own settings, and it is saved with a history (`/skills undo <name>`). Existing skills are never overwritten.

## Subagents

`delegate_task` hands a self-contained task to a subagent. A subagent is a second run of Wingman's engine inside the conversation's request: it has its own context (only the brief Wingman writes for it), its own tools and budget, and it runs the same model loop, approvals, task evidence and protocol checks as Wingman itself. Only its report enters the conversation, so bulky reading and long tool sequences do not crowd it. Several `delegate_task` calls in one reply run at the same time (at most four).

The brief has fields, each in its own section of the subagent's first message: `task` (the goal), `context` (known facts, exact paths and addresses, what was tried or ruled out), `constraints` (scope, what not to touch, sources to prefer) and `report` (what the report must answer). Wingman is told to give reading of more than two pages, or of one long document, to the researcher. The project's AGENTS.md goes to a subagent that can make changes, and to a read-only one only when its brief names a file or folder in the workspace: a researcher reading the web does not need it.

Built-in subagents:

- **researcher**: read-only (web search and pages, local files and documents, saved memory). Every finding must cite a source it actually read; a finding without one is dropped and reported as a gap.
- **verifier**: read-only, including observing the desktop. Independently checks claims or expected results and reports what it observed.
- **worker**: can make changes with Wingman's tools (files, shell, browser and desktop). Every change is approved exactly as Wingman's own would be; the approval names the subagent that asked.

A subagent finishes with `submit_report`: status (complete, partial or blocked), a summary, findings with sources, and gaps. Wingman checks the report before the conversation sees it: cited sources must be ones this subagent read, conflicting findings are flagged, and the list of changes comes from Wingman's own task evidence, never from the model. A report that ends without `submit_report`, past its budget (its replies, its tool calls or the request's time budget), or after a failure is marked partial, stopped or failed; one with a change Wingman refused because a matching earlier change has an unknown effect is partial. A task with a report that is not complete ends Partial at best, the same in the terminal, the desktop chat and a scheduled run's report.

What Wingman enforces for every subagent:

- its toolset: never `delegate_task`, `update_plan`, `task_notes`, `use_skill`, `ask_user`, memory writes, schedules, saved hosts, scripts, skills, the elevated shell or the batch ledger; `run_shell` runs one-off processes and never touches the chat's persistent session; a call that would run as Administrator (a `change_*` step of a change that needs admin while Wingman is not elevated) is refused without asking, and the subagent reports it for the main conversation to do;
- read-only access: a change is refused before anyone is asked;
- its budget of replies and tool calls;
- the desktop: one subagent at a time per request may use the computer and clipboard tools;
- cancellation: `/stop` stops every subagent; `/update` stops them before their next step so Wingman can re-plan;
- evidence: its changes are task actions like Wingman's own, so an unknown outcome still blocks a matching retry; what it left unresolved is listed for it before its report, and for Wingman before its answer.

### Personal subagents

Personal subagents are Markdown files in `~/.wingman/subagents/<name>.md` (lowercase name, at most 24 files):

```
---
description: Drafts replies to customer emails
tools: read_file, web_fetch      (read-only | all | tool names)
access: read-only                (read-only | act; optional)
model: gpt-5-mini                (optional)
max_rounds: 12                   (optional, up to 60)
max_tool_calls: 40               (optional, up to 200)
---
Instructions for the subagent.
```

Without `access`, a tool list that contains a tool able to change something makes the subagent able to act. A model is used only when a saved, enabled provider serves it; otherwise the chat's model runs the subagent. Built-in names are reserved. `/subagents` lists them all. In the desktop app, Settings, Subagents switches delegation or single subagents off and changes their model and budget (`~/.wingman/subagents/settings.json`).

## Project guidance (AGENTS.md)

When it is on (`AGENTS_ENABLED`, `/agents on|off`), Wingman sends the AGENTS.md files from the workspace root down to the current folder before each request, with the closest one last. Use them for project architecture, formatting and task instructions. A request carries at most 20,000 characters of them: the closest file whole when it fits (otherwise its opening part), and the files above it whole while the total allows, beyond that by their headings only, with a note to read the rest from the file. Activity names a file that is not sent whole, once. This is project guidance, not a replacement system prompt: the provider's own identity, policy and formatting instructions remain in force.

A desktop chat that works in a chosen folder reads the guidance of that folder and the folders above it, and `/agents` shows and edits that folder's file. `/agents` edits only the current workspace's file; guidance from folders above is not copied into it. The model cannot write any AGENTS.md it is given: `edit_file`, `move_path` and `delete_path` refuse them. Change them with `/agents` or an editor.

The old `~/.wingman/notes.md` file is kept but no longer sent automatically; if it exists and AGENTS.md does not, Settings offers to import it.
