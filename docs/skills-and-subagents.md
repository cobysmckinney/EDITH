# Skills and subagents

## Skills

A skill is a set of Markdown instructions a bot can follow for a recurring task. Every bot has six built-in skills for ticket triage, web research, inbox triage, data entry, weekly reviews and troubleshooting.

The web research skill has a structured mode for cited, reusable reports. Each claim gets an id, a status, its source link, the source's published or updated date, the date it was fetched and a freshness mark. The report also lists conflicts and open questions. It is saved with `create_artifact` as an HTML page at a path you choose. A refresh reads the earlier report with `read_file`, fetches every source again and saves over the same path with `overwrite: true`, adding what changed since the last verified run. A scheduled refresh uses `schedule_task`. Orion does not store the ledger anywhere else, so a missing or unreadable earlier report means there is nothing to compare with. The inbox triage skill points to the same mode for recurring inbox reports. See [Ask for research](guide/research.md).

Right-click a bot in the sidebar to open **Skills** or **Memory**. Its chat and scheduled tasks share its personal skills, memories and suggestions. Ask the bot a question such as “What did we decide about the May digest?” to recall its past conversations and scheduled work.

Your existing skills and memories stay with Orion in `~/.orion/skills` and `~/.orion/memory`. Each additional bot starts with empty folders under `~/.orion/bots/<id>/`. You can give two bots different instructions under the same skill name.

**Add from pstack** in the bot's Skills page lists the public [Cursor pstack workflows](https://github.com/cursor/plugins/tree/main/pstack/skills). Selecting one fetches its Markdown for review. Adding it saves the reviewed copy as `pstack-<name>`. Each bot keeps its own versions. Orion checks the instructions before saving and refuses unsafe workflows, names already in use and skills longer than 12,000 characters. It does not install plugin code or fetch related files. Ask for these skills by name.

In a chat, use `/skills` to list workflows and `/skills run <name> <task>` to start one.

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

Without them the title is the skill's first `# heading`, else its id, and the summary is its description, else its first paragraph. Both are worked out on this computer, never by the model, and only the Skills page shows them; Orion keeps them when it updates a learned skill but never writes them itself. A skill saved by `/learn` also shows the source it was learned from.

Name a workflow in your message or use `/skills run` to select it. The model can also select a workflow from the bot’s catalog with `use_skill`. Each request carries up to 6,000 characters of selected instructions. A longer personal skill can be read from its file as needed. Other skills appear as short catalog entries.

Choose a different name for a personal variant of a built-in skill. If a file exceeds 32,000 characters or has a malformed `edith-skill-metadata` block, Activity explains why the file was skipped. The `/skills` command lists it under Skipped files.

## Learning skills from your work

After a finished task with at least five tool calls, a correction from you, a skill whose steps failed and were then fixed, or “remember how to do this”, one background model call reviews a redacted record of the task. It uses the same provider and model with up to 2,000 output tokens and may create or update a personal skill or save a memory for that bot.

Learned skills carry their origin, version and usage counts in front matter. Earlier versions stay in `.history` in that bot’s skills folder. Orion rejects skills containing secrets, approval bypasses or Orion settings and keeps built-in skills unchanged. Use `/skills undo <name>` to restore a previous version.

The `/skills curate` command checks all eligible learned skills for 60 days of inactivity and moves unused ones to `.archive`. It also compares up to 40 skills for near-duplicates, rotating through larger libraries on successive passes. If a proposed merge is too long for one pass, the bot queues it for review under **Skills**. In suggestion mode you review proposed merges and archives before they take effect.

