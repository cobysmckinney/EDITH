# Where Wingman keeps things

<!-- help: administrators -->

Everything Wingman stores for you is in `~/.wingman` (on Windows, `%USERPROFILE%\.wingman`). Updates never change what is in it, uninstalling keeps it unless you ask, and `node src/main.js export` copies what can move to another computer (see [Installing and updating](installing.md#moving-to-another-computer)). Settings, Tools and folders shows how much is in use.

## The folder before Wingman 27.1

Before Wingman 27.1 the folder was `~/.edith`. Wingman 27.1 renames it to `~/.wingman` the first time it starts with no other Wingman running, and leaves `~/.edith` behind as a link to it (a junction on Windows, a symbolic link on macOS and Linux). Nothing is copied: it is the same folder under its new name. A new install starts in `~/.wingman` and gets the same `~/.edith` link, so every copy ends the same way; if the link cannot be made, the data is in `~/.wingman` all the same and the next start makes it. Through the link, an earlier release you go back to, and anything that saved a path under the old name, still find everything. The folder stays where it is, and Wingman tries again at its next start, when any of its files is in use, when it is on another drive than your home folder or synced by OneDrive, or when a `~/.wingman` that is not Wingman's is already there. A folder chosen with `WINGMAN_HOME` is never moved. `~/.wingman` holds a file named `.wingman-data`, by which Wingman knows it as its own: do not delete it.

`wingman data-folder` says where your data is. For support, `wingman data-folder --revert` (with Wingman closed) moves it back to `~/.edith` and leaves a link at `~/.wingman`; Wingman then leaves it there until `wingman data-folder --move`. `wingman uninstall --data` removes the link itself, never what it points to, then the folder.

## What is in it

| Path | What it holds |
| --- | --- |
| `config` | Your configuration, `KEY=value` lines; see [Configuration](configuration.md). API keys typed into Wingman are kept in the protected store, with a plain-text copy here for now (see [Saved API keys](configuration.md#saved-api-keys)). |
| `providers.json` | Saved model providers, with a plain-text copy of their keys for now. Owner-only; never sent to the window or put in debug packs. |
| `keys/` | Saved API keys in the protected store on Windows (DPAPI), and `index.json`, which lists them without the keys; see [Saved API keys](configuration.md#saved-api-keys). |
| `approvals.json` | Optional approval rules; see [Approvals and modes](approvals.md#approval-rules). |
| `sessions/` | Saved conversations and recovery checkpoints, private plain text; see [Context and recovery](context-and-recovery.md). |
| `index/` | The History listing and the `session_search` index. |
| `memory/` | Memories, one Markdown file each. |
| `skills/` | Personal and learned skills, with `.history` (earlier versions) and `.archive` (curated away). |
| `tools/` | Custom JavaScript tools; see [Tools](tools.md#custom-tools). |
| `subagents/` | Personal subagents and `settings.json`; see [Skills and subagents](skills-and-subagents.md#subagents). |
| `schedule.json`, `schedule-runs/`, `scheduler.lock` | Scheduled tasks and bots, their run reports, and the runner lock. |
| `run/` | On macOS and Linux, the sockets of the scheduler's leases: one is connectable only while the process holding it runs. On Windows they are named pipes and leave no files. |
| `bots/<id>.md`, `<id>.previous.md`, `<id>.history` | Each bot's notebook, its previous version and its last 30 versions. |
| `bots/<id>.chat.json` | What was said in the bot's chat that its notebook has not taken in yet. Removed once it has. |
| `bots/<id>.reported` | The newest run whose report the bot's chat was given. |
| `graph/token.bin`, `graph/account.json` | The Microsoft 365 sign-in, encrypted with DPAPI (Windows), and a summary without secrets; see [Microsoft 365](microsoft-365.md). |
| `artifacts/` | Documents Wingman created as artifacts when no other place was given. Wingman never removes them; delete what you no longer need. |
| `browser/` | The profile of Wingman's own browser: cookies, site data and cache of the sites you signed in to there. "Clear browsing data" in the Browser panel empties it. Never read by Wingman's tools or put in debug packs. |
| `bookmarks.json` | The pages saved for later in Wingman's browser, by you or by Wingman: addresses, titles and notes. "Clear browsing data" leaves it. |
| `attachments/` | Copies of attached files, by day (removed after 90 days). |
| `downloads/` | Documents `web_fetch` and Microsoft 365 saved for `extract_document`. |
| `outputs/` | Full copies of results too large to show. |
| `tool-results/<chat>/` | Tool results too long to send whole (over 12,000 characters), one folder per chat, which Wingman reads back in parts. Deleted with the chat; a chat's folder keeps at most 32 MB and the whole at most 256 MB, oldest first. Never put in debug packs or sent out of the computer. |
| `usage.json` | Daily token and cost totals. |
| `logs/`, `debug/` | The metadata-only event log and saved debug packs; see [Troubleshooting](troubleshooting.md). |
| `crashes/` | Crash dumps of the desktop app's processes, newest 10 kept. Never uploaded; they hold process memory, so share one only on purpose. See [Troubleshooting](troubleshooting.md). |
| `background` | Chat and recovery ids of chats finishing without a window. |
| `connections.json` | Legacy only: the retired Microsoft connector's tokens, if present. Never opened by Wingman and refused to the model's file tools. |
| `notes.md` | Legacy only: old notes, no longer sent with requests; Settings offers to import them into AGENTS.md. |

Outside `~/.wingman`:

- `AGENTS.md` in a workspace (and the folders above it): project guidance; see [Skills and subagents](skills-and-subagents.md#project-guidance-agentsmd).
- `%ProgramFiles%/Wingman`: all of Wingman, shared by every user of the computer. `app` is the program, where the website installer puts it (it asks for an administrator once); `electron` is the unpacked desktop runtime.
- `%LOCALAPPDATA%/Programs/Wingman` and `%LOCALAPPDATA%/edith-electron`: the program and the runtime where they were installed for you only: an install with `WINGMAN_PER_USER=1`, a copy installed before Wingman went under Program Files, or (the runtime) a checkout set up with `-PerUser` or started without setup.
- The install folder: the program itself, with each release under `versions/` (see [Installing and updating](installing.md#install-layout)).
