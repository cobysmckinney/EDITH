// Delivery to chat and opening a report do not acknowledge an outstanding
// decision. Keep only identities here. Reports stay in their owning history.
import { join } from 'node:path';
import { CONFIG_DIR } from '../constants.js';
import { defineStore, jsonObjectParser } from '../core/store.js';
import { ownerOf } from '../bot-tasks.js';
import { readJobs } from '../schedule.js';
import { listRunStems, readRunAsync, runStartedOf, RUNS_KEPT_PER_JOB } from '../run-records.js';
import { needsReview } from '../run-outcome.js';
import { reportExcerpt, reportPage } from '../run-report-text.js';
import { ORION_BOT } from '../bot-mentions.js';
import { loadSession } from '../sessions.js';
import { actionRows } from './action-rows.js';

const parseObject = jsonObjectParser('Invalid review history.');
const reviewed = defineStore({
  name: 'reviewed-runs', path: join(CONFIG_DIR, 'reviewed-runs.json'),
  parse(text) {
    const record = parseObject(text);
    if (!Array.isArray(record.ids) || record.ids.some(id => typeof id !== 'string')) throw new Error('Invalid review history.');
    return record;
  },
  empty: () => ({ ids: [] }),
});

function recordOf(job, stem) {
  const owner = ownerOf(job) ?? ORION_BOT.id;
  return { id: [owner, job.id, stem].join('/'), owner, job, stem };
}

function retainedRuns(jobs) {
  return jobs.flatMap(job => listRunStems(job.id).filter(runStartedOf).slice(0, RUNS_KEPT_PER_JOB)
    .map(stem => recordOf(job, stem)));
}

function lookup(id) {
  const [owner, jobId, stem] = String(id).split('/');
  const job = readJobs().find(item => item.id === jobId);
  if (!job || !runStartedOf(stem) || recordOf(job, stem).id !== id) throw new Error('This run is no longer available.');
  return { owner, job, stem };
}

function reviewSummary(job, run) {
  const text = run.errors[0] || (job.kind === 'outlook' ? run.report.split('\n\n', 1)[0] : run.report);
  return reportExcerpt(text.replace(/\s+/g, ' '), 240).report;
}

export async function reviewList() {
  const seen = new Set(reviewed.read().ids);
  const candidates = retainedRuns(readJobs()).filter(item => !seen.has(item.id));
  const rows = [];
  // Limit outstanding reads and keep only a short preview per report.
  // Full reports and action details cross the bridge when a row is opened.
  for (let i = 0; i < candidates.length; i += 8) {
    await Promise.all(candidates.slice(i, i + 8).map(async ({ id, job, stem }) => {
      const run = await readRunAsync(job.id, stem);
      if (run && !needsReview(run)) return;
      const preview = run && { started: run.started,
        outcome: run.outcome, refused: run.approval?.refused ?? 0, gaps: run.coverage?.gaps ?? 0,
        summary: reviewSummary(job, run) };
      rows.push({ id, jobId: job.id, stem, preview });
    }));
  }
  // Read the current directory once after all batches. Discard entries that
  // were removed or changed owner while the reports were loading.
  const current = new Map(rows.length ? readJobs().map(job => [job.id, job]) : []);
  const items = [];
  let unreadable = 0;
  for (const { id, jobId, stem, preview } of rows) {
    const job = current.get(jobId);
    if (!job) continue;
    const record = recordOf(job, stem);
    if (record.id !== id) continue;
    if (!preview) { unreadable++; continue; }
    const item = { id, owner: record.owner, bot: current.get(record.owner)?.name ?? ORION_BOT.name, task: job.name, ...preview };
    if (job.kind === 'outlook') {
      // Keep the subject out of the follow-up draft (which uses task).
      item.watch = { id: job.id, subject: String(job.outlook?.title ?? '').slice(0, 160) };
    }
    items.push(item);
  }
  items.sort((a, b) => b.started.localeCompare(a.started) || a.id.localeCompare(b.id));
  return { items, unreadable };
}

async function readReviewRun(id) {
  const { job, stem } = lookup(id);
  const run = await readRunAsync(job.id, stem);
  if (!run) throw new Error('This run is no longer available.');
  return run;
}

export async function reviewDetail(id, page = 0) {
  const run = await readReviewRun(id);
  // The task could have been removed or turned into a bot during the read.
  const { job } = lookup(id);
  const owner = ownerOf(job);
  let sessionId = null;
  let actions = [];
  if (run.session) {
    try {
      const session = loadSession(run.session);
      if (session.scheduled === job.id && (!session.botChat || session.botChat === owner) &&
          (session.scheduledBot === undefined || session.scheduledBot === owner)) {
        sessionId = session.id;
        actions = actionRows(session.taskEvidence);
      }
    } catch { /* Reports outlive checkpoints. */ }
  }
  return { ...reportPage(run.report, page), errors: run.errors, actions, sessionId };
}

export async function setReviewed(id, done) {
  await readReviewRun(id);
  await reviewed.updateAsync(current => {
    lookup(id); // Recheck the owner after waiting for both the record and the lock.
    const ids = new Set(current.ids);
    if (done) ids.add(id);
    else ids.delete(id);
    // Up to 100 jobs with 50 retained runs each. Prune by actual membership
    // rather than evicting an older acknowledgement for a still-retained run.
    if (ids.size > 5000) {
      const retained = new Set(retainedRuns(readJobs()).map(item => item.id));
      for (const old of ids) if (!retained.has(old)) ids.delete(old);
    }
    return { ...current, ids: [...ids] };
  });
  return true;
}
