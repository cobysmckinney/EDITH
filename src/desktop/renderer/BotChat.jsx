import React from 'react';
import { Icon, IconButton } from './Icons.jsx';
import { whenLabel } from './ui.jsx';
import { describeSchedule } from './schedule-view.js';
import { botStatus, botScheduleText } from './bots-view.js';

// Compact controls in the header. The full schedule and history are
// available from Manage. An administrator can turn off unattended runs.
export function BotBar({ bot, onRun, onManage }) {
  const status = botStatus(bot);
  const detail = bot && [status?.label, botScheduleText(bot, describeSchedule),
    bot.enabled && bot.nextRunAt && `Next ${whenLabel(bot.nextRunAt)}`,
    bot.lastRunAt && `Last ran ${whenLabel(bot.lastRunAt)}`,
    bot.runs === 1 ? '1 run' : `${bot.runs} runs`].filter(Boolean).join(' · ');
  return <div className="bot-bar">
    {bot && !bot.runsDisabled && <IconButton icon="play" size={17} label="Run now" onClick={onRun} disabled={bot.lastStatus === 'running'}
      title="Run the task unattended in the background. The report arrives here." />}
    {bot && <IconButton icon="clock" size={18} label="Schedule" title={detail} onClick={() => onManage('schedule')} />}
    <button type="button" className="header-button manage-bot" onClick={() => onManage('profile')} title={detail || 'Manage Wingman'}
      aria-label={`Manage ${bot?.name ?? 'Wingman'}`}><Icon name="sliders" size={17} /><span>Manage</span></button>
  </div>;
}
