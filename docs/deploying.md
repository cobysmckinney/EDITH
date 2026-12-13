# Deploying Wingman in an organization

<!-- help: administrators -->

How an organization's IT installs Wingman on Windows computers: on one computer at the desk, or silently from a deployment tool such as Microsoft Intune (a Win32 app) or Configuration Manager; how the tool detects it; how it is updated and removed. On macOS and Linux, see [Installing and updating](installing.md).

Wingman has no administrator policy layer: there are no registry or Group Policy settings that lock its options. Each user's settings, chats, keys and data are their own, in `%USERPROFILE%\.wingman`. Nothing here installs Node.js: the desktop runtime Wingman runs on contains it. PowerShell is only ever started by its full path, from `Program Files\PowerShell\7` or `System32`.

## Hosts to allow

A network that filters the web must allow these hosts, over HTTPS, for installs and updates:

- `agent.ascii.computer`: the install script, the installer and the signed release information;
- `github.com`: the releases and the desktop runtime (GitHub Releases);
- `release-assets.githubusercontent.com` and `objects.githubusercontent.com`: where `github.com` sends those downloads.

Everything downloaded is checked before it is used: the release information's Ed25519 signature, and each file's size and SHA-256 from it; the desktop runtime's SHA-256 against its pin and its digital signature.

## Where Wingman goes

The install script (`install.ps1`) picks the mode:

- **For every user** when the account running it is an administrator: it runs as one (an elevated window, or SYSTEM from a deployment tool), or Windows can ask for one (UAC). Everything is in `C:\Program Files\Wingman`: the desktop runtime in `electron`, Wingman in `app`. Run as an administrator or SYSTEM, the shortcuts are every user's (the Public Desktop and the Start Menu for all users).
- **For this user alone** when the account cannot be an administrator: `%LOCALAPPDATA%\Programs\Wingman`, with the desktop runtime in `%LOCALAPPDATA%\edith-electron`. No administrator is needed.

`WINGMAN_PER_USER=1` forces an install for this user alone; `WINGMAN_PER_USER=0` forces one for every user, and Windows then asks for an administrator's name and password.

Where a policy allows programs only from Program Files and Windows (AppLocker's or Software Restriction Policies' default rules), a desktop runtime in a user's own folder cannot start. The install script then removes it and stops with:

```
Your organization only allows programs from Program Files.
Ask IT to run, in PowerShell as an administrator:
  irm https://agent.ascii.computer/install.ps1 | iex
```

Where App Control for Business blocks it, the message asks IT to allow the runtime by its publisher (its digital signature), or to run the same command.

## On one computer

In PowerShell, run as an administrator:

```
irm https://agent.ascii.computer/install.ps1 | iex
```

It installs for every user, with every user's shortcuts. Where the network refuses PowerShell's web client, `curl.exe -fsSL https://agent.ascii.computer/install.ps1 | Out-String | iex` works the same way.

## Silent install from a deployment tool

Download `https://agent.ascii.computer/install.ps1` into the package's folder (for Intune, the folder you wrap as a `.intunewin` file). The script needs nothing else: it downloads the rest when it runs. It must run as SYSTEM (Intune: Install behavior **System**), in 64-bit PowerShell: a 32-bit PowerShell sees `Program Files (x86)` and the 32-bit registry, so the script stops there and says so.

Intune runs install commands as a 32-bit program, so the command starts 64-bit Windows PowerShell through `Sysnative`:

```
%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\install.ps1
```

Configuration Manager (with "Run installation and uninstall program as 32-bit process on 64-bit clients" off):

```
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\install.ps1
```

Where Windows PowerShell 5.1 is blocked, use PowerShell 7 from its own folder (from either tool):

```
"%ProgramW6432%\PowerShell\7\pwsh.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\install.ps1
```

Options are environment variables, so a command that sets one starts the script itself, for example the beta channel:

```
%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$env:WINGMAN_CHANNEL = 'beta'; & .\install.ps1; exit $LASTEXITCODE"
```

The exit code is **0** when Wingman is installed, updated or already up to date, and **1** when it is not, or when the desktop runtime would not start once installed; the reason is in the output. Nothing is left half installed: a copy is moved into place in one step.

