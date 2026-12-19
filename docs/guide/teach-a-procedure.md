# Teach it a procedure

When you have a written procedure (an SOP, a manual, a checklist), Wingman can learn it and follow it whenever a task matches. It saves what it learns as skills.

## Use /learn

Type `/learn` and say what to learn from:

```
/learn the SOPs in C:\Team\SOPs
/learn https://docs.example.com/returns-policy, focus on refunds
/learn how I just filed that expense report
```

The source can be a folder of documents, one document (text, PDF, Word, Excel, PowerPoint), a web page, a procedure you describe in a message, or what you just did together. On the Skills page, **Learn from documents** starts the same command.

Wingman reads the source one document at a time and saves one skill per procedure. Each skill keeps the source's order, roles, thresholds and approvals, and where the source says someone must approve, the skill stops and asks. Nothing the source does not say is added.

## Check what it saved

In **Asks first**, Wingman shows each skill before it saves it. Otherwise it saves them and lists them in its report. The **Skills** page shows every skill: read it, start it, or correct it. You can also just tell Wingman what to change.

## Change or undo

Learning again from a changed source updates the same skills. Earlier versions are kept: `/skills undo <name>` puts back the one before. See [Undo something](undo-something.md).

Skills that contain passwords or keys, or that tell Wingman to skip approvals, are refused.

The reference is in [Skills and subagents](../skills-and-subagents.md#learning-from-documents-learn).
