# Context and recovery

## The request budget

Each request has a budget that covers the runtime instructions, guidance, skills, tool definitions and the conversation. It follows the model's context window, or `MAX_CONTEXT_CHARS` and `CONTEXT_TOKENS` when you set them (see [Configuration](configuration.md#requests-and-context)). `/context` shows the window and where it comes from, how much of the budget the conversation uses (instructions and tools, conversation, tool results), and how often older turns were compacted; the desktop shows the same in Activity.

Completed older turns may be compacted at whole user-turn boundaries, keeping paired native calls and results, earlier summaries, your requirements and the assistant's task state. `COMPACTION` chooses a model-written summary or only a factual record. The current task is never silently dropped. If the fixed context, the active turn or the kept summary cannot fit, Orion says so; raise the budget or use `/new` with a short task. Image attachments count as a fixed allowance.

Large tool results are shortened as valid JSON, keeping the revision, path, status and paging fields. An explicit omission warning can mean a change already happened: inspect the state rather than retrying blindly. `OLD_RESULT_CHARS` shortens results from earlier tasks; the saved history keeps them whole.

Three identical failing tool operations, or three identical operations with the same result, stop the request with guidance. Each request also has a time budget (`REQUEST_DEADLINE_MS`, 30 minutes); time waiting for you does not count, and when it is used up Orion finishes its step and writes what was done and what remains.

## Automatic recovery

Automatic recovery keeps one atomic checkpoint per running conversation, updated at each finished turn and tool step. Before tools run, a separate snapshot marks every unresolved operation as unconfirmed, with paired native results; each finished result replaces its placeholder. After a crash a tool's effects may be uncertain: not undone, and not proven unexecuted. `/new` and quitting release the checkpoint; they do not erase saved history. `/stop` keeps completed work.

`/sessions` lists recovery records with the saved conversations; `/resume <id>` brings one back. It never continues a task by itself or replays saved operations: it shows the history and warns you and the model to check the current state before retrying anything uncertain. A different or unknown saved workspace needs `--here` to accept the current one; Orion never changes its own working directory, but a conversation that worked in a folder chosen in the desktop app continues there (or in the workspace when the folder is gone). The current endpoint, key and model stay as they are; the saved tool mode is restored for that conversation only.

A resume keeps the logical conversation id but gets a new checkpoint file, so simultaneous resumes cannot overwrite each other. A checkpoint owned by another running (or unknown) Orion cannot be resumed or deleted. Ownership checks are conservative: PID reuse, permission failures or unknown owners keep old records.

Orion always saves progress automatically. If a checkpoint fails, Orion reports the failure and blocks changes until it can save again. You can still chat and read data.

## How long conversations are kept

Orion keeps up to 1,000 conversations and 1 GB of session files. Check your current totals in **Settings → Data and transfer → Storage**. At either limit Orion removes the oldest eligible conversations first, one whole conversation at a time.

The latest conversation with each specialist is protected, as are messages needed to reopen a desktop chat and records held by a running or unknown process. To protect another conversation, choose **Pin** from the chat’s **⋯** menu where available, or use `/save` in the terminal. Saves made before pinning was available also stay.

To find earlier work, open the bot you worked with and ask it to recall the topic. Including a date, file name or phrase can help narrow the search.

A scheduled or bot run is kept as its own scheduled session (pruned per job, not counted as a conversation) and leaves no recovery record. A record Orion wrote by itself (a closed checkpoint, or an automatic save from a previous release) is removed once a newer record of the same conversation holds all of it; a save you made stays. Temporary files from writers that are gone are cleaned up too. Startup and release recheck ownership before removing anything.

Orion keeps a local index in `~/.orion/index/session-list.json` so listing saved conversations only requires reading files that changed. The index contains titles and task status. Removing a session removes its entry. Each session file is limited to 8,000,000 bytes and 5,000 messages. Orion refuses invalid, oversized or unpaired sessions and keeps unreadable files out of the list.

## Privacy of saved sessions

Sessions hold prompts, results and provider reasoning, and may contain sensitive data. They are plain text under `~/.orion/sessions`, with private file and folder modes (0600/0700 on POSIX); check Windows ACLs on your own machine. No provider credentials are saved on purpose, but text may itself contain secrets. A resumed conversation is sent only when you submit another message, to the endpoint and model configured now: consider compatibility and privacy before resuming on another provider. Delete old records with `/sessions delete <id>`; deletion is not secure erasure.

Files are written with fsynced temporary data and an atomic rename; on POSIX the directory entries are fsynced too. Behavior on sudden power loss and on Windows file systems depends on the platform.
