# Orion

Message Orion for everyday work or create a specialist for a recurring activity. Each bot has its own instructions, personal skills, memory and optional scheduled tasks. Right-click the bot in the sidebar to manage it. New specialists start with a separate working folder and browser profile. Choose **Computer** to change either one.

Orion can research a question in its own browser, work with Microsoft 365, edit files, create documents, run shell commands and learn reusable skills. Connect a cloud or local model, or use a Codex or Claude Code sign-in. The desktop runs from source in Electron. On Windows it uses the Node.js inside the approved runtime. On macOS and Linux it uses Node.js.

## Install

Windows needs nothing else: the installer downloads Orion's signed desktop runtime, which contains Node.js. Orion uses PowerShell 7 when it is installed and Windows PowerShell 5.1 otherwise; where policy blocks 5.1, install PowerShell 7 first (`winget install Microsoft.PowerShell`; see [Installing](docs/installing.md#powershell-7)). macOS and Linux need Node.js 24 or newer (https://nodejs.org). The installers never install Node.js for you.

Windows (PowerShell; Orion goes in Program Files, so Windows asks for an administrator once):

```
irm https://agent.ascii.computer/install.ps1 | iex
```

macOS and Linux (adds the `orion` command for the terminal interface):

```
curl -fsSL https://agent.ascii.computer/install.sh | bash
```

The installer verifies the signed release and every file's checksum before installing. On Windows it then downloads and checks the desktop runtime and creates Orion shortcuts on the Desktop and in the Start Menu. For the beta channel, set `ORION_CHANNEL=beta` first; to install on Windows without an administrator, set `ORION_PER_USER=1` (Orion then goes in your own folder). On macOS and Linux the desktop app needs an Electron you provide (`ORION_ELECTRON_PATH`).

From a git checkout instead: `npm ci`, then `npm start desktop`. More in [Installing and updating](docs/installing.md).

## Your first bot

1. Open **Orion** from its shortcut or run `npm start desktop`.
2. Choose a provider and enter the address and key if needed. Select a model from the dropdown, or enter an ID if your provider has no list. **Other** supports OpenAI- and Google-compatible servers. For **Codex** or **Claude Code**, install the program and sign in first. You can change providers in **Settings → AI model**.
3. Try “Compare three 27-inch monitors under $300 and show me which one has the best warranty.” Orion works on its own and shows each step in the reply. If a step needs approval, review the card above the message box.
4. Right-click a bot and choose **Scheduled tasks** for recurring work. Use **New bot** to create a specialist. Switch bots with Ctrl+1 through Ctrl+9. To revisit earlier work, ask the bot that handled it.
5. Type **@** to invite bots to one message. Try “@Inbox find the latest customer email. @Writing draft a short reply for my review.” The bot you started with brings back one answer.

Type `/` in the message box to see commands. **Help** opens the guides and manual offline.

## Where your data lives

Run `orion data-folder` to locate your settings, schedules and history. New profiles use `~/.orion`. Upgrades keep established folders and saved paths working. Bot working folders and documents may be elsewhere. See [Where Orion keeps things](docs/files.md) and [Moving to another computer](docs/installing.md#moving-to-another-computer).

Saved conversations are private plain text. Keys entered in Orion use the system’s protected store, with a plain-text copy in the data folder for older versions. See [Saved API keys](docs/configuration.md#saved-api-keys). Updates preserve your data, and uninstall keeps it unless you choose to remove it.

## When something goes wrong

Orion saves a debug pack to `~/.orion/debug` whenever something fails. Packs hold metadata only: no credentials, conversation or page content, or tool arguments. `node src/main.js debug --read` shows what the newest one holds before you send it, and `node src/main.js check` tests that the desktop runtime starts. See [Troubleshooting](docs/troubleshooting.md).

## Documentation

- [User guide](docs/guide/README.md): short guides for common tasks, the first pages of the app's Help
- [Desktop app](docs/desktop.md): the window, chats and folders, live work, Orion's browser, keyboard shortcuts
- [Providers and models](docs/providers.md): API endpoints, Codex and Claude Code sign-ins, load balancing, usage limits
- [Approvals](docs/approvals.md) explains when Orion asks and how to set rules.
- [Bots and scheduled tasks](docs/bots-and-schedules.md): scheduling work, bots that learn their job
- [Skills and subagents](docs/skills-and-subagents.md) covers bot-specific workflows, learning from documents and delegation.
- [Web, memory and plans](docs/web-and-memory.md): web search and pages, memory, plans and notes
- [How Orion recalls related memories](docs/memory-recall.md) and the designs considered
- [Microsoft 365](docs/microsoft-365.md): mail, calendar, contacts, To Do and OneDrive through Microsoft Graph
- [Tools](docs/tools.md): every built-in tool, tool modes, custom tools
- [Context and recovery](docs/context-and-recovery.md): the request budget, compaction, recovery, saved conversations
- [Installing and updating](docs/installing.md): installers, shortcuts, updates, uninstalling, moving computers
- [Deploying in an organization](docs/deploying.md): silent install from Intune or Configuration Manager, detection, updates, silent uninstall, hosts to allow
- [Troubleshooting](docs/troubleshooting.md): debug packs, logs and common problems
- [Where Orion keeps things](docs/files.md): every file in `~/.orion`
- [Configuration](docs/configuration.md): every configuration key and environment variable (generated)
- [Commands](docs/commands.md): every slash command (generated)
- [Terminal](docs/terminal.md): the terminal interface, a maintenance tool
- [Maintaining Orion](docs/maintaining.md): development, tests, built files and releases
- [Releases on GitHub (plan, done)](docs/github-releases-plan.md): how releases moved to GitHub Releases and the website to GitHub Pages, kept for the record

## License

MIT.
