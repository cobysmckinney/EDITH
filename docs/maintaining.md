# Maintaining Orion

<!-- help: administrators -->

For people who change Orion itself. [AGENTS.md](../AGENTS.md) is the rulebook: architecture, security rules and product direction. Product direction in one line: Orion is a general-purpose personal and workflow agent (browser work, research, inbox and admin tasks, reusable skills, continuity across sessions); coding is a capability, not the default task.

## Working from a checkout

Node.js 24 or newer. Run `npm ci` once, then:

| Command | What it does |
| --- | --- |
| `npm start desktop` | The desktop app (`node src/main.js desktop`). |
| `npm start` | The terminal interface. |
| `npm start scheduler` | The headless scheduler. |
| `npm run debug` | Save a debug pack (`node src/main.js debug`). |
| `npm test` | The test suite. |
| `npm run test:desktop` | The desktop smoke test: the real Electron window with an isolated home and a local fake provider (`test/desktop-smoke.js`). `-- --setup` starts without configuration and goes through first-run setup. Its checks use the page's own focus, so it passes with another window in front; `-- --os-focus` (CI) also checks what needs the operating system's focus (the system clipboard, typing into a page), and `-- --window-in-front` puts a window of its own in front of the app's to check that. |
| `npm run design:review` | Generate a standalone [Orion gallery](../design/README.md) from the built website demo with sample work in both themes. |
| `npm run test:a11y` | The accessibility check (`test/accessibility-smoke.js`, #759) loads the built website demo (`site/public/demo`) in a sandboxed desktop window with network requests blocked. On each screen (the active bot, its menus, Activity, a risky approval, Browser, every sidebar place, each Settings tab and first-run setup's screens) it runs axe-core's WCAG 2.0–2.2 A and AA rules and best practices in the dark and the light theme and fails on a serious or critical issue; runs the naming rules again with every `title` removed, so no control is named only by its tooltip; checks the page does not scroll sideways at 200% zoom; and tabs through the screen, failing on a focus stop that is not shown. Run `npm run build:site` first. It is not a screen-reader test and not a conformance statement. |
| `npm run budget:update` | Record the request budget snapshot again (`test/fixtures/request-budget.json`) after a change that makes requests larger or smaller on purpose. |
| `npm run build` | Regenerate the desktop bridge (`build:ipc`: `src/desktop/preload.cjs` and the method tables in `src/desktop/PROTOCOL.md`, from `src/desktop/ipc/`), then rebuild the renderer (`build:desktop`) and the website's demo (`build:site`). |
| `npm run docs:build` | Rebuild the generated parts of `docs/`. |
| `npm run docs:check` | Check the manual’s local links, command and settings references, and release-note fragments. |
| `npm run disk` | Show the size of generated folders in this checkout and estimate what unused optional packages take up. |
| `npm run site:record` | Record the demo's runs again (Windows). |
| `npm run release:vendored` | Build the vendored bundle. |
| `npm run release:key` | Create the release key, once. |
| `npm run install:windows`, `npm run install:shortcut` | Create shortcuts for this folder (see [Installing and updating](installing.md#setting-up-a-checkout)). |

### Reclaiming space in a checkout

Run `npm run disk` to inspect this checkout. To remove the listed packages, run `npm run disk -- --prune-unused` after any install or build finishes. The command checks each installed name and version against the lockfile and skips linked directories. It removes the Claude SDK's bundled CLI and the PDF drawing packages Orion leaves out of releases. It keeps the SDK, your own Claude Code installation, type declarations and source maps. Running `npm ci` restores the optional packages.

Release bundles, test output and npm caches are counted when present and left alone. The command never scans Orion's user data, other worktrees or installed versions.

## Tests

`npm test` runs Node's built-in test runner over `test/*.test.js`, including offline contract, translation and validation cases. `scripts/run-tests.js` labels each output line by lane. The process lane runs the files listed in `test/helpers/lanes.js` two at a time. The main lane runs the rest at Node’s default concurrency. On Windows machines with four or fewer CPUs the main lane finishes before the process lane starts, so the PDF worker and PowerShell children have time to start. Elsewhere the lanes run together. `npm test -- --lane process` runs one lane, `--lane powershell` the files that start PowerShell (the Windows PowerShell 5.1 lane), `--report <file>` also writes each file's time and the names of the tests that failed as JSON, other options go to `node --test`, and `node --test "test/*.test.js"` still runs everything at once. A test that runs over two minutes fails (`--test-timeout=120000`, unless the options give their own), and the run ends with its ten slowest files.

A file that needs a home of its own can use `fixtureHome` (`test/helpers/fixture-home.js`): an isolated HOME and workspace, set before the file imports `src/`; after its tests, the agents it was given quit, its teardowns run, and the folder is removed with retries, because on Windows a child that has just exited can still hold a file in it (`EPERM`). A test that changes `PSModulePath` calls `disposeScriptCheck`, so the shared parse worker starts again with the new path. Tests use temporary fixture homes and workspaces and mocked provider, UI and process adapters, never live credentials or providers.

Windows-only cases run only on Windows; passing on Linux does not establish Windows or PowerShell behavior. On Windows, Orion's PowerShell children are PowerShell 7 when it is installed and Windows PowerShell 5.1 otherwise (`powerShellHost`, `src/windows-system.js`); the installer tests run `install.ps1` and `install-orion.ps1` under every PowerShell the computer has (`test/powershells.js`), and `test/site.test.js` checks on any platform that those scripts stay ASCII and use nothing only one of Windows PowerShell 5.1 and PowerShell 7 has. Run the entire `test/remote-hosts.test.js` file without filters.

The Node test runner refuses the live WinRM, SSH and remote PowerShell transports. Use an injected transport for tests that exercise a remote tool. For a local PowerShell fixture, install the stand-ins in the same invocation as the wrapper so a restarted shell cannot lose them. The host tests make a separate check on loopback only.

For the offline enterprise workflows, run `test/enterprise-workflows.test.js` and `test/machine-policy.test.js` with the normal test runner. They use a simulated Microsoft 365 tenant and temporary policy files. The workflow tests check approvals, account changes, changed recipients, permission refusals, delegation and unattended tasks. See [pilot checks](deploying.md#pilot-checks) for the checks that require a managed installation.

`test/request-budget.test.js` builds real requests of a scripted scenario (terminal and desktop; native, bridge, and the Claude Code and Codex runtimes) and compares their sizes, per section and per tool, and how much each shares with the one before, with `test/fixtures/request-budget.json`. Any difference fails the test, so a change to prompt text, tool schemas or request layout shows up as a snapshot diff: when it is intended, run `npm run budget:update` and commit the snapshot with the change. Run the test with `REQUEST_BUDGET_DUMP=<folder>` to see the requests it measured. The snapshot's budgets and prefix targets are edited by hand.

On a pull request, `.github/workflows/ci.yml` runs `scripts/ci-changes.js` in the Linux checkout. It compares the merge commit with its first parent to decide which suites run. Both sides of a rename count. If Git cannot list the changes or GitHub cannot return the labels, CI runs the full suite on both platforms.

For a Markdown-only pull request, the required Linux job runs `npm run docs:check` without installing packages. The Windows job reports that it was skipped. The `windows-full` label runs the full checks even for Markdown.

For other changes, Linux runs the suite and checks that the committed renderer (`src/desktop/dist`) and demo (`site/public/demo`) builds match the source. Once Linux passes, Windows runs the suite on the desktop runtime's own Node (`ELECTRON_RUN_AS_NODE=1 electron.exe scripts/run-tests.js`), followed by the smoke and accessibility tests. Changes confined to documentation, designs or the website's pages skip Windows.

The Windows runner has PowerShell 7. Changes to PowerShell selection, the shell, file move recovery, diagnostics, notifications, installers, updates, Windows admin tools or the way tests run also exercise the Windows PowerShell 5.1 fallback. The second run points `ProgramW6432` at an empty folder to hide PowerShell 7. Code that may run elevated looks under the Program Files Windows names instead, so its tests pass stand-ins (#945). To force both lanes, add the `windows-full` label and re-run the jobs.

The nightly (`.github/workflows/nightly.yml`, 08:17 UTC) runs the whole Windows suite on `next` three times on the desktop runtime's Node, and the PowerShell lane three times on Windows PowerShell 5.1, each run writing a report, plus the desktop smoke tests once. `scripts/nightly-verdict.js` turns the reports into its result: a test that failed in every run of an edition, a run that did not finish, or a failed smoke test makes it red; a test that failed only in some runs is flaky, is added to the open "Flaky tests (nightly)" issue (label `flaky`) and does not make it red.

The scheduled nightly beta (`release.yml`) is built only after a green scheduled nightly of the last day, from the commit that nightly tested (`scripts/nightly-gate.js`); a red nightly means no beta that night. A beta started by hand does not wait for it. The suite checks that too, without Vite: each build records its inputs (`src/desktop/dist-inputs.json`, `site/demo-inputs.json`) and `test/build-inputs.test.js` fails when the source, the bundled packages or the output no longer match. The desktop build keeps fixed file names, so a rebuild edits the same files and two renderer branches do not conflict over renamed ones.

### Application bundle

After `npm ci`, run `npm run build:release` to preview the distribution in `release/app`. The preview includes working changes. It is unsigned. The checkout still runs the individual source modules. Run the release tests with `npm test` before publication.

A clean Linux job runs `npm ci --ignore-scripts` and `npm run build:release -- --prepare` on the committed tree. Rolldown builds one application module, `src/orion.js`, and collects dependency notices. The Linux test job builds a second copy independently. Windows requires matching digests before staging, then checks the source and both outputs with `--prepared release/compiled`. The signed manifests cover all the staged files and archives. The signing jobs never need to import Rolldown.

Keep the launcher and boot guard independent so a broken bundle can roll back. The installer, Electron processes and worker threads need their own paths. Register new entries in `scripts/release-app.js`, use literal dynamic imports for code loaded on demand, and check the installed copy. The package still includes the sandboxed preload, renderer, microphone worklet, signed PowerShell scripts, manual, skills and runtime pins. Its smaller lockfile covers PDF.js and the local dictation runtime. A change to the files kept from these packages also changes the dependency archive recipe.

### Actions storage

Pages keeps its deployment artifact for two days. The sealed Windows build stays available for three days. Signed builds, dry-run release state, desktop screenshots and vendored bundles last seven days. Nightly and upgrade reports last fourteen days. Rebuild an expired intermediate artifact before retrying a job that needs it. These limits have no effect on published GitHub Releases.

The Pages cache tracks the format-2 bridge targets and the desktop runtime. Changes to current release envelopes reuse those downloads. The Windows release build and upgrade checks use Node built-ins. Staging reads a signed manifest to reuse published dependencies or runs a production install in a temporary folder, without restoring an archived dependency tree from Actions.

## Evals

`npm run eval` measures how well Orion does real tasks with a real model: the same agent engine as the app, against one of your saved providers (the active one unless `--provider <id>` names another), each run in a temporary home and workspace, never your own data folder or files. It records pass or fail by each task's own checks (a run where no tool ran and the reply holds tool calls or results written as text fails, #964), rounds, tool calls, prompt, cached, cache-write and completion tokens, weighted tokens, wall time and the reply's shape, as one JSON line per run in `eval/results/` (not committed): counts and verdicts only, never conversation, file or page text, and never a key.

- **Quick check** (a few tasks, one run each): `npm run eval -- --compare eval/baselines/<provider>.json`.
- **Full run** (every task, three runs each), before a release: `npm run eval -- --full --compare eval/baselines/<provider>.json`.
- **Offline**: `npm run eval -- --dry-run` plays each task's scripted rounds through a local stand-in model and needs no provider; `test/eval-harness.test.js` runs it with `npm test`. CI never runs a real model.

The Claude Code runtime is the reference provider and the local model second. Their baselines (`eval/baselines/claude.json` and `eval/baselines/local.json`, numbers only) are written with `--full --write-baseline <file>`. The suite's tasks (#787), fixtures and the result and baseline formats are described in `eval/README.md` in a checkout. The browser task needs the desktop runtime and a display; elsewhere the run skips it and says so.

### The prompt-change rule

Prompt text grows unless each change is measured, so:

- **A pull request that changes what the model reads** runs the quick check on the Claude Code runtime against its baseline and pastes the result in the pull request, with the request-budget diff. That is any change to `src/protocol.js`, a tool's description or schema (`src/tool-definitions.js`, `src/agent-tools.js`, a feature's tool definition, `src/web.js`), a built-in skill (`src/skills/`), `src/context.js`, `src/agent/request-builder.js` or `src/model-runtimes/`.
  - Smoke delta: `npm run eval -- --provider <claude provider id> --compare eval/baselines/claude.json` (four tasks, about 0.3 million tokens).
  - Budget diff: `npm run budget:update`, then the diff of `test/fixtures/request-budget.json` (#783).
  A task that drops below its baseline pass rate needs a sentence in the pull request on why, or a fix.
- **Before each release**, the full suite runs on the Claude Code runtime: `npm run eval -- --provider <claude provider id> --full --compare eval/baselines/claude.json` (seventeen tasks, three runs each). A release does not ship with a task below its baseline pass rate unless its release notes say why.
- **A new baseline** is written with `--full --write-baseline eval/baselines/claude.json` when a change is meant to move the numbers, and committed with it; the pull request says why the old one no longer holds.

`.github/pull_request_template.md` asks for both pastes.

## Built files

- **Renderer**: the React renderer in `src/desktop/renderer` is built with Vite into `src/desktop/dist`, which Electron loads directly, so the desktop never runs a development server. Commit the updated build with renderer changes: `npm run build`.
- **Website demo**: `site/demo` bundles the same renderer with a stand-in backend into `site/public/demo`. After renderer changes run `npm run build:site`; after protocol or tool-output changes run `npm run site:record`, then `npm run build:site`. See [site/README.md](../site/README.md#the-live-demo).
- **Docs**: [Commands](commands.md) is generated from the command catalog (`src/agent/command-catalog.js`) and the key reference in [Configuration](configuration.md) from the settings registry (`src/settings-registry.js`: each entry's `group` and `docs`). After changing either, run `npm run docs:build`. `test/docs.test.js` fails while they are out of date, when the code reads a config key the registry does not list, and when a setting has no docs.

The manual is `README.md` and `docs/*.md`. The desktop Help page and the terminal's `/docs` read `docs/` (`src/help-topics.js`): each file is a topic, its `##` headings are what Help lists and searches, and the order is the one in `README.md`'s documentation index.

## Releases

Releases are built, signed and published by GitHub Actions as GitHub Releases, and the website is served by GitHub Pages ([Releases on GitHub](#releases-on-github)). Copies from 27.1 read `https://agent.ascii.computer/releases/<channel>.json`; copies up to 6.4 read `/content/`, a copy of the [release tree](#the-release-tree-and-manifests) that Pages serves as a bridge. For the step-by-step (publishing, taking a release back, deploying the site), see [site/README.md](../site/README.md#publishing-a-release).

### Branches

- `next` is the default branch. Pull requests go to it once the suite and the desktop smoke test pass, including changes still waiting to be tried on real hardware. The nightly beta is cut from it.
- `master` holds only what is released as stable. A stable release merges `next` into `master` and is tagged `v<version>` there; the release workflow stamps the version, so nothing on `master` is bumped. The website's pages and install scripts (`site/public`) come from `master`.
- `package.json` on `next` names the coming line (`27.2.0-beta` while 27.2 is being made). After a line's first stable release, a pull request to `next` moves it to the following line (`node scripts/release-version.js next-line 27.1.0` prints `27.2.0-beta`).
- A fix for stable is made on `master`, released, and merged into `next` straight away.

### Versions

From 27.1 a version names a year and a quarter: Orion 27.1 is the release line of the first quarter of 2027. Stored versions (package.json, the signed manifest, release.json, tags) always have three parts and are valid semver, because every installed 6.x copy, the website installer and the tour store reject anything else. People see two parts. `src/update/version-scheme.js` parses, shows and compares them; the website installer has a checked copy.

| Release | Stored | Shown | Git tag |
| --- | --- | --- | --- |
| A line's first release | `27.1.0` | Orion 27.1 | `v27.1.0` |
| Its first and second fix | `27.1.1`, `27.1.2` | Orion 27.1.1, Orion 27.1.2 | `v27.1.1`, `v27.1.2` |
| Nightly beta toward 27.2, 15 April | `27.2.0-beta.20270415` | Orion 27.2 beta (Apr 15) | `nightly-20270415` |
| A second beta build that day | `27.2.0-beta.20270415.2` | Orion 27.2 beta (Apr 15) | `nightly-20270415-<sha>` |
| A checkout of next | `27.2.0-beta` in package.json | Orion 27.2 dev (abc1234) | none |
| After 27.4 | `28.1.0` | Orion 28.1 | `v28.1.0` |
| Releases before 27 | `6.4.0` | Orion 6.4.0 | `v6.4.0` |

- A fix keeps its line's `YY.Q`, even when it is published in a later quarter. A `.0` shows two parts; a fix shows three. There is never a `27.0`.
- Settings, Updates shows everything on one line (`27.1.2 · stable · ebf3893fa462`); `--version` prints the shown and the stored version and the commit.
- Versions are stamped by `scripts/release-version.js`, which `scripts/release-build.js` runs and a release workflow can call (`node scripts/release-version.js stamp --channel stable|beta [--fix] --live-stable <v> --live-beta <v>` prints the version or the reason it is refused): a stable is the first release of the line `package.json` names, `--fix` the live stable's next fix, a beta `package.json`'s version with the Pacific date. Never type or commit a release version. The stamp goes into the manifest only, so a stable built from a tested nightly's tree ships the same source archive. A version that does not fit, is not above what its channel serves, or (for a beta) is not above the live stable is refused; `--override-version <v>` publishes another one deliberately, `--expect-version <v>` refuses any other (a tag names it).
- Before 27 (`package.json` `6.4.0`, no `-beta`), a beta or stable keeps `package.json`'s version, as before stamping, and a fix while stable is 6.x is `6.4.1`.
- Inside a channel, copies take the later published release (`releasedAt`), so a rollback reaches them. Between channels a copy from 27 on runs the higher of two calendar versions (`preferredRelease`), so a stable fix published after a nightly does not pull beta copies back to stable; 6.x copies, and any choice involving a version from before 27, go by publish time.
- If a beta installation is running a stable build that outranks both published releases after a stable rollback, it takes the rollback first. Its next check follows the usual beta selection rules. A rollback on one channel leaves releases published on the other channel available.
- Tour steps announce a feature with `since` set to its line's first release, in three parts (`'27.2.0'`; a test checks). Nightlies toward that line show it already.

### The release key

`npm run release:key`, once, on the owner's computer, creates the Ed25519 release key in `~/.edith-release` (back it up; never commit or share it) and prints the public key for `src/update/release-key.js`. Installed copies accept only releases signed by a key listed there. The release workflows sign with it from the `release` environment's secret `EDITH_RELEASE_KEY_PEM`. The private key never enters the repository.

### Releases on GitHub

GitHub Actions has built and published releases since the cut-over (phase P5 of [the GitHub Releases plan](github-releases-plan.md)). Setting `FORCE_DRY_RUN` to `'true'` at the top of a workflow makes every run of it a dry run again. A run started by hand is a dry run unless it is given `-f dry_run=false`; scheduled runs are live.

`agent.ascii.computer` points at GitHub Pages (a CNAME, with that custom domain set in the repository's Pages settings; plan 4.2 and 6.2). The old release server that served it until the cut-over was deleted on 2026-12-13, so there is no other host to fall back to.

- `.github/workflows/release.yml`: a nightly beta from `next` (11:17 UTC, after a green nightly and from the commit it tested, or by hand; nothing when that commit is already released), stable from `master` by hand (`gh workflow run release.yml --ref master -f channel=stable -f dry_run=false`, plus `-f fix=true` for a fix), which waits for the owner in the `stable-approval` environment. Start every stable run on `master` (`--ref master`), a dry run too: that environment lets only `master` deploy, and GitHub checks the branch the run was started on, not the code it checks out. `master` has to hold the release scripts, which it does from 27.1.0 on. It plans from the `release-state` branch (`scripts/release-plan.js`, version from `scripts/release-build.js --print-version`), runs the suite on Linux and Windows, then on Windows in the `signing` environment stages the release (`scripts/release-build.js --stage`), signs its PowerShell scripts with the Artifact Signing action through OIDC (no client secret) and seals it (`--seal --sign`, which refuses a script without a valid signature).

  Native binaries are not signed (owner decision G). A Linux job in the `release` environment, which runs no `npm ci`, signs the format-2 manifest and the format-3 envelope with `EDITH_RELEASE_KEY_PEM` (`scripts/release-sign.js`). The assets go to a draft release (`scripts/release-github.js`; a new dependencies archive to the draft `deps-<fingerprint:12>-<recipe>` release), the candidate is installed from the runner on Linux and Windows (`scripts/release-candidate.js`), and on Windows a copy installed the old way updates itself to it (the bridge test). The upgrade test (the next item) runs too. Only then are the drafts published, every asset checked at its public address, the release recorded in `release-state`, and Pages deployed; the manifest is always last. A dry run stops before publishing and deletes its drafts. A publish job that fails after the release went public (the asset check, the `release-state` push) is finished with "Re-run failed jobs": a release already published with the run's own assets counts as published, and the re-run goes on to record it. A new run cannot finish it, since it builds new assets for a tag that is already published.
- The upgrade test (`upgrade-e2e` in `release.yml`, and `.github/workflows/upgrade-e2e.yml` by hand and on pull requests that change the update code; #826, `scripts/upgrade-e2e.js`) runs the whole path from 6.4 on Windows, per user and under Program Files. Orion 6.4.0, rebuilt from its commit and installed by its own `install.ps1`, updates to the candidate, and its data folder moves to `~/.orion`. A forced failed start then runs 6.4 on the moved data through the `~/.edith` junction; the copy updates forward and is uninstalled. Every manifest is signed with a key made for the run, and only the 6.4 copy under test trusts it. The test runs only on GitHub Actions, and under Program Files only where the job sets `ORION_E2E_MACHINE=1`.
- `.github/workflows/release-manage.yml`: `renew` (also daily: every live manifest within 45 days of expiry, both formats), `pause` and `rollback` (`--tree releases` for the envelopes, `content` for the bridge), and `bridge-target <tag>`, which makes a published stable what `/content/` serves to copies up to 6.4. Stable actions and `bridge-target` wait for the owner, so they are started on `master` too (`gh workflow run release-manage.yml --ref master -f action=bridge-target -f tag=v27.1.0 -f dry_run=false`). A change by hand needs `-f dry_run=false` too.
- `.github/workflows/pages.yml` combines `site/public` from `master` with the release manifests and the `/content/` bridge on `release-state`. The builder (`scripts/release-pages.js` on `next`) checks every bridge file against its signed manifest and refuses a site over 900 MB. The workflow runs daily, after release or management actions, and on a push to `master` that changes `site/public/`. It deploys in the `github-pages` environment.
- Jobs that publish (`release.yml` publish, `release-manage.yml` manage, `pages.yml` deploy) share the concurrency group `release`. GitHub keeps one waiting job per group and cancels an older waiting one, so do not start two of them at once.
- `release-state` is an orphan branch only the workflows push to (a deploy key, `RELEASE_STATE_DEPLOY_KEY`): `live/` (what the site serves), `history/` (every manifest signed, format 2 under `history/<channel>/`, format 3 under `history/releases/<channel>/`), `assets/<commit>.json` (where a release's files are) and `bridge.json` (`scripts/release-state.js`). It was seeded once, at the cut-over, from what the old release server served and the manifests it had kept (`scripts/release-state.js import`, read only; it writes no envelopes, since only releases that read format 3 get one).
- **If Actions or Pages are down while a release must be withdrawn:** on the owner's desktop, which holds the release key, run `node scripts/release-state.js pause|rollback --state <checkout of release-state> --channel <c> [--tree releases|content] [--to <commit>] [--force]` (it reads the key from `~/.edith-release`, or the file `EDITH_RELEASE_KEY` names; the same rules as `release-manage.yml`, `scripts/release-manifests.js`), commit the result to `release-state` and push it (its ruleset, "release-state: deploy key only", lets only the deploy key push and has no bypass: push with that key, or turn the ruleset off in Settings, Rules for that one push and back on after); Pages serves it at its next deployment (`pages.yml`). There is no FTP or other host to upload it to any more.
- To try a built release before it is live: `node scripts/release-candidate.js serve --release release/build/release --deps release/build/deps` serves it at `http://127.0.0.1:<port>/` in both layouts; install it with `node site/public/install.mjs --dir <folder> --channel <c> --base <that address>`, or point an installed copy at it with `ORION_UPDATE_URL` (`EDITH_UPDATE_URL` for 6.4) and run its update.

### The release tree and manifests

The release tree (`/content/`) is content-addressed and shared by both channels. Pages builds the same layout from GitHub Releases for the bridge (without `models/`):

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
electron/signed-<sha>/<archive>   the pinned desktop runtime, from its GitHub release (scripts/release-pages.js)
```

A channel manifest holds the version, commit, release notes (see [Release notes](#release-notes)), each file's path, size and SHA-256, the source archive and the dependencies archive (each with its size and SHA-256), its release date (`releasedAt`, when it was signed) and an expiry 180 days out. Installs and updates download the source archive, check it, unpack it (tar.exe on Windows, unzip elsewhere) and check the unpacked tree against the file list: exactly the listed files, each with its size and SHA-256. Every entry of the source archive carries one constant time, so the same files always give the same archive, whatever the commit or the release date: a stable built from the tree of a tested nightly ships the same archive, once both ship the same PowerShell scripts (the release workflow signs them on both channels).

Transition: copies up to 6.1 ignore `source` and download each file from `objects/` (copying unchanged ones from releases on disk). So every release still publishes `objects/` and keeps the file list in the manifest, and the updater still reads a release without `source` file by file (a stable manifest published before the archive, for example). The website's `install.mjs` does not: it runs the release's own `src/update/install-release.js` from its source archive, so it refuses a release without `source` or without that file (see [site/README.md](../site/README.md#the-installers) for when to deploy it). Stop publishing `objects/` once installed copies have moved past 6.1; the file list stays, because it is what the unpacked archive is checked against.

Format 3 ([the GitHub Releases plan](github-releases-plan.md), section 1.7; `src/update/release-envelope.js`): copies from 27.1 on first read `https://agent.ascii.computer/releases/<channel>.json`, an envelope `{ format: 3, manifest, signature }` that carries the signed manifest and its signature in one file. The manifest has every format-2 field, `format: 3`, and `assets: { tag, files }`, which names the GitHub Release asset holding the source archive and each dependencies archive (`"<asset>"` in `tag`'s release, or `"<tag>/<asset>"` in another). Their addresses are `https://github.com/cobysmckinney/orion/releases/download/<tag>/<asset>`: the prefix is fixed in the code, and the manifest gives only the tag and the names, each one safe path segment, so it cannot send a copy to another host.

Every file is still checked against the manifest's size and SHA-256. When there is no envelope (`notFound`), copies read `channels/<channel>.json` here, channel by channel; that fallback goes in 27.2. `releaseManifest` and `signedEnvelope` in the same module build what the parser reads. `site/public/install.mjs` reads the same way (a test keeps the two in agreement) and passes its envelope to the release's installer. `ORION_UPDATE_URL` moves every address: an override serves envelopes at `releases/<channel>.json` and assets at `releases/download/<tag>/<asset>` beside its format-2 tree. The dictation model is downloaded from the `model-<id>` release, and from `models/<id>/` here where that release does not have a file.

The manifest also names the oldest Node.js major the release starts on, `minimumNode`, which the release build reads from `MINIMUM_NODE_MAJOR` in the release's `src/node-floor.js` (#833). From 27.1 on, a copy on macOS or Linux whose Node.js is older does not download that release and says why in Settings, Updates (and `orion update` stops with the reason); 6.4 ignores the field. 27.1 keeps the floor at 22 and tells copies on an older Node.js than 24 that the next release needs 24. To raise the floor, change `MINIMUM_NODE_MAJOR` (and `NEXT_MINIMUM_NODE_MAJOR` for the one after) in a release after 27.1, never in 27.1 itself: a 6.4 copy on Node.js 22 updates to 27.1 with its own code, which reads no floor.

A release is every tracked file except those `.gitattributes` marks `export-ignore` (`test/`). Installed copies read only the channel manifests, and download over HTTPS (or HTTP when `ORION_UPDATE_URL` names an http:// server).

### Release notes

Release notes are written for people who use Orion, a fragment at a time (`scripts/release-notes.js`, #730). A pull request with a change they will notice adds `docs/releases/unreleased/<slug>.md`: one short paragraph, plain text, no heading, at most 600 characters (see [the folder's README](releases/unreleased/README.md)). CI warns, without failing, when a pull request changes the renderer (`src/desktop/renderer/`) or a feature module (`src/features/`) and adds no fragment; the suite reads every fragment (`node scripts/release-notes.js check` does the same).

- **Stable:** before merging `next` into `master`, run `node scripts/release-notes.js assemble` on `next` (it defaults to the line package.json names: `27.1.0-beta` gives 27.1.0; name the version for a fix, `assemble 27.1.1`). It writes `docs/releases/<X.Y>.md` (`<X.Y.Z>.md` for a fix; one that exists gets the new fragments at its end) and deletes the fragments, so the notes move into that file and the next line starts with none. Edit it for the people who will read it and commit both. That file, without its title line, is the manifest's notes (Settings, Updates, "What's new"), and the whole file is the GitHub release's body. The release build (`scripts/release-build.js --stage`) refuses a stable without it, before it builds anything, and installed copies refuse notes over 8,000 characters.
- **Beta:** the fragments added since the channel's last release, then the commit subjects since then without `Test:`, `CI:`, `Merge` and `Release` ones, cut at 8,000 characters.
- **GitHub release body:** `node scripts/release-notes.js body --channel stable|beta --version <v> [--since <commit>]` prints it in Markdown from the same files (`releaseBody`): a stable's whole notes file, or a beta's list. `--since` is the commit the channel served before. The release workflow (`release.yml`) uses it through `node scripts/release-github.js body`.

### Code signing

The release's PowerShell scripts (`.ps1`, `.psm1`, `.psd1`) are Authenticode-signed with [Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/quickstart) before the release names its files by content, so the manifest's SHA-256 covers the signed bytes and the scripts run where policy allows only signed scripts. Git keeps them unsigned. `scripts/code-signing.js` runs SignTool with Microsoft's signing dlib, which signs in as this computer's signing identity when it has one, and otherwise as the Azure CLI's `az login` (see [The signing identity](#the-signing-identity)). Each signature is checked with `signtool verify /pa` and must only append to the script. Signed copies are cached in `release/cache/signed` by the unsigned content's SHA-256, so an unchanged script keeps its object name across releases.

The release workflow does not use these tools to sign: it signs both channels with the Artifact Signing action through OIDC, and `scripts/release-build.js --seal --sign` checks every script with SignTool (`--no-sign`, or neither, checks nothing). On the desktop, `signStaged` in the same script signs a staged release with these tools, the fallback should the action stop signing `.ps1` files. The tools live outside the repository in `EDITH_SIGNING_DIR` (default `%LOCALAPPDATA%\ArtifactSigning`), with no administrator rights needed:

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

An `az login` session expires and has to be renewed in a browser on that computer, so a computer that signs on its own signs as a service principal instead: an app registration ("Orion release signing") with a certificate, holding the Artifact Signing Certificate Profile Signer role on the one certificate profile and nothing else. `~/.edith-release/azure-signing.json`, beside the release key and readable only by that user, names it:

```
{"AZURE_TENANT_ID": "...", "AZURE_CLIENT_ID": "...",
 "AZURE_CLIENT_CERTIFICATE_PATH": "C:\\Users\\<you>\\.edith-release\\azure-signing-cert.pem",
 "expires": "2028-12-01T00:00:00Z"}
```

`scripts/code-signing.js` gives those `AZURE_` variables to SignTool (`AZURE_CLIENT_SECRET` works in place of the certificate), unless the environment already sets `AZURE_CLIENT_ID`. The certificate file holds the private key, generated on that computer; only the public certificate is attached to the app registration. `expires` is the day the credential ends: a release warns from 30 days before. To renew, create a new certificate, attach it to the app registration (`az ad app credential reset --id <client id> --cert @<public certificate> --append`, in Azure Cloud Shell) and update the two files. Without the file, signing uses `az login` as before.

### The pinned desktop runtime

Windows runs Orion on one Electron build: the signed Electron 44.4.5 (Chromium 152) that `src/desktop/electron-runtime.json` pins, unpacked at

```
Program Files\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe
```

Application whitelisting on the owner's managed computers allows exactly that file at exactly that path, and any change needs a new approval. The folder name holds the first 12 characters of the archive's SHA-256, so a new version moves electron.exe, and so does signing or repacking 44.4.5 again. Upgrades within 44 (#802) and to a newer major (#807) are therefore not planned. Rules:

- Never change `electron-runtime.json`, the runtime's folder name or its place under `Program Files\Wingman\electron` unless the owner has arranged approval of the new runtime first. `test/electron-pin.test.js` fails on any change to them; update it together with the approval.
- For an approved runtime change, update the machine sign-in command during the elevated upgrade. Verify the shared Run value and shortcuts target the newly approved runtime before retiring any earlier path. Test a standard account and an account with startup disabled in Windows.
- Never re-sign or repack Electron's files. `scripts/sign-electron.js` refuses while the manifest names a signed build, unless it is given `--new-approval`.
- Treat upgrades of the other native modules (`sherpa-onnx-node`, `napi-windows-process-start-time`) the same way until it is known that whitelisting does not cover DLLs and `.node` files. They work under it today.
- Electron 44 reaches end of support on **2027-03-02** (`eolDate` in Electron's release schedule, https://releases.electronjs.org/schedule.json). Start the approval of a successor early, so it is ready when one is allowed. A release that moves to it must keep the approved runtime until every whitelisted machine allows the new one. The updater deletes runtimes that no kept release names (`pruneElectronRuntimes`).
- The browser and artifact pages go without features Orion does not use while Chromium ages (`src/desktop/page-hardening.js`; see [Desktop app](desktop.md#browser-hardening)).

Every process start must run the approved electron.exe. This is the checklist that `test/electron-pin.test.js` keeps; a new file that starts the runtime fails it until it is added there and here:

| Start | How it gets the approved electron.exe |
| --- | --- |
| Installers (`scripts/install-orion.ps1`, `site/public/install.ps1`) | Unpack the pinned archive under `Program Files\Wingman\electron\<folder>`; the shortcuts and `edith.cmd` they write run that file. |
| Desktop launch (`src/desktop/launch.js`, `electron-launcher.js`) | `preparedDesktopRuntime` and `resolveElectronExecutable` look under Program Files before the per-user cache. The launcher runs the desktop in the process it was started in, or starts itself again with `process.execPath`. |
| Shortcuts, taskbar pin, `.cmd` launchers, `edith` (`src/desktop/app-identity.js`) | Pointed at the runtime the desktop runs on (`process.execPath`). |
| Sign-in entry (`src/desktop/autostart.js`) | `EDITH_NODE`, the runtime the desktop runs on. On Windows the entry runs `desktop --hidden` in that same electron.exe (the tray host, `src/desktop/tray-host.js`); its restart into an update uses the same `relaunchCommand` as Restart to update. |
| Update path (`src/desktop/updates.js`, `src/update/updater.js`, `src/update/install-release.js`) | The elevated update and `update-task on` run `EDITH_NODE` only from under Program Files. `npm ci` and release installs run `EDITH_NODE` or `process.execPath`. A release's runtime is prepared under Program Files for a machine install. |
| SYSTEM update task (`src/update/system-task.js`, #729) | `cmd.exe` from System32 (its full path, from the folder Windows started from, written when the task is registered; never `%SystemRoot%`) runs `Program Files\Wingman\electron\<folder>\electron.exe` (the runtime the active release pins, else the one the registering process runs on) with `ELECTRON_RUN_AS_NODE`; a runtime or launcher outside `Program Files\Wingman`, or reached through a link, is refused. |
| Scheduler, jobs, model app servers (`src/cli.js`, `src/scheduler.js`, `src/model-runtimes/common.js`) | `process.execPath` with `ELECTRON_RUN_AS_NODE`. |
| Dictation (`src/desktop/main.js` utility process, `src/dictation/transcriber.js`) | `utilityProcess.fork` and `child_process.fork` run the same executable. |
| PDF printing (`src/artifacts/pdf-runtime.js`) | `resolveElectronExecutable`. |
| Eval runs that need the browser (`eval/lib/desktop.js`, `eval/desktop-host.js`) | `preparedDesktopRuntime` (Program Files first, never a download); the host starts the run's worker with `process.execPath` and `ELECTRON_RUN_AS_NODE`. |
| Data import command (`src/data-transfer.js`) | Shows a command that runs `EDITH_NODE`. |
| Upgrade test (`scripts/upgrade-e2e.js`, `scripts/upgrade-e2e-probe.js`; GitHub Actions only) | `preparedDesktopRuntime` in the workflow, copied unchanged to where 6.4's installer looks; every Orion process of the test then runs the installed copy's `Program Files\Wingman\electron` (or per-user) electron.exe with `ELECTRON_RUN_AS_NODE`. |

Any new start must run the same `Program Files\Wingman\electron\<folder>\electron.exe`, never one of its own.

### Signed desktop runtime

```
node scripts/sign-electron.js [--new-approval]
```

Read [The pinned desktop runtime](#the-pinned-desktop-runtime) first: a new signed build moves electron.exe, so the script refuses to build one while the manifest names a signed build, unless it is given `--new-approval`. Pass that flag only once the owner has arranged approval of the new runtime.

builds the desktop runtime from Electron's official archive (`source` in `src/desktop/electron-runtime.json`; downloaded from GitHub into `release/cache/electron-official` and checked against that SHA-256). It signs every `.exe`, `.dll` and `.node` that SignTool does not already accept (the Microsoft-signed DLLs keep their signatures), checks that the signed electron.exe reports the pinned version, repacks the folder, and checks that the new archive unpacks to exactly the signed files. The archive keeps the official file name, which the manifest requires, in its own folder: `release/electron/signed-<sha256, 12>/`.

The script then rewrites the manifest (new `size`, `sha256`, the `source`, the `signedFiles` and a `url` in the build's own GitHub release, `runtime-electron-v<version>-signed-<sha256, 12>`) and prints the `gh release create` command that publishes the archive there as a pre-release that is never "Latest"; run it, check the archive downloads from the new `url`, then commit the manifest ([Fixed-asset releases](#fixed-asset-releases)). Installs unpack each build into its own folder, so a copy that updates to it unpacks the signed runtime once. Signatures carry timestamps, so every build has different bytes: build once per Electron version.

### Fixed-asset releases

Two GitHub Releases hold files that do not change from one Orion release to the next ([the GitHub Releases plan](github-releases-plan.md), section 2.1):

```
runtime-electron-v44.4.5-signed-8ea7670d94e5   electron-v44.4.5-win32-x64.zip (src/desktop/electron-runtime.json)
model-parakeet-unified-en-0.6b-int8           the four files of src/dictation/parakeet-model.json
```

```
gh workflow run release-assets.yml -f which=both|runtime|model [-f dry_run=true]
```

runs `scripts/release-assets.js` on GitHub Actions with the workflow's own token (`contents: write` only). It downloads each file from `https://agent.ascii.computer/content/`, checks its size and SHA-256 against the pin, and uploads only once every file has matched: the bytes are never rebuilt, re-signed or repacked. Each release is created as a draft, filled, then published as a pre-release that is never "Latest", so nothing takes it for an Orion release. Running it again is safe: a release whose assets match is left alone, a draft an interrupted run left is completed, and an asset that differs from its pin, or one the pin does not name, stops the run before anything changes. The tags follow the pins (`test/release-assets.test.js`): the runtime's carries the version and the first 12 characters of the archive's SHA-256, like its install folder, and the model's is `model-<id>`. A newly approved runtime gets a new release of its own; an existing one is never changed.

### Vendored bundle

For carrying Orion to a computer that cannot reach the website:

```
npm run release:vendored
```

writes `release/vendored/Orion-<version>-vendored-<commit>.zip` from the last commit and prints its SHA-256. The zip holds the tracked source and the Electron archive once (as `vendor/electron/<archive>`); it leaves out .git and node_modules. The archive is downloaded into `release/cache/electron` and verified against `src/desktop/electron-runtime.json`; a verified cached copy is reused. Uncommitted changes to tracked files stop the build, so the zip always matches a commit.

On the destination (for example after copying the zip through OneDrive), compare `Get-FileHash` with the printed SHA-256, expand the zip, then run `scripts/install-orion.cmd` from an administrator prompt, with the folder under Program Files (or `scripts/install-orion.cmd -PerUser` anywhere, without an administrator; or `npm ci` and `npm start desktop`). The first desktop launch verifies the bundled Electron archive against `src/desktop/electron-runtime.json`; no Electron download happens. Node.js 24+ and npm registry access are still needed there. `npm ci --omit=dev` is enough to run the shipped UI; it skips the renderer build tools.

Run **Vendored source bundle** (`.github/workflows/releases.yml`) by hand or push a `vendored-v*` tag to build the same ZIP as a workflow artifact. The separate **Release** workflow (`release.yml`) publishes Orion releases.

## Decided against

Open work is tracked in GitHub issues. These were considered and dropped; reopen one only with a concrete case:

- Packaging the app (installers, code signing, notarization): Orion runs from source; releases are the signed `content/` tree.
- More than 100 receipts per task, OCR, and charts or media in documents: outside the bounded-extraction goal; limits are reported honestly.
- Automatic takeover of a stale scheduler lock while a task it started still runs: failing closed is the right default.
- Throttling subagents under rate-limit pressure: it would become a second retry policy.
- Character-span citations in subagent reports: reports already cite only sources the subagent read, checked by Orion.
- Automatic invalidation of memories that contradict new observations: a contradiction cannot be told reliably from a legitimate change; memories stay editable.
