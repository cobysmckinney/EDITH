# Check my inbox every morning

A bot can read your mail each weekday morning and report what needs you, in its own chat. You read the report there, ask about it, or tell the bot what to do differently next time.

## 1. Connect your mail

For a Microsoft 365 mailbox, sign in under Settings, Connections, or ask in any chat: "sign in to Microsoft 365". The sign-in happens in your own browser. See [Work in Microsoft 365](connect-microsoft-365.md).

For other web mail, sign in to it once in Wingman's browser. See [Have Wingman use a website](use-a-website.md).

## 2. Make the bot

Ask in a chat:

```
Make a bot that checks my inbox every weekday at 8:00 and lists what needs a reply,
what has a deadline this week, and what I can ignore.
```

Wingman agrees the bot's job and schedule with you first, then creates it. You can also choose **New bot** on the Bots page.

## 3. Read its reports

The bot is listed under **Bots** in the sidebar, with when it runs next. Each run's report lands in the bot's chat, and a notification says how it went. Open the chat to read the report, ask about it ("draft a reply to the second one"), or correct the bot ("ignore newsletters"). The bot keeps a notebook of what it learned and gets better at the job.

## Good to know

- Runs happen while Wingman is open, or in the notification area on Windows and macOS after you close the window.
- Nobody is there to approve during a run, so a step that would ask is skipped and reported. A bot made in a chat that asks first asks first too; to let it save drafts on its own, choose **Works on its own** in its editor on the Bots page.
- Sending Microsoft 365 mail always asks, so a bot never sends it on its own: it can draft replies for you to send.
- **Run now** on the Bots page runs a bot at once. **Upcoming**, under the bots, lists what runs next.

The reference is in [Bots and scheduled tasks](../bots-and-schedules.md).
