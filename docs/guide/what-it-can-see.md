# What Orion can and cannot see

Orion works on this computer with your account. It sees what a task needs, when the task needs it, and every step appears in the bot's reply.

## What it can see

- **Files** include attachments, files in the working folder and other files the bot can access under your account. Set approval rules for changes you want to review.
- **Its own browser**: the pages it opens in the Browser panel. It does not see your other browsers, their tabs or their sign-ins.
- **The clipboard**: in the desktop app, when a task reads or writes it.
- **Microsoft 365**: your mail, calendar, contacts, To Do and OneDrive, only after you sign in.
- Each bot can recall its own saved conversations and scheduled work. Right-click it in the sidebar and choose **Memory** to review what it remembers.

## What it cannot see

- **Your screen and other apps.** Orion does not take screenshots of your screen, and does not click or type in other programs.
- **Passwords and stored sign-ins.** It never reads its browser's cookies or stored site data, or what is typed in a password field. Microsoft 365 sign-ins and saved keys never reach the model or the window.
- **Another session's browser tabs.** Each session has its own tabs. A bot and its tasks use the same website sign-ins. Bots that share a browser profile also share those sign-ins and history.

## When you invite a bot

An **@mention** in a new message invites another bot to a board for that request. Check the names above the message before sending. Invited bots see this message, their own instructions and notebook, and the board posts. Earlier conversations and attachments stay with the lead bot. Invited bots can read public pages and connected Microsoft 365 data. They use your configured model service, just as the lead bot does.

## What leaves this computer

- **To the AI model services you connected** in Settings, AI model: your messages, and what Orion reads to answer them (file contents, page text, search results, the results of its steps). Nothing goes to a model service you did not connect.
- **To the web**: searches go to the search service in Settings, Web search, and pages are fetched from their sites.
- **To Microsoft**, when you use Microsoft 365.
- **To GitHub**, when GitHub CLI checks or changes your sign-in, when a bot uses GitHub, or when you open the pstack catalog or preview a workflow. The catalog and preview requests use public links without your GitHub credentials.

What stays here: your conversations, memories, skills, bots, browser sign-ins and keys, all in Orion's data folder. Dictation turns speech into text on this computer, and the audio never leaves it. Logs and debug packs stay on this computer and leave out conversation and page content, keys and passwords. Orion sends no usage statistics. It also connects to check for and download updates, list provider models and download the dictation model when you request it.

The full list of what Orion keeps is in [Where Orion keeps things](../files.md).
