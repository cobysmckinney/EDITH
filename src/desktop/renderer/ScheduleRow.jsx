// One list on the Bots page (#757). The caller supplies the right actions
// for the entry and, for a bot, its notebook.
import React from 'react';
import { Icon } from './Icons.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { ExpandableRow, whenLabel } from './ui.jsx';
import { jobErrorText, isHealthJob, healthSummaryText, healthTagClass, healthChangeLines, healthOptionsText, newResultsText,
  describeSchedule } from './schedule-view.js';
import { RunControls, ScheduleFooter, useRunTime } from './ScheduleParts.jsx';
import { botStatus, botPresence, botScheduleText, waitingReportsText, entryKindLabel, entryKindText, entryLearningText } from './bots-view.js';

// Show the schedule before the type, so it fits even beside a long date.
// The full description stays available on hover and to screen readers.
function ScheduleLine({ entry, bot, health }) {
  const summary = health && healthSummaryText(entry.item);
  return <div className="row-sub" title={entryKindText(entry)}>
    {bot ? botScheduleText(bot, describeSchedule) : describeSchedule(entry.item.schedule)}
    {!health && <span className={bot ? 'sr-only' : undefined}> · {entryKindLabel(entry)}<span className="sr-only"> · {entryLearningText(entry)}</span></span>}
    {bot && bot.runs > 0 && <> · {bot.runs === 1 ? '1 run' : `${bot.runs} runs`}</>}
    {summary && ` · Last: ${summary}`}
  </div>;
}

// Opening a task marks its results seen. Reports from bots are read in chat.
export function ScheduleRow({ entry, focused, chat, onAction, onEdit, children, ...actions }) {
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
  return <ExpandableRow onOpen={opened} focused={focused} data-task-id={job?.id} data-bot-id={bot?.id} meta={meta}
    onSelect={bot ? () => actions.onChat(bot.id) : undefined} detailsLabel={`More about ${item.name}`}
    controls={<div className="row-controls">
      <RunControls item={item} onAction={onAction} onEdit={() => onEdit(item.id, 'profile')} />
    </div>}
    icon={bot ? <BotAvatar id={bot.id} size={44} state={botPresence(bot, chat, whenLabel).state} />
      : <span className="bot-icon row-kind-icon" aria-hidden="true"><Icon name="clock" size={16} /></span>}
    title={<><span>{item.name}</span>
      {status && <span className={status.className}>{status.label}</span>}
      {fresh && <span className="tag tag-sage" title={bot ? 'Open this bot to read its report' : undefined}>{fresh}</span>}
      {health && <span className={healthTagClass(job)}>Health check</span>}</>}
    sub={<><ScheduleLine entry={entry} bot={bot} health={health} />{failure && <div className="row-error">{failure}</div>}</>}>
    {bot ? <section className="bot-section"><h3>Mission</h3><p className="row-text">{bot.mission}</p></section>
      : <p className="row-text">{health ? healthOptionsText(job) : job.prompt}</p>}
    {children}
    {changes.length > 0 && <ul className="row-text">{changes.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    <ScheduleFooter bot={bot} job={job} onAction={onAction} onDuplicate={() => onEdit(item.id, 'duplicate')} {...actions} />
  </ExpandableRow>;
}
