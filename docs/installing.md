# Installing and updating

Wingman runs from source with Node.js 22.13 or newer. There is no packaged installer or .exe: the desktop app is the pinned Electron runtime, started by `node src/main.js desktop`. Neither installer nor Wingman ever installs Node.js for you.

## Installing from the website

The one-line commands on https://agent.ascii.computer install the latest release:

Windows (PowerShell):

```
irm https://agent.ascii.computer/install.ps1 | iex
```

macOS and Linux:

```
curl -fsSL https://agent.ascii.computer/install.sh | bash
```

They find Node.js and stop with instructions if it is missing. The installer checks the signed channel manifest and the release's source archive against its SHA-256 before running anything from it; the release then installs itself with the same updater code the desktop app uses (every file checked against the manifest, then the dependencies). After that, the installer (on Windows) verifies and test-starts the desktop runtime and creates Wingman shortcuts on the Desktop and in the Start Menu. Options are environment variables: `EDITH_CHANNEL=beta`, `EDITH_INSTALL_DIR`, and on macOS and Linux `EDITH_BIN_DIR` (where the `edith` command goes, `~/.local/bin` by default).

Wingman is installed for you only, without administrator rights, in `%LOCALAPPDATA%\Programs\Wingman` on Windows, `~/Library/Application Support/Wingman` on macOS and `${XDG_DATA_HOME:-~/.local/share}/wingman` on Linux. Your data is in `~/.edith` (see [Where Wingman keeps things](files.md)). Wingman was called EDITH before: an existing `Programs\EDITH` (or `edith`) install folder keeps being used and is updated in place, and its data stays in `~/.edith`.

Running the same command again updates that copy, exactly as Settings, Updates does: the newer release goes beside it in `versions/` and starts the next time Wingman starts. That is how a copy used from the terminal (macOS, Linux) is updated; the desktop app also updates itself (below). A copy keeps the channel it follows unless `EDITH_CHANNEL` names one. A git checkout is left alone.

## The desktop runtime

The official Electron runtime (Windows x64) is not kept in git or in releases. The first desktop launch downloads it (about 158 MB) from https://agent.ascii.computer/content/electron/, checks its exact size and SHA-256 against `src/desktop/electron-runtime.json`, unpacks it with Windows' tar.exe (Expand-Archive as a fallback) into `%LOCALAPPDATA%/edith-electron`, and records the SHA-256 of electron.exe there. A launch hashes electron.exe again whenever its size or modification time differs from the last time it matched, and unpacks again on a mismatch. `npm install` does not download Electron. On other platforms, set `EDITH_ELECTRON_PATH` to an approved Electron executable; it also overrides the runtime on Windows.

The runtime is Electron's official release with its programs and libraries (electron.exe, ffmpeg.dll and the graphics libraries that were unsigned) Authenticode-signed by Wingman's publisher through Azure Artifact Signing; `src/desktop/electron-runtime.json` names the official archive it was built from. Where policy allows only approved programs, IT can allow it by publisher, path or file hash.

## Setting up a checkout

From a git checkout or a copied folder, run `npm ci` once, then `npm start desktop` (or `npm start` for the [terminal](terminal.md)). To get shortcuts:

### Windows

`scripts/install-edith.cmd` (double-click), `powershell -ExecutionPolicy Bypass -File scripts/install-edith.ps1`, or `npm run install:windows`. No Git Bash is needed. It clears the "copied from another computer" mark on the Wingman files, runs `npm ci --omit=dev` if node_modules is missing, downloads (first run only), verifies, unpacks and test-starts the desktop runtime, then creates Wingman shortcuts on the Desktop and in the Start Menu. If Windows refuses to start the runtime, setup prints the reason Windows gave (for example "blocked by group policy") and what to do, keeps the shortcuts, and exits with code 2.

Each finished step prints one line. In a console window the running step is a line that redraws: what it is doing, the runtime download's progress, the seconds so far. Redirected output gets the finished steps only, in plain ASCII; npm's or Windows' own words are shown only when a step fails.

