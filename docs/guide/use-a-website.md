# Have Orion use a website

Orion has its own browser, built into the desktop app. It works on websites there, never in your own browser, and you can watch every step.

## Ask

Tell Orion which site to use and what to do there.

```
On the supplier portal, download last month's invoices and list their totals.
```

Open **Browser** in the bot’s header to watch it work. You can also go to a site yourself and choose **Ask about this page**. Orion adds the tab number to your draft. Finish the request and send it when you’re ready.

## Take over

Use **Take over** below a page to pause the bot. Choose **Hand back** when you’re ready. You can leave a note about what you did.

For a sign-in, one-time code or CAPTCHA, the bot waits until you choose **Done, continue** or **I can’t do this**. If you’re on a different tab, a banner takes you back to the request.

A site that asks for a smart card or another client certificate waits for you to choose it in the Browser panel. Orion never chooses one for you, and the card's PIN is asked by the operating system, not by Orion.

## Sign in for this bot

Select the bot that will use the site, then open **Browser** and sign in yourself. The bot can work with pages in that account while the sign-in lasts. Its scheduled tasks use the same sign-in, with fresh tabs that close at the end of each run.

New specialists have separate browser profiles. Select the bot’s name at the top of the browser to check which sign-ins it uses. **Computer settings** lets specialists switch to shared sign-ins and history. Signing out or clearing data affects every bot using that profile. Bookmarks are shared across profiles.

## Good to know

- Each bot sees its own tabs. Switching bots switches the tabs in the panel.
- Orion never reads stored cookies, site data or the contents of password fields. It can read the pages you open for the bot.
- Leave the desktop app running for website tasks. A scheduled run that needs you to sign in will report the blocked step.

The reference is in [Desktop app](../desktop.md#orions-browser).