As SYSTEM it installs Wingman and its runtime under `C:\Program Files\Wingman`, creates the shortcuts for every user, records the version for detection and turns on the [update task](#updates). Each user's data folder is made the first time they open Wingman. The `wingman` terminal command, a maintenance tool, is not created for each user.

## Detection rule

A copy installed for every user records the version it runs in the registry:

- Key: `HKEY_LOCAL_MACHINE\SOFTWARE\Wingman` (`HKLM\SOFTWARE\Wingman`), the 64-bit registry
- Value: `Version` (a string such as `27.1.0`)

In Intune, use a registry detection rule on that key and value with "Value exists" (or a string comparison when a deployment must bring a given version). In Configuration Manager, a Registry setting in HKEY_LOCAL_MACHINE, key `SOFTWARE\Wingman`, value `Version`, without "associated with a 32-bit application on 64-bit systems".

The install script writes it after it installs or updates a copy under Program Files, or finds one already up to date; the Wingman Update task (below) writes it after each run that installs a release or finds the copy up to date, an update installed from Settings, Updates writes it too, and uninstalling removes it. A copy in a user's own folder has none. A copy installed before Wingman 27.1, or last updated by one, has no value until the install script, the update task or an update from 27.1 or later runs on it.

## Updates

A copy for every user keeps itself up to date with the **Wingman Update** scheduled task (`\Wingman\Update`): it runs as SYSTEM every day at 03:00 (within four hours; a missed run runs when the computer is next on) and 15 minutes after anyone signs in, and installs each new release with no prompt for anyone. The newer release is installed beside the running one and starts the next time Wingman does, so nobody's open window is interrupted; Settings, Updates offers Restart to update. The task checks the release information's signature and every file's SHA-256 exactly as the install script does, keeps the channel the copy follows, and records the version for detection after each run. It needs SYSTEM to reach the [hosts above](#hosts-to-allow); where a proxy lets only signed-in users through, a user's Wingman downloads the release into the task's inbox (`%ProgramData%\Wingman\inbox`) and the task checks it there. [Installing and updating](installing.md#automatic-updates-under-program-files) describes the task and the inbox in full.

The install script turns the task on whenever it runs as an administrator or as SYSTEM, so a deployment tool's install needs nothing more. To turn it on for a copy that has none yet (installed before Wingman 27.1, or updated from 6.4), run the install command again as SYSTEM, or run as an administrator or SYSTEM:

```
%SystemRoot%\System32\cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "%ProgramW6432%\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe" "%ProgramW6432%\Wingman\app\src\main.js" update-task on --runtime-dir "%ProgramW6432%\Wingman\electron""
```

`update-task off` (same command) removes the task; computers then need the install command, run again as SYSTEM, to update, or an administrator's approval in Settings, Updates. A task an administrator disabled (`schtasks /change /tn \Wingman\Update /disable`) stays disabled: nothing turns it on again unless an administrator asks. `update-task status` prints the task, its last run and its inbox.

## Silent uninstall

As SYSTEM (or as an administrator), the copy for every user removes itself:

```
%SystemRoot%\System32\cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "%ProgramW6432%\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe" "%ProgramW6432%\Wingman\app\src\main.js" uninstall --yes"
```

It runs Wingman's own `uninstall` on the desktop runtime under Program Files (the folder name holds the runtime's version and the start of its SHA-256). It removes the install folder, the desktop runtime under Program Files, every user's shortcuts, the Wingman Update task and its inbox, and the detection value, a few seconds after it ends. Each user's data in `%USERPROFILE%\.wingman` is kept. While any Wingman runs on the computer it removes nothing and exits with 1, so run it again later. A copy a user installed in their own folder is theirs: it stays.

## Without the website

For a computer that cannot reach the hosts above, the vendored bundle carries Wingman's source and its desktop runtime; it still needs Node.js and the npm registry for its dependencies. It is set up with `scripts\install-wingman.cmd` from an administrator prompt and has no detection value. See [Maintaining Wingman](maintaining.md#vendored-bundle).
