# agent.ascii.computer

The EDITH website, its one-line installers and the release tree, all on one
host:

| URL | What | From |
| --- | --- | --- |
| `/` | the landing page | `site/public/index.html`, `styles.css`, `site.js` |
| `/demo/` | the live demo (the real renderer, replaying recorded runs) | `site/public/demo/` (built) |
| `/install.ps1`, `/install.sh` | the one-line installers | `site/public/` |
| `/install.mjs` | the part of the installer that verifies and installs | `site/public/` |
| `/content/` | the release tree the installers and the app update from | `npm run release:ftp` |

`/content/` is one content-addressed tree for both channels:

```
content/channels/stable.json(.sig)   signed manifest of the newest stable release
content/channels/beta.json(.sig)     signed manifest of the newest beta release
content/objects/<sha256>             every file of every release, named by content
content/modules/<fp>-<os>-<arch>.zip prebuilt node_modules per lockfile and platform
content/electron/<archive>           the pinned desktop runtime
content/latest.json(.sig), EDITH-*.zip   the format-1 release that copies older than 5.1 read
```

Both channels share `objects/`: promoting a beta to stable uploads one
manifest, and switching channel in the app downloads only what differs. The
app's default update address is `https://agent.ascii.computer/content/`
(`src/update/updater.js`); `EDITH_UPDATE_URL` still overrides it.

## Deploying

Copy `site/public/` to the web root and keep `content/` beside it (it is not
in the repository; the release script fills it). The site is static: no
server code, no third-party requests. The page itself is about 26 KB
compressed (HTML, CSS, script and its one font); the demo frame loads lazily
and is about 170 KB compressed, most of it the app's own renderer.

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
	@immutable path /demo/assets/* /content/objects/* /content/modules/* /content/electron/*
	header @immutable Cache-Control "public, max-age=31536000, immutable"
	# Must always be current.
	@fresh path / /index.html /site.js /styles.css /install.* /demo/ /demo/index.html /content/channels/* /content/latest.json*
	header @fresh Cache-Control "no-cache"
	# Show the scripts as text when opened in a browser.
	@scripts path /install.sh /install.ps1
	header @scripts Content-Type "text/plain; charset=utf-8"
}

# Installed copies before this change update from the old address: send them here.
ftp.ascii.computer {
	handle_path /pub/edith/* {
		redir https://agent.ascii.computer/content{uri} 308
	}
	# ... the rest of the existing site
}
```

The redirect is safe: both update transports follow HTTPS-to-HTTPS redirects
only, and every manifest and file is still checked against the release key and
its SHA-256.

## Moving from ftp.ascii.computer/pub/edith

1. Copy the existing `/pub/edith/` tree to `/content/` (at least `electron/`,
   `latest.json`, `latest.json.sig` and the zip it names).
2. Deploy `site/public/` and the Caddy configuration above, including the
   redirect.
3. Publish the next release from a commit that includes this change, uploading
   to the directory served as `/content/`:
   `npm run release:ftp -- --upload ftp://<server>:2121/<path to content>/`.
   It writes `channels/stable.json`, which the installers need: until a
   channel manifest is published, `install.ps1` and `install.sh` stop with
   "No EDITH release has been published".

## The installers

`install.ps1` (Windows) and `install.sh` (macOS, Linux) find Node.js 22.13 or
newer and stop with instructions if it is missing: they never install Node.js.
Both run `install.mjs`, which installs only a release whose channel manifest
carries a valid Ed25519 signature from the key in `src/update/release-key.js`,
and only files whose size and SHA-256 match that manifest. It stages the copy
next to the target folder and moves it into place at the end, so a failure
leaves nothing behind. On Windows the installed copy's
`scripts/install-edith.ps1` then verifies and test-starts the desktop runtime
and creates the shortcuts. Options are environment variables:
`EDITH_CHANNEL=beta`, `EDITH_INSTALL_DIR`, and on macOS and Linux
`EDITH_BIN_DIR`. `test/site.test.js` covers signatures, tampering, unsafe
paths, expiry, channels and the dependencies archive.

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
- New scenario: add it to `site/demo/scenarios.js` and a chip in
  `site/public/index.html`, then record and build.

The host page drives the demo with `postMessage` (same origin only): `visible`
starts the first scenario once, `run` types a scenario's request into the
composer. The demo takes keyboard focus only after the visitor clicks or types
in it, so it never scrolls the page or steals focus. Requests that match no
recording get a short reply listing the ones that do, and anything else the
demo cannot do is refused with a message in the app.
