import React from 'react';
import { Icon } from './Icons.jsx';
import { taskCountText } from './bots-view.js';

// The same destinations for Wingman and every specialist, including bots
// that haven't been given any scheduled work yet.
export function BotBar({ bot, onManage }) {
  return <div className="bot-bar hstack">
    <button type="button" className="header-button bot-tasks" onClick={() => onManage('tasks')}
      title={`${bot.name} · ${bot.runsDisabled ? 'Paused by administrator' : taskCountText(bot)}`} aria-label={`Tasks for ${bot.name}`}>
      <Icon name="clock" size={17} /><span>Tasks</span></button>
    <button type="button" className="header-button manage-bot" onClick={() => onManage('profile')}
      aria-label={`Manage ${bot.name}`}><Icon name="sliders" size={17} /><span>Manage</span></button>
  </div>;
}