`LEARNING` and the `LEARNING_*` keys in [Configuration](configuration.md#learning) set how much the bots learn. They share a daily review limit. The `session_search` tool refreshes a local keyword index in `~/.orion/index` and searches the current bot’s sessions. Deleting or pruning a session removes it from the index.

Recall masks recognized credentials in titles and excerpts before sending them to the model. Your local conversation keeps its original title. The search covers up to 2,000 records for the bot, giving the latest save of each conversation priority over older copies. If the index is still updating, repeating a search checks more records. A separate notice says when older saves fall outside the limit.

## Learning from documents: /learn

`/learn <what to learn from>` has Orion learn from something and save it as skills, so it can do that work the way the source says:

```
/learn the SOPs in C:\Company\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

You can describe a folder of manuals, a document (text, PDF, Word, Excel, PowerPoint), a web page, a workflow, work from the conversation or attached files. During the task the bot reads one document at a time with its usual tools and uses `save_skill` to save one skill per procedure in its skills folder.

Each skill has the built-in workflows' shape (When to use, Before starting, Procedure, Pitfalls, Verification), ends with the document it came from, and keeps the source's order, roles, thresholds and required approvals as steps where Orion stops and asks; nothing the source does not say is added. Orion then follows a learned skill whenever a task matches it.

During a `/learn` task, the bot saves skills automatically subject to your safety rules and lists them in its report. Continue with `/continue`. A new message ends the learning task. Outside that task, `save_skill` asks for confirmation. Learning a changed source again updates the same skills and keeps earlier versions for `/skills undo <name>`. Background reviews can suggest changes to a skill learned from a source, but only you can approve them. The curator leaves these skills alone. In the desktop app, open **Skills** and choose **Learn from documents**.

## Teaching a skill: /author-skill

Use `/author-skill <name> [description]` to teach a bot a new skill in conversation. The bot asks follow-up questions until it understands the task, then asks permission to save `<name>.md` in its skills folder. Use lowercase letters, digits and dashes in the name. The same safety checks and undo command apply as for other learned skills. Existing skills keep their contents.

## Subagents

`delegate_task` hands a self-contained task to a subagent. A subagent is a second run of Orion's engine inside the conversation's request: it has its own context (only the brief Orion writes for it), its own tools and budget, and it runs the same model loop, approvals, task evidence and protocol checks as Orion itself. Only its report enters the conversation, so bulky reading and long tool sequences do not crowd it. Several `delegate_task` calls in one reply run at the same time (at most four).

The brief has fields, each in its own section of the subagent's first message: `task` (the goal), `context` (known facts, exact paths and addresses, what was tried or ruled out), `constraints` (scope, what not to touch, sources to prefer) and `report` (what the report must answer). Orion is told to give reading of more than two pages, or of one long document, to the researcher.

Built-in subagents:

- The **researcher** reads public web sources, local files, documents and saved memory. Each finding must cite a source it actually read. Orion flags any finding without a source as a gap.
- The **verifier** checks files, settings and web sources without changing them. It reports the evidence and any checks it could not complete.
- The **worker** can make changes with available tools for files, shell commands and Orion's browser. Your usual approvals apply. Each approval names the subagent that asked.

A subagent finishes with `submit_report`: status (complete, partial or blocked), a summary, findings with sources, and gaps. Orion checks the report before the conversation sees it: cited sources must be ones this subagent read, conflicting findings are flagged, and the list of changes comes from Orion's own task evidence, never from the model. A report that ends without `submit_report`, past its budget (its replies, its tool calls or the request's time budget), or after a failure is marked partial, stopped or failed; one with a change Orion refused because a matching earlier change has an unknown effect is partial. A task with a report that is not complete ends Partial at best, the same in the terminal, the desktop chat and a scheduled run's report.

What Orion enforces for every subagent:

- Subagents cannot use `delegate_task`, `update_plan`, `task_notes`, `use_skill`, `ask_user`, memory writes, schedules, saved host edits, skill edits, the elevated shell or the batch ledger. Their `run_shell` calls run in one-off processes. Orion refuses calls that require elevation and leaves them for the main conversation.
- read-only access: a change is refused before anyone is asked;
- its budget of replies and tool calls;
- the desktop: one subagent at a time per request may use the computer and clipboard tools;
- cancellation: `/stop` stops every subagent; `/update` stops them before their next step so Orion can re-plan;
- evidence: its changes are task actions like Orion's own, so an unknown outcome still blocks a matching retry; what it left unresolved is listed for it before its report, and for Orion before its answer.

### Personal subagents

Personal subagents are Markdown files in `~/.orion/subagents/<name>.md` (lowercase name, at most 24 files):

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

Without `access`, a tool list that contains a tool able to change something makes the subagent able to act. A subagent can use a model from a saved, enabled provider or fall back to the chat’s model. Built-in names are reserved. Use `/subagents` to see the list. In Settings, Extensions you can turn off delegation or individual subagents and change their model and budget (`~/.orion/subagents/settings.json`).
