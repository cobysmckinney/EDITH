# Wingman Development Guidelines

Wingman was called EDITH before 5.5. Names that installed copies or saved
data depend on keep the old name, and src/legacy-names.js lists each of them
and why: what stays for good, what is read under both names, and what is
still written under the old one for 6.4. A new EDITH name goes there first
(test/legacy-names.test.js counts them). Everything people read, and
everything the model reads, says Wingman.

Stored formats and exchanged names: a reader that accepts a new name lands
before anything writes it, and every release must run on data the next
release wrote. Until 27.1.0 ships, whatever new code writes must stay
readable by 6.4 or be kept where 6.4 does not look (#826).
The data folder is `~/.wingman`. 27.1 moves an existing `~/.edith` there
at a host's start and leaves a junction (a symlink on macOS and Linux) at
`~/.edith`, which keeps 6.4 and every absolute path saved under the old name
working (#765, src/data-folder-move.js); a copy that cannot move yet keeps
`~/.edith`. Only that module renames the folder or touches the link; code
that removes the folder takes each link out first and never goes through
one (src/update/uninstall.js, src/core/remove-tree.js). The
data folder comes only from src/data-dir.js (CONFIG_DIR in src/constants.js):
code never builds `~/.wingman` or `~/.edith` itself, and text that names the
folder uses DATA_DIR_LABEL (test/wingman-names.test.js checks). Checks that
protect the folder by name match every name it has had or will have.

## Code
- Prefer small functions with one responsibility.
- Use descriptive names.
- Avoid dependencies unless there is a strong reason.
- Preserve existing functionality when refactoring.
- Remove a folder tree only with removeTreeSync or removeTree
  (src/core/remove-tree.js), never a recursive rmSync or rm: the desktop
  runtime's Node follows a junction inside the tree and deletes what it
  points to (#967; test/remove-tree.test.js checks).

## Workflow
- Inspect relevant files before modifying them.
- Make targeted edits instead of rewriting whole files.
- Verify syntax after changes.
- Do not claim something was tested unless it was actually tested.
- A user-visible change adds a release-note fragment (docs/releases/unreleased/).
- A change to what the model reads (src/protocol.js, tool descriptions, skills, src/context.js,
  src/agent/request-builder.js, src/model-runtimes/) pastes the eval smoke delta and the request-budget
  diff in its pull request; the full suite runs before each release (docs/maintaining.md, Evals).

## Project
- Node.js 24+ (on Windows, the Node inside the pinned desktop runtime)
- ES modules
- Use the official `openai` SDK for model requests and discovery. Keep credentials
  in the Node/Electron main process. Preserve cancellation and validation of
  complete tool replies; do not add a second HTTP/SSE client or retry budget.
  The Codex and Claude Code providers run the user's own install, found where
  its installers put it (src/model-runtimes/claude-code.js, #811): Wingman
  never bundles or downloads Claude Code, and the Claude Agent SDK is an
  optional dependency whose bundled Claude Code binaries are removed after
  npm ci (src/update/unused-modules.js).
- Wingman does not control desktop apps: no graphical driver, no clicks or
  keystrokes in other programs' windows, and no screenshots of the screen. Web
  work goes to its own browser. The clipboard tools use Electron's clipboard
  in the desktop app's main process (src/clipboard.js); a process without it
  (the terminal, a scheduled run) leaves them out of its toolset. Validate
  operations before dispatch and report uncertain outcomes honestly.
- Wingman's own browser is embedded in the desktop app (src/desktop/browser-view.js,
  driven by src/desktop/browser-driver.js; the `browser` tool is the feature
  module src/features/browser.js, validated by src/browser/operations.js). Web
  work goes there, never to the user's own browser. The user watches and
  takes over in the Browser panel. Keep its pages locked down: sandboxed, no
  preload or IPC bridge, web URLs only, its own profile in ~/.wingman/browser.
  Never read cookies or stored site data, never return a password field's
  value, and never let a page open a native window (dialogs are held by
  src/browser/page-dialogs.js). Input goes through the tab's DevTools
  connection so it never takes the keyboard from the user; every operation is
  validated before dispatch and its result says where the page ended up.
  Bookmarks (src/browser/bookmarks.js, ~/.wingman/bookmarks.json) are one list
  for the user's star in the panel and the browser tool: addresses without
  credentials, titles and notes, never page content, kept apart from the
  profile. Show a bookmark's host beside its title.
  A site that asks for a client certificate (a smart card such as a CAC, or
  one in the operating system's store; src/browser/client-certificates.js)
  waits for the user to choose it in the Browser panel. Never choose one for
  them or let the browser tool answer, never send one without asking, and
  never give the model a certificate's details. The card's PIN is asked by
  the operating system in its own window and never passes through Wingman.
- Artifacts are documents Wingman creates as real files and shows beside the
  chat. The `artifacts` feature (src/features/artifacts.js) writes HTML pages,
  PDFs and PowerPoint files with the modules in src/artifacts/, in any Wingman
  process; check a request completely before writing, and never replace a
  file without `overwrite`. Word and Excel files stay write_document's
  (src/features/documents.js): do not add a second writer for them; a
  workbook it saves is offered to the panel (offerArtifact,
  src/artifacts/store.js). The desktop shows an artifact in the Files
  panel (src/desktop/artifact-view.js): a native view in the offline session
  of src/desktop/artifact-session.js. Keep that session locked down: in
  memory, pages only from the `wingman-artifact:` scheme, every other request
  cancelled, sandboxed, no preload or IPC bridge, no navigation, popups,
  downloads or permissions. An HTML artifact is model output: it is shown
  only there, never in the renderer. Presentations and workbooks are shown as
  preview pages built from the file (src/artifacts/preview-html.js) with
  every value escaped and no scripts. The renderer names an artifact by chat
  and id; a path never comes from it. PDFs are printed from HTML by Chromium
  in that same session (src/desktop/pdf-print.js); a process without a
  window starts the desktop runtime for the print (src/artifacts/pdf-runtime.js).
- Dictation (the composer's microphone) runs Parakeet Unified English 0.6B on
  this computer through sherpa-onnx-node, in an Electron utility process
  (src/dictation/worker.js), never in the main process. The model is a
  download the user starts, pinned by SHA-256 in
  src/dictation/parakeet-model.json and downloaded from its GitHub Release
  (model-<id>), else from the release tree's models/<id>/
  (src/dictation/model.js). The window gets the microphone only while the model is
  installed, only for audio; audio and transcripts never leave the machine
  or reach diagnostics.
- `run_shell` uses PowerShell 7 (pwsh.exe) on Windows when it is installed,
  otherwise Windows PowerShell 5.1, and bash on Linux/macOS. Some machines
  block 5.1 by policy: where PowerShell 7 is installed, no code path may start
  powershell.exe. Start PowerShell only through powerShellHost
  (src/windows-system.js), by its full path, never by bare name, and only
  from folders only an administrator can change (Program Files\PowerShell\7,
  System32); never a pwsh from PATH, the Microsoft Store alias or the user's
  own folders. A Windows PowerShell 5.1 child gets PSModulePath without
  PowerShell 7's module folders (powerShellChildEnv). Wingman's .ps1
  installers run in both 5.1 and 7 (test/site.test.js checks for 7-only
  syntax); Wingman never installs PowerShell 7.
- `npm run eval` (eval/, see eval/README.md) runs the real engine on tasks
  against a saved provider, each run in its own temporary home and
  workspace, never the user's data folder. Its results (eval/results/, not
  committed) and baselines (eval/baselines/) hold counts and verdicts only,
  never conversation, file or page text, tool arguments or keys. `npm test`
  and CI run only its offline `--dry-run`, never a real model.
- Electron is the desktop UI runtime. `npm start desktop` opens the app;
  `npm start` opens the terminal interface. Both share the same agent and tools.
- The desktop runtime is pinned and approved (#827): application whitelisting
  on the owner's managed computers allows only the signed Electron 44.4.5
  that src/desktop/electron-runtime.json names, at
  Program Files\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe.
  The folder name holds the archive's SHA-256, so re-signing or repacking
  the same version moves it. Never change the pin (version, archive hash,
  install path), upgrade, re-sign or repack Electron unless the owner has
  arranged approval of the new runtime first; test/electron-pin.test.js
  fails until then. Every process start (shortcuts, the sign-in entry, the
  update path, scheduled and utility processes) runs that electron.exe: the
  one the desktop runs on, found Program Files first (src/desktop/launch.js).
  A new one goes on the checklist in docs/maintaining.md. Treat upgrades of
  the native modules (sherpa-onnx, @napi-rs/canvas,
  napi-windows-process-start-time) the same way
  until whitelisting is known not to cover them. Its Chromium ages, so pages
  go without features Wingman does not use (src/desktop/page-hardening.js).
- The React renderer is built with Vite into `src/desktop/dist` (fixed file
  names; Electron loads the built files directly); commit updated build output
  with renderer changes. `npm run build` rebuilds it and the site demo
  together, and writes what each was built from (src/desktop/dist-inputs.json,
  site/demo-inputs.json, scripts/build-inputs.js): `npm test`
  (test/build-inputs.test.js) fails when either committed build is stale,
  without running Vite. CI (.github/workflows/ci.yml) runs the Windows tests
  on the pinned runtime's Node (ELECTRON_RUN_AS_NODE=1), the PowerShell 5.1
  lane only when a change touches what starts PowerShell (or the pull request
  has the `windows-full` label), and the desktop smoke test
  (`npm run test:desktop`). The nightly (.github/workflows/nightly.yml) runs
  them all on `next` and gates the scheduled beta (docs/maintaining.md).
- The website (https://agent.ascii.computer) is `site/`; `site/public` is what
  gets deployed (see site/README.md). Its live demo bundles the renderer
  unchanged with a stand-in `window.wingman` (site/demo/backend.js) that replays
  runs recorded from the real app. After renderer changes run
  `npm run build:site`; after protocol or tool-output changes run
  `npm run site:record` then `npm run build:site`, and commit both outputs.
  The installers (site/public/install.*) never install Node.js.
- Keep the renderer sandboxed and context-isolated, with Node integration disabled.
  Expose only narrow validated IPC methods; never render model output as raw HTML.
  Each method is declared once in src/desktop/ipc/<domain>.js (its channel and
  argument checks, #772); `npm run build:ipc` generates src/desktop/preload.cjs
  and PROTOCOL.md's method tables from them, and main's handle() runs the same
  checks before the handler. Never edit the preload by hand.
- Conversation and composer come first. Show the model's live work inline in each
  reply (thinking indicator, tool steps with status, a live status line) and fold
  it into a one-line summary when the reply finishes. Diagnostics stay on demand.
- Product direction: general-purpose personal/workflow agent, inspired by Hermes-style
  agents. Prioritize browser tasks, research, inbox/admin work, reusable skills and
  continuity across sessions. Coding remains a capability, not the default task model.
- Diagnostics must omit credentials, cookies, conversation/page content and tool
  arguments. Base64 is transport encoding, not encryption. Keep debug packs bounded.
  Record events through recordDiagnostic (src/diagnostics.js): it feeds the
  ~/.wingman/logs event log and the automatic incident packs in ~/.wingman/debug.
- The terminal interface is a maintenance tool for fixing the desktop app, not
  a primary interface. At a real terminal it is the Ink TUI in src/tui/: the
  controller (src/tui/controller.js) holds all state and implements the UI
  contract, the view (src/tui/view.js, React.createElement, no build step)
  only draws its snapshot and forwards keys. Piped input, dumb terminals and
  WINGMAN_CLASSIC_CLI=1 keep the plain readline REPL in src/repl.js; both take
  the same UI contract, so a change to one usually belongs in the other.
  What both say and decide alike (approval wording and wait, tool and run
  lines, busy-time commands, ask_user answers, the external editor) lives
  once in src/terminal-ui-shared.js.
  Wingman runs from
  source: no packaged installer or .exe. On Windows it runs on the Node.js
  inside the pinned, signed desktop runtime and needs no Node.js (#565):
  scripts/install-wingman.ps1 (also checks the runtime starts; for every user
  unless -PerUser, so it needs an administrator and puts the runtime under
  Program Files\Wingman\electron) creates
  shortcuts that run `electron.exe src\main.js desktop` (the launcher then
  runs in Electron's main process, src/desktop/electron-launcher.js) and the
  `wingman` command (with `edith` beside it), which runs it with
  ELECTRON_RUN_AS_NODE=1; site/public/
  install.ps1 verifies that runtime in PowerShell (its pin must match
  src/desktop/electron-runtime.json; a test checks) before any JavaScript
  runs. It downloads the runtime to the temporary folder, unpacks it under
  Program Files\Wingman\electron and installs Wingman beside it in Program
  Files\Wingman\app, so all of Wingman is in Program Files\Wingman and no
  program is kept in the user's own folders: only those
  steps run elevated (one prompt), and what they run must stand on its own
  and be checked by hash after it is copied into Program Files\Wingman
  (WINGMAN_PER_USER=1 keeps both per user, with no administrator). Updates
  there are applied by the Wingman Update scheduled task (SYSTEM), which
  runs only code under Program Files\Wingman and accepts downloaded bytes
  only after checking them, in an admin-only folder, against the signed
  manifest. Settings, Updates may still run `update` elevated when the task
  is missing (src/update/system-task.js, src/update/update-inbox.js,
  src/update/elevate.js); never elevate code from a folder the user can change.
  Elevated and SYSTEM code finds System32 programs through windowsSystemTool
  (the folder Windows started from, never %SystemRoot%, #940). The installer,
  the elevated update and the task record the version for deployment tools
  in HKLM\SOFTWARE\Wingman (src/update/detection.js, docs/deploying.md).
  On macOS and Linux scripts/install-wingman.sh creates shortcuts that run
  `node src/main.js desktop`. Their remove option runs `src/main.js
  uninstall` (src/update/uninstall.js) in an installed copy, which keeps
  ~/.wingman unless asked and never touches Node.js or a git checkout.
- Branches: pull requests go to `next` (the default branch, cut nightly to
  beta). `master` holds only stable releases: `next` is merged into it, and
  stable released, only when the maintainer says so. See docs/maintaining.md.
- Releases are GitHub Releases, built, signed and published by GitHub
  Actions (docs/maintaining.md, "Releases"): `.github/workflows/release.yml`
  (a nightly beta from `next`, built only after that night's nightly test
  run passed; stable from `master` by hand, after the owner
  approves), `release-manage.yml` (renew, pause, rollback, the bridge target)
  and `pages.yml` (deploys the website, which runs from `next` and takes
  site/public from `master`). What the website serves is recorded on the
  `release-state` branch, which only the workflows push to. Copies from 27.1
  read https://agent.ascii.computer/releases/<channel>.json and download from
  GitHub Releases; /content/ there is a format-2 bridge for copies up to 6.4,
  which must stay readable by them and moves only with `bridge-target`. Never
  install anything without verifying the Ed25519 signature on the manifest
  against src/update/release-key.js and every downloaded file's SHA-256 from
  that signed manifest. The private release key never enters the repository.
  Release notes come from those fragments
  (scripts/release-notes.js): a stable's are its committed
  docs/releases/<X.Y>.md, and a stable without it is refused.
  Stored versions have three parts (`YY.Q.N`, stamped by the release
  scripts, scripts/release-version.js); never type or commit a release
  version. People see "Wingman 27.1"; read, show and compare versions
  through src/update/version-scheme.js. Inside a channel releases are
  ordered by publish time (`releasedAt`), never by version.
- The small files Wingman keeps in ~/.wingman are stores (src/core/store.js):
  define one with defineStore and change it with update(), which reads and
  writes under the file's lock (updateAsync in the desktop's main process, so
  another process's lock never holds up the window). Never read, change and
  write a store's file by hand, and call replaceStoreFile only inside the
  layer (test/store-layer.test.js checks). A damaged file is never
  overwritten: it is set aside as <file>.unreadable-<time> (a conversation
  moves to sessions/unreadable), config-class stores are restored from
  <file>.bak, and it is reported as `store_unreadable` with the store's name
  only. The user sees a quiet notice where it matters: History counts the
  conversations that could not be read, and the Bots page (where Upcoming
  lists the schedule) says when schedule.json was set aside.
  Channel switches: a beta user who switches back to stable runs older code
  on newer data. Writers keep top-level fields they do not know, format
  changes are additive, and a breaking change uses a new file name.
  The scheduler lock and the background scheduler's claim are held on
  leases (src/core/lease.js): a named pipe or unix socket that is held for
  as long as it is connectable, so a killed holder frees it at once. The
  lock files stay, written as 6.4 reads them, so 6.4 and this release never
  both hold the lock (test/scheduler-lease.test.js). Use leases nowhere
  else yet (#825).
- Updates install side by side under <install>/versions (src/update/versions.js);
  never modify files a running Wingman uses. Chats still working when the window
  closes finish in that process (src/desktop/background.js) and reopen in the
  next window.
- One agent engine: src/agent/turn-loop.js runs a frame (history, toolset,
  signal, UI sink, policy) and src/agent/tool-dispatch.js dispatches its calls.
  The chat's turn is the root frame (src/agent/root-frame.js); subagents
  (delegate_task, src/agent/subagents.js, profiles in src/subagents/) are
  child frames of the same engine. Add behavior as frame policy; never a
  second agent loop. Agent modules share functions through `ctx`: a
  module's install returns the ones it shares, and only those
  (src/agent/agent-contract.js puts them on ctx); call them without `?.`.
  `ask_user` (src/agent/ask-user.js) asks within the turn through the chat's
  prompt queue; subagents never get it, and unattended runs get "not
  answered" at once, never a wait. Time waiting on the user does not count
  against the request's time budget (src/agent/request.js).
- Everything a bot does shows in the chat with that bot. The report of each
  unattended run is placed in that chat's conversation (agent.postMessage,
  src/agent/host-posts.js; src/bots.js records which runs it was given), and
  History leaves out a bot's conversation and its runs' sessions while the bot
  exists. Runs still send their notification.
- Built-in tools live in src/; user extensions live in ~/.wingman/skills and
  ~/.wingman/tools
- `/learn <source>` (src/learning/from-source.js) has Wingman read a folder of
  SOPs, a document, a page or a described workflow and save skills from it. It
  is an ordinary turn of the one engine, not an importer: the chat shows what
  the user typed and the standards travel in WINGMAN TURN CONTEXT, so compaction
  cannot drop them. `save_skill` takes model-chosen names only while that task
  is the active one, runs every skill through the learning safety checks, and
  writes through the versioned skill store (history, undo). Its saves follow
  the approval mode; outside `/learn`, `save_skill` always asks. The learning
  loop and the curator never rewrite, merge or archive a skill that has a
  `source`.
- Self-contained capabilities (shell session, health, remote hosts, the CSV
  batch ledger, ...) are feature modules in src/features/; the contract is in
  src/features/index.js. A feature reaches dispatch, sessions and recovery only
  through its generic hooks (dispatch, session, parameters, ...): no
  feature-specific code in src/agent/tool-dispatch.js. Add a small general
  hook to the contract when a feature needs a new one.
- Microsoft 365 is the `graph` feature (src/features/msgraph.js, cores in
  src/graph/): sign-in in the user's own browser (authorization code with PKCE
  on a loopback redirect, or device code), then Graph REST with `fetch`. No
  MSAL or Graph SDK. Tokens stay in the main process and the DPAPI store
  (~/.wingman/graph); they never reach tool results, the renderer or
  diagnostics, and the access token goes only to the signed-in cloud's Graph
  host. src/graph/policy.js decides what a request does: reads run, routine
  writes to the user's own data follow the approval mode, and anything that
  reaches other people or cannot be undone always asks and is refused
  unattended. A new kind of write is "always asks" until added to that list.
  src/graph/connection.js is the one connection of a process: the tools,
  Settings, Connections (src/desktop/connections.js) and the 4-hourly refresh
  (the feature's `background` hook, started by the desktop, terminal and
  scheduler processes) all go through it. The renderer starts and ends
  sign-ins and reads a plain view; it never chooses the client id or
  permissions and never sees a token.
  Never read ~/.wingman/connections.json (the retired connector's tokens).
- Windows IT-admin features (changes, health, Windows events, scripts,
  elevation, remote hosts) form the Windows admin pack: feature modules with
  `platforms: ["win32"]`, imported only by src/features/windows-admin.js and
  only on Windows. Core code must not import their modules (src/script-check.js
  is shared: run_shell's parse preflight uses it); reach them through feature
  hooks (actions, jobKinds) and, in the desktop, overview featurePacks.
