# Approvals and modes

## Approval modes

Each chat has an approval mode, switched with `/mode` or the Ask, Auto and Plan buttons under the desktop composer (also while a task runs):

- **ask**: every call that can change something waits for your approval.
- **auto**: changes run without asking.
- **plan**: read-only. The host refuses anything that would change state (including subagents that can make changes) before anyone is asked. Wingman investigates, then presents a plan with `propose_plan`. Approve it and the chat switches to auto and Wingman carries the plan out in the same turn; "Keep planning" leaves it in plan mode for your feedback.

In every mode, commands Wingman flags as risky, Administrator actions, forced remote approvals and tools that always ask still ask, and explicit deny rules still win. A chat without a chosen mode follows `CONFIRM_TOOLS` (ask when it is 1, else auto). The mode is saved with the conversation and restored by `/resume`; `/new` keeps the chat's mode.

In the terminal, only y (or Yes chosen with the arrow keys and Enter) approves; n or Esc denies, and No is chosen at first. The plain line-by-line terminal denies anything but y. `edit_file` approvals show a readable diff; every other tool shows its full arguments. Risky approvals list each finding and default to Deny.

Unattended runs (bots and scheduled tasks) have no one to ask: anything that would ask is denied. See [Bots and scheduled tasks](bots-and-schedules.md).

## Approval rules

`~/.edith/approvals.json` refines when tools need approval:

```json
{ "rules": [
  { "tool": "run_shell", "command": "^git (status|diff|log)\\b", "decision": "allow" },
  { "tool": "edit_file", "path": "~/Work/**", "decision": "allow" },
  { "tool": "computer", "operation": "click", "decision": "ask" },
  { "tool": "delete_path", "decision": "deny" } ] }
```

The first matching rule wins. `tool` is a name or `*`; `command` is a regular expression for `run_shell`; `path` is a glob (`**` crosses folders): an allow rule applies when every path argument matches it, a deny or ask rule as soon as one does, so a copy or move with only one end in a blocked folder is blocked too; `operation` matches computer and browser operations. deny blocks a tool even with `CONFIRM_TOOLS=0`; allow and ask refine `CONFIRM_TOOLS=1`. Without a matching rule nothing changes. A command rule never allows a command chained to or substituted into another.

"Always allow" in an approval (a in the terminal) adds the narrowest rule: that exact command, that computer or browser operation, that path for deletes and moves, otherwise the tool. Settings, Permissions lists, reorders and removes the rules. Wingman's file tools refuse to change this file. Like the other path policies that is a guard, not a sandbox.

Microsoft 365 has its own rules about what always asks; see [Microsoft 365](microsoft-365.md#what-needs-your-approval).
