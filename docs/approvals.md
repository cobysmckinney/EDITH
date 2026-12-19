# Approvals and modes

## Approval modes

Use `/mode` or the button below the message box to choose how much the bot asks before acting. You can change this while a task runs. In Settings, Asking and safety, **Default approval mode** applies to sessions without a choice of their own.

- **Asks first** (`ask`): every call that can change something waits for your approval.
- **Works on its own** (`auto`): changes run without asking.
- **Plans first** (`plan`): read-only. The host refuses anything that would change state (including subagents that can make changes) before anyone is asked. Wingman investigates, then presents a plan with `propose_plan`. **Approve for this session** switches the current session to Works on its own and Wingman carries the plan out in the same turn. Other sessions keep their own mode. "Change the plan" leaves it in Plans first for your feedback.

In every mode, commands Wingman flags as risky, Administrator actions, forced remote approvals and tools that always ask still ask, and explicit deny rules still win. A session without a chosen mode follows `CONFIRM_TOOLS` (Asks first when it is 1, else Works on its own). A new install starts in Asks first: the configuration Wingman creates has `CONFIRM_TOOLS=1`. An existing configuration keeps its mode; one without the key stays in Works on its own, as before. The mode is saved with the conversation and restored by `/resume`; `/new` keeps the current mode. The commands keep their words: `/mode ask`, `/mode auto` and `/mode plan`.

## What an approval says

An approval leads with what will happen, in plain words that Wingman's code writes from the call and the risk checks, never the model:

- **What**: for example "Delete every item matching "2024-*" and everything in them (3 found)", with the number of items when it is known.
- **Where**: the folder, the site or the Microsoft 365 account.
- **Undo**: whether it can be undone, and how.
- **Why**: the model's own explanation, quoted and labelled as such, last. It can be persuasive, so it never becomes the headline.

These are written for shell deletes and moves, file changes, saved documents, browser forms that are filled in or sent, and Microsoft 365 requests. Other tools keep their usual description. Under them is the request itself: the exact command is shown for risky and Administrator actions (it is the record of what was approved) and under Details for routine ones. The desktop card, the terminal and the plain line-by-line terminal show the same lines.

On the desktop card "Don't allow" has the focus for risky and Administrator actions, "Allow once" accepts nothing for a moment after the card appears, and no shortcut approves. "Always allow…" first shows what the saved rule would cover, with its own "Always allow" and "Back".

In the terminal, only y (or Yes chosen with the arrow keys and Enter) approves; n or Esc denies, and No is chosen at first. The plain line-by-line terminal denies anything but y. `edit_file` approvals show a readable diff; every other tool shows its full arguments. Risky approvals list each finding and default to Deny.

Unattended runs (bots and scheduled tasks) have no one to ask: anything that would ask is denied. Each bot and scheduled task has its own approval mode for its runs, Works on its own or Asks first (never Plans first), which takes the place of `CONFIRM_TOOLS` for them: in Works on its own a run carries out changes, and what always asks (risky commands, Administrator actions, Microsoft 365 writes that always ask, tools that always ask) is still refused, as are deny rules. See [Bots and scheduled tasks](bots-and-schedules.md#approval-mode).

## Approval rules

`~/.wingman/approvals.json` refines when tools need approval:

```json
{ "rules": [
  { "tool": "run_shell", "command": "^git (status|diff|log)\\b", "decision": "allow" },
  { "tool": "edit_file", "path": "~/Work/**", "decision": "allow" },
  { "tool": "browser", "operation": "click", "decision": "ask" },
  { "tool": "delete_path", "decision": "deny" } ] }
```

The first matching rule wins. `tool` is a name or `*`; `command` is a regular expression for `run_shell`; `path` is a glob (`**` crosses folders): an allow rule applies when every path argument matches it, a deny or ask rule as soon as one does, so a copy or move with only one end in a blocked folder is blocked too; `operation` matches browser operations. deny blocks a tool even with `CONFIRM_TOOLS=0`; allow and ask refine `CONFIRM_TOOLS=1`. Without a matching rule nothing changes. A command rule never allows a command chained to or substituted into another.

"Always allow" in an approval (a in the terminal) adds the narrowest rule: that exact command, that browser operation, that path for deletes and moves, otherwise the tool. Settings, Rules lists, reorders and removes the rules. Wingman's file tools refuse to change this file. Like the other path policies that is a guard, not a sandbox.

Microsoft 365 has its own rules about what always asks; see [Microsoft 365](microsoft-365.md#what-needs-your-approval).
