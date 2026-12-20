# Where Orion keeps things

<!-- help: administrators -->

Run `orion data-folder` to find the folder on this computer. A new installation stores its settings, schedules and conversations in `~/.orion` (on Windows, `%USERPROFILE%\.orion`). Open Settings, Data and transfer to check space usage. Uninstalling keeps these files unless you ask to remove them. See [Moving to another computer](installing.md#moving-to-another-computer) for export and import.

## Data folders on upgrade

Orion keeps a marked `~/.wingman` folder in place. If you only have `~/.edith`, Orion renames it to `~/.orion` when no other copy is using it. A link at `~/.edith` lets older releases and saved paths find the same files. New installations get this link too. On Windows it’s a junction. On macOS and Linux it’s a symbolic link.

Orion leaves the folder alone when a file is busy, the folder is on a different drive or synced by OneDrive, or another program already has a folder with the new name. Keep the marker file (`.orion-data` or `.wingman-data`) so Orion recognizes its own folder. An absolute path in `ORION_HOME` takes precedence over `WINGMAN_HOME`. Orion never moves or uninstalls data in an override folder.

For support, close Orion and run `orion data-folder --revert` to move the folder back to `~/.edith` and leave a link at the previous location. It stays there until you run `orion data-folder --move`. When you explicitly choose to remove data, `orion uninstall --data` removes links before the data folder.

## What is in it

| Path | What it holds |
| --- | --- |
| `config` | Your configuration, `KEY=value` lines; see [Configuration](configuration.md). API keys typed into Orion are kept in the protected store, with a plain-text copy here for now (see [Saved API keys](configuration.md#saved-api-keys)). |
| `providers.json` | Saved model providers, with a plain-text copy of their keys for now. Owner-only; never sent to the window or put in debug packs. |
| `keys/` | Saved API keys in the protected store on Windows (DPAPI), and `index.json`, which lists them without the keys; see [Saved API keys](configuration.md#saved-api-keys). |
| `approvals.json` | Optional [approval rules](approvals.md#approval-rules). |
| `desktop-preferences.json` | Desktop preferences including bot shapes, colors and animation. Open the updated app once before exporting to bring over choices saved by older versions. |
| `sessions/` | Saved conversations and recovery checkpoints, private plain text; see [Context and recovery](context-and-recovery.md). |
| `file-undo/` | [File change history](guide/undo-something.md#undo-a-file-change) and private, unencrypted restore copies, kept locally for up to seven days. Scheduled runs by specialists skip file undo. Copies stay out of exports and diagnostics. |
| `index/` | A cached session listing and search index. Each bot can recall its own conversations and scheduled work. |
| `memory/` | Orion’s memories, one Markdown file each. |
| `skills/` | Orion’s personal and learned skills. The `.history` folder keeps earlier versions and `.archive` holds retired skills. |
| `learning/` | Orion’s suggestions, undo records and skill usage counts, plus the daily review count for all bots. |
| `tools/` | Custom JavaScript tools; see [Tools](tools.md#custom-tools). |
| `subagents/` | Personal subagents and `settings.json`; see [Skills and subagents](skills-and-subagents.md#subagents). |
| `schedule.json`, `schedule-runs/`, `scheduler.lock` | Scheduled tasks and bots, their run reports, and the runner lock. |
| `run/` | On macOS and Linux, the sockets of the scheduler's leases: one is connectable only while the process holding it runs. On Windows they are named pipes and leave no files. |
| `bots/<id>.md`, `<id>.previous.md`, `<id>.history` | Each bot's notebook, its previous version and its last 30 versions. |
| `bots/<id>.chat.json` | What was said in the bot's chat that its notebook has not taken in yet. Removed once it has. |
| `bots/<id>.reported` | The newest run whose report the bot's chat was given. |
| `bots/<id>/skills/`, `bots/<id>/memory/`, `bots/<id>/learning/` | The bot’s own skills, memories and learning records. Deleting the bot removes these folders. Saved conversations keep their original owner. |
| `graph/token.bin`, `graph/account.json` | The Microsoft 365 sign-in, encrypted with DPAPI (Windows), and a summary without secrets; see [Microsoft 365](microsoft-365.md). |
| `artifacts/` | Documents Orion created as artifacts when no other place was given. Orion never removes them; delete what you no longer need. |
| `browser/` | Orion’s browser profile and separate bot profiles under `bots/`. Each keeps its own cookies, site data and cache. **Clear browsing data** in Browser clears the selected profile. The contents stay out of tool results and debug packs. |
| `bookmarks.json` | The pages saved for later in Orion's browser, by you or by Orion: addresses, titles and notes. "Clear browsing data" leaves it. |
| `attachments/` | Copies of attached files, by day (removed after 90 days). |
| `downloads/` | Documents `web_fetch` and Microsoft 365 saved for `extract_document`. |
| `outputs/` | Full copies of results too large to show. |
| `tool-results/<chat>/` | Tool results too long to send whole (over 12,000 characters), one folder per chat, which Orion reads back in parts. Deleted with the chat; a chat's folder keeps at most 32 MB and the whole at most 256 MB, oldest first. Never put in debug packs or sent out of the computer. |
| `usage.json` | Daily token and cost totals. |
| `logs/`, `debug/` | The metadata-only event log and saved debug packs; see [Troubleshooting](troubleshooting.md). |
| `crashes/` | Crash dumps of the desktop app's processes, newest 10 kept. Never uploaded; they hold process memory, so share one only on purpose. See [Troubleshooting](troubleshooting.md). |
| `background` | Chat and recovery ids of chats finishing without a window. |
| `connections.json` | Legacy only: the retired Microsoft connector's tokens, if present. Never opened by Orion and refused to the model's file tools. |
| `notes.md` | Notes from earlier versions. Orion keeps the file and no longer sends it with requests. |

Outside `~/.orion`:

- `%ProgramFiles%/Wingman` holds the shared Windows installation. The existing path keeps the approved runtime and deployment policy working. The installer places Orion in `app` and the runtime in `electron`.
- `%LOCALAPPDATA%/Programs/Orion` and `%LOCALAPPDATA%/edith-electron`: the program and the runtime where they were installed for you only: an install with `ORION_PER_USER=1`, a copy installed before Orion went under Program Files, or (the runtime) a checkout set up with `-PerUser` or started without setup.
- The install folder: the program itself, with each release under `versions/` (see [Installing and updating](installing.md#install-layout)).
