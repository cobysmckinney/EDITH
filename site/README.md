# agent.ascii.computer

The Wingman website, its one-line installers and the release tree, all on one
host:

| URL | What | From |
| --- | --- | --- |
| `/` | the landing page | `site/public/index.html`, `styles.css`, `site.js` |
| `/demo/` | the live demo (the real renderer, replaying recorded runs) | `site/public/demo/` (built) |
| `/install.ps1`, `/install.sh` | the one-line installers | `site/public/` |
| `/install.mjs` | the bootstrap that verifies a release and runs its own installer | `site/public/` |
| `/content/` | the release tree the installers and the app update from | `npm run release:ftp` |

`/content/` is one content-addressed tree for both channels; its layout, the
release key and the release script are in
[docs/maintaining.md](../docs/maintaining.md#releases). The app's default
update address is `https://agent.ascii.computer/content/`
(`src/update/updater.js`); `EDITH_UPDATE_URL` still overrides it.

## Deploying

Copy `site/public/` to the web root and keep `content/` beside it (it is not
in the repository; the release script fills it). The site is static: no
server code, no third-party requests. The page itself is about 10 KB
compressed (HTML, CSS, script and the logo); the demo frame loads lazily and
is about 170 KB compressed, most of it the app's own renderer. A changed
`install.mjs` has its own rule for when it may go live: see
[The installers](#the-installers).

The page uses the Wingman brand: solid white (black on a dark system), near-
black (near-white) text, hairline rules and the system UI typeface, with no
web fonts. The one colour is the soft gradient glow behind the demo frame and
the install command; buttons are solid ink. The colours are the custom
properties at the top of `styles.css`. The logo is `favicon.svg`, the
small-size variant of `src/desktop/icons/wingman.svg`.

A Caddy configuration with the headers the pages expect:

```caddyfile
agent.ascii.computer {
	root * /srv/agent
	encode zstd gzip
	file_server

	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "strict-origin-when-cross-origin"
		Permissions-Policy "camera=(), microphone=(), geolocation=()"
		Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; frame-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
	}

	# Named by content: never changes.
	@immutable path /demo/assets/* /content/source/* /content/objects/* /content/modules/* /content/electron/*
	header @immutable Cache-Control "public, max-age=31536000, immutable"
	# Must always be current.
	@fresh path / /index.html /site.js /styles.css /install.* /demo/ /demo/index.html /content/channels/*
	header @fresh Cache-Control "no-cache"
	# Show the scripts as text when opened in a browser.
	@scripts path /install.sh /install.ps1
	header @scripts Content-Type "text/plain; charset=utf-8"
}
```

## Setting up /content/

`/content/` is a new, separate release tree; the old ftp.ascii.computer/pub/edith
address is not used or redirected (copies installed from it are reinstalled
once with the one-line command).

1. Put the pinned desktop runtime where `src/desktop/electron-runtime.json`'s `url`
   says (`content/electron/signed-<sha256, 12>/electron-v44.4.5-win32-x64.zip`): Electron's
   official archive (the manifest's `source`) with its unsigned programs and libraries
   signed. `node scripts/sign-electron.js --upload <upload address of content/>` builds
   and uploads it (see docs/maintaining.md, "Signed desktop runtime"). The release
   script does not upload it.
2. Publish a release into it: `npm run release:ftp -- --upload <upload address of content/>`
   (`--upload ftp://agent.ascii.computer:2121/content/`, account
   `edith-release`; curl uploads over explicit FTPS only, `--ssl-reqd`). It writes `channels/stable.json`,
   which the installers need: until a channel manifest is published,
   `install.ps1` and `install.sh` stop with "No Wingman release has been published".

## Publishing from GitHub Actions

`.github/workflows/publish.yml` runs the release script on a Windows runner,
after `npm test`, and records each release as a GitHub release:

- **stable**: push a tag `v<version>` matching package.json's version, on
  master (`git tag v5.3.0 && git push origin v5.3.0`). The runner cannot
  sign the PowerShell scripts, so stable is published from the desktop with
  `--sign` first; the tag then only records the release, because the run
  sees `channels/stable.json` already names its commit.
- **beta (nightly)**: every night at 00:00 Pacific it cuts `nightly-YYYYMMDD`
  from `next`, unless either channel already serves that commit. Running the
  workflow by hand (`gh workflow run publish.yml`) cuts one now; pushing a
  `nightly-*` tag (on `next` or `master`) publishes that commit to beta.

The Plan job (`scripts/release-plan.js`) makes these decisions from the
live manifests, not from git tags alone, and warns when a channel's
manifest expires within 30 days.

The tag and GitHub release are created only after the upload succeeds,
`channels/<channel>.json` names the new commit, and the release has been
installed from the live server and started:

- on the Windows runner with `install.mjs` (the prebuilt dependencies), then
  `scripts/verify-install.js` checks the installed `release.json` names the
  published commit, loads the copy's main modules with an empty home folder
  and test-starts its desktop runtime (`src/main.js check`);
- on a Linux runner the same way without the desktop runtime, which exercises
  the `npm ci` path that macOS and Linux installs take.

The run log shows the installed version and commit on both. A failed check
fails the run and records no GitHub release, but it does not take the
uploaded manifest back: that release is live, and the fix is a new one. The
Windows check also compares `/install.mjs`, `/install.ps1` and `/install.sh`
on the site with the released commit and warns when the site, which is
deployed by hand, is behind.

Secrets are in the repository's
`release` environment (deployable from master, next and `v*`/`nightly-*` tags only):
`EDITH_RELEASE_KEY_PEM`, `EDITH_FTP_PASSWORD`, and the variable
`EDITH_FTP_USER`.

## The installers

`install.sh` (macOS, Linux) finds Node.js 22.13 or newer and stops with
instructions if it is missing. `install.ps1` (Windows) needs no Node.js: it
first gets Wingman's desktop runtime in PowerShell (an unpacked copy whose
electron.exe still has its recorded SHA-256, or the archive downloaded and
checked against the size and SHA-256 pinned in `install.ps1`, which must be
the pin in `src/desktop/electron-runtime.json`; `test/site.test.js` fails
when they differ), requires a valid Authenticode signature on electron.exe,
and runs `install.mjs` with that runtime as Node (`ELECTRON_RUN_AS_NODE=1`).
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
installed copy's `scripts/install-edith.ps1` then verifies and test-starts the
desktop runtime and creates the shortcuts. Options are environment variables:
`EDITH_CHANNEL=beta`, `EDITH_INSTALL_DIR`, and on macOS and Linux
`EDITH_BIN_DIR`. `test/site.test.js` covers signatures, tampering, unsafe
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
keeps the copy's channel unless `EDITH_CHANNEL` is set, and exits with 0 when
it installed or updated, 3 when there was nothing to do, 1 when it failed.
`test/installer-update.test.js` and `test/site.test.js` publish releases that
carry this checkout's installer and updater (`test/installer-release.js`), so
the installer the tests run is the app's updater, and they check that it
imports nothing but Node.js built-ins and Wingman's own files (a release has
no `node_modules` yet when it runs).

Releases published before the shared installer (6.1.1 and earlier have no
source archive; the nightlies between #566 and #545 have no
`src/update/install-release.js`) are refused with a message, and nothing is
changed. The bootstrap is deployed by hand and may be older or newer than the
release it runs, so `installRelease`'s options and result are a contract
(`INSTALLER_CONTRACT` in `src/update/install-release.js`): add to them, never
change what one means. **Deploy this `install.mjs` only once the stable
channel serves a release that contains `src/update/install-release.js`** (the
first stable release from a `master` that has it); until then the site keeps
the previous `install.mjs`, which installs releases on its own. The Publish
workflow runs `install.mjs` from the commit it publishes, so its install check
works for beta before the site is updated.

All of them print as one installer: a heading, one line per finished step
(`✓ Desktop runtime  Electron 44.4.5, signed by ...`), then closing lines.
On a terminal the running step is a single line that redraws, with a spinner
and, for downloads, a progress bar (`createReporter` in `install.mjs`; the
same shape in `scripts/install-edith.ps1`, which `install.ps1` runs with
`EDITH_SETUP_NESTED=1` so it adds steps without a heading of its own).
Output that is not a terminal gets the finished steps only, in ASCII, and
`NO_COLOR` leaves the colours out of `install.mjs` and the shell scripts.
Symbols follow the terminal: Windows Terminal and UTF-8 locales get `✓`, the
classic Windows console gets the few its font has. The `.ps1` and `.sh` files
themselves stay ASCII (a test checks), because `irm`, `curl.exe` and Windows
PowerShell each assume a different encoding for anything else.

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
