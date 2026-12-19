# How much Wingman asks

The button below the message box shows how much the bot asks before acting. Select it to change the mode, even while a task runs.

## The three modes

- **Asks first**: every step that could change something waits for your approval. A new install starts here.
- **Works on its own**: changes run without asking.
- **Plans first**: Wingman only looks around, then shows a plan. **Approve for this session** carries it out; **Change the plan** keeps it in Plans first for your feedback.

In every mode, commands Wingman flags as risky, Administrator actions, and anything in Microsoft 365 that reaches other people or cannot be undone still ask.

Settings, Asking and safety, **Default approval mode** sets the starting mode.

## Answering a request

When Wingman needs you, a card appears above the message box and the message box waits. The card says what will happen, where, and whether it can be undone. Wingman's own explanation comes last, marked as its own.

- **Allow once** lets this step run.
- **Don't allow**: the step does not run, and Wingman is told.
- **Always allow…** first shows what a saved rule would cover, and saves it only when you confirm.

Look for the bot's status in the sidebar. Requests from earlier work also appear under **Needs you** in History.

## Bots and scheduled tasks

Nobody is there to approve during a run, so each bot and scheduled task has its own mode, **Works on its own** or **Asks first**, chosen in its editor on the Bots page. What would ask is skipped and reported.

The reference is in [Approvals and modes](../approvals.md).
