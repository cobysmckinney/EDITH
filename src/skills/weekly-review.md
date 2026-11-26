# Weekly review

Run a bounded weekly reset: what got done, what slipped, who owes what, and a realistic plan for next week that fits the calendar. The output is a review plus proposed changes; nothing in the user's systems changes without approval.

## When to use

- "Run my weekly review", "plan my week", "what did I commit to and what's slipping?"
- Finding stalled projects, overdue tasks and unanswered follow-ups
- A scheduled weekly review firing (usually Friday afternoon or Monday morning)

Don't use for: triaging one inbox thread by thread (inbox-triage), a single day's agenda, or researching something a project needs (browser-research).

## Before starting

Establish the time zone, review period (default: the last 7 days), planning horizon (default: the next 7 days), and the systems to cover: calendar, task list or project tool, notes, and flagged email or chat. For a Microsoft 365 calendar, To Do list and mailbox, use the graph tools (load_tools graph). Check memory_search for saved projects, recurring commitments and review preferences. When two systems disagree about a task, ask which is the source of truth. The request authorizes reading. Creating events, changing tasks or sending follow-ups needs approval. Unattended scheduled runs only read, write the review to a file, and notify.

## Procedure

1. Look back at the calendar. Open the calendar for the review period and list meetings and events that imply follow-ups: notes to send, decisions to act on, promises made. Done when every past event is either follow-up-free or has a captured follow-up.
2. Look ahead at the calendar. List fixed commitments, deadlines, travel and prep needed for the horizon, and estimate free focus hours per day. Flag conflicts and double bookings. Done when you know next week's real capacity.
3. Clear capture points. Go through the task inbox, recent notes, flagged or starred email and saved chat messages. Sort each item: next action, project, waiting on someone, scheduled, someday, reference, or propose to archive. Done when unprocessed items are zero or counted and stated.
4. Reconcile projects. For each active project, note the outcome, next action, owner, deadline, blocker and last real activity with a link to where it lives. Flag projects with no next action, a missed date, duplicate records, or no activity in two weeks. Done when every project is actionable or explicitly proposed as paused.
5. Review commitments both ways. List what the user promised others and what others owe the user. Silence is not completion. Propose a follow-up with date, channel and a short draft for each overdue item. Done when every waiting item has an owner and a next check date.
6. Plan next week. Pick three to five outcomes ranked by consequence, deadline, dependencies and effort, and place the next actions into the free capacity from step 2. Leave slack; do not fill every free hour. Name what is deferred and why. Done when the plan fits the calendar.
7. Apply approved changes. After the user approves, update tasks, create calendar holds and send or save follow-up drafts. Read back each change in its system. Done when every approved change is verified or reported as failed.
8. Keep continuity. Offer to memory_save the updated project list and anything the user wants carried forward. If they want this regularly, offer to schedule it with schedule_task. Confirm the day and time, and write a self-contained prompt that says which systems to review and to stay read-only.

## Report

1. Wins and finished commitments
2. Overdue or at risk
3. Waiting on others, with follow-up dates
4. Stalled or unclear projects
5. Next week: outcomes, calendar constraints, free capacity
6. Proposed changes awaiting approval
7. Coverage gaps: systems or periods not reviewed

Keep it to one screen when possible. If the user asks, save the full review to a dated file such as weekly-review-2026-09-25.md, and say where it is.

## Pitfalls

- Planning from the task list alone without checking calendar capacity.
- Carrying every unfinished item forward as high priority. Most should be deferred or dropped.
- Calling a project active when it has no next action.
- Deleting, declining or rescheduling personal commitments without asking.
- Counting recurring meetings as accomplishments.
- Copying private meeting or message content into memory or files beyond what the plan needs.

## Verification

- Both the past week and the planning horizon were covered, or gaps are stated.
- Every overdue, stalled or waiting flag links to a specific task, event or thread.
- Nothing was changed without approval, and approved changes were read back.
- The plan fits the free capacity and names what was deferred.
