# Troubleshooting

## Debug packs

Orion saves a debug pack automatically whenever something goes wrong: a failed request, a tool that throws, a failed recovery checkpoint, a failed scheduled task, an uncaught exception, a crashed desktop window, a part of the window that hit an error, or a main process that froze for 5 seconds or more. Packs are written quietly to `~/.orion/debug` (one line in Activity, never a dialog), at most one per kind of failure a minute and 25 a day from one process, newest 40 kept. Grab them later from that folder, or from Activity in the desktop app, where each saved pack can be copied or opened.

Each pack is gzip-compressed JSON, base64 between BEGIN and END markers: versions, source hashes, safe configuration flags and counts, system and process memory, how much Orion has stored (sessions, memories, schedules, logs), the failing error as a category, fingerprint and Orion-relative stack frames, the agent's state (active request, round, recent tool timeline with durations and failure categories), how often writing the event log failed since the process started, the stalls the watchdog measured in the last 24 hours, and the last 400 events from the event log. An error in the desktop window is reported with function and component names and their positions in the bundle only, never its message. Credentials, conversation and page content, tool arguments, memories, cookies, screenshots and profiles are left out. Incident phases are fixed safe categories, not raw tool names or user text. Base64 is encoding, not encryption.

`/debug` lists saved packs; `/debug save` takes a snapshot now.

## When Orion closed unexpectedly

If the desktop app was killed, crashed hard or the computer lost power, the next start says "Orion closed unexpectedly at 14:02" once, with Details, which opens the debug pack saved for it (a `previous_run_unclean` incident: when that run started and was last seen, its version, and the names of its last events). Chats that were open open again; a step that was still running is shown with its outcome unknown and is never run again by itself, so check it before trying again. A clean quit leaves no notice. Orion learns of this from its launch record in `~/.orion/run`, which the update rollback uses too.

## Crash dumps

When a process of the desktop app crashes in native code (the window, the graphics process, a helper process), a crash dump is written to `~/.orion/crashes`; the newest 10 are kept. Nothing uploads them, and Orion has no reporting feature. A dump holds part of the process's memory, which can include what was on screen or in a chat, so it leaves the computer only if you attach it yourself. Debug packs list the dumps by name and size only, never their contents.

## The debug command

`node src/main.js debug` (`orion debug` where that command is installed, `npm run debug` in a checkout) saves a snapshot and prints its path. It needs neither npm nor a desktop that starts, and in an installed copy it runs in the active release, so the pack names that release.

- `debug --latest` prints the newest pack for copying.
- `debug --list` lists saved packs.
- `debug --read [file]` shows what a pack holds in plain text (the newest saved one without a file): version, trigger, the incident with its stack frames, settings flags, the recent tool timeline with failure categories, and the last 30 events (`--events <n>` for more or fewer). Use it to see what a pack contains before sending it, or to read one you were sent. It prints only the fields a pack is built from, as bounded plain lines.
- `debug --run` starts Orion for a reproduction and saves a pack after `/exit`. Add `--print` to also print the new pack.

`src/debug.js` exports `parseDebugPackFile`, `decodeDebugPack` and `describeDebugPack`.

## The event log

`~/.orion/logs` holds one file per UTC day, with one JSON line per event. It records request start and finish, durations, token counts, tool names and operations, result sizes, failure categories, approvals, compactions, subagents, scheduled runs and incidents. It follows the same exclusions as debug packs.

Orion removes the oldest files to keep at most 30 days and about 50 MB of logs. If today's log alone fills the allowance, Orion keeps it and resumes writing the next day. Debug packs include recent events from the running process and a count of dropped lines. If a write fails, Orion holds up to 1,000 lines and retries after 30 seconds, then at longer intervals up to 5 minutes.

The desktop app, the background scheduler and each scheduled run keep a watchdog: a moment the process could not respond for a second or more is recorded as `main_stall` (how long, the processor time used and the name of the tool running then), and every 10 minutes `process_health` records memory, event-loop delay, open chats, running PowerShell sessions and, in the desktop, the totals of all its processes. Time the computer slept is not a stall. Test runs do not write logs unless `ORION_LOG=1`; `ORION_LOG=0` turns logging off.

## Checking an installation

- `node src/main.js --version` prints the version, commit, channel and whether this is an installed copy or a git checkout.
- `node src/main.js --help` lists the modes: `desktop`, `scheduler`, `run-job <id>`, `check`, `debug`, `export`, `import` and `uninstall`; no mode at all opens the terminal. A first argument that names no mode prints the usage and exits with code 2.
- `node src/main.js check` unpacks the desktop runtime and test-starts it (the same check as `node src/desktop/launch.js --check`, run in the active release).

## The desktop does not start

"spawn UNKNOWN" when starting the desktop means Windows refused to start the runtime, usually because of an application-control policy (AppLocker, WDAC, Smart App Control) or antivirus. Orion reports the runtime's path and the reason Windows gave. To check a computer without opening the app, run `node src/main.js check`. The runtime is signed: where policy allows only approved programs, IT can allow it by publisher, path or file hash. The website installer puts the runtime under Program Files, which such policies usually allow; a copy installed with `ORION_PER_USER=1` gets it there by running the install command again without that option, and a checkout with `scripts\install-orion.ps1` as an administrator, without `-PerUser` (see [Installing and updating](installing.md#windows)).

A shortcut started with `--detach` writes why the desktop could not start to `~/.orion/logs/desktop-launch-failed.txt` and opens it.

## A model or provider problem

- Messages fail at once with a time: the provider's usage limit is used up and no other saved provider serves the model (see [Providers and models](providers.md#usage-limits-and-paused-tasks)).
- The model refuses to use tools, or says it cannot reach your computer: try `/tools test`, and switch the provider's tool mode (`/tools bridge` works through gateways that drop tool definitions).
- Replies get cut off, or the model forgets the start of a long task, on a self-hosted server: Orion may not know the model's context window; set it with `/context window <tokens>` (see [Context and recovery](context-and-recovery.md)).
- A request stops after many steps: it reached `MAX_TOOL_ROUNDS` or the 30-minute `REQUEST_DEADLINE_MS`. Send a message (or `/continue`) to carry on.
