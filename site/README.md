# agent.ascii.computer

The Wingman website, its one-line installers and the release tree, all on one
host:

| URL | What | From |
| --- | --- | --- |
| `/` | the landing page | `site/public/index.html`, `styles.css`, `site.js` |
| `/demo/` | the live demo (the real renderer, replaying recorded runs) | `site/public/demo/` (built) |
| `/install.ps1`, `/install.sh` | the one-line installers | `site/public/` |
| `/install.mjs` | the part of the installer that verifies and installs | `site/public/` |
| `/content/` | the release tree the installers and the app update from | `npm run release:ftp` |

Deploying the site and publishing a release are separate steps: see
[Deploying the site](#deploying-the-site) and
[Publishing a release](#publishing-a-release).

`/content/` is one content-addressed tree for both channels; its layout, the
release key and the release script are in
[docs/maintaining.md](../docs/maintaining.md#releases). The app's default
update address is `https://agent.ascii.computer/content/`
(`src/update/updater.js`); `EDITH_UPDATE_URL` still overrides it.

## The page

The site is static: no server code, no third-party requests. The page itself
is about 10 KB compressed (HTML, CSS, script and the logo); the demo frame
loads lazily and is about 170 KB compressed, most of it the app's own
renderer.

The page uses the Wingman brand: solid white (black on a dark system), near-
black (near-white) text, hairline rules and the system UI typeface, with no
web fonts. The one colour is the soft gradient glow behind the demo frame and
the install command; buttons are solid ink. The colours are the custom
properties at the top of `styles.css`. The logo is `favicon.svg`, the
small-size variant of `src/desktop/icons/wingman.svg`.

## The host

One Linux host serves the site and the release tree and takes release
uploads. Its configuration lives on the host, not in this repository. This
section describes what the repository depends on.

| Part | On the host | Written by |
| --- | --- | --- |
| Web server | Caddy, `/etc/caddy/Caddyfile`; HTTPS with a Let's Encrypt certificate Caddy renews | (host setup) |
| `/` and everything but `/content/` | `/srv/agent`, a copy of `site/public/` | `sudo edith-site-update` only |
| `/content/` | `/srv/release/content` | the release script over FTPS only (plus the one-time files below) |
| Upload server | vsftpd on port 2121, passive ports 21000-21010; explicit FTPS only | (host setup) |
| Upload account | `edith-release`: no shell, chrooted to `/srv/release`, can write only in `content/` | (host setup) |

The public name accepts HTTP(S) and FTPS only (ports 80, 443, 2121 and
21000-21010) over IPv4. SSH to the host works only from the owner's own
network or VPN. vsftpd uses Caddy's certificate: a timer
(`vsftpd-cert-sync`, every 15 minutes) copies it over and restarts vsftpd
when the certificate or the public address changes, since passive replies
name the public address.

The web site and the release tree are separate folders, so a site deploy can
never touch a release and an upload can never touch the site. The Caddyfile:

```caddyfile
agent.ascii.computer {
	encode zstd gzip

	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "strict-origin-when-cross-origin"
		Permissions-Policy "camera=(), microphone=(), geolocation=()"
		Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; frame-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
	}

	# Named by content: never changes.
	@immutable path /demo/assets/* /content/objects/* /content/modules/* /content/electron/*
	header @immutable Cache-Control "public, max-age=31536000, immutable"
	# Must always be current.
	@fresh path / /index.html /site.js /styles.css /install.* /demo/ /demo/index.html /content/channels/* /content/latest.json*
	header @fresh Cache-Control "no-cache"
	# Show the scripts as text when opened in a browser.
	@scripts path /install.sh /install.ps1
	header @scripts Content-Type "text/plain; charset=utf-8"

	handle /content/* {
		root * /srv/release
		file_server
	}
	handle {
		root * /srv/agent
		file_server
	}
}
```

If you change the headers here, change them on the host too, and the other
way round.

## Deploying the site

Every release published by the release server deploys the site from the
same commit of master (below). To deploy the site without a release, for
example after a change to the landing page, run this on the release server:

```
sudo wingman-release site            # master
sudo wingman-release site <commit>   # a commit of master instead
```

Either way the web host runs `edith-site-update`. It fetches the commit from
GitHub with a read-only deploy key and copies `site/public/` to `/srv/agent`
byte for byte. Files the site no longer has are deleted. It never touches
`/content/`. The deployed commit is in `/var/lib/edith-site/deployed-commit`.
From a shell on the web host, `sudo edith-site-update [ref]` does the same.

The release server's SSH key on the web host (the `edith` account) is
limited to `/usr/local/sbin/wingman-site-deploy-command`
(`scripts/release-server/site-deploy-command`). That command accepts only a
full commit id, or `check`, which prints the deployed commit.

## Setting up /content/

The host already has these. You need these steps only for a new or rebuilt
host. The release script never uploads these files. Put them in place over FTPS
as `edith-release`, or on the host owned by `edith-release`.

1. The pinned desktop runtime, at `content/electron/electron-v44.4.5-win32-x64.zip`:
   Electron's official archive from https://github.com/electron/electron/releases/tag/v44.4.5,
   158,184,819 bytes, SHA-256 `11c395820a5aaa8ebcc0686b476d0ac98a730274ebfbdc8cf5538a7c2815cb5d`
   (`src/desktop/electron-runtime.json`). When that file pins a new Electron,
   add the new archive before you publish the release that needs it.
2. The dictation model, at `content/models/parakeet-unified-en-0.6b-int8/`: the four
   files named in `src/dictation/parakeet-model.json`, taken from its `source`
   archive. Check each file's size and SHA-256 against that manifest.
3. A first stable release (next section). Until `channels/stable.json` exists,
   `install.ps1` and `install.sh` stop with "No Wingman release has been
   published".

## Publishing a release

A release is the signed upload of one commit of master to one channel:

- **stable**: what installers and the app get by default. Bump the version
  first (`npm version --no-git-tag-version <x.y.z>`, committed and merged).
- **beta**: nightly builds, for copies set to the beta channel
  (`EDITH_CHANNEL=beta`, or Settings, Updates).

The upload always goes to `ftp://agent.ascii.computer:2121/content/` as
`edith-release`, and it always comes from `npm run release:ftp`. Never copy files
into `/srv/release/content` by hand, and never edit a manifest there. The
script sends only files the server does not have yet, and it sends the
manifests last, so a client never sees a manifest whose files are missing. A
manifest that is live stays live: a bad release is fixed with a new one.

The release server publishes releases. GitHub Actions and a Windows computer
are fallbacks.

### The release server

A small Debian container on the home network, `release.home.arpa`. It cannot
be reached from the internet, and it is the only computer besides GitHub
that holds the release key. Its command is `wingman-release`
(`scripts/release-server/`). Run it with sudo in a shell on that server:

| Command | What it does |
| --- | --- |
| `sudo wingman-release stable` | Publishes master to stable. It refuses if package.json's version is already released. |
| `sudo wingman-release beta [commit]` | Publishes master, or an earlier commit of it, to beta |
| `sudo wingman-release site [commit]` | Deploys the website only |
| `sudo wingman-release status` | Shows what each channel serves, the last runs and the next nightly |
| `sudo wingman-release check` | Tests the key, the upload account, GitHub and the web host; publishes nothing |

The **nightly beta** is a systemd timer (`wingman-release-nightly.timer`,
00:00 Pacific). It runs `wingman-release nightly`, which publishes master to
beta unless master's commit already has a `v*` or `nightly-*` tag.

A stable release, start to finish:

1. Merge a pull request that bumps the version
   (`npm version --no-git-tag-version 6.2.0`).
2. On the release server: `sudo wingman-release stable`.

For each release, the command:

1. fetches master, and for stable checks that `v<version>` is not taken;
2. runs `npm ci` (without install scripts) and `npm test`;
3. builds, signs and uploads with `scripts/release-ftp.js --platform win32-x64`.
   The Windows dependencies are installed with `npm ci --os=win32 --cpu=x64`:
   every native dependency is a prebuilt package for each platform, so the
   set matches a Windows build file for file. The `.bin` command shims are
   left out; Wingman runs none of them;
4. checks that `channels/<channel>.json` on the live server names the commit;
5. deploys the website from the same commit (beta from an older commit
   leaves the site alone);
6. installs the release from the live server with `install.mjs` and starts it
   with `scripts/verify-install.js`. This checks Linux and the `npm ci` path;
   it does not start the Windows desktop runtime;
7. creates the tag (`v<version>`, or `nightly-YYYYMMDD`) and the GitHub
   release with generated notes.

Only one run happens at a time. A step that fails stops the run, and the
command exits with an error. Each run is logged to
`/var/lib/wingman-release/logs/` (kept 60 days), and `status` lists the
recent ones. If the run stops after the upload, the release is already live:
fix the problem and publish again. The command publishes each version to
stable only once, but if it stopped before recording the release, running
`stable` again picks up where it left off.

**Settings and secrets** are in `/etc/wingman-release/`, readable by root and
the `wingman` service account only:

| File | What | When it changes |
| --- | --- | --- |
| `config` | `SITE_HOST`, `PLATFORMS` (default `win32-x64`; add `linux-x64`, `darwin-arm64` to prebuild those too) | rarely |
| `release-key.pem` | the release key (`EDITH_RELEASE_KEY_PEM` in GitHub) | only with a new key in `src/update/release-key.js` |
| `ftp-password` | the `edith-release` upload password | whenever it changes on the web host (update GitHub's `EDITH_FTP_PASSWORD` too) |
| `github-token` | fine-grained token: this repository only, Contents read/write | before it expires (`check` reports a token that no longer works) |
| `site-key` | SSH key for the web host's deploy command | never |

To set up a new server, copy `scripts/release-server/` onto a Debian 13
container and run `sudo ./setup.sh`. It installs Node.js 22 and the GitHub
CLI, creates the `wingman` service account, installs the command and enables
the timer. Then add the files above, add `site-key.pub` to the web host (the
`authorized_keys` line is in `site-deploy-command`), and run
`sudo wingman-release check`. Run `setup.sh` again after changing anything in
`scripts/release-server/`; it updates the command and the timer and leaves
the secrets alone.

### Publishing from GitHub Actions

`.github/workflows/publish.yml` is the fallback for when the release server is
down. It runs only by hand, so it never publishes again what the release
server already published; tags the server creates do not start it. It runs
the release script on a Windows runner after `npm test`, and records the
release on GitHub:

- **beta**: `gh workflow run publish.yml` cuts `nightly-YYYYMMDD` from
  master, unless master's commit is already released.
- **stable**: tag the version bump on master and push the tag
  (`git tag v6.2.0 && git push origin v6.2.0`). Then run
  `gh workflow run publish.yml -f tag=v6.2.0`. A tag that is not on master,
  or that does not match the version, fails the run.

The GitHub release is created only after the upload succeeds,
`channels/<channel>.json` names the new commit, and the release has been
installed from the live server and started:

- on the Windows runner with `install.mjs` (the prebuilt dependencies), then
  `scripts/verify-install.js` checks the installed `release.json` names the
  published commit, loads the copy's main modules with an empty home folder
  and test-starts its desktop runtime (`launch.js --check`);
- on a Linux runner the same way without the desktop runtime, which exercises
  the `npm ci` path that macOS and Linux installs take.

A failed check fails the run and records no GitHub release, but it does not
take the uploaded manifest back. The workflow does not deploy the site: run
`sudo wingman-release site` afterwards if the installers changed (the
Windows check warns when they differ).

Secrets are in the repository's `release` environment (deployable from
master and `v*`/`nightly-*` tags only): `EDITH_RELEASE_KEY_PEM`,
`EDITH_FTP_PASSWORD`, and the variable `EDITH_FTP_USER` (`edith-release`).
A run that fails within seconds with no steps run usually means GitHub would
not start a job (for example, an account billing problem).

### Publishing by hand

Publish from your own computer only when neither of the others can. You need:

- Node.js 22.13+, git and curl. On Windows the dependencies are built for
  Windows by default. Elsewhere, pass `--platform win32-x64` so Windows
  installs get prebuilt dependencies;
- the release key at `~/.edith-release/edith-release-key.pem`, or its path in
  `EDITH_RELEASE_KEY` (see [the release key](../docs/maintaining.md#the-release-key)).
  The script refuses a key that `src/update/release-key.js` does not list;
- the upload password (`/etc/wingman-release/ftp-password` on the release
  server).

Then, in a clean checkout of the commit to release:

```powershell
git checkout master; git pull; git status        # nothing uncommitted
npm ci; npm test
$env:EDITH_FTP_USER = "edith-release"
$env:EDITH_FTP_PASSWORD = "<upload password>"
npm run release:ftp -- --channel stable --platform win32-x64 --upload ftp://agent.ascii.computer:2121/content/
Remove-Item Env:EDITH_FTP_PASSWORD
```

Use `--channel beta` for a beta. Without `--upload` it only builds and signs
into `release/ftp/edith/` and lists what it would send, which is a safe
rehearsal. Then check the release:

```powershell
curl.exe -fsS https://agent.ascii.computer/content/channels/stable.json | node -p "JSON.parse(require('fs').readFileSync(0)).commit"
git rev-parse --short=12 HEAD                    # must match
node site/public/install.mjs --dir $env:TEMP\edith-verify --channel stable --base https://agent.ascii.computer/content/
node scripts/verify-install.js --dir $env:TEMP\edith-verify --commit (git rev-parse --short=12 HEAD) --desktop --site https://agent.ascii.computer/
```

Last, record a stable release with its tag: `git tag v<version>`, then
`git push origin v<version>`. The nightly then treats the commit as released.
Deploy the site if the installers changed.

## The installers

`install.ps1` (Windows) and `install.sh` (macOS, Linux) find Node.js 22.13 or
newer and stop with instructions if it is missing: they never install Node.js.
Both run `install.mjs`, which installs only a release whose channel manifest
carries a valid Ed25519 signature from the key in `src/update/release-key.js`,
and only files whose size and SHA-256 match that manifest. It stages the copy
next to the target folder and moves it into place at the end, so a failure
leaves nothing behind. Work networks that filter the web may refuse one
client and allow another: `install.ps1` downloads `install.mjs` with
`curl.exe` from System32 (PowerShell's web client only where that fails) and
runs it only if it starts with `// EDITH installer`, and `install.mjs` retries
with curl when `fetch` is refused. A refusal is reported in a few lines, never
as the filter's page. On Windows the installed copy's
`scripts/install-edith.ps1` then verifies and test-starts the desktop runtime
and creates the shortcuts. Options are environment variables:
`EDITH_CHANNEL=beta`, `EDITH_INSTALL_DIR`, and on macOS and Linux
`EDITH_BIN_DIR`. `test/site.test.js` covers signatures, tampering, unsafe
paths, expiry, channels and the dependencies archive.

Run again where Wingman is installed, the same command updates that copy. The
desktop app updates itself from Settings, Updates, but a copy used from the
terminal (macOS, Linux) has no other way to get a new release. `install.mjs`
never writes over the installed files, which a running Wingman may be using: it
stages the newer release in `versions/<commit>` with its dependencies (the
set for its lockfile in `versions/modules`, shared with other releases), names
it in `versions/active.json`, and removes releases that no channel and no
running Wingman uses. The launcher starts it the next time Wingman starts. This
is the layout of `src/update/versions.js` and what the app's updater does,
repeated in `install.mjs` because that file runs without Wingman;
`test/installer-update.test.js` runs the app's launcher and updater over the
result so the two cannot drift apart unnoticed. It takes the updater's
staging lock, downloads every file of the release (it does not copy unchanged
ones from disk as the app does), keeps the copy's channel unless
`EDITH_CHANNEL` is set, and leaves a git checkout alone. `install.mjs` exits
with 0 when it installed or updated, 3 when there was nothing to do, 1 when it
failed.

All of them print as one installer: a heading, one line per finished step
(`✓ Node.js 22.14.0  C:\Program Files\nodejs\node.exe`), then closing lines.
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
