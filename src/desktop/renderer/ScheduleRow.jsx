// A task row is shared by its owner's Tasks tab and the combined list.
import React from 'react';
import { Icon } from './Icons.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { ExpandableRow } from './ui.jsx';
import { jobErrorText, isHealthJob, healthSummaryText, healthTagClass, healthChangeLines, healthOptionsText, newResultsText,
  describeSchedule } from './schedule-view.js';
import { RunControls, ScheduleFooter, useRunTime } from './ScheduleParts.jsx';
import { botStatus, waitingReportsText } from './bots-view.js';

// Opening a task marks its results seen. Reports from bots are read in chat.
export function ScheduleRow({ entry, owner, focused, onAction, onEdit, onOpenSession }) {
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
      <RunControls item={item} onAction={onAction} onEdit={() => onEdit(entry)} />
    </div>}
    icon={owner ? <BotAvatar id={owner.id} size={38} /> : <span className="row-kind-icon"><Icon name="clock" size={18} /></span>}
    title={<><span>{bot ? 'Run bot instructions' : item.name}</span>
      {status && <span className={status.className}>{status.label}</span>}
      {fresh && <span className="tag tag-sage">{fresh}</span>}
      {health && <span className={healthTagClass(job)}>Health check</span>}</>}
    sub={<><div className="row-sub">
      {owner && `${owner.name} · `}{describeSchedule(item.schedule)}
      {health && healthSummaryText(job) && ` · Last: ${healthSummaryText(job)}`}
    </div>{failure && <div className="row-error">{failure}</div>}</>}>
    <p className="row-text">{bot ? bot.mission : health ? healthOptionsText(job) : job.prompt}</p>
    {changes.length > 0 && <ul className="row-text">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    <ScheduleFooter bot={bot} job={job} onAction={onAction} onOpenSession={onOpenSession} />
  </ExpandableRow>;
}
