# Have Orion use a website

Orion has its own browser, built into the desktop app. It works on websites there, never in your own browser, and you can watch every step.

## Ask

Tell Orion which site to use and what to do there.

```
On the supplier portal, download last month's invoices and list their totals.
```

Orion opens the page in the bot's browser. **Browser** in the bot's header shows it in the panel beside the messages, where you can watch it click and type.

## Take over

You can click and type in the page yourself at any time. When Orion needs you (a sign-in, a one-time code, a CAPTCHA) it shows the tab with a banner saying what it needs and waits. Do it, then press **Done, continue**, or **I can't do this**. While Orion works in a tab, **Take over** in the line under the page gives the tab to you, and **Hand back** returns it.

A site that asks for a smart card or another client certificate waits for you to choose it in the Browser panel. Orion never chooses one for you, and the card's PIN is asked by the operating system, not by Orion.

## Sign in for this bot

Select the bot that will use the site, then open **Browser** and sign in yourself. The bot can work with pages in that account while the sign-in lasts. Its scheduled tasks use the same sign-in, with fresh tabs that close at the end of each run.

New specialists have separate browser profiles. Under **Manage → Computer** you can switch a bot to Orion’s shared sign-ins and history. Signing out or clearing browsing data affects every bot using that profile. Bookmarks are shared across profiles.

## Good to know

- Each bot sees its own tabs. Switching bots switches the tabs in the panel.
- Orion never reads stored cookies, site data or the contents of password fields. It can read the pages you open for the bot.
- Leave the desktop app running for website tasks. A scheduled run that needs you to sign in will report the blocked step.

The reference is in [Desktop app](../desktop.md#orions-browser).
