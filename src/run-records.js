// The record of each unattended run (a scheduled task's, a bot's, a direct
// job's such as a health check). Every run leaves two files in
// ~/.edith/schedule-runs/<job id>/, named after the time the run started:
//   <started>.json  the record as data, which Orion reads back;
//   <started>.md    the same record for people to read (the README and
//                   Settings point at this folder).
// Runs recorded by earlier versions have only the .md; they are read from it
// (parseLegacyRunRecord), so no migration is needed. This module is the one
// writer and the one reader of run records, and removes them with their job.
import { readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { removeTreeSync } from "./core/remove-tree.js";
import { writeWholeFile } from "./core/store.js";
import { join } from "node:path";
import { SCHEDULE_RUNS_DIR } from "./constants.js";
import { JOB_APPROVAL_MODES, refusedStepsLine } from "./approval-wording.js";

export const RUNS_KEPT_PER_JOB = 50;
const RECORD_FORMAT = 1;
const MAX_ERRORS = 20;
const ERROR_CHARS = 1_000;
const FIELD_CHARS = 1_000;
const NO_REPLY = "(no reply)";
const JOB_ID = /^[A-Za-z0-9_-]{1,80}$/;
const RECORD_FILE = /^([^.].*)\.(json|md)$/;
const STARTED_STEM = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

const validJobId = (id) => typeof id === "string" && JOB_ID.test(id);
const runsDirectory = (id) => join(SCHEDULE_RUNS_DIR, id);

// The file name (without extension) of the run that started at `started`
// (an ISO time).
export const runStem = (started) => String(started).replace(/[:.]/g, "-");

// The ISO start time a record's name stands for, or null for a name that is
// not one (a record written by hand).
export function runStartedOf(stem) {
  return STARTED_STEM.test(stem) ? stem.replace(STARTED_STEM, "$1:$2:$3.$4Z") : null;
}

// The names (without extension) of a job's run records, newest first.
export function listRunStems(id) {
  if (!validJobId(id)) return [];
  let names;
  try { names = readdirSync(runsDirectory(id)); } catch { return []; }
  const stems = new Set();
  for (const name of names) {
    const match = RECORD_FILE.exec(name);
    if (match) stems.add(match[1]);
  }
  return [...stems].sort().reverse();
}

// --- Reading -----------------------------------------------------------------

const text = (value, limit = FIELD_CHARS) => (typeof value === "string" ? value.slice(0, limit) : null);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function errorList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((error) => typeof error === "string" && error.trim()).slice(0, MAX_ERRORS).map((error) => error.trim().slice(0, ERROR_CHARS));
}

// The approval mode a run worked in and how many steps it refused (counts
// only, never what they were), or null: a direct job, or a record written
// before runs had a mode.
function approvalOf(value) {
  if (!value || typeof value !== "object" || !JOB_APPROVAL_MODES.includes(value.mode)) return null;
  return { mode: value.mode, refused: count(value.refused) };
}

function coverageOf(value) {
  if (!value || typeof value !== "object") return null;
  return { partial: Boolean(value.partial), gaps: count(value.gaps), artifacts: count(value.artifacts), changes: count(value.changes) };
}

// A run as Orion uses it: { started, finished, outcome, session, workspace,
// evidence, coverage, approval?, report, errors }. report is the run's reply
// ('' when it gave none); errors is the list the host recorded; session the
// saved conversation's id or null.
function runView(fields) {
  const session = text(fields.session, 200);
  const approval = approvalOf(fields.approval);
  const report = typeof fields.report === "string" ? fields.report.trim() : "";
  return {
    started: text(fields.started, 40), finished: text(fields.finished, 40),
    outcome: text(fields.outcome, 40)?.trim() || "Unknown",
    session: session && session !== "not saved" ? session : null,
    workspace: text(fields.workspace), evidence: text(fields.evidence),
    coverage: coverageOf(fields.coverage), ...(approval ? { approval } : {}),
    report: report === NO_REPLY ? "" : report,
    errors: errorList(fields.errors),
  };
}

function parseJsonRecord(source) {
  const value = JSON.parse(source);
  if (!value || typeof value !== "object" || typeof value.outcome !== "string") return null;
  return runView({ ...value, session: value.sessionId, report: value.reply });
}

// One run record, or null when it cannot be read. stem: from listRunStems.
export function readRun(id, stem) {
  if (!validJobId(id) || typeof stem !== "string" || stem.includes("/") || stem.includes("\\")) return null;
  const base = join(runsDirectory(id), stem);
  let run = null;
  try { run = parseJsonRecord(readFileSync(`${base}.json`, "utf8")); } catch { /* written before .json, or damaged: the .md has it */ }
  if (!run) {
    try { run = parseLegacyRunRecord(readFileSync(`${base}.md`, "utf8")); } catch { return null; }
  }
  // The name is the run's identity (bots' reported runs, seen results).
  return { ...run, started: runStartedOf(stem) ?? run.started };
}