Options: `-AllUsers` (administrator) unpacks the runtime under Program Files/EDITH/electron and creates shortcuts for every user, for policies (such as AppLocker's default rules) that only allow programs from Program Files; Wingman uses that copy automatically. Because every user's shortcut then runs Wingman's folder and node.exe, `-AllUsers` refuses either folder when anyone but administrators can change it (put both under Program Files). `-Remove` deletes the shortcuts (in an installed copy it uninstalls, below); `-NoDeps` skips npm ci; `-SkipRuntimeCheck` skips the runtime check; `-Node <path>` picks node.exe. Re-run it after moving the Wingman folder.

### Linux, or Git Bash on Windows

`bash scripts/install-edith.sh` (or `npm run install:shortcut`) runs `npm ci` if node_modules is missing, then creates a Wingman shortcut on the Desktop and in the Start Menu (Linux: the applications menu). The shortcut runs

```
node "<this folder>\src\main.js" desktop --detach
```

(Linux: without `--detach`) starting in your home folder, so shell commands and scratch files stay out of the source tree. With `--detach` the minimized Node console closes once the desktop has started; if it cannot start, the reason opens in a text file (`~/.edith/logs/desktop-launch-failed.txt`). `npm start desktop` stays attached to its terminal (Ctrl+C stops it). `--remove` deletes the shortcuts; `--no-deps` skips npm ci. Set `EDITH_NODE` if node is not on PATH or in the standard Node.js install folder. Re-run it after moving the Wingman folder.

The shortcuts carry Wingman's icon (`src/desktop/icons`). On Windows the desktop also gives the current user's Wingman shortcuts its AppUserModelID, so a taskbar pin starts Wingman again and its notifications show.

## Updates

Settings, Storage and updates (desktop): Wingman checks the chosen channel (stable or beta) 20 seconds after start and every 4 hours; Check now checks at once. Beta runs whichever of beta and stable is newer. A newer release downloads in the background as one archive, checked against the SHA-256 in the signed manifest, then unpacked and checked file by file against it; dependencies come from a prebuilt archive (`npm ci` only when none fits this platform); a new desktop runtime is downloaded and unpacked before it is needed. The finished release becomes the channel's, so the next launch runs it; "Restart to update" starts it now. Chats still working when you restart finish first (see [Desktop app](desktop.md#closing-the-window-while-chats-work)).

On Windows downloads use curl.exe from System32 (Windows' TLS and certificate store, so networks that inspect HTTPS with a company certificate work); without it, Electron's network stack. Wingman also trusts the Windows certificate store for its own HTTPS (model APIs). Chats, settings and memory live in `~/.edith` and are untouched by updates. A git checkout is updated with git, not here. `EDITH_UPDATE_URL` overrides the server (https:// or http://); HTTPS is never redirected to plain HTTP.

Installed copies accept only releases signed with Wingman's release key, and refuse an expired manifest, so a server cannot hide newer releases by serving an old one. Releases are signed even though HTTPS already authenticates the server: the signature also covers anything that could change the files on the server, and a plain HTTP server has no transport security at all.

### Install layout

The folder the shortcut runs is the launcher. Updates are not copied over it: each release lives in `versions/<commit>`, with `versions/active.json` naming the chosen channel and the stable and beta releases. `src/main.js` starts the active release (and this folder's own copy if that release cannot load). One stable and one beta release are kept, so switching channel needs no download; node_modules sets are shared by lockfile in `versions/modules`. A release that a running Wingman still uses is kept until it exits; others, and desktop runtimes no kept release needs, are removed.

## Uninstalling

```
node src/main.js uninstall [--data] [--yes]
```

(`edith uninstall` where that command is installed; on Windows `node "$env:LOCALAPPDATA\Programs\Wingman\src\main.js" uninstall` in PowerShell) lists what it found, with sizes, and asks once, then removes the shortcuts or applications-menu entry that run this copy, the `edith` command, the unpacked desktop runtime (`%LOCALAPPDATA%/edith-electron`, shared by every Wingman on the computer and downloaded again when needed) and the install folder. `~/.edith` is kept unless `--data` is given. Node.js is never touched. A runtime under Program Files (`-AllUsers`) and all-users shortcuts are listed as needing an administrator. It refuses in a git checkout, and while Wingman runs (the app, chats finishing in the background, the terminal or the scheduler). `install-edith.ps1 -Remove [-Data]` and `install-edith.sh --remove [--data]` run it in an installed copy. Electron's own cache (`%APPDATA%/Electron`) is left in place, since other Electron apps run from source may share it.

## Moving to another computer

```
node src/main.js export <folder> [--with-keys]
node src/main.js import <folder> [--replace]
```

(also Settings, Storage and updates, Move to another computer). `export` writes a new or empty folder: `edith-export.json` (Wingman version, date, what it holds) and `edith-data/` with your memories, skills with their history and versions, custom tools, subagents, scripts, saved and recovered conversations, `schedule.json` and bot notebooks with their run reports, permission rules, usage totals, the host inventory, and config and `providers.json` with every API key removed. `--with-keys` keeps the keys, in plain text: keep the folder private.

It never copies the Microsoft 365 sign-in (`graph/`, encrypted for one Windows account), the browser profile with its cookies and site data, host credentials, `connections.json` (never read), logs, debug packs, the search index, downloads, attachments, the dictation model, health baselines, change records, locks or background records. There is no archive format: copy the folder however you like.

`import` refuses while Wingman runs, and changes nothing when this computer already has data for any of those entries unless `--replace` is given; what `--replace` replaces is moved to `~/.edith/import-backup-<time>`, not deleted. It ends with what to redo here: API keys, the Microsoft 365 sign-in, browser sign-ins, host credentials, and scheduled tasks whose folder does not exist on this computer. In the desktop app, Import… shows what an export holds and the command to run once Wingman is closed.

To carry a whole copy to a computer without internet access to the website, see the vendored bundle in [Maintaining Wingman](maintaining.md#vendored-bundle).
