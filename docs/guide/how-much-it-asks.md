# How much Wingman asks

Each chat has a mode that says how much Wingman asks before it acts. The chip below the message box shows it; click it to change the mode for that chat, also while a task runs.

## The three modes

- **Asks first**: every step that could change something waits for your approval. A new install starts here.
- **Works on its own**: changes run without asking.
- **Plans first**: Wingman only looks around, then shows a plan. **Approve for this chat** carries it out; **Change the plan** keeps it in Plans first for your feedback.

In every mode, commands Wingman flags as risky, Administrator actions, and anything in Microsoft 365 that reaches other people or cannot be undone still ask.

Settings, Asking and safety, **New chats start in** sets the mode for new chats.

## Answering a request

When Wingman needs you, a card appears in the chat and the message box waits. The card says what will happen, where, and whether it can be undone. Wingman's own explanation comes last, marked as its own.

- **Allow once** lets this step run.
- **Don't allow**: the step does not run, and Wingman is told.
- **Always allow…** first shows what a saved rule would cover, and saves it only when you confirm.

A chat that waits for you moves up to **Needs you** in the sidebar.

## Bots and scheduled tasks

Nobody is there to approve during a run, so each bot and scheduled task has its own mode, **Works on its own** or **Asks first**, chosen in its editor on the Bots page. What would ask is skipped and reported.

The reference is in [Approvals and modes](../approvals.md).
