# Do a task regularly

Wingman can do a job on a schedule, or whenever you ask, without you starting a chat each time. There are two kinds of job:

- A **bot** learns from each run: it keeps a notebook, gets better at the job, and reports in its own chat, where you can ask about a run or tell it what to change.
- A **scheduled task** runs the same instructions each time.

Both are listed under **Bots** in the sidebar (a task with a clock) and on the Bots page.

## Make one

Ask in a chat, with the schedule:

```
Every weekday at 8:00, summarize the news about our three competitors.
```

```
Make a bot that checks the supplier portal every Monday and lists new orders.
```

Wingman agrees the job and its schedule with you, then creates it. Or choose **New bot** on the Bots page: **Learns from each run** on makes a bot, off a scheduled task. A bot can also have no schedule and wait until you run it.

## Runs

- Runs happen while Wingman is open. On Windows and macOS, closing the window keeps Wingman in the notification area while a job is scheduled.
- Each run ends with a notification. A bot's report lands in its chat; a task's runs are listed on the Bots page.
- **Run now**, **Pause**, **Resume** and **Edit** are on the Bots page. **Upcoming**, under the bots in the sidebar, lists what runs next.
- Nobody is there to approve during a run, so each job has its own mode, **Works on its own** or **Asks first**, chosen in its editor. What would ask is skipped and reported.

For an example from start to finish, see [Check my inbox every morning](inbox-every-morning.md). The reference is in [Bots and scheduled tasks](../bots-and-schedules.md).
