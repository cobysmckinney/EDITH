// Tasks are shown inside their owner's settings.
import React from 'react';
import { ExpandableRow } from './ui.jsx';
import { jobErrorText, isHealthJob, healthSummaryText, healthTagClass, healthChangeLines, healthOptionsText, newResultsText,
  describeSchedule } from './schedule-view.js';
import { RunControls, ScheduleFooter, useRunTime } from './ScheduleParts.jsx';
import { botStatus, waitingReportsText } from './bots-view.js';
import { WatchDetails } from './OutlookWatch.jsx';

// Opening a task marks its results seen. Reports from bots are read in chat.
export function ScheduleRow({ entry, focused, onAction, onEdit, onOpenSession }) {
  const { type, item } = entry;
  const bot = type === 'bot' ? item : null;
  const job = bot ? null : item;
  const meta = useRunTime(item);
  const status = botStatus(item);
  const fresh = bot ? waitingReportsText(bot) : newResultsText(job);
  const failure = bot ? status?.error : jobErrorText(job);
  const health = isHealthJob(job);
  const changes = healthChangeLines(job);
  const opened = () => { if (job?.newResults > 0) onAction(job.id, 'seen'); };
  return <ExpandableRow onOpen={opened} focused={focused} data-task-id={item.id} meta={meta}
    controls={<div className="row-controls">
      {!job?.watch?.closed && <RunControls item={item} onAction={onAction} onEdit={job?.watch ? null : onEdit} />}
    </div>}
    title={<><span>{bot ? 'Run bot instructions' : item.name}</span>
      {job?.watch?.closed ? <span className="tag">{job.watch.closed}</span> : status && <span className={status.className}>{status.label}</span>}
      {fresh && <span className="tag tag-sage">{fresh}</span>}
      {health && <span className={healthTagClass(job)}>Health check</span>}</>}
    sub={<><div className="row-sub">
      {describeSchedule(item.schedule)}
      {health && healthSummaryText(job) && ` · Last: ${healthSummaryText(job)}`}
    </div>{failure && <div className="row-error">{failure}</div>}</>}>
    {job?.watch ? <WatchDetails watch={job.watch} checks={job.runs} /> : <p className="row-text">{bot ? bot.mission : health ? healthOptionsText(job) : job.prompt}</p>}
    {changes.length > 0 && <ul className="row-text">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    <ScheduleFooter bot={bot} job={job} onAction={onAction} onOpenSession={onOpenSession} />
  </ExpandableRow>;
}