// Review can cover the full retained history of many jobs. Keep file reads
// off the desktop thread, with the same legacy fallback and identity as readRun.
export async function readRunAsync(id, stem) {
  const started = runStartedOf(stem);
  if (!validJobId(id) || !started) return null;
  const base = join(runsDirectory(id), stem);
  let run;
  try { run = parseJsonRecord(await readFile(base + ".json", "utf8")); } catch { /* legacy or damaged */ }
  if (!run) {
    try { run = parseLegacyRunRecord(await readFile(base + ".md", "utf8"), { requireRecord: true }); } catch { return null; }
    if (!run) return null;
  }
  return { ...run, started };
}

// The newest runs of a job, newest first. An unreadable record is skipped.
export function listRuns(id, limit = RUNS_KEPT_PER_JOB) {
  return listRunStems(id).slice(0, limit).map((stem) => readRun(id, stem)).filter(Boolean);
}

export function lastRun(id) {
  return listRuns(id, 1)[0] ?? null;
}

// The path of the newest record of a run that started at `started` or
// later, or null. A job has one run at a time and each record is named after
// the time its run began, so such a record is that run's.
export function runRecordSince(id, started) {
  const from = runStem(started);
  const stem = listRunStems(id).find((name) => name >= from);
  if (!stem) return null;
  const base = join(runsDirectory(id), stem);
  return existsSync(`${base}.md`) ? `${base}.md` : `${base}.json`;
}

// --- Records written before the .json (Markdown only) ------------------------

const REPORT_HEADING = "\n## Report\n";
const ERRORS_HEADING = "\n## Errors\n";
const COVERAGE = /^(partial|complete); gaps (\d+); sources (\d+); changes (\d+)/;

// The header line of a run's Markdown that says how long the reply is. The
// reply may end with an "## Errors" list of its own, which looks exactly
// like the one the host adds after it; the length tells them apart.
const reportLengthLine = (reply) => `- Report length: ${String(reply).length}`;

// "- a\n- b" (continuation lines join the item above) as a list.
function bulletList(section) {
  const items = [];
  for (const line of section.split("\n")) {
    if (line.startsWith("- ")) items.push(line.slice(2));
    else if (line.trim() && items.length) items[items.length - 1] += `\n${line}`;
  }
  return items;
}

// The reply, cut out by the length its record states, and what follows it;
// null when the record states none (records written before the line
// existed) or does not fit it.
function partsOfStatedLength(header, body) {
  const stated = /^- Report length: (\d+)$/m.exec(header)?.[1];
  if (stated === undefined || !body.startsWith("\n")) return null;
  const end = 1 + Number(stated);
  const rest = body.slice(end);
  if (body.length < end || !(rest === "" || rest === "\n" || rest.startsWith(`\n${ERRORS_HEADING}`))) return null;
  const errors = rest.startsWith(`\n${ERRORS_HEADING}`) ? bulletList(rest.slice(1 + ERRORS_HEADING.length)) : [];
  return { report: body.slice(1, end), errors };
}

// The reply and the host's errors in a run's Markdown ("## Report", the
// reply, then an optional "## Errors" list). The reply may contain those
// headings itself, so only the record's own first and last sections count.
// A record without a stated length is read as before the length existed: a
// last "## Errors" section made only of bullets is taken to be the host's.
function reportAndErrors(record) {
  const start = record.indexOf(REPORT_HEADING);
  if (start < 0) return { header: record, report: "", errors: [] };
  const header = record.slice(0, start);
  let body = record.slice(start + REPORT_HEADING.length);
  const exact = partsOfStatedLength(header, body);
  if (exact) return { header, report: exact.report.trim(), errors: exact.errors };
  const at = body.lastIndexOf(ERRORS_HEADING);
  const section = at >= 0 ? body.slice(at + ERRORS_HEADING.length) : "";
  const hostList = at >= 0 && section.split("\n").every((line) => !line.trim() || line.startsWith("- "));
  if (!hostList) return { header, report: body.trim(), errors: [] };
  body = body.slice(0, at);
  return { header, report: body.trim(), errors: bulletList(section) };
}

// The Markdown copy stores a sentence. Recognize the writer's own wording
// for both modes so a damaged JSON copy cannot hide steps awaiting approval.
function legacyApproval(line) {
  const refused = Number(/^(\d+) steps? /.exec(line)?.[1]);
  if (!Number.isSafeInteger(refused) || refused <= 0) return null;
  for (const mode of JOB_APPROVAL_MODES) {
    if (refusedStepsLine({ mode, refused }) === line) return { mode, refused };
  }
  return null;
}

