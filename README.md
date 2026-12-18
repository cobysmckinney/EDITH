# Wingman

Wingman is a general-purpose personal and workflow agent that works on your own computer. Ask it in plain words and it does the work: browser tasks in its own built-in browser, research, inbox and admin work in Microsoft 365, files and documents, and shell commands. It learns reusable skills from your work and your documents, runs tasks and bots on a schedule, and picks up where it left off across sessions.

Wingman works with any OpenAI-compatible model API, or with your Codex or Claude Code sign-in. It runs from source; the desktop app is an Electron window. On Windows it runs on the Node.js inside that signed Electron runtime; on macOS and Linux on Node.js. Wingman was called EDITH before: an existing install updates in place, and its data moves from `~/.edith` to `~/.wingman`, where `~/.edith` still leads.

## Install

Windows needs nothing else: the installer downloads Wingman's signed desktop runtime, which contains Node.js. Wingman uses PowerShell 7 when it is installed and Windows PowerShell 5.1 otherwise; where policy blocks 5.1, install PowerShell 7 first (`winget install Microsoft.PowerShell`; see [Installing](docs/installing.md#powershell-7)). macOS and Linux need Node.js 24 or newer (https://nodejs.org). The installers never install Node.js for you.

Windows (PowerShell; Wingman goes in Program Files, so Windows asks for an administrator once):

```
irm https://agent.ascii.computer/install.ps1 | iex
```

macOS and Linux (adds the `wingman` command for the terminal interface):

```
curl -fsSL https://agent.ascii.computer/install.sh | bash
```

The installer verifies the signed release and every file's checksum before installing. On Windows it then downloads and checks the desktop runtime and creates Wingman shortcuts on the Desktop and in the Start Menu. For the beta channel, set `WINGMAN_CHANNEL=beta` first; to install on Windows without an administrator, set `WINGMAN_PER_USER=1` (Wingman then goes in your own folder). On macOS and Linux the desktop app needs an Electron you provide (`WINGMAN_ELECTRON_PATH`).

From a git checkout instead: `npm ci`, then `npm start desktop`. More in [Installing and updating](docs/installing.md).

## Your first chat

1. Open Wingman from its shortcut (or `npm start desktop`). The first launch downloads the desktop runtime (about 158 MB) once.
2. Three short screens set Wingman up: what it is, connecting a model, and how much it should ask (Asks first is chosen for you, or Works on its own; Plans first is in each chat's message box). To connect, choose your service and paste its key, or:
   - **Other server**: any OpenAI-compatible endpoint; enter its base URL without `/chat/completions` (for example `https://example.com/v1`) and its key.
   - **Codex or Claude Code**: install it on this computer and sign in first (`codex login`, or run `claude` once); Wingman uses that sign-in and needs no key. Wingman does not include either program.
   - **I don't have a key**: says what to ask whoever runs your model server for, ready to copy.

   Every option is also in Settings, AI model (Add a provider), and "Set up in Settings instead" goes there from the start.
3. Type what you want done in the message box and press Enter. For example:
   - "Compare the three best-reviewed 27-inch monitors under $300 and summarize the trade-offs."
   - "Every weekday at 8, summarize my unread email." (after signing in to Microsoft 365 under Settings, Accounts)
   - "Rename the photos in my Downloads folder by the date they were taken."
4. Watch the work as it happens: each step shows in the reply, and in Asks first changes wait for your approval (the chip under the message box switches to Works on its own or Plans first).

Type `/` in the message box for the commands. Help, at the foot of the sidebar, has short guides for common tasks and this manual, and works offline.

## Where your data lives

Everything Wingman keeps for you is in `~/.wingman` (`%USERPROFILE%\.wingman` on Windows): configuration, saved conversations, memories, skills, schedules and bots, and its browser profile. Updates never touch it, and uninstalling keeps it unless you ask. Conversations are saved as private plain text, and API keys typed into Wingman are kept in the system's protected store (DPAPI on Windows, the Keychain on macOS, the Secret Service on Linux), with a plain-text copy in `~/.wingman` for now so an older version can still use them (see [Saved API keys](docs/configuration.md#saved-api-keys)). The full list is in [Where Wingman keeps things](docs/files.md); moving it to another computer is `node src/main.js export <folder>` (see [Installing and updating](docs/installing.md#moving-to-another-computer)).

## When something goes wrong

Wingman saves a debug pack to `~/.wingman/debug` whenever something fails. Packs hold metadata only: no credentials, conversation or page content, or tool arguments. `node src/main.js debug --read` shows what the newest one holds before you send it, and `node src/main.js check` tests that the desktop runtime starts. See [Troubleshooting](docs/troubleshooting.md).

## Documentation

- [User guide](docs/guide/README.md): short guides for common tasks, the first pages of the app's Help
- [Desktop app](docs/desktop.md): the window, chats and folders, live work, Wingman's browser, keyboard shortcuts
- [Providers and models](docs/providers.md): API endpoints, Codex and Claude Code sign-ins, load balancing, usage limits
- [Approvals and modes](docs/approvals.md): ask, auto and plan, and approval rules
- [Bots and scheduled tasks](docs/bots-and-schedules.md): scheduling work, bots that learn their job
- [Skills and subagents](docs/skills-and-subagents.md): workflows, learning from your work and documents, subagents, AGENTS.md
- [Web, memory and plans](docs/web-and-memory.md): web search and pages, memory, plans and notes
- [How Wingman recalls related memories](docs/memory-recall.md) and the designs considered
- [Microsoft 365](docs/microsoft-365.md): mail, calendar, contacts, To Do and OneDrive through Microsoft Graph
- [Tools](docs/tools.md): every built-in tool, tool modes, custom tools
- [Context and recovery](docs/context-and-recovery.md): the request budget, compaction, recovery, saved conversations
- [Installing and updating](docs/installing.md): installers, shortcuts, updates, uninstalling, moving computers
- [Deploying in an organization](docs/deploying.md): silent install from Intune or Configuration Manager, detection, updates, silent uninstall, hosts to allow
- [Troubleshooting](docs/troubleshooting.md): debug packs, logs and common problems
- [Where Wingman keeps things](docs/files.md): every file in `~/.wingman`
- [Configuration](docs/configuration.md): every configuration key and environment variable (generated)
- [Commands](docs/commands.md): every slash command (generated)
- [Terminal](docs/terminal.md): the terminal interface, a maintenance tool
- [Maintaining Wingman](docs/maintaining.md): development, tests, built files and releases
- [Releases on GitHub (plan, done)](docs/github-releases-plan.md): how releases moved to GitHub Releases and the website to GitHub Pages, kept for the record

## License

MIT.
