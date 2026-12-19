# Check my inbox every morning

A bot can read your mail each weekday morning and report what needs you. You read the report there, ask about it, or tell the bot what to do differently next time.

## 1. Connect your mail

For a Microsoft 365 mailbox, sign in under Settings, Accounts, or tell Wingman “Sign in to Microsoft 365.” The sign-in happens in your own browser. See [Work in Microsoft 365](connect-microsoft-365.md).

For other web mail, sign in to it once in Wingman's browser. See [Have Wingman use a website](use-a-website.md).

## 2. Make the bot

Send Wingman this message.

```
Make a bot that checks my inbox every weekday at 8:00 and lists what needs a reply,
what has a deadline this week, and what I can ignore.
```

Wingman agrees the bot's job and schedule with you first, then creates it. You can also choose **New bot** in the sidebar, select **Inbox** and set the schedule.

## 3. Read its reports

The sidebar shows when your bot runs next. Each run sends you a notification. Select the bot to read the report, ask about it ("draft a reply to the second one"), or correct the bot ("ignore newsletters"). The bot keeps a notebook of what it learned and gets better at the job.

## Good to know

- Runs happen while Wingman is open, or in the notification area on Windows and macOS after you close the window.
- Nobody is there to approve during a run, so a step that would ask is skipped and reported. A bot Wingman creates for you inherits Asks first if that mode is active. To let it save drafts on its own, choose **Works on its own** in the bot's schedule.
- Sending Microsoft 365 mail always asks, so a bot never sends it on its own: it can draft replies for you to send.
- **Run now** in Manage bots runs a bot at once. **Tools → Upcoming** lists what runs next.

The reference is in [Bots and scheduled tasks](../bots-and-schedules.md).
