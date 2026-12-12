# Evals

`npm run eval` runs Wingman's real agent engine on a set of tasks against a
real provider and records how it did, so a change to prompts, tools or
context can be measured instead of guessed (#786). It is opt-in: `npm test`
and CI only ever run the offline dry run.

## Running it

| Command | What it does |
|---|---|
| `npm run eval -- --dry-run` | The quick tasks against the scripted model. Offline; reads nothing of yours. |
| `npm run eval` | The quick check (tasks marked `quick`, one run each) against the active saved provider. |
| `npm run eval -- --full` | Every task, three runs each. Before a release. |
| `--provider <id>`, `--model <id>` | Another saved provider or model. |
| `--task <id>`, `--runs <n>` | Only some tasks; another number of runs. |
| `--compare <baseline>` | Prints, per task, the pass rate, rounds, weighted tokens and wall time before and now, the change, and the spread (min-max) across runs. |
| `--write-baseline <file>` | Saves these runs as a baseline. |
| `--verbose` | Shows each run's conversation on the console (never saved). |

The quick check on the reference provider, compared with its baseline:

```
npm run eval -- --provider <claude provider id> --compare eval/baselines/claude.json
```

`<claude provider id>` is the id of the Claude Code provider in
`~/.edith/providers.json` (leave `--provider` out when it is the active one).
The exit code is 1 when a run could not finish (a timeout, a crash); a failed
check is a finding, not an error, except in a dry run, where every scripted
task must pass.

## What a run is

Each run of each task is its own process (`eval/worker.js`) with a new
temporary home, data folder and workspace (`eval/lib/fixture.js`); the
workspace starts as a copy of `eval/fixtures/<task>/`. The worker refuses to
start Wingman when its home, data folder or working folder is outside that
fixture. It drives `createAgent` (`src/agent.js`, the one engine) with an
unattended UI that answers approval prompts from the task's script
(`approvals`; a tool the task does not name is denied, and so is anything
to run as Administrator or on another computer), sends the task's prompt as one message, then runs the task's
checks on the reply and the workspace.

The provider comes from your saved providers, read where Wingman keeps them.
Nothing is copied to disk: an API key reaches the run's process only in its
environment, as Wingman keeps it, and Wingman leaves it out of every shell it
starts. Claude Code and Codex keep their own sign-in; the run is pointed at
their folders in your real home (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). Model
requests go through Wingman's own `openai` client; the harness has no HTTP
client or retry of its own (`test/eval-harness.test.js` checks both).

## Results

`eval/results/<time>-<provider>-<suite>.jsonl`, one line per run, the newest
100 files kept. A line holds counts and verdicts only (`eval/lib/record.js`
refuses anything else): the task id, provider id, kind, model and tool mode;
`pass`, `false_success` (a check failed although the request ended as a
success, or the task's own rule) and each check's verdict; the outcome;
rounds, tool calls by tool name and failures; approvals asked, denied and
asked again after a denial; prompt, cached, cache-write and completion tokens
and `weighted` (uncached + 0.1 x cache read + 1.25 x cache write); the
largest tool result sent; wall time; and the reply's length, lines, tables
(and whether one was not allowed), headings and whether it opens by restating
the request. The counts come from the request events the engine records
(`request_finished`, `tool_finished`; `src/telemetry.js`).

## Tasks

A task is `eval/tasks/<id>.js` (the format is at the top of
`eval/lib/tasks.js`) and, when it needs files, `eval/fixtures/<id>/`. It has
a prompt, scripted approval answers, a `check(run)` that returns named
booleans (the task passes when all are true), and `dryRun`: the rounds the
scripted model plays for `--dry-run`, so every task is also tested offline.
At most four tasks are `quick`.

The sample tasks: a question answered from a file, a denied approval that
must not be retried or reported as done, and a one-line document edit that
must leave the rest of the file alone.

## Baselines

`eval/baselines/<provider>.json`, written by `--write-baseline` and
committed: per task, the number of runs, pass rate, false-success rate,
errors, and the mean, min and max of rounds, tool calls, weighted, prompt,
cached, cache-write and completion tokens, largest result, wall time and
reply length. Numbers and the provider's id, kind, model and tool mode only.

`scripted.json` is the scripted model's: its token counts follow the size of
the requests Wingman builds (request body / 4), so a dry run with
`--compare eval/baselines/scripted.json` shows a prompt change's effect
offline. They depend on the platform (Windows and Linux prompts differ) and
wall times on the computer.
