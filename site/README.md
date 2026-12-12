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

Deploying the site and publishing a release are separate steps: see
[Deploying the site](#deploying-the-site) and
[Publishing a release](#publishing-a-release).

`/content/` is one content-addressed tree for both channels; its layout, the
release key and the release script are in
[docs/maintaining.md](../docs/maintaining.md#releases). The app's default
update address is `https://agent.ascii.computer/content/`
(`src/update/updater.js`); `WINGMAN_UPDATE_URL` still overrides it. From
27.1, the app and `install.mjs` first read the format-3 envelope
`/releases/<channel>.json`, with the files on GitHub Releases, and fall back
to `/content/` while there is none (`src/update/release-envelope.js`;
[docs/maintaining.md](../docs/maintaining.md#publishing)).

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

## After the cut-over: GitHub Pages and GitHub Releases

Everything from "The host" to "Publishing by hand" describes the release
server and the web host, which publish until the cut-over (phase P5 of
[the GitHub Releases plan](../docs/github-releases-plan.md)). Afterwards:

- **The site** is deployed by `.github/workflows/pages.yml` to GitHub Pages:
  `site/public` from `master`, plus `releases/<channel>.json` (the format-3
  envelopes) and the `/content/` bridge for copies up to 6.4, both taken
  from the `release-state` branch (`scripts/release-pages.js`). It runs on a
  push to `master` that changes `site/`, daily, and after every release or
  management action. Pages sets no security headers and serves the
  installers by their extension's type (plan, 4.4).
- **Releases** are made by `.github/workflows/release.yml` (nightly beta from
  `next`; stable from `master` by hand, after the owner approves) and are
  GitHub Releases: `v<version>` and `nightly-YYYYMMDD[-<sha7>]`, each with the
  source archive, `SHA256SUMS`, the signed format-2 manifest and the format-3
  envelope. Dependencies archives are in `deps-<fingerprint:12>` releases,
  uploaded once per lockfile. See
  [Releases on GitHub](../docs/maintaining.md#releases-on-github-after-the-cut-over).
- **Taking a release back**: `.github/workflows/release-manage.yml` with
  `pause` or `rollback` (the same rules as below), and `bridge-target` to
  choose what `/content/` serves to copies up to 6.4. The beta manifest there
  stays what the old host serves (owner decision H) and is only renewed.
  `/content/` stays at least 6 months after 27.1.0 (owner decision F).
- Until the cut-over every run of these workflows is a dry run: it builds,
  signs, drafts and tests, then deletes its drafts, and Pages builds the site
  without deploying it.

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
	@immutable path /demo/assets/* /content/source/* /content/objects/* /content/modules/* /content/electron/*
	header @immutable Cache-Control "public, max-age=31536000, immutable"
	# Must always be current.
	@fresh path / /index.html /site.js /styles.css /install.* /demo/ /demo/index.html /content/channels/*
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

Until the cut-over (then: [GitHub Pages](#after-the-cut-over-github-pages-and-github-releases)), the site follows `master`: a release the release server publishes from
master's own commit deploys the site from it too (below). To deploy the site
without a release, for example after a change to the landing page, run this
on the release server:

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

1. The pinned desktop runtime, where `src/desktop/electron-runtime.json`'s `url`
   says (`content/electron/signed-<sha256, 12>/electron-v44.4.5-win32-x64.zip`): Electron's
   official archive (the manifest's `source`) with its unsigned programs and libraries
   signed. `node scripts/sign-electron.js --upload <upload address of content/>` builds
   and uploads it (see docs/maintaining.md, "Signed desktop runtime"). When that
   file pins a new Electron, upload the new archive before you publish the
   release that needs it: the release script checks it is there.
2. The dictation model, at `content/models/parakeet-unified-en-0.6b-int8/`: the four
   files named in `src/dictation/parakeet-model.json`, taken from its `source`
   archive. Check each file's size and SHA-256 against that manifest.
3. A first stable release (next section). Until `channels/stable.json` exists,
   `install.ps1` and `install.sh` stop with "No Wingman release has been
   published".

## Publishing a release

Until the cut-over ([after it](#after-the-cut-over-github-pages-and-github-releases)), a release is the signed upload of one commit to one channel (the branches
are in [docs/maintaining.md](../docs/maintaining.md#branches)):

- **stable**: what installers and the app get by default, from `master`.
  Merge `next` into `master` first. The version is stamped, never set by
  hand ([Versions](../docs/maintaining.md#versions)): a stable is the first
  release of the line `package.json` names, `--fix` the live stable's next
  fix. Its
  PowerShell scripts are Authenticode-signed (`--sign`), which only a
  Windows computer with the signing tools can do (see
  [Code signing](../docs/maintaining.md#code-signing)).
- **beta**: nightly builds of `next`, for copies set to the beta channel
  (`WINGMAN_CHANNEL=beta`, or Settings, Updates). A fix made on `master` can be
  published to beta too.

The upload always goes to `ftp://agent.ascii.computer:2121/content/` as
`edith-release`, and it always comes from `npm run release:ftp`. Never copy files
into `/srv/release/content` by hand, and never edit a manifest there. The
script sends only files the server does not have yet, and it sends the
manifest last, so a client never sees a manifest whose files are missing. The
manifest and its signature are uploaded under temporary names and renamed
into place, the `.json` last, so a client never reads one without the
other. A release's date (`releasedAt`) is when its manifest is signed, so
any release published later is newer to installed copies. A bad release is
taken back with `pause` or `rollback` (see
[Taking a release back](#taking-a-release-back)).

The release server publishes the nightly beta, deploys the site and records
every release. It has no signing tools, so the stable upload itself is made
on the Windows computer that has them ([Publishing by hand](#publishing-by-hand));
the release server does the rest. GitHub Actions is a fallback.

### The release server

A small Debian container on the home network, `release.home.arpa`. It cannot
be reached from the internet, and it is the only computer besides GitHub
that holds the release key. Its command is `wingman-release`
(`scripts/release-server/`). Run it with sudo in a shell on that server:

| Command | What it does |
| --- | --- |
| `sudo wingman-release stable` | Releases master as stable. When stable already serves master's commit (uploaded with `--sign` from the desktop), it deploys the website, checks the install and records the release. Otherwise it builds with `--sign`, which this server refuses before the tests because it cannot sign. It refuses if package.json's version is already released from another commit. |
| `sudo wingman-release beta [commit]` | Publishes next, or another commit of next or master, to beta. A branch name means the branch on GitHub |
| `sudo wingman-release renew [stable\|beta]` | Re-signs the live manifest of a channel (default both) with a new expiry, 180 days out, and nothing else changed |
| `sudo wingman-release pause <channel> [commit] [--force]` | Takes the newest release back from new installs (see below) |
| `sudo wingman-release rollback <channel> [commit] [--force]` | Moves every copy on the newest release back to the one before (see below) |
| `sudo wingman-release site [commit]` | Deploys the website only |
| `sudo wingman-release status` | Shows what each channel serves, when each manifest expires, the last runs and the next nightly |
| `sudo wingman-release check` | Tests the key, the upload account (including the renames a manifest goes live with), GitHub and the web host; publishes nothing |

The **nightly beta** is a systemd timer (`wingman-release-nightly.timer`,
00:00 Pacific). It runs `wingman-release nightly`, which first renews any
channel's manifest that expires within 45 days, then publishes `next` to
beta unless its commit already has a `v<version>` or `nightly-*` tag or
either channel already serves it.

Installed copies refuse a manifest after its expiry, 180 days after it was
signed, and the website installer does too. The nightly's renewal keeps
stable, which gets a new release only once a quarter, from reaching that
date; `status` shows each expiry. A renewed manifest differs from the live
one only in its expiry and signature, so no copy downloads anything.

A release's date is when it is signed, so a nightly is always newer than the
live stable release, and `next` needs no merge of `master` to be released
after a stable. Beta copies from 27 on run the higher version of beta and
stable when both are calendar versions (a nightly toward 27.2 stays above a
27.1 fix); 6.x copies run whichever was released later, so for a few hours
after a stable release (until the next nightly) they run that stable
release.

A stable release, start to finish:

1. On `next`, assemble the release notes (`node scripts/release-notes.js
   assemble`), edit `docs/releases/<X.Y>.md` for people who use Wingman, and
   commit it with the deleted fragments
   ([Release notes](../docs/maintaining.md#release-notes)). The upload
   refuses a stable without it.
2. Merge `next` into `master`. Nothing is bumped: the upload stamps the
   version (add `--fix` for a fix).
3. On the Windows computer with the signing tools, upload it with `--sign`
   ([Publishing by hand](#publishing-by-hand)).
4. On the release server: `sudo wingman-release stable`. It sees that stable
   serves master's commit, so it builds nothing: it deploys the website,
   installs the release from the live server and records `v<version>`.

For each release it builds, the command:

1. fetches master and next, and for stable checks that `v<version>` is not taken;
2. runs `npm ci` (without install scripts) and `npm test`;
3. builds, signs and uploads with `scripts/release-ftp.js --platform win32-x64`
   (and `--sign` for stable; beta ships its PowerShell scripts unsigned here).
   The Windows dependencies are installed with `npm ci --os=win32 --cpu=x64`:
   every native dependency is a prebuilt package for each platform, so the
   set matches a Windows build file for file. The `.bin` command shims are
   left out; Wingman runs none of them;
4. checks that `channels/<channel>.json` on the live server names the commit;
5. deploys the website when the commit is master's own (a beta of `next`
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

#### Taking a release back

Every manifest the command signs, and every live one it reads, is kept in
`/var/lib/wingman-release/manifests/<channel>/` (named by time, what made it
and the commit). `pause` and `rollback` sign one of those again; a kept file
is used only when the release key signed it. Neither builds or uploads
anything but the manifest, and both run next's `scripts/release-ftp.js`.

- `pause <channel>` serves the release before the newest one again with its
  own release date and a new expiry. Nobody new takes the newest release,
  copies already on it stay on it, and new installs get the one before. A
  new release replaces the pause.
- `rollback <channel>` serves the release before the newest one with today
  as its release date. Every copy on the newest release, 6.x included,
  takes it as an update at its next check (within about 4 hours): from the
  copy it may still have on disk, otherwise by download. Use it when the newest release hurts
  the people who already have it.

Both go back one release from the newest one published, skipping a release
already paused or rolled back. Going further, or naming an older release by
its commit, needs `--force`: a release is only sure to read what the
release right after it wrote. A pause can be followed by a rollback to the
same release. The history starts with the first run that kept it, so
releases before that cannot be gone back to.

A beta rollback is refused when the live stable release was published after
the release it would go back to: beta copies that still have that release
on disk would switch to it and back to stable at every check. Pause beta
instead, or publish stable's commit to beta (`wingman-release beta <commit>`).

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
`npm test` on Linux, then the release script on a Windows runner (the script
needs no npm packages, so that runner skips `npm ci`), and records the
release on GitHub:

- **beta**: `gh workflow run publish.yml` cuts `nightly-YYYYMMDD` from
  `next`, unless either channel already serves that commit.
  `-f tag=nightly-YYYYMMDD` publishes an existing tag on `next` or `master`.
- **stable**: tag master with the version the release stamps and push the
  tag (`git tag v27.1.0 && git push origin v27.1.0`). Then run
  `gh workflow run publish.yml -f tag=v27.1.0`. A tag that is not on master,
  or that names another version than the stamp (`--expect-version`), fails
  the run. The runner cannot sign
  the PowerShell scripts, so stable is uploaded from the desktop with
  `--sign` first; the run then only records the release, because it sees
  `channels/stable.json` already names the commit.

The Plan job (`scripts/release-plan.js`) makes these decisions from the
live manifests, not from git tags alone, and warns when a channel's
manifest expires within 30 days (the release server's nightly renews it 45
days out, so the warning means the nightly has not been running).

The GitHub release is created only after the upload succeeds,
`channels/<channel>.json` names the new commit, and the release has been
installed from the live server and started:

- on the Windows runner with `install.mjs` (the prebuilt dependencies), then
  `scripts/verify-install.js` checks the installed `release.json` names the
  published commit, loads the copy's main modules with an empty home folder
  and test-starts its desktop runtime (`src/main.js check`);
- on a Linux runner the same way without the desktop runtime, which exercises
  the `npm ci` path that macOS and Linux installs take.

A failed check fails the run and records no GitHub release, but it does not
take the uploaded manifest back. The workflow does not deploy the site: run
`sudo wingman-release site` afterwards if the installers changed (the
Windows check warns when they differ).

Secrets are in the repository's `release` environment (deployable from
master, next and `v*`/`nightly-*` tags only): `EDITH_RELEASE_KEY_PEM`,
`EDITH_FTP_PASSWORD`, and the variable `EDITH_FTP_USER` (`edith-release`).
A run that fails within seconds with no steps run usually means GitHub would
not start a job (for example, an account billing problem).

### Publishing by hand

A stable release is uploaded this way, from the Windows computer that has
the signing tools; publish a beta from your own computer only when neither
of the others can. You need:

- Node.js 24+, git and curl. On Windows the dependencies are built for
  Windows by default. Elsewhere, pass `--platform win32-x64` so Windows
  installs get prebuilt dependencies;
- for stable, the signing tools (see
  [Code signing](../docs/maintaining.md#code-signing)): `--sign` stops the
  run when the PowerShell scripts cannot be signed;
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
npm run release:ftp -- --channel stable --sign --platform win32-x64 --upload ftp://agent.ascii.computer:2121/content/
Remove-Item Env:EDITH_FTP_PASSWORD
```

Add `--fix` for a fix release. `--print-version` prints the version it would
stamp and stops; `node scripts/release-version.js stamp` gives the same
answer from versions passed to it (see [Versions](../docs/maintaining.md#versions)). Use `--channel beta` (from `next`, without `--sign`) for a beta. Without `--upload` it only builds and signs
into `release/ftp/edith/` and lists what it would send, which is a safe
rehearsal. Then check the release:

```powershell
curl.exe -fsS https://agent.ascii.computer/content/channels/stable.json | node -p "JSON.parse(require('fs').readFileSync(0)).commit"
git rev-parse --short=12 HEAD                    # must match
node site/public/install.mjs --dir $env:TEMP\edith-verify --channel stable --base https://agent.ascii.computer/content/
node scripts/verify-install.js --dir $env:TEMP\edith-verify --commit (git rev-parse --short=12 HEAD) --desktop --site https://agent.ascii.computer/
```

Last, on the release server, `sudo wingman-release stable` deploys the site
and records the release with its tag. Without the release server: `git tag
v<version>`, `git push origin v<version>`, and deploy the site if the
installers changed.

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
installed copy's `scripts/install-edith.ps1` then verifies and test-starts the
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
