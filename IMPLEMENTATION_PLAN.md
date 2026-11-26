# EDITH plan

Updated 2026-11-25 against 5.2.0 (`ac2a79e`). This replaces the 2026-09-28
"capability improvement plan". Its full phase checklists and progress log are
in git history (`git show 8c125b2:IMPLEMENTATION_PLAN.md`).

Read [AGENTS.md](./AGENTS.md) first; it is the source of truth for
architecture and product direction. This file tracks only what is left to do.

## What the old plan delivered

All of these are in the code and covered by offline tests. None has passed a
check on a real machine with live Cua and a signed-in application; that is
the open work under "Keep".

| Old phase | Where it lives now |
|---|---|
| 0 Baseline | The test suite (`npm test`), plus CI on Windows and Linux |
| 1 Remove Microsoft Graph | The old connector is gone: `microsoft_graph` stays reserved in `src/extensions.js` and `~/.edith/connections.json` stays private and unread (`src/paths.js`). Graph came back on the user's request (2026-11-25) as a new feature, `src/features/msgraph.js` with `src/graph/`; its acceptance rows are in the table below |
| 2 Task evidence | `src/task-evidence.js`, `src/agent/recovery.js`: per-action receipts, unknown outcomes never replayed |
| 3 Cua methods (read-only part) | `src/computer/`: per-window capability profiles, `control-lookup.js`, `table-read.js`, `browser-wait.js`, browser operations |
| 4 Steering | CLI corrections and the desktop composer (`src/desktop/task-update.js`); `task_notes` survive compaction |
| 5 Document extraction | `extract_document` / `read_document_excerpt`: text, CSV/TSV, PDF text layer (memory-capped worker), DOCX, XLSX, PPTX |
| 6 Batch accounting | `src/features/batch-ledger.js`, `batch-accounting.js`: exact CSV coverage, resumable |
| 7 Skills and memory | `src/skill-metadata.js`, the learning loop in `src/learning/`, scoped memories with recall |
| 8 Helpers and scheduling | Subagents with host-checked reports (`src/agent/subagents.js`, `src/subagents/`); fail-closed scheduler lock |

## Keep

### 1. Acceptance on real machines (highest priority)

Everything above was built against fakes and fixtures. Run these on Windows
(primary) with a real model, live Cua and real signed-in apps. For each run,
record the model and version, the starting state, what happened, how long it
took, and any user interventions. Mark each result supported, degraded or
unavailable.

| Scenario | Pass when |
|---|---|
| Similar browser windows/tabs | EDITH acts on the right window, tab and URL |
| Browser binding unavailable | It falls back to accessibility, or says plainly that it can't |
| Paginated table | Every row ID appears exactly once, or the result says it is partial |
| Submit with delayed confirmation | Exactly one record; it stays "unknown" until checked |
| Desktop app plus browser | Right targets and saved output across app switches |
| Document bundle (real Office/PDF files, with consent) | Claims point to real pages, sheets or slides; gaps are reported |
| Interrupted bulk CSV work | Every source ID accounted for; confirmed writes not repeated |
| Correction mid-task, desktop and CLI | The update governs every later action; already-dispatched actions are reported, not undone |
| Upgrade from an install that had the old Graph connector | No `microsoft_graph` tool, no use of `connections.json`, no Graph network traffic before the user signs in; providers and history still work |
| Microsoft 365 sign-in (Global, USGov or USGovDoD; smart card where used) | Sign-in from Settings, Connections completes in the browser, the page and `graph_status` show the account, the sign-in survives a restart, and "Last renewed" advances on its own after 4 hours |
| Microsoft 365 read and draft | Inbox and calendar read correctly; a reply draft appears in the right thread in Drafts; nothing is sent without the approval prompt showing the real recipients |
| EDITH's browser on real signed-in sites (added 5.3) | Sign in once in the Browser panel; EDITH completes a multi-step task there with the panel open and closed; sign-in survives a restart; sites that refuse embedded browsers are reported, not worked around |

Fix what breaks. Add a regression test for each fix.

### 2. Consistent outcome labels

`taskOutcome` in `src/task-evidence.js` returns Verified, Finished, Partial,
Blocked or Unknown. The CLI, the desktop chat and scheduled-run results should
all show the same label for the same task, and show a stopped task as
stopped. Check all three and fix any that diverge.

### 3. Subagent cancellation and budgets with several helpers

Test several subagents running under one parent: stopping the parent stops
all of them, a shared budget runs out cleanly, and a restart leaves partial
reports marked partial. Do this in both native and bridge tool modes.

### 4. Help and README match reality

Update the README and in-app help so they describe what actually works and
its limits, using the results of item 1. Check a sample debug pack for
forbidden content (credentials, page or chat text, tool arguments).

## Dropped

| Old item | Why |
|---|---|
| Agent Smith comparison and references | The plan pointed at `../agent_v6-0_…` and a review folder outside the repo. EDITH has its own direction in AGENTS.md now, and there were never comparable Smith numbers. |
| Composite Cua methods: safe form fill, native file picker recipe, multi-step method checkpoints (old 3 and 4) | They need an atomic "fill if empty / exact value" primitive that Cua doesn't provide, and the rule is never to run a composite Cua mutation. The agent already does these tasks one validated operation at a time. Revisit only if Cua adds the primitive. |
| "Unsaved form" and "native file picker" acceptance rows | No supported method exists to test (see above). |
| EITaaS adapter | No testable target. App-specific knowledge belongs in user skills. |
| Packaging the app (electron-builder AppImage, signing, notarization, `release:app` / `verify:app`) | EDITH runs from source. There's no packaged installer, and those scripts are gone. Releases are the signed `content/` tree. |
| More than 100 receipts per task | Finite capacity, reported honestly, has been enough. Reopen only with a real task that hits it. |
| OCR, charts and media in documents | Outside the bounded-extraction goal. Image-only PDFs are already reported as such. |
| Automatic takeover of a stale scheduler | Failing closed is the right default. It needs OS-level locking and end-to-end effect fencing to be safe, which is a lot to build for a rare case. |
| Throttling helpers under rate-limit pressure | No observed need, and it risks becoming a second retry policy, which AGENTS.md forbids. |
| Character-span citations in subagent reports | Reports already cite only sources the subagent actually read, and the host checks that. Exact spans add complexity for little gain. |
| Semantic skill dedupe and a candidate review screen | Superseded by the learning loop (`src/learning/`), which proposes, applies or queues skills itself. |
| Automatic invalidation of memories that contradict new observations | It was blocked: telling a contradiction from a legitimate change isn't reliable. Memories stay editable and deletable by hand. |

## Not yet planned

AGENTS.md gives these priorities, but there is no concrete work planned for
them yet: inbox/admin workflows, research quality, reusable skills, and
continuity across sessions (beyond `session_search`, `session_read`, memory
recall and `task_notes`). Turn them into features here when we pick them up.

## Rules for this plan

- Work in small, reviewable changes. Each item is done when its checks have
  actually run. Keep "code done" separate from "passed on a real machine".
- When an item finishes, delete it here or move it to "What the old plan
  delivered". Record details in the commit and PR, not in this file.
