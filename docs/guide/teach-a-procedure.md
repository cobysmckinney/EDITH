# Teach it a procedure

Select the bot you want to teach. It can learn a procedure from a manual, checklist or other source and save it as a skill for that bot.

## Use /learn

Type `/learn` and say what to learn from:

```
/learn the SOPs in C:\Team\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

Choose a folder of documents, one document (text, PDF, Word, Excel or PowerPoint), a web page, a procedure you describe in a message, or a task you just completed together. You can also right-click the bot in the sidebar and choose **Skills → Learn from documents**.

Orion reads the source one document at a time and saves one skill per procedure. Each skill keeps the source's order, roles, thresholds and approvals, and where the source says someone must approve, the skill stops and asks. Nothing the source does not say is added.

## Check what it saved

Orion lists the skills it saved in its report. Open **Skills** from that bot’s sidebar menu to read one, start it or correct it. You can also tell the bot what to change.

## Add a pstack workflow

Right-click the bot and choose **Skills → Add from pstack**. Choose a workflow to read the instructions from Cursor’s public repository. Review any steps that use external services or change files before adding it.

Only the selected bot gets that copy. To start it, select the skill in that bot’s **Skills** page or name it in a message, for example `/skills run pstack-how Explain this project`. Orion loads pstack workflows only by request. It imports Markdown and leaves out plugins, scripts and linked files. A workflow that depends on those extras may need different instructions.

## Change or undo

Learning again from a changed source updates the same skills. Earlier versions are kept: `/skills undo <name>` puts back the one before. See [Undo something](undo-something.md).

Skills that contain passwords or keys, or that tell Orion to skip approvals, are refused.

The reference is in [Skills and subagents](../skills-and-subagents.md#learning-from-documents-learn).
