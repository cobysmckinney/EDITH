# Installing and updating

Wingman runs from source. There is no packaged installer or .exe: the desktop app is the pinned Electron runtime. On Windows that runtime also contains the Node.js Wingman runs on, so Windows needs no Node.js at all: the shortcuts start the runtime's `electron.exe` with `src\main.js desktop`, and the `wingman` command runs `src\main.js` with it as Node. On macOS and Linux Wingman runs on Node.js 24 or newer, started by `node src/main.js`. Neither installer nor Wingman ever installs Node.js for you.

## Installing from the website

The one-line commands on https://agent.ascii.computer install the latest release:

Windows (PowerShell; where policy blocks Windows PowerShell 5.1, from [PowerShell 7](#powershell-7)):

```
irm https://agent.ascii.computer/install.ps1 | iex
```

macOS and Linux:

```
curl -fsSL https://agent.ascii.computer/install.sh | bash
```

On Windows, `install.ps1` first gets the desktop runtime in PowerShell, before any JavaScript runs: it uses a copy already unpacked under `Program Files\Wingman\electron` whose `electron.exe` still has the SHA-256 recorded when it was unpacked, or downloads the archive to your temporary folder (about 158 MB, with curl.exe from System32; PowerShell's web client where that fails), and uses it only when its size and SHA-256 match the pin in `install.ps1` (the same pin as `src/desktop/electron-runtime.json`; a test fails when they differ) and Windows finds `electron.exe`'s digital signature valid. It unpacks it with tar.exe under `Program Files\Wingman\electron`, where Wingman looks first, then runs the installer below with that runtime as Node (`ELECTRON_RUN_AS_NODE=1`), which installs Wingman beside it in `Program Files\Wingman\app`.

So all of Wingman is in `Program Files\Wingman`, and no program is kept in your user folder. Windows asks for an administrator once, for those two steps only: an elevated PowerShell (PowerShell 7 from Program Files when it is installed, otherwise Windows PowerShell from System32) copies the runtime archive into `Program Files\Wingman`, checks its size, SHA-256 and signature again and unpacks it, then copies `install.mjs` there and runs it only if it still has the SHA-256 it had when downloaded. The installer's lines are shown as it works. Shortcuts and the `wingman` command are then made for you, as you. A copy of the same runtime that an earlier install unpacked in `%LOCALAPPDATA%\edith-electron` is removed once the shortcuts run the new one (if Wingman is running from it, close Wingman and run the command again).

The installer picks where Wingman goes: for every user (above) when your account is an administrator or Windows can ask for one, otherwise for you alone, and it says so. For you alone, Wingman goes in `%LOCALAPPDATA%\Programs\Wingman` and the runtime in `%LOCALAPPDATA%\edith-electron`, and nothing asks for an administrator; `$env:WINGMAN_PER_USER = '1'` before the command chooses that, and `'0'` chooses every user (Windows asks for an administrator's name and password). Where your organization only allows programs from Program Files, a runtime in your own folder cannot start: the installer removes it and says what to ask IT to run.

Run as an administrator (or as SYSTEM, from a deployment tool), the shortcuts are every user's, the installer exits with 1 when it did not finish, and it records the version in `HKLM\SOFTWARE\Wingman` for deployment tools; see [Deploying in an organization](deploying.md). If the prompt is refused, nothing is installed and the installer says this. A copy you installed in your own folder before keeps being updated there (moving it would break what refers to it); the installer says how to move it: `wingman uninstall`, then the install command again. Another user of the computer runs the same command to get their own shortcuts: the copy under Program Files is shared. On macOS and Linux `install.sh` finds Node.js and stops with instructions if it is missing.

The installer checks the signed channel manifest and the release's source archive against its SHA-256 before running anything from it; the release then installs itself with the same updater code the desktop app uses (every file checked against the manifest, then the dependencies). After that, on Windows, the release's `scripts\install-wingman.ps1` test-starts the desktop runtime and creates Wingman shortcuts on the Desktop and in the Start Menu and the `wingman` command (`wingman.cmd` in `%LOCALAPPDATA%\Microsoft\WindowsApps`, which Windows puts on PATH). Options are environment variables: `WINGMAN_CHANNEL=beta`, `WINGMAN_INSTALL_DIR`, `WINGMAN_PER_USER` (Windows: `1` for your own folder, `0` for every user; above), and `WINGMAN_BIN_DIR` (where the `wingman` command goes; `~/.local/bin` by default on macOS and Linux).

A release from before Windows ran on the runtime's Node.js still sets itself up with Node.js: for one of those, `install.ps1` looks for Node.js 22.13+ only for that last step, and says so when it is missing.

Wingman is installed in `Program Files\Wingman\app` on Windows, with its desktop runtime beside it in `Program Files\Wingman\electron` (in `%LOCALAPPDATA%\Programs\Wingman`, for you only and without administrator rights, with `WINGMAN_PER_USER=1`), `~/Library/Application Support/Wingman` on macOS and `${XDG_DATA_HOME:-~/.local/share}/wingman` on Linux. Your data is in `~/.wingman` (see [Where Wingman keeps things](files.md)). Wingman was called EDITH before: an existing `Programs\EDITH` (or `edith`) install folder keeps being used and is updated in place, and its data moves from `~/.edith` to `~/.wingman` (see [Where Wingman keeps things](files.md#the-folder-before-wingman-271)).

Running the same command again updates that copy, exactly as Settings, Updates does: the newer release goes beside it in `versions/` and starts the next time Wingman starts. That is how a copy used from the terminal (macOS, Linux) is updated; the desktop app also updates itself (below). A copy keeps the channel it follows unless `WINGMAN_CHANNEL` names one. A git checkout is left alone.

### PowerShell 7

On Windows, Wingman runs its PowerShell work (`run_shell`, the installers' steps, updates, uninstalling) in PowerShell 7 (`pwsh.exe`) when it is installed in `Program Files\PowerShell\7`, and otherwise in Windows PowerShell 5.1 (`powershell.exe`, part of Windows). It never starts a `pwsh` from PATH, the Microsoft Store or your own folders, and asks Windows to elevate only one from Program Files or System32. Where policy blocks Windows PowerShell 5.1, Wingman needs PowerShell 7: install it before Wingman, with `winget install --id Microsoft.PowerShell --source winget` or Microsoft's MSI (https://aka.ms/powershell-release?tag=stable), both of which install it for every user under Program Files, and run the install command from PowerShell 7. Neither Wingman nor its installers install PowerShell 7 for you, just as they never install Node.js. The installers run in either PowerShell.

## The desktop runtime

The official Electron runtime (Windows x64) is not kept in git or in the release archives. The first desktop launch downloads it (about 158 MB) from its GitHub Release (`runtime-electron-v44.4.5-signed-8ea7670d94e5`), checks its exact size and SHA-256 against `src/desktop/electron-runtime.json`, unpacks it with Windows' tar.exe (Expand-Archive as a fallback) into `%LOCALAPPDATA%/edith-electron`, and records the SHA-256 of electron.exe there. That is what happens in a checkout that has not been set up; the website installer and a checkout's `scripts\install-wingman.ps1` (below) have already put the runtime under `Program Files/Wingman/electron`, which a launch looks in first. Under Program Files, a newer runtime an update pins goes there too, with the update (below); a copy in your own folder unpacks it in `%LOCALAPPDATA%/edith-electron`. A launch hashes electron.exe again whenever its size or modification time differs from the last time it matched, and unpacks again on a mismatch. `npm install` does not download Electron. On other platforms, set `WINGMAN_ELECTRON_PATH` to an approved Electron executable; it also overrides the runtime on Windows.

The runtime is Electron's official release with its programs and libraries (electron.exe, ffmpeg.dll and the graphics libraries that were unsigned) Authenticode-signed by Wingman's publisher through Azure Artifact Signing; `src/desktop/electron-runtime.json` names the official archive it was built from. Where policy allows only approved programs, IT can allow it by publisher, path or file hash.

## Setting up a checkout

From a git checkout or a copied folder, run `npm ci` once (a developer's step: it needs Node.js and npm), then `npm start desktop` (or `npm start` for the [terminal](terminal.md)). To get shortcuts:

### Windows

From an administrator PowerShell: `pwsh -ExecutionPolicy Bypass -File scripts/install-wingman.ps1` (`powershell` in place of `pwsh` where [PowerShell 7](#powershell-7) is not installed), `scripts/install-wingman.cmd` or `npm run install:windows`; the last two start PowerShell 7 from Program Files when it is installed, otherwise Windows PowerShell 5.1. No Git Bash and no Node.js are needed. Before 27.1 these scripts were named `install-edith.ps1`, `install-edith.cmd` and `install-edith.sh`; those names still work and run the new scripts with the same arguments. Setup is for every user of the computer: the runtime goes under `Program Files/Wingman/electron` (so its path is the same on every computer, and policies such as AppLocker's default rules, which only allow programs from Program Files, can run it) and the shortcuts are everyone's.

`-PerUser` sets it up for you alone, without an administrator (below). It clears the "copied from another computer" mark on the Wingman files; finds the desktop runtime, or downloads it (first run only, unless the vendored bundle brought it), checks its size and SHA-256 against `src/desktop/electron-runtime.json` and its digital signature, and unpacks it; test-starts it (through `src\main.js check`, run by the runtime as Node, which in an updated install checks the runtime the active release pins); then creates Wingman shortcuts on the Desktop and in the Start Menu and the `wingman` command. If node_modules is missing (a git checkout), it says to run `npm ci`. If Windows refuses to start the runtime, setup prints the reason Windows gave (for example "blocked by group policy") and what to do, keeps the shortcuts, and exits with code 2.

The shortcut runs

```
"<runtime>\electron.exe" "<this folder>\src\main.js" desktop
```

starting in your home folder. The launcher then runs in Electron's own process and starts the active release's desktop there; when an update pins a newer runtime, it starts that one instead, and the desktop then points the shortcuts and the `wingman` command at it. A shortcut made before this ran `node.exe ... desktop --detach`: it keeps working while Node.js is installed, and the desktop moves it, and a taskbar pin, over to the runtime the first time it starts (the next update or reinstall brings that release).

Each finished step prints one line. In a console window the running step is a line that redraws: what it is doing, the runtime download's progress, the seconds so far. Redirected output gets the finished steps only, in plain ASCII; npm's or Windows' own words are shown only when a step fails.

Wingman uses the runtime under Program Files automatically, and so does `install.ps1` for every user afterwards. Because every user's shortcut runs Wingman's folder and the runtime, setup refuses either folder when anyone but administrators can change it: put Wingman under Program Files, or use `-PerUser`. Without an administrator PowerShell it stops before doing anything and says so.

Options: `-PerUser` needs no administrator: the runtime goes in `%LOCALAPPDATA%/edith-electron` (unless it is already under Program Files) and the shortcuts are yours alone, from any folder. `-AllUsers` is what setup does without it, accepted so earlier commands keep working. `-Remove` deletes the shortcuts and the `wingman` and `edith` commands (in an installed copy it uninstalls, below): yours and everyone's, the latter from an administrator PowerShell, or only yours with `-PerUser`; `-SkipRuntimeCheck` skips the runtime check; `-Runtime <electron.exe>` uses a runtime that is already checked (`install.ps1` passes the one it verified). `-NoDeps` and `-Node` are accepted and no longer do anything. Re-run it after moving the Wingman folder.

Security tools may watch for `ELECTRON_RUN_AS_NODE`, which Wingman sets to run its own runtime as Node (setup, the `wingman` command, scheduled tasks, the background scheduler). If yours reports it, IT can allow the runtime by its publisher or hash.

### Linux, or Git Bash on Windows

`bash scripts/install-wingman.sh` (or `npm run install:shortcut`) runs `npm ci` if node_modules is missing, then creates a Wingman shortcut on the Desktop and in the Start Menu (Linux: the applications menu). On Windows the desktop moves that shortcut over to the runtime when it starts, as above. The shortcut runs

```
node "<this folder>\src\main.js" desktop --detach
```

(Linux: without `--detach`) starting in your home folder, so shell commands and scratch files stay out of the source tree. With `--detach` the minimized Node console closes once the desktop has started; if it cannot start, the reason opens in a text file (`~/.wingman/logs/desktop-launch-failed.txt`). `npm start desktop` stays attached to its terminal (Ctrl+C stops it). `--remove` deletes the shortcuts; `--no-deps` skips npm ci. Set `WINGMAN_NODE` if node is not on PATH or in the standard Node.js install folder. Re-run it after moving the Wingman folder.

The shortcuts carry Wingman's icon (`src/desktop/icons`). On Windows the desktop also gives the current user's Wingman shortcuts its AppUserModelID, so a taskbar pin starts Wingman again and its notifications show.

### The terminal interface on Windows

`wingman` (`wingman.cmd`; `edith`, its name before Wingman 27.1, is kept beside it and works the same) runs `src\main.js` with the runtime as Node and waits for it, so the [terminal](terminal.md) and every mode (`wingman check`, `wingman debug`, `wingman uninstall`, ...) work without Node.js. Node's standard input is not a console under the runtime, so the terminal reads keys from the console itself (`CONIN$`); piped input is read as it is.

## Updates

Settings, Updates (desktop): Wingman checks the chosen channel (stable or beta) 20 seconds after start and every 4 hours; Check now checks at once. Beta runs whichever of beta and stable is newer. A newer release downloads in the background as one archive, checked against the SHA-256 in the signed manifest, then unpacked and checked file by file against it; dependencies come from a prebuilt archive (`npm ci` only when none fits this platform); a new desktop runtime is downloaded and unpacked before it is needed. The finished release becomes the channel's, so the next launch runs it.

The update line at the foot of the sidebar then says "Wingman 27.2 is ready" with Restart, and Settings, Updates has Restart to update; either starts it now and brings back the open chat, the text in its message box and the side panels. The line never takes the keyboard. Its × hides it for three days; after two days it turns amber, and after seven it has no ×. With a window open Wingman never restarts without your click; with no window open (Wingman in the notification area, nothing working) it restarts into the update by itself. After the restart, a What's new card on the welcome screen shows a few lines from the release notes the update carried, until you dismiss it; All release notes opens Settings, Updates, which shows them in full. On macOS and Linux, a release that needs a newer Node.js than the one Wingman starts on is not downloaded: Settings, Updates says which Node.js it needs, and the update follows once that is installed. Chats still working when you restart finish first (see [Desktop app](desktop.md#closing-the-window-while-chats-work)).

Under Program Files only administrators can change Wingman's folder. With [automatic updates](#automatic-updates-under-program-files) on, a newer release installs there with no prompt. Until then nothing downloads by itself: the update line in the sidebar says a release is available and that an administrator needs to install it, with Install… (Settings, Updates offers Install update too, and the Settings button in the sidebar has a dot until then). Windows asks for an administrator, and `src/main.js update` (the same steps, with the same checks) runs as one; the update line shows its progress, and Restart then starts it.

What the elevated update writes (its output and exit code) goes into a new folder `Program Files\Wingman\.elevated-<id>` that only administrators can change and users can read, never into your temporary folder; the next elevated update removes it. A `WINGMAN_UPDATE_URL` that is not `https://` is refused for it. Switching channel there is done the same way. Only code in folders that only administrators can change runs elevated: the install folder's `src/main.js` on the runtime under Program Files. If nobody approves, nothing changes.

Every Wingman records the release it runs, so an update never removes a release someone is using. No user may add files anywhere in `Program Files\Wingman` (organizations that only allow programs from Program Files would run them), so these records are kept in `%ProgramData%\Wingman\running`, beside the update inbox and protected the same way; `versions\running` in the install folder is a file of the administrator's that names that folder. The next update an administrator approves, `update-task on` or `install.ps1` run as an administrator moves an earlier copy's records there. Elevated steps find Program Files and ProgramData through Windows, never through `%ProgramFiles%` or `%ProgramData%`. A copy an administrator installed outside Program Files keeps its records in `versions\running`, where every user may add them. A copy under Program Files but outside `Program Files\Wingman`, or one whose records folder could not be made, keeps no records; an update there removes no earlier release, since it cannot tell which are in use. `wingman update [--channel stable|beta]` does the same from an administrator's terminal.

### Automatic updates under Program Files

After one administrator approval, updates under Program Files need none: the **Wingman Update** scheduled task (`\Wingman\Update`) installs them as SYSTEM. It is turned on by `install.ps1` when it installs or updates as an administrator, by the first update an administrator approves in Settings, Updates, and by Turn on automatic updates there (Windows asks once). From the command line, as an administrator: `wingman update-task on --runtime-dir "%ProgramFiles%\Wingman\electron"`; `wingman update-task off` removes it, and `wingman update-task status` shows the task, its last run and its inbox.

A copy under Program Files that Wingman 6.4 updated to 27.1 has no task yet. That update ran 6.4's code, which cannot register one, so each update still needs an administrator. Settings, Updates offers Turn on automatic updates: an administrator approves it once, and from then on the task installs updates. An administrator can also run the `update-task on` command above. The upgrade test checks this (#826, `scripts/upgrade-e2e.js`).

What the task is (`src/update/system-task.js`; registered with `schtasks.exe` and an XML definition, no PowerShell):

- It runs as SYSTEM every day at 03:00 (within four hours; a missed run runs when the computer is next on) and 15 minutes after anyone signs in, one run at a time, for at most two hours. Any signed-in user may start it (its security descriptor gives Authenticated Users read and run, as Windows' own tasks do); Settings, Updates starts it when it finds a newer release.
- Its action is `<Windows>\System32\cmd.exe /d /c set ELECTRON_RUN_AS_NODE=1&& set WINGMAN_UPDATE_TASK=1&& "<Program Files>\Wingman\electron\<runtime>\electron.exe" "<Program Files>\Wingman\app\src\main.js" update --runtime-dir "<Program Files>\Wingman\electron"`: the pinned, signed runtime and the install folder's launcher, both under `Program Files\Wingman`, with the only options every release accepts. `<Windows>` is the folder Windows started from, written out in full when the task is registered: like every System32 program Wingman starts as an administrator, cmd.exe is never found through `%SystemRoot%` (#940). Paths outside `Program Files\Wingman`, paths reached through a link or junction, and paths with characters `cmd.exe` would interpret are refused, not escaped.
- It checks the signed manifest and every file's SHA-256 exactly as any update does, and writes how its run goes to `Program Files\Wingman\app\versions\update-task.json`, which every user can read: Settings shows that progress, then Restart to update. A release it staged on its own (daily, or at sign-in) is offered within a minute. After a run that installed a release or found Wingman up to date, it records the version for deployment tools in `HKLM\SOFTWARE\Wingman` (see [Deploying in an organization](deploying.md#detection-rule)).
- An administrator who disables it (`schtasks /change /tn \Wingman\Update /disable`) keeps it disabled: nothing registers it again unless an administrator turns it on. Updates then need an administrator again. A new runtime registers it again for that runtime. The uninstaller removes it.

The update inbox (`src/update/update-inbox.js`): SYSTEM may not get through a proxy that the signed-in user gets through, so the desktop downloads a release's archives for the task into `%ProgramData%\Wingman\inbox`, each checked against the signed manifest before it gets its name (`blob-<sha256>-<id>`), with the channel's signed release information (`envelope-<channel>-<id>.json`). The inbox is made by an administrator or SYSTEM in `Program Files\Wingman` with its permissions set there (Administrators and SYSTEM full control; Users may list it and add files, and change only their own; they cannot add folders), then moved into ProgramData whole and recorded by file ID in the install folder; anything else at that path is moved aside, never used.

The task reads only a plain file with one link and the expected size, copies it into the install folder (which only administrators can change) while hashing it, and the update checks the copy against the signed manifest again, so a file changed after the desktop checked it, a link or a junction is refused. Nothing in the inbox is ever run. It holds at most 2 GB, and the task empties it after a successful update. The task takes release information from the inbox only when it cannot reach the server itself, and only when it is signed and not expired.

Hosts the task reaches as SYSTEM: `agent.ascii.computer` (GitHub Pages), `github.com` and `release-assets.githubusercontent.com`, as above. Where SYSTEM cannot reach them (a proxy that authenticates users), the inbox brings it the files; the runtime is not sent through the inbox, so a release that pins a new runtime needs SYSTEM to reach GitHub.

Not yet checked on a managed computer (#729): these four are what the task relies on, and are recorded here once checked:

1. A task registered with `schtasks /create /xml` whose security descriptor gives Authenticated Users read and run can be started by a standard user with `schtasks /run` (and read with `schtasks /query`).
2. SYSTEM reaches `agent.ascii.computer`, `github.com` and `release-assets.githubusercontent.com` (directly or through the machine's proxy settings).
3. `electron.exe` runs from `Program Files\Wingman\electron` under AppLocker or WDAC as SYSTEM.
4. `ELECTRON_RUN_AS_NODE` passes through `cmd.exe /d /c set ELECTRON_RUN_AS_NODE=1&& "<electron.exe>" "<main.js>" update --runtime-dir "<folder>"`, so the runtime runs as Node and the task waits for it.

On Windows downloads use curl.exe from System32 (Windows' TLS and certificate store, so networks that inspect HTTPS with a company certificate work); without it, Electron's network stack. Wingman also trusts the Windows certificate store for its own HTTPS (model APIs). Chats, settings and memory live in `~/.wingman` and are untouched by updates. A git checkout is updated with git, not here. `WINGMAN_UPDATE_URL` overrides the server (https:// or http://); HTTPS is never redirected to plain HTTP.

Where updates come from: Wingman reads the channel's signed release information from https://agent.ascii.computer/releases/ and downloads the release's files and the dictation model from Wingman's GitHub Releases (`github.com`, which hands the download to `release-assets.githubusercontent.com`). Until a release is published there, it reads the older release tree at https://agent.ascii.computer/content/ instead. Every file is checked against the signed manifest's size and SHA-256, whichever host sent it. A network that filters the web needs to allow `agent.ascii.computer`, `github.com` and `release-assets.githubusercontent.com` (and `objects.githubusercontent.com`, which GitHub used before).

Installed copies accept only releases signed with Wingman's release key, and refuse an expired manifest, so a server cannot hide newer releases by serving an old one. Releases are signed even though HTTPS already authenticates the server: the signature also covers anything that could change the files on the server, and a plain HTTP server has no transport security at all.

### Install layout

The folder the shortcut runs is the launcher. On Windows the shortcut starts it with the desktop runtime, and the active release's desktop then runs in that same process when it pins that runtime. Updates are not copied over it: each release lives in `versions/<commit>`, with `versions/active.json` naming the chosen channel, the stable and beta releases and the release each ran before (`previous`). `src/main.js` starts the active release. When that release fails to start, it starts the one before it instead and says so (the boot guard, `src/update/boot-guard.js`): at once when it does not load or throws while starting, and on the next launch after two desktop starts that never became usable.

It keeps doing so until a newer release is installed or you choose Try again (Settings, Updates). With no earlier release on disk, this folder's own copy runs, which may be older than your data. One stable and one beta release are kept, with the release each ran before, so switching channel needs no download; node_modules sets are shared by lockfile in `versions/modules`. A release that a running Wingman still uses is kept until it exits; others, and desktop runtimes no kept release needs, are removed.

## Uninstalling

```
node src/main.js uninstall [--data] [--yes]
```

(`wingman uninstall` where that command is installed; on Windows also `pwsh -ExecutionPolicy Bypass -File "$env:ProgramFiles\Wingman\app\scripts\install-wingman.ps1" -Remove` (`powershell` where PowerShell 7 is not installed), or the same under `$env:LOCALAPPDATA\Programs\Wingman` for a copy in your own folder) lists what it found, with sizes, and asks once, then removes the shortcuts or applications-menu entry that run this copy, the `wingman` and `edith` commands, the unpacked desktop runtime (`%LOCALAPPDATA%/edith-electron`, shared by every Wingman on the computer and downloaded again when needed) and the install folder. On Windows it runs on that runtime, so the runtime and the commands are removed a few seconds after it ends. `~/.wingman` is kept unless `--data` is given. Node.js is never touched.

On Windows, the parts under Program Files (the install folder in `Program Files\Wingman\app`, the runtime in `Program Files\Wingman\electron`, then `Program Files\Wingman` itself once it is empty), the Wingman Update task, the update inbox and the running-copy records in `%ProgramData%\Wingman` (only when Administrators own each folder and it is not a link) and all-users shortcuts are removed as an administrator: Windows asks once, after you confirm, and they go a few seconds after the command ends (it runs on that runtime). They are shared by every user of the computer, so other users lose Wingman too; the list says so. The elevated step checks each path again itself and removes only those. It removes them without following a link or junction, with a temporary folder only administrators can use (in `Program Files\Wingman`, removed after).

Run as an administrator itself (an elevated window, or SYSTEM from a deployment tool), the uninstall keeps your own folders: the data folder, even with `--data`, and the desktop runtime in `%LOCALAPPDATA%`. Your other programs could change them while an administrator's removal goes through them, so delete them from a window that is not an administrator's. A copy installed in your own profile is not removed as an administrator at all.

If nobody approves, or for an administrator's copy somewhere else, they are listed with the command that removes them. It refuses in a git checkout, and while Wingman runs (the app, chats finishing in the background, the terminal or the scheduler). `install-wingman.ps1 -Remove [-Data]` and `install-wingman.sh --remove [--data]` run it in an installed copy (a copy first installed before 27.1 has these scripts under their earlier names, `install-edith.ps1` and `install-edith.sh`). Electron's own cache (`%APPDATA%/Electron`) is left in place, since other Electron apps run from source may share it.

## Moving to another computer

```
node src/main.js export <folder> [--with-keys]
node src/main.js import <folder> [--replace]
```

(`wingman export <folder>` and `wingman import <folder>` where that command is installed, which is how to run them on Windows: an installed copy there has no Node.js; also Settings, Tools and folders, Move to another computer). `export` writes a new or empty folder: `edith-export.json` (Wingman version, date, what it holds) and `edith-data/` with your memories, skills with their history and versions, custom tools, subagents, scripts, saved and recovered conversations, `schedule.json` and bot notebooks with their run reports, permission rules, usage totals, the host inventory, browser bookmarks, the browser history (`browser-visits.json`: addresses and titles of the pages visited in Wingman's browser, nothing else), the desktop preferences (`desktop-preferences.json`, which hold no secrets), and config and `providers.json` with every API key removed. `--with-keys` keeps the keys, in plain text: keep the folder private.

It never copies the Microsoft 365 sign-in (`graph/`, encrypted for one Windows account), the browser profile with its cookies and site data, host credentials, `connections.json` (never read), logs, debug packs, the search index, downloads, attachments, the dictation model, health baselines, change records, locks or background records. There is no archive format: copy the folder however you like.

`import` refuses while Wingman runs, and changes nothing when this computer already has data for any of those entries unless `--replace` is given; what `--replace` replaces is moved to `~/.wingman/import-backup-<time>`, not deleted. The browser history and the desktop preferences are checked as Wingman reads them and written the way Wingman saves them; one that cannot be read is left out, and the import says so. Wingman 6.4 does not read either file, and its import leaves them out of a newer export. It ends with what to redo here: API keys, the Microsoft 365 sign-in, browser sign-ins, host credentials, and scheduled tasks whose folder does not exist on this computer. In the desktop app, Import… shows what an export holds and the command to run once Wingman is closed; on Windows that command is for PowerShell and runs the desktop runtime's own Node.js.

To carry a whole copy to a computer without internet access to the website, see the vendored bundle in [Maintaining Wingman](maintaining.md#vendored-bundle).