// A run record as earlier versions wrote it (Markdown only). Header fields
// are read from the header alone, so a reply that contains "- Outcome: ..."
// cannot change them.
export function parseLegacyRunRecord(markdown, { requireRecord = false } = {}) {
  const source = String(markdown ?? "");
  const normalized = source.includes(REPORT_HEADING) ? source : source.replace(/\r\n/g, "\n");
  const { header, report, errors } = reportAndErrors(normalized);
  const field = (label) => new RegExp(`^- ${label}: (.*)$`, "m").exec(header)?.[1]?.trim() ?? null;
  // Review counts unreadable files separately. Older views still display
  // whatever can be recovered from a hand-edited or partial record.
  const outcome = field("Outcome");
  if (requireRecord && (!outcome || !normalized.includes(REPORT_HEADING))) return null;
  const coverage = COVERAGE.exec(field("Subagent coverage") ?? "");
  return runView({
    started: field("Started"), finished: field("Finished"), outcome, session: field("Session"),
    approval: legacyApproval(field("Approval")),
    workspace: field("Workspace"), evidence: field("Evidence"),
    coverage: coverage ? { partial: coverage[1] === "partial", gaps: Number(coverage[2]), artifacts: Number(coverage[3]), changes: Number(coverage[4]) } : null,
    report, errors,
  });
}

// --- Writing -----------------------------------------------------------------

function runMarkdown(job, record, reply) {
  const coverage = record.coverage;
  return [
    `# ${job.name}`, "",
    `- Started: ${record.started}`, `- Finished: ${record.finished}`, `- Outcome: ${record.outcome}`,
    `- Session: ${record.sessionId ?? "not saved"}`, `- Workspace: ${record.workspace}`,
    `- Evidence: ${record.evidence}`,
    ...(refusedStepsLine(record.approval) ? [`- Approval: ${refusedStepsLine(record.approval)}`] : []),
    ...(coverage ? [`- Subagent coverage: ${coverage.partial ? "partial" : "complete"}; gaps ${coverage.gaps}; sources ${coverage.artifacts}; changes ${coverage.changes} (private session refs; tool results only)`] : []),
    // Lets a reader of the Markdown alone (an older Orion) find where the reply ends.
    reportLengthLine(reply), "",
    "## Report", "", reply,
    ...(record.errors.length ? ["", "## Errors", "", ...record.errors.map((error) => `- ${error}`)] : []), "",
  ].join("\n");
}

function pruneOldRuns(id) {
  const directory = runsDirectory(id);
  for (const stem of listRunStems(id).slice(RUNS_KEPT_PER_JOB)) {
    rmSync(join(directory, `${stem}.json`), { force: true });
    rmSync(join(directory, `${stem}.md`), { force: true });
  }
}

// Deletes every record of a job's runs: the job was removed, and no page
// lists the runs of a job that is gone. An id that cannot be a job's names
// no folder, so nothing is deleted for it.
export function removeRunRecords(id) {
  if (validJobId(id)) removeTreeSync(runsDirectory(id));
}

// Writes the record of a run and returns the path of its Markdown. record:
// { started, finished (ISO times), outcome, reply, errors[], sessionId,
// workspace?, evidence?, coverage?, approval? ({ mode, refused }) }.
export function writeRunRecord(job, record) {
  if (!validJobId(job?.id)) throw new Error("Invalid job id.");
  const directory = runsDirectory(job.id);
  const base = join(directory, runStem(record.started));
  const full = {
    started: record.started, finished: record.finished, outcome: record.outcome, sessionId: record.sessionId ?? null,
    workspace: record.workspace ?? process.cwd(), evidence: record.evidence ?? "unavailable", coverage: record.coverage ?? null,
    ...(approvalOf(record.approval) ? { approval: approvalOf(record.approval) } : {}),
    errors: (record.errors ?? []).map(String),
  };
  const reply = String(record.reply ?? "");
  // Each file is written beside and renamed into place: a bot's chat reads
  // the newest record while another process writes it (unreportedRuns,
  // src/bots.js), and a cut file would be reported as a run with no report.
  writeWholeFile(`${base}.json`, `${JSON.stringify({ format: RECORD_FORMAT, job: { id: job.id, name: job.name }, ...full, reply }, null, 2)}\n`);
  writeWholeFile(`${base}.md`, runMarkdown(job, full, reply || NO_REPLY));
  pruneOldRuns(job.id);
  return `${base}.md`;
}
