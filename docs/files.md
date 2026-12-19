# Where Orion keeps things

<!-- help: administrators -->

Run `orion data-folder` to find the folder on this computer. A new installation stores its settings, schedules and history in `~/.orion` (on Windows, `%USERPROFILE%\.orion`). Open Settings, Tools and folders to check space usage. Uninstalling keeps these files unless you ask to remove them. See [Moving to another computer](installing.md#moving-to-another-computer) for export and import.

## Data folders on upgrade

Orion keeps a marked `~/.wingman` folder in place. If you only have `~/.edith`, Orion renames it to `~/.orion` when no other copy is using it. A link at `~/.edith` lets older releases and saved paths find the same files. New installations get this link too. On Windows it’s a junction. On macOS and Linux it’s a symbolic link.

Orion leaves the folder alone when a file is busy, the folder is on a different drive or synced by OneDrive, or another program already has a folder with the new name. Keep the marker file (`.orion-data` or `.wingman-data`) so Orion recognizes its own folder. An absolute path in `ORION_HOME` takes precedence over `WINGMAN_HOME`. Orion never moves or uninstalls data in an override folder.

For support, close Orion and run `orion data-folder --revert` to move the folder back to `~/.edith` and leave a link at the previous location. It stays there until you run `orion data-folder --move`. When you explicitly choose to remove data, `orion uninstall --data` removes links before the data folder.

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
