# Have Wingman use a website

Wingman has its own browser, built into the desktop app. It works on websites there, never in your own browser, and you can watch every step.

## Ask

Name the site and the task:

```
On the supplier portal, download last month's invoices and list their totals.
```

Wingman opens the page in the bot's browser. **Browser** in the bot's header shows it in the panel beside the messages, where you can watch it click and type.

## Take over

You can click and type in the page yourself at any time. When Wingman needs you (a sign-in, a one-time code, a CAPTCHA) it shows the tab with a banner saying what it needs and waits. Do it, then press **Done, continue**, or **I can't do this**. While Wingman works in a tab, **Take over** in the line under the page gives the tab to you, and **Hand back** returns it.

A site that asks for a smart card or another client certificate waits for you to choose it in the Browser panel. Wingman never chooses one for you, and the card's PIN is asked by the operating system, not by Wingman.

## Sign in once

Sign in to a site in Wingman's browser once and Wingman can work there next time. Its sign-ins and bookmarks are its own, kept apart from your other browsers. Wingman never reads the browser's cookies or stored site data, and never reads what is in a password field.

## Good to know

- Each session has separate tabs. Signing in to a site applies to all bots.
- Bots and scheduled tasks that the open desktop app runs use the browser too, in tabs of their own that close when the run ends.
- The browser exists only in the desktop app, not in the terminal.

The reference is in [Desktop app](../desktop.md#wingmans-browser).
