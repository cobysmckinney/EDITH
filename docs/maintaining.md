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

`npm test` runs Node's built-in test runner over `test/*.test.js`, including offline computer-use contract, translation and validation cases. Tests use temporary fixture homes and workspaces and mocked provider, UI and process adapters, never live credentials or providers. Windows-only cases run only on Windows; passing on Linux does not establish Windows or PowerShell behavior. `test/remote-hosts.test.js` and `test/changes.test.js` must be run whole, not filtered.

CI (`.github/workflows/ci.yml`) runs on pull requests: the suite on Linux, then on Windows; the desktop smoke test on Windows; and a check that the committed builds of the renderer (`src/desktop/dist`) and of the demo (`site/public/demo`) match the source. Changes that only touch Markdown skip CI.

## Built files

- **Renderer**: the React renderer in `src/desktop/renderer` is built with Vite into `src/desktop/dist`, which Electron loads directly, so the desktop never runs a development server. Commit the updated build with renderer changes: `npm run build`.
- **Website demo**: `site/demo` bundles the same renderer with a stand-in backend into `site/public/demo`. After renderer changes run `npm run build:site`; after protocol or tool-output changes run `npm run site:record`, then `npm run build:site`. See [site/README.md](../site/README.md#the-live-demo).
- **Docs**: [Commands](commands.md) is generated from the command catalog (`src/agent/command-catalog.js`) and the key reference in [Configuration](configuration.md) from the settings registry (`src/settings-registry.js`: each entry's `group` and `docs`). After changing either, run `npm run docs:build`. `test/docs.test.js` fails while they are out of date, when the code reads a config key the registry does not list, and when a setting has no docs.

The manual is `README.md` and `docs/*.md`. The desktop Help page and the terminal's `/docs` read `docs/` (`src/help-topics.js`): each file is a topic, its `##` headings are what Help lists and searches, and the order is the one in `README.md`'s documentation index.

## Releases

Releases are distributed from https://agent.ascii.computer/content/, one tree for both channels. This section covers how a release is built. Releases are published by the release server's `wingman-release` command (`scripts/release-server/`). For the step-by-step deploy (the host, the release server, the GitHub Actions and by-hand fallbacks, checking a release, and deploying the site), see [site/README.md](../site/README.md#publishing-a-release).

### Versions

Move `package.json` and `package-lock.json` together: `npm version --no-git-tag-version <x.y.z>`. The updater ignores the lockfile's version field, but the two should not disagree.

### The release key

`npm run release:key`, once, on the computer that publishes releases, creates the Ed25519 release key in `~/.edith-release` (back it up; never commit or share it) and prints the public key for `src/update/release-key.js`. Installed copies accept only releases signed by a key listed there. The private key never enters the repository.

### Publishing

```
npm run release:ftp [-- --channel stable|beta] [-- --platform win32-x64] [-- --upload ftp://agent.ascii.computer:2121/content/]
```

builds `release/ftp/edith/` from the last commit. `--platform win32-x64[,linux-x64,...]` chooses the prebuilt dependency sets the manifest carries (default: this computer's); another platform's is installed with `npm ci --os --cpu`, which works because every native dependency is a prebuilt package for each platform. The release server passes `win32-x64`. `--upload` (with `EDITH_FTP_USER` and `EDITH_FTP_PASSWORD` set) sends, over FTPS only (`curl --ssl-reqd`), only the files the published manifests do not already list, manifests last. It refuses to sign with a key the app does not trust. Publish at least every 180 days: installed copies refuse an expired manifest.

The release tree (`/content/`) is content-addressed and shared by both channels:

```
channels/stable.json(.sig)   signed manifest of the newest stable release
channels/beta.json(.sig)     signed manifest of the newest beta release
objects/<sha256>             every file of every release but test/, named by content
modules/<fp>-<os>-<arch>-<sha>.zip   prebuilt node_modules for a lockfile
                             (npm ci --omit=dev on the publishing computer;
                             cached in release/cache/modules)
electron/<archive>           the pinned desktop runtime (not uploaded by the script)
latest.json(.sig), EDITH-*.zip   the format-1 release that copies older than 5.1 read
```

A channel manifest holds the version, commit, release notes (every commit since the channel's previous release), each file's path, size and SHA-256, the dependencies archive, and an expiry 180 days out. Promoting a beta to stable uploads one manifest, and switching channel in the app downloads only what differs. A stable release also writes `EDITH-<version>-<commit>.zip` and `latest.json(.sig)`. A server with only `latest.json` still updates stable (the whole zip).

A release is every tracked file except those `.gitattributes` marks `export-ignore` (`test/`). Copies up to 5.1.0 update by copying files over the old ones, which deletes nothing, so a file an earlier release shipped that the tree no longer has must be listed in `OBSOLETE_FILES` (`src/update/cleanup.js`); the release script refuses to publish while that list misses such a file or names one still shipped.

### Vendored bundle

For carrying Wingman to a computer that cannot reach the website:

```
npm run release:vendored
```

writes `release/vendored/EDITH-<version>-vendored-<commit>.zip` from the last commit and prints its SHA-256. The zip holds the tracked source and the Electron archive once (as `vendor/electron/<archive>`); it leaves out .git and node_modules. The archive is downloaded into `release/cache/electron` and verified against `src/desktop/electron-runtime.json`; a verified cached copy is reused. Uncommitted changes to tracked files stop the build, so the zip always matches a commit.

On the destination (for example after copying the zip through OneDrive), compare `Get-FileHash` with the printed SHA-256, expand the zip, then run `scripts/install-edith.cmd` (or `npm ci` and `npm start desktop`). The first desktop launch verifies the bundled Electron archive against `src/desktop/electron-runtime.json`; no Electron download happens. Node.js 22.13+ and npm registry access are still needed there. `npm ci --omit=dev` is enough to run the shipped UI; it skips the renderer build tools.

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
