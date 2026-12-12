# Maintaining Wingman

For people who change Wingman itself. [AGENTS.md](../AGENTS.md) is the rulebook: architecture, security rules and product direction. Product direction in one line: Wingman is a general-purpose personal and workflow agent (browser work, research, inbox and admin tasks, reusable skills, continuity across sessions); coding is a capability, not the default task.

## Working from a checkout

Node.js 22.13 or newer. Run `npm ci` once, then:

| Command | What it does |
| --- | --- |
| `npm start desktop` | The desktop app (`node src/main.js desktop`). |
| `npm start` | The terminal interface. |
| `npm start scheduler` | The headless scheduler. |
| `npm run debug` | Save a debug pack (`node src/main.js debug`). |
| `npm test` | The test suite. |
| `npm run test:desktop` | The desktop smoke test: the real Electron window with an isolated home and a local fake provider (`test/desktop-smoke.js`). `-- --setup` starts without configuration and goes through first-run setup. |
| `npm run build` | Rebuild the renderer (`build:desktop`) and the website's demo (`build:site`). |
| `npm run docs:build` | Rebuild the generated parts of `docs/`. |
| `npm run site:record` | Record the demo's runs again (Windows). |
| `npm run release:vendored` | Build the vendored bundle. |
| `npm run release:key` | Create the release key, once. |
| `npm run release:ftp` | Build, sign and optionally upload a release. |
| `npm run install:windows`, `npm run install:shortcut` | Create shortcuts for this folder (see [Installing and updating](installing.md#setting-up-a-checkout)). |

## Tests

`npm test` runs Node's built-in test runner over `test/*.test.js`, including offline computer-use contract, translation and validation cases. Tests use temporary fixture homes and workspaces and mocked provider, UI and process adapters, never live credentials or providers. Windows-only cases run only on Windows; passing on Linux does not establish Windows or PowerShell behavior. On Windows, Wingman's PowerShell children are PowerShell 7 when it is installed and Windows PowerShell 5.1 otherwise (`powerShellHost`, `src/windows-system.js`); the installer tests run `install.ps1` and `install-edith.ps1` under every PowerShell the computer has (`test/powershells.js`), and `test/site.test.js` checks on any platform that those scripts stay ASCII and use nothing only one of Windows PowerShell 5.1 and PowerShell 7 has. `test/remote-hosts.test.js` and `test/changes.test.js` must be run whole, not filtered.

CI (`.github/workflows/ci.yml`) runs on pull requests in two jobs: on Linux, the suite and then a check that the committed builds of the renderer (`src/desktop/dist`) and of the demo (`site/public/demo`) match the source; then, once Linux passes, on Windows, the suite (whose PowerShell children are PowerShell 7, which the runner has), the files that start PowerShell again with PowerShell 7 hidden from the resolver (`ProgramW6432` pointed at an empty folder), so the Windows PowerShell 5.1 fallback is covered, and then the desktop smoke test. The suite checks that too, without Vite: each build records its inputs (`src/desktop/dist-inputs.json`, `site/demo-inputs.json`) and `test/build-inputs.test.js` fails when the source, the bundled packages or the output no longer match. The desktop build keeps fixed file names, so a rebuild edits the same files and two renderer branches do not conflict over renamed ones. Changes that only touch Markdown skip CI.

## Built files

- **Renderer**: the React renderer in `src/desktop/renderer` is built with Vite into `src/desktop/dist`, which Electron loads directly, so the desktop never runs a development server. Commit the updated build with renderer changes: `npm run build`.
- **Website demo**: `site/demo` bundles the same renderer with a stand-in backend into `site/public/demo`. After renderer changes run `npm run build:site`; after protocol or tool-output changes run `npm run site:record`, then `npm run build:site`. See [site/README.md](../site/README.md#the-live-demo).
- **Docs**: [Commands](commands.md) is generated from the command catalog (`src/agent/command-catalog.js`) and the key reference in [Configuration](configuration.md) from the settings registry (`src/settings-registry.js`: each entry's `group` and `docs`). After changing either, run `npm run docs:build`. `test/docs.test.js` fails while they are out of date, when the code reads a config key the registry does not list, and when a setting has no docs.

The manual is `README.md` and `docs/*.md`. The desktop Help page and the terminal's `/docs` read `docs/` (`src/help-topics.js`): each file is a topic, its `##` headings are what Help lists and searches, and the order is the one in `README.md`'s documentation index.

## Releases

Releases are distributed from https://agent.ascii.computer/content/, one tree for both channels. This section covers how a release is built. Releases are published by the release server's `wingman-release` command (`scripts/release-server/`). For the step-by-step deploy (the host, the release server, the GitHub Actions and by-hand fallbacks, checking a release, and deploying the site), see [site/README.md](../site/README.md#publishing-a-release).

### Branches

- `next` is the default branch. Pull requests go to it once the suite and the desktop smoke test pass, including changes still waiting to be tried on real hardware. The nightly beta is cut from it.
- `master` holds only what is released as stable. A stable release merges `next` into `master`, sets the version and is tagged `v<version>` there. The website deploys from `master`.
- A fix for stable is made on `master`, released, and merged into `next` straight away.

### Versions

Move `package.json` and `package-lock.json` together: `npm version --no-git-tag-version <x.y.z>`. The updater ignores the lockfile's version field, but the two should not disagree.

### The release key

`npm run release:key`, once, on the computer that publishes releases, creates the Ed25519 release key in `~/.edith-release` (back it up; never commit or share it) and prints the public key for `src/update/release-key.js`. Installed copies accept only releases signed by a key listed there. The private key never enters the repository.

### Publishing

```
npm run release:ftp [-- --channel stable|beta] [-- --platform win32-x64] [-- --upload ftp://agent.ascii.computer:2121/content/]
```

builds `release/ftp/edith/` from the last commit (see [Code signing](#code-signing) for `--sign` and `--no-sign`). `--platform win32-x64[,linux-x64,...]` chooses the prebuilt dependency sets the manifest carries (default: this computer's); another platform's is installed with `npm ci --os --cpu`, which works because every native dependency is a prebuilt package for each platform. The release server passes `win32-x64`. `--upload` (with `EDITH_FTP_USER` and `EDITH_FTP_PASSWORD` set) sends, over FTPS only (`curl --ssl-reqd`), only the files the published manifests do not already list, manifests last. It refuses to sign with a key the app does not trust. Publish at least every 180 days: installed copies refuse an expired manifest.

The release tree (`/content/`) is content-addressed and shared by both channels:

```
channels/stable.json(.sig)   signed manifest of the newest stable release
channels/beta.json(.sig)     signed manifest of the newest beta release
source/<sha256>.zip          a release's files (every tracked file but test/) in one
                             archive, named by content (scripts/zip.js: the same
                             files always give the same archive)
objects/<sha256>             the same files one by one, named by content, for copies
                             up to 6.1 (see the transition below)
modules/<fp>-<os>-<arch>-<sha>.zip   prebuilt node_modules for a lockfile
                             (npm ci --omit=dev on the publishing computer;
                             cached in release/cache/modules)
electron/<archive>           the pinned desktop runtime (not uploaded by the script)
```

A channel manifest holds the version, commit, release notes (every commit since the channel's previous release), each file's path, size and SHA-256, the source archive and the dependencies archive (each with its size and SHA-256), and an expiry 180 days out. Installs and updates download the source archive, check it, unpack it (tar.exe on Windows, unzip elsewhere) and check the unpacked tree against the file list: exactly the listed files, each with its size and SHA-256. Promoting a beta to stable rebuilds the same archive, so it uploads one manifest.

Transition: copies up to 6.1 ignore `source` and download each file from `objects/` (copying unchanged ones from releases on disk). So every release still publishes `objects/` and keeps the file list in the manifest, and the updater still reads a release without `source` file by file (a stable manifest published before the archive, for example). The website's `install.mjs` does not: it runs the release's own `src/update/install-release.js` from its source archive, so it refuses a release without `source` or without that file (see [site/README.md](../site/README.md#the-installers) for when to deploy it). Stop publishing `objects/` once installed copies have moved past 6.1; the file list stays, because it is what the unpacked archive is checked against.

A release is every tracked file except those `.gitattributes` marks `export-ignore` (`test/`). Installed copies read only the channel manifests, and download over HTTPS (or HTTP when `EDITH_UPDATE_URL` names an http:// server); FTPS is only how the release script uploads.

### Release notes

Release notes are written for people who use Wingman, a fragment at a time (`scripts/release-notes.js`). A pull request with a change they will notice adds `docs/releases/unreleased/<slug>.md`: one or two sentences, plain text, no heading (see [the folder's README](releases/unreleased/README.md)). CI warns, without failing, when a pull request changes the renderer (`src/desktop/renderer/`) or a feature module (`src/features/`) and adds no fragment; the suite reads every fragment (`node scripts/release-notes.js check` does the same).

- **Stable:** before merging `next` into `master`, run `node scripts/release-notes.js assemble <version>` on `next`. It writes `docs/releases/<X.Y>.md` (`<X.Y.Z>.md` for a fix release; one that exists gets the new fragments at its end) and deletes the fragments. Edit it for the people who will read it and commit both. That file, without its title line, is the manifest's notes (Settings, Updates, "What's new"), and the whole file is the GitHub release's body. `release-ftp.js` and `wingman-release stable` refuse a stable without it, and installed copies refuse notes over 8,000 characters.
- **Beta:** the fragments added since the channel's last release, then the commit subjects since then without `Test:`, `CI:`, `Merge` and `Release` ones, cut at 8,000 characters.

### Code signing

The release's PowerShell scripts (`.ps1`, `.psm1`, `.psd1`) are Authenticode-signed with [Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/quickstart) before the release names its files by content, so the manifest's SHA-256 covers the signed bytes and the scripts run where policy allows only signed scripts. Git keeps them unsigned. Both channels are signed. On Windows, `scripts/code-signing.js` runs SignTool with Microsoft's signing dlib, which signs in as this computer's signing identity when it has one, and otherwise as the Azure CLI's `az login` (see [The signing identity](#the-signing-identity)). Each signature is checked with `signtool verify /pa` and must only append to the script. Elsewhere, on the release server, jsign signs and osslsigncode checks ([Signing on the release server](#signing-on-the-release-server)). Signed copies are cached in `release/cache/signed` by the unsigned content's SHA-256, so an unchanged script keeps its object name across releases.

`--sign` makes signing required, `--no-sign` skips it; with neither, the scripts are signed when the tools are present and the run prints a warning when they are not (as on CI, which has no signing identity: the Publish workflow passes `--sign` for stable, so it builds no stable, and a beta it publishes ships unsigned). The release server passes `--sign` for both channels. On Windows the tools live outside the repository in `EDITH_SIGNING_DIR` (default `%LOCALAPPDATA%\ArtifactSigning`), with no administrator rights needed:

```
metadata.json                                 {"Endpoint": "https://<region>.codesigning.azure.net",
                                               "CodeSigningAccountName": "...", "CertificateProfileName": "..."}
client\bin\x64\Azure.CodeSigning.Dlib.dll     NuGet package Microsoft.ArtifactSigning.Client, unzipped
sdk-buildtools\bin\<version>\x64\signtool.exe NuGet package Microsoft.Windows.SDK.BuildTools, unzipped
dotnet\                                       the .NET runtime the dlib names (Azure.CodeSigning.Dlib.runtimeconfig.json),
                                              unzipped; optional when it is installed system-wide
```

The signer needs the Artifact Signing Certificate Profile Signer role on the account or profile.

#### The signing identity

An `az login` session expires and has to be renewed in a browser on that computer, so the publishing computer signs as a service principal instead: an app registration ("Wingman release signing") with a certificate, holding the Artifact Signing Certificate Profile Signer role on the one certificate profile and nothing else. `~/.edith-release/azure-signing.json`, beside the release key and readable only by that user, names it:

```
{"AZURE_TENANT_ID": "...", "AZURE_CLIENT_ID": "...",
 "AZURE_CLIENT_CERTIFICATE_PATH": "C:\\Users\\<you>\\.edith-release\\azure-signing-cert.pem",
 "expires": "2028-12-01T00:00:00Z"}
```

`scripts/code-signing.js` gives those `AZURE_` variables to SignTool (`AZURE_CLIENT_SECRET` works in place of the certificate), unless the environment already sets `AZURE_CLIENT_ID`. The certificate file holds the private key, generated on that computer; only the public certificate is attached to the app registration. `expires` is the day the credential ends: a release warns from 30 days before. To renew, create a new certificate, attach it to the app registration (`az ad app credential reset --id <client id> --cert @<public certificate> --append`, in Azure Cloud Shell) and update the two files. Without the file, signing uses `az login` as before. `WINGMAN_SIGNING_IDENTITY` names the file in another place (the release server's is `/etc/wingman-release/azure-signing.json`).

#### Signing on the release server

On Linux, `scripts/code-signing-jsign.js` signs each script with [jsign](https://github.com/ebourg/jsign) (7.0 or later; `--storetype TRUSTEDSIGNING`) through the same Artifact Signing account, certificate profile and timestamp service as SignTool, then checks it with osslsigncode (2.8 or later) against Microsoft's root certificate. It signs only as a service principal: it gets an access token for `https://codesigning.azure.net` from Microsoft Entra ID with the identity's certificate (a client assertion signed with its private key) or secret, and gives it to jsign in its environment (`--storepass env:WINGMAN_SIGNING_TOKEN`), never on a command line. A script with characters other than ASCII needs a byte-order mark there, so that jsign and Windows read it alike. The tools and settings, outside the repository, in `EDITH_SIGNING_DIR` (default `~/.edith-release/signing`; the release server's is `/etc/wingman-release/signing`):

```
metadata.json   the same file as on Windows (Endpoint, CodeSigningAccountName, CertificateProfileName)
roots.pem       Microsoft Identity Verification Root Certificate Authority 2020: the root of the
                signing and timestamp certificates (written by setup-signing.sh, SHA-256 pinned)
jsign.jar       optional: jsign, run with java; without it, jsign on PATH
```

`scripts/release-server/setup-signing.sh` (run by `setup.sh`) installs Java, jsign 7.6 (pinned by SHA-256, as `/usr/local/bin/jsign`) and osslsigncode from Debian, and writes `roots.pem`. Then, by hand, once:

1. **A credential for the server.** Use the existing app registration ("Wingman release signing"); its role stays as it is. On the server, as root, make a key and certificate that never leave it: `openssl req -x509 -newkey rsa:3072 -nodes -keyout key.pem -out cert.pem -days 730 -subj "/CN=Wingman release server signing"`, then `cat cert.pem key.pem > /etc/wingman-release/azure-signing-cert.pem` and delete `key.pem`. Attach the public `cert.pem` to the app registration, adding to the desktop's: `az ad app credential reset --id <client id> --cert @cert.pem --append` (Azure Cloud Shell).
2. **The identity file,** `/etc/wingman-release/azure-signing.json`: `{"AZURE_TENANT_ID": "...", "AZURE_CLIENT_ID": "...", "AZURE_CLIENT_CERTIFICATE_PATH": "/etc/wingman-release/azure-signing-cert.pem", "expires": "<the certificate's end, ISO 8601>"}`.
3. **The account,** `/etc/wingman-release/signing/metadata.json`: a copy of the Windows computer's `%LOCALAPPDATA%\ArtifactSigning\metadata.json`.
4. **Permissions:** `chown root:wingman` and `chmod 640` on the three files.
5. Run `sudo bash scripts/release-server/setup.sh` again from a checkout of this commit (it installs the command that signs both channels), then `sudo wingman-release check`: its last step signs a throwaway script and checks it.

### Signed desktop runtime

```
node scripts/sign-electron.js [--upload ftp://agent.ascii.computer:2121/content/]
```

builds the desktop runtime from Electron's official archive (`source` in `src/desktop/electron-runtime.json`; downloaded from GitHub into `release/cache/electron-official` and checked against that SHA-256). It signs every `.exe`, `.dll` and `.node` that SignTool does not already accept (the Microsoft-signed DLLs keep their signatures), checks that the signed electron.exe reports the pinned version, repacks the folder, and checks that the new archive unpacks to exactly the signed files. The archive keeps the official file name, which the manifest requires, in its own folder: `release/electron/signed-<sha256, 12>/`. `--upload` (with `EDITH_FTP_USER` and `EDITH_FTP_PASSWORD`) sends it to `electron/signed-<sha256, 12>/` under the upload address and downloads it back over HTTPS to check it. The script then rewrites the manifest (new `url`, `size`, `sha256`, the `source` and the `signedFiles`); commit it after the upload. Installs unpack each build into its own folder, so a copy that updates to it unpacks the signed runtime once. Signatures carry timestamps, so every build has different bytes: build once per Electron version.

### Vendored bundle

For carrying Wingman to a computer that cannot reach the website:

```
npm run release:vendored
```

writes `release/vendored/EDITH-<version>-vendored-<commit>.zip` from the last commit and prints its SHA-256. The zip holds the tracked source and the Electron archive once (as `vendor/electron/<archive>`); it leaves out .git and node_modules. The archive is downloaded into `release/cache/electron` and verified against `src/desktop/electron-runtime.json`; a verified cached copy is reused. Uncommitted changes to tracked files stop the build, so the zip always matches a commit.

On the destination (for example after copying the zip through OneDrive), compare `Get-FileHash` with the printed SHA-256, expand the zip, then run `scripts/install-edith.cmd` from an administrator prompt, with the folder under Program Files (or `scripts/install-edith.cmd -PerUser` anywhere, without an administrator; or `npm ci` and `npm start desktop`). The first desktop launch verifies the bundled Electron archive against `src/desktop/electron-runtime.json`; no Electron download happens. Node.js 22.13+ and npm registry access are still needed there. `npm ci --omit=dev` is enough to run the shipped UI; it skips the renderer build tools.

The workflow in `.github/workflows/releases.yml` (named "Release"; run it by hand or push a `vendored-v*` tag) builds the same zip as a workflow artifact. It does not publish anything: real releases are the "Publish" workflow.

## Decided against

Open work is tracked in GitHub issues. These were considered and dropped; reopen one only with a concrete case:

- Composite Cua methods (safe form fill, a native file-picker recipe, multi-step method checkpoints): they need an atomic "fill if empty" or "exact value" primitive Cua does not provide, and Wingman never runs a composite Cua change. Tasks run one checked operation at a time.
- Packaging the app (installers, code signing, notarization): Wingman runs from source; releases are the signed `content/` tree.
- More than 100 receipts per task, OCR, and charts or media in documents: outside the bounded-extraction goal; limits are reported honestly.
- Automatic takeover of a stale scheduler lock while a task it started still runs: failing closed is the right default.
- Throttling subagents under rate-limit pressure: it would become a second retry policy.
- Character-span citations in subagent reports: reports already cite only sources the subagent read, checked by Wingman.
- Automatic invalidation of memories that contradict new observations: a contradiction cannot be told reliably from a legitimate change; memories stay editable.
