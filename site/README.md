# agent.ascii.computer

The Wingman website, its one-line installers and what the app updates from,
all on GitHub Pages. Releases themselves are GitHub Releases.

| URL | What | From |
| --- | --- | --- |
| `/` | the landing page | `site/public/index.html`, `styles.css`, `site.js` |
| `/demo/` | the live demo (the real renderer, replaying recorded runs) | `site/public/demo/` (built) |
| `/install.ps1`, `/install.sh` | the one-line installers | `site/public/` |
| `/install.mjs` | the bootstrap that verifies a release and runs its own installer | `site/public/` |
| `/releases/<channel>.json` | the signed release information copies from 27.1 read | the `release-state` branch |
| `/content/` | the release tree copies up to 6.4 read (the bridge) | `release-state` and GitHub Releases |

Deploying the site and publishing a release are separate steps: see
[Deploying the site](#deploying-the-site) and
[Publishing a release](#publishing-a-release).

The layout of the release tree and the release key are in
[docs/maintaining.md](../docs/maintaining.md#releases). The app's default
update address is `https://agent.ascii.computer/content/`
(`src/update/updater.js`); `WINGMAN_UPDATE_URL` still overrides it. From
27.1, the app and `install.mjs` first read the format-3 envelope
`/releases/<channel>.json`, with the files on GitHub Releases, and fall back
to `/content/` while there is none (`src/update/release-envelope.js`;
[docs/maintaining.md](../docs/maintaining.md#the-release-tree-and-manifests)).

## The page

The site is static: no server code, no third-party requests. The page itself
is about 10 KB compressed (HTML, CSS, script and the logo); the demo frame
loads lazily and is about 170 KB compressed, most of it the app's own
renderer. A changed `install.mjs` has its own rule for when it may go live:
see [The installers](#the-installers).

The page uses the Wingman brand: solid white (black on a dark system), near-
black (near-white) text, hairline rules and the system UI typeface, with no
web fonts. The one colour is the soft gradient glow behind the demo frame and
the install command; buttons are solid ink. The colours are the custom
properties at the top of `styles.css`. The logo is `favicon.svg`, the
small-size variant of `src/desktop/icons/wingman.svg`.

## Deploying the site

`.github/workflows/pages.yml` builds the site and deploys it to GitHub Pages:
`site/public` from `master`, plus `releases/<channel>.json` and the
`/content/` bridge from the `release-state` branch
(`scripts/release-pages.js`, which runs from `next`). So a change to the page
goes live once it is on `master`. The workflow runs daily, after every release
or management action, and on a push to `master` that changes `site/`. To
deploy at once:

```
gh workflow run pages.yml --ref next -f dry_run=false
```

Without `-f dry_run=false` a run by hand only builds the site and keeps it as
an artifact. Pages sets no security headers and serves the installers by their
extension's type ([the GitHub Releases plan](../docs/github-releases-plan.md),
4.4), and publishes at most 1 GB, so a site over 900 MB is refused.

`agent.ascii.computer` has to be a CNAME to GitHub Pages, set as the custom
domain in the repository's Pages settings (plan 4.2 and 6.2). Until it is, the
name is served by [the old release server](#the-old-release-server)'s web
host, and nothing the workflows publish or deploy reaches it.

## Publishing a release

GitHub Actions builds, signs and publishes releases
(`.github/workflows/release.yml`;
[Releases on GitHub](../docs/maintaining.md#releases-on-github) says what each
job does). A release is a GitHub Release (`v<version>`, or
`nightly-YYYYMMDD[-<sha7>]`) with the source archive, `SHA256SUMS`, the signed
format-2 manifest and the format-3 envelope. Dependencies archives are in
`deps-<fingerprint:12>` releases, uploaded once per lockfile.

- **stable**: what installers and the app get by default, from `master`,
  by hand, after the owner approves.
- **beta**: nightly builds of `next` at 11:17 UTC, for copies set to the beta
  channel (`WINGMAN_CHANNEL=beta`, or Settings, Updates). A night whose commit
  is already released publishes nothing. By hand:
  `gh workflow run release.yml -f dry_run=false`.

A run by hand is a dry run unless it is given `-f dry_run=false`: it builds,
signs, drafts and tests, then deletes its drafts.

A stable release, start to finish:

1. On `next`, assemble the release notes (`node scripts/release-notes.js
   assemble`), edit `docs/releases/<X.Y>.md` for people who use Wingman, and
   commit it with the deleted fragments
   ([Release notes](../docs/maintaining.md#release-notes)). A stable without
   it is refused.
2. Merge `next` into `master`. Nothing is bumped: the workflow stamps the
   version ([Versions](../docs/maintaining.md#versions)). A stable is the
   first release of the line `package.json` names.
3. `gh workflow run release.yml -f channel=stable -f dry_run=false` (add
   `-f fix=true` for the live stable's next fix), then approve it in the
   `stable-approval` environment.
4. After a line's first release, move `next`'s `package.json` to the following
   line ([Branches](../docs/maintaining.md#branches)).

Nothing reaches anyone before the publish job: the release is installed from
the runner first, on Linux and Windows, and a copy the old tree installed
updates itself to it. After publishing, the run waits for the website to name
the release and installs it from there. A failure at that point does not take
the release back.

`release.yml` publishes to `/releases/` only. What `/content/` serves to
copies up to 6.4 moves when the owner says so:
`gh workflow run release-manage.yml -f action=bridge-target -f tag=v27.1.0 -f dry_run=false`.

The keys and identities are in the repository's environments (plan 3.6):
`release` holds `EDITH_RELEASE_KEY_PEM` and `RELEASE_STATE_DEPLOY_KEY`,
`signing` the Azure variables for Artifact Signing, and `stable-approval` the
owner as required reviewer.

### Taking a release back

`.github/workflows/release-manage.yml` changes what the website serves without
a new release:

```
gh workflow run release-manage.yml -f action=pause -f channel=beta -f dry_run=false
gh workflow run release-manage.yml -f action=rollback -f channel=stable -f to=<commit> -f dry_run=false
```

It signs a kept manifest again (`history/` on `release-state`; a kept file is
used only when the release key signed it) and builds nothing. It acts on what
copies from 27.1 read, or with `-f tree=content` on the bridge. Stable actions
wait for the owner.

- `pause` serves the release before the newest one again with its own release
  date and a new expiry. Nobody new takes the newest release, copies already
  on it stay on it, and new installs get the one before. A new release
  replaces the pause.
- `rollback` serves the release before the newest one with today as its
  release date. Every copy on the newest release takes it as an update at its
  next check (within about 4 hours): from the copy it may still have on disk,
  otherwise by download. Use it when the newest release hurts the people who
  already have it.

Both go back one release from the newest one published, skipping a release
already paused or rolled back. Going further, or naming an older release by
its commit, needs `-f force=true`: a release is only sure to read what the
release right after it wrote. A pause can be followed by a rollback to the
same release. A beta rollback is refused when the live stable release was
published after the release it would go back to: beta copies that still have
that release on disk would switch to it and back to stable at every check.
Pause beta instead.

Installed copies and the website installer refuse a manifest 180 days after it
was signed. The same workflow renews, daily, every live manifest within 45
days of that, which keeps stable (one new release a quarter) from reaching it.

## The old release server

A small Debian container on the home network (`release.home.arpa`), running
`wingman-release` (`scripts/release-server/`). It published releases until the
cut-over, to the FTP tree of a web host that also served the site. Both are
kept only as the way back until phase P6 of the plan retires them.

**Disable its nightly timer** (00:00 Pacific; it runs
`wingman-release nightly`):

```
sudo systemctl disable --now wingman-release-nightly.timer
```

Left on, the server and the GitHub nightly each sign and publish their own
beta. The repository cannot show whether the timer is disabled: check with
`sudo wingman-release status`. `setup.sh` enables it, so disable it again
after running that. Do not run `stable`, `beta` or `nightly`, and do not run
`.github/workflows/publish.yml`, the former fallback that uploads to the same
host.

| Command | What it does |
| --- | --- |
| `sudo wingman-release status` | Shows what each channel serves, when each manifest expires, the last runs and the next nightly |
| `sudo wingman-release check` | Tests the key, the upload account, GitHub and the web host; publishes nothing |
| `sudo wingman-release renew [stable\|beta]` | Re-signs the old host's live manifest with a new expiry |
| `sudo wingman-release pause <channel> [commit] [--force]` | Takes the newest release back, on the old host only |
| `sudo wingman-release rollback <channel> [commit] [--force]` | Moves copies reading the old host back, as above |
| `sudo wingman-release site [commit]` | Deploys the website to the old web host |
| `sudo wingman-release stable [--fix]`, `beta [commit]`, `nightly` | Publish to the old host. Not used since the cut-over |

The `renew`, `pause`, `rollback` and `site` commands matter only while, or
again when, `agent.ascii.computer` points at the old host. The kept manifests
are in `/var/lib/wingman-release/manifests/`, each run is logged in
`/var/lib/wingman-release/logs/`, and only one runs at a time. A release
published from there records its version and title as the workflows do
(stamped by `scripts/release-version.js`).

**Settings and secrets** are in `/etc/wingman-release/`, readable by root and
the `wingman` service account only:

| File | What |
| --- | --- |
| `config` | `SITE_HOST`, `PLATFORMS` (default `win32-x64`) |
| `release-key.pem` | the release key |
| `ftp-password` | the `edith-release` upload password |
| `github-token` | fine-grained token: this repository only, Contents read/write |
| `site-key` | SSH key for the web host's deploy command (`site-deploy-command`) |

Uploads go over explicit FTPS only to port 2121. The web host runs Caddy,
serving `/content/` from the upload folder and everything else from a copy of
`site/public` that only `edith-site-update` writes. Retiring both, and what to
remove, is in the plan, 5.3.

## The installers

`install.sh` (macOS, Linux) finds Node.js 24 or newer and stops with
instructions if it is missing. `install.ps1` (Windows) needs no Node.js: it
first gets Wingman's desktop runtime in PowerShell (an unpacked copy whose
electron.exe still has its recorded SHA-256, or the archive downloaded to the
temporary folder and checked against the size and SHA-256 pinned in
`install.ps1`, which must be the pin in `src/desktop/electron-runtime.json`;
`test/site.test.js` fails when they differ), requires a valid Authenticode
signature on electron.exe, and runs `install.mjs` with that runtime as Node
(`ELECTRON_RUN_AS_NODE=1`). The runtime is unpacked under
`Program Files\Wingman\electron` and Wingman installed beside it in
`Program Files\Wingman\app`, so all of Wingman is in one folder and no
program is kept in the user's own folders.
Where that needs an administrator, Windows asks once, and one elevated
PowerShell (`Invoke-Elevated`) runs the text of `Install-RuntimeArchive` (it
copies the archive in, checks it again and unpacks it), so that function must
use nothing else from the file, then `install.mjs` from a copy in `Program
Files\Wingman` with the SHA-256 it had when downloaded; its output is shown as it
works. What `Invoke-Elevated` runs is itself copied there and
checked the same way, since programs running as the user can change the
temporary folder. Setup (shortcuts, the `wingman` command) runs as the user.
The PowerShell either starts is found as `src/windows-system.js` finds it
(`Get-PowerShellProgram`): PowerShell 7 from Program Files when it is
installed, else Windows PowerShell 5.1 from System32, by full path, since
some organizations block 5.1. `install.ps1` itself runs in whichever the
user has, so both scripts stay free of syntax and commands only one of
them has (`test/site.test.js` checks), and their tests run in every
PowerShell the Windows runner has. Neither installs PowerShell 7.
`WINGMAN_PER_USER=1` installs both in the user's own folder and asks for
nobody; a copy already in the user's own folder is updated there.
Neither ever installs Node.js. A release from before #565 still sets itself
up with Node.js; for one of those, `install.ps1` looks for Node.js for that
step only, so the same `install.ps1` serves a stable channel that predates
it. When the runtime pin changes, deploy `install.ps1` with the release that
pins it. Both run `install.mjs`, a small bootstrap. It accepts only a release whose
channel manifest carries a valid Ed25519 signature from the key in
`src/update/release-key.js` and has not expired, downloads that release's
source archive (`source/<sha256>.zip`) and refuses it unless its size and
SHA-256 match the manifest, unpacks it into a temporary folder, and only then
runs the release's own `src/update/install-release.js` from it. From there the
release installs itself with the app's updater code (`src/update/updater.js`,
`versions.js`): the same archive unpacked again and every file checked
against the manifest's list, then its dependencies (the prebuilt
`node_modules` for this platform when it was built from the release's
lockfile, else `npm ci`, which is the path macOS and Linux take). A new copy is
staged next to the target folder and moved into place at the end, so a
failure leaves nothing behind. Work networks that filter the web may refuse
one client and allow another: `install.ps1` downloads `install.mjs` with
`curl.exe` from System32 (PowerShell's web client only where that fails) and
runs it only if it starts with `// EDITH installer`, and both the bootstrap
and the release's installer retry with curl when `fetch` is refused (the large
dependencies archive continues where a dropped connection stopped). A refusal
is reported in a few lines, never as the filter's page. On Windows the
installed copy's `scripts/install-wingman.ps1` then verifies and test-starts the
desktop runtime and creates the shortcuts. Options are environment variables:
`WINGMAN_CHANNEL=beta`, `WINGMAN_INSTALL_DIR`, on Windows `WINGMAN_PER_USER=1`, and
on macOS and Linux `WINGMAN_BIN_DIR`. `test/site.test.js` covers signatures, tampering, unsafe
paths, expiry, channels and the dependencies archive.

Run again where Wingman is installed, the same command updates that copy. The
desktop app updates itself from Settings, Updates, but a copy used from the
terminal (macOS, Linux) has no other way to get a new release. The release's
installer does what Settings, Updates does, with the same functions: it takes
the updater's staging lock, stages the newer release in `versions/<commit>`
(its dependencies are the set for its lockfile in `versions/modules`, shared
with other releases; on Windows its desktop runtime is prepared too), names
it in `versions/active.json` (a beta release that stable has overtaken stops
being beta's), and removes releases that no channel and no running Wingman
uses. It never writes over the installed files, which a running Wingman may
be using; the launcher starts the new release the next time Wingman starts.
The bootstrap itself decides only two things: a git checkout or a copy from
before 5.2 is left alone without asking the server, and a copy whose channel
already runs the newest release downloads nothing beyond the manifest. It
keeps the copy's channel unless `WINGMAN_CHANNEL` is set, and exits with 0 when
it installed or updated, 3 when there was nothing to do, 1 when it failed.
`test/installer-update.test.js` and `test/site.test.js` publish releases that
carry this checkout's installer and updater (`test/installer-release.js`), so
the installer the tests run is the app's updater, and they check that it
imports nothing but Node.js built-ins and Wingman's own files (a release has
no `node_modules` yet when it runs).

Releases published before the shared installer (6.1.1 and earlier have no
source archive; the nightlies between #566 and #545 have no
`src/update/install-release.js`) are refused with a message, and nothing is
changed. The bootstrap is deployed from `master` with the site and may be
older or newer than the release it runs, so `installRelease`'s options and
result are a contract (`INSTALLER_CONTRACT` in
`src/update/install-release.js`): add to them, never change what one means.
**`install.mjs` needs a stable channel whose release contains
`src/update/install-release.js`**, so it reaches `master` only with, or after,
such a release. The release workflow runs `install.mjs` from the commit it
publishes, so its install check works for beta before the site is updated.

All of them print as one installer: a heading, one line per finished step
(`✓ Desktop runtime  Electron 44.4.5, signed by ...`), then closing lines.
On a terminal the running step is a single line that redraws, with a spinner
and, for downloads, a progress bar (`createReporter` in `install.mjs`; the
same shape in `scripts/install-wingman.ps1`, which `install.ps1` runs with
`WINGMAN_SETUP_NESTED=1`, and `EDITH_SETUP_NESTED=1` for a release before
27.1, so it adds steps without a heading of its own).
Output that is not a terminal gets the finished steps only, in ASCII, and
`NO_COLOR` leaves the colours out of `install.mjs` and the shell scripts.
Symbols follow the terminal: Windows Terminal and UTF-8 locales get `✓`, the
classic Windows console gets the few its font has. The `.ps1` and `.sh` files
themselves stay ASCII (a test checks), because `irm`, `curl.exe` and Windows
PowerShell each assume a different encoding for anything else. Files they
write for each other, or read from Node.js, are read with `-Encoding UTF8`:
Windows PowerShell 5.1 and PowerShell 7 write and read UTF-8 differently
by default.

## The live demo

`site/demo/` builds into `site/public/demo/`. It is the desktop renderer
(`src/desktop/renderer`, imported unchanged) with `window.edith` provided by
`site/demo/backend.js` instead of the Electron preload. The backend replays
`site/demo/recorded.json`: protocol events and page data recorded from the
real desktop app by `site/demo/record.js`, which runs each scenario in
`site/demo/scenarios.js` with a scripted local model and local search, against
an isolated home folder. Tools really run there. Paths are rewritten to
`C:\Users\alex` and the recorder refuses to save anything that still contains
details of the computer it ran on.

- After renderer changes: `npm run build:site`.
- After changes to the protocol, tools or their output: `npm run site:record`,
  then `npm run build:site`. Windows only (the scenarios use PowerShell).
- New scenario: add it to `site/demo/scenarios.js` and a task button (the
  `.tasks` row above the demo frame) in `site/public/index.html`, then record
  and build.

The host page drives the demo with `postMessage` (same origin only): `visible`
starts the first scenario once, `run` types a scenario's request into the
composer. The demo takes keyboard focus only after the visitor clicks or types
in it (`site/demo/focus-gate.js`; the driver's own typing does not count), so
it never scrolls the page or steals focus. Requests that match no
recording get a short reply listing the ones that do, and anything else the
demo cannot do is refused with a message in the app.
