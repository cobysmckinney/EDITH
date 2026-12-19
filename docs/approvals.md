# Approvals

## When Orion asks

Orion works on its own. Routine changes run automatically, including edits to files and ordinary shell commands. Use **Settings → Rules** to ask before a particular action or block it. For example, you can require approval for every edit in a shared folder.

Orion still asks before Administrator actions, actions that require review under a managed policy, and changes such as sending a Microsoft 365 message. A risky shell command prompts for review unless an exact approval already covers that command, its working folder and the scripts it runs. An explicit block always wins.

## What an approval says

An approval leads with what will happen, in plain words that Orion's code writes from the call and the risk checks, never the model:

- **What**: for example "Delete every item matching "2024-*" and everything in them (3 found)", with the number of items when it is known.
- **Where**: the folder, the site or the Microsoft 365 account.
- **Undo**: whether it can be undone, and how.
- **Why**: the model's own explanation, quoted and labelled as such, last. It can be persuasive, so it never becomes the headline.

These are written for shell deletes and moves, file changes, saved documents, browser forms that are filled in or sent, and Microsoft 365 requests. Other tools keep their usual description. Under them is the request itself: the exact command is shown for risky and Administrator actions (it is the record of what was approved) and under Details for routine ones. The desktop card, the terminal and the plain line-by-line terminal show the same lines.

On the desktop card "Don't allow" has the focus for risky and Administrator actions, "Allow once" accepts nothing for a moment after the card appears, and no shortcut approves. "Always allow…" first shows what the saved rule would cover, with its own "Always allow" and "Back".

In the terminal, only y (or Yes chosen with the arrow keys and Enter) approves; n or Esc denies, and No is chosen at first. The plain line-by-line terminal denies anything but y. `edit_file` approvals show a readable diff; every other tool shows its full arguments. Risky approvals list each finding and default to Deny.

A scheduled task cannot wait for your answer. It skips any step that requires approval and explains it in the task report. You can ask the bot to complete that step while you are there. See [Approvals for scheduled tasks](bots-and-schedules.md#approvals).

## Approval rules

`~/.orion/approvals.json` refines when tools need approval:

```json
{ "rules": [
  { "tool": "run_shell", "command": "^git (status|diff|log)\\b", "decision": "allow" },
  { "tool": "edit_file", "path": "~/Work/**", "decision": "ask" },
  { "tool": "browser", "operation": "click", "decision": "ask" },
  { "tool": "delete_path", "decision": "deny" } ] }
```

A matching `deny` blocks the action wherever the rule appears. For routine actions, the first matching `ask` or `allow` rule applies. A general allow rule cannot bypass a mandatory review.

If the rules file is damaged, Orion preserves it and restores the last good backup. Without a usable backup, Orion adds a block for **Any tool**. Recreate your rules in **Settings → Rules**, then remove the recovery block. If a rule is invalid, correct or remove it there. If Orion cannot access the file, restore access. Orion checks again on the next tool call.

Use a tool name or `*` in `tool`. For `run_shell`, `command` takes a regular expression. A command rule cannot allow a command chained to another or substituted into it. For browser actions, `operation` matches the requested operation.

A `path` uses a glob, with `**` matching across folders. All path arguments must match for an allow rule to apply. A single match triggers a block or a request for approval, so a move into or out of a protected folder is covered.

When offered, **Always allow** shows the permission Orion would save. For shell commands this includes the exact command, folder and script contents. Review the scope before you approve. In **Settings → Rules** you can reorder or remove rules. Orion’s file tools refuse to change the rules file. Other programs running under your account can still access it.

Microsoft 365 has its own rules about what always asks; see [Microsoft 365](microsoft-365.md#what-needs-your-approval).
