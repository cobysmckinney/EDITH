// A scheduled task's row on the Bots page (#757): a task is listed with the
// bots, as a bot that does not learn from its runs. It keeps its own actions
// (api.scheduleAction) and its own view (api.schedule).
import React from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { ConfirmButton, ExpandableRow, whenLabel } from './ui.jsx';
import { jobErrorText, isHealthJob, healthSummaryText, healthTagClass, healthChangeLines, healthOptionsText, newResultsText,
  describeSchedule, NETWORK_WAIT_LABEL } from './schedule-view.js';
import { RunItem } from './ScheduleParts.jsx';
import { runTone, entryKindText } from './bots-view.js';
import { outcomeTagClass, RUNNING_TAG, PAUSED_TAG } from './outcome-tags.js';

function statusTag(job) {
  if (job.runsDisabled) return <span className={PAUSED_TAG}>Paused by administrator</span>;
  if (!job.enabled) return <span className={PAUSED_TAG}>Paused</span>;
  if (job.lastStatus === 'running') return <span className={RUNNING_TAG}>Running</span>;
  if (job.waitingForNetwork) return <span className={RUNNING_TAG}>{NETWORK_WAIT_LABEL}</span>;
  if (job.lastStatus && runTone(job.lastStatus) !== 'good') return <span className={outcomeTagClass(job.lastStatus)}>{job.lastStatus}</span>;
  return null;
}

// onAction(id, action): pause, resume, run, remove or seen. focused: a nonce
// that opens the row (it was picked in the sidebar or in Upcoming).
export function TaskRow({ job, focused, onAction, onOpenSession, onEdit }) {
  const fresh = newResultsText(job);
  // Expanding the row is looking at its runs: they are no longer new.
  const opened = () => { if (job.newResults > 0) onAction(job.id, 'seen'); };
  const failure = jobErrorText(job);
  const health = isHealthJob(job);
  const healthSummary = healthSummaryText(job);
  const changes = healthChangeLines(job);
  return <ExpandableRow onOpen={opened} focused={focused} data-task-id={job.id}
    icon={<span className="bot-icon row-kind-icon" aria-hidden="true"><Icon name="clock" size={16} /></span>}
    title={<><span>{job.name}</span>{statusTag(job)}{fresh && <span className="tag tag-sage">{fresh}</span>}{health && <span className={healthTagClass(job)}>Health check</span>}</>}
    sub={<>
      <div className="row-sub">{health ? '' : `${entryKindText({ type: 'task', item: job })} · `}{describeSchedule(job.schedule)}{healthSummary && ` · Last: ${healthSummary}`}</div>
      {failure && <div className="row-error">{failure}</div>}
    </>}
    meta={job.enabled && job.nextRunAt ? `Next ${whenLabel(job.nextRunAt)}` : job.lastRunAt ? `Last ${whenLabel(job.lastRunAt)}` : ''}>
    <p className="row-text">{health ? healthOptionsText(job) : job.prompt}</p>
    {changes.length > 0 && <ul className="row-text">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    <dl className="row-facts">
      <dt>Last run</dt><dd>{job.lastRunAt ? `${whenLabel(job.lastRunAt)}, ${job.lastStatus}` : 'Not run yet'}</dd>
      <dt>Runs</dt><dd>{job.runs}</dd>
      <dt>Workspace</dt><dd>{job.workspace}</dd>
    </dl>
    {Array.isArray(job.recentRuns) && job.recentRuns.length > 0
      ? <section className="bot-section"><h3>Recent runs</h3>
        <ul className="bot-runs">{job.recentRuns.map((run, index) => <RunItem key={run.started ?? index} run={run} onOpenSession={onOpenSession} />)}</ul></section>
      : job.lastReport && <div className="report"><Markdown text={job.lastReport} /></div>}
    <div className="row-actions">
      {!job.runsDisabled && <button type="button" className="outline-button small-button" onClick={() => onAction(job.id, 'run')} disabled={job.lastStatus === 'running'}>
        <Icon name="play" size={14} /> Run now</button>}
      <button type="button" className="outline-button small-button" disabled={job.runsDisabled && !job.enabled} onClick={() => onAction(job.id, job.enabled ? 'pause' : 'resume')}>
        <Icon name={job.enabled ? 'pause' : 'play'} size={14} /> {job.enabled ? 'Pause' : 'Resume'}
      </button>
      <button type="button" className="outline-button small-button" onClick={() => onEdit(job)}><Icon name="pencil" size={14} /> Edit</button>
      {job.lastSession && <button type="button" className="outline-button small-button" onClick={() => onOpenSession(job.lastSession)}>Open last run</button>}
      <ConfirmButton confirmLabel="Confirm delete" onConfirm={() => onAction(job.id, 'remove')}>Delete</ConfirmButton>
    </div>
  </ExpandableRow>;
}
