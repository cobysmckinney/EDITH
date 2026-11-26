import React, { useState } from 'react';
import { Icon } from './Icons.jsx';
import { Markdown } from './Markdown.jsx';
import { Meander } from './Welcome.jsx';
import { whenLabel } from './ui.jsx';
import { describeSchedule } from './SchedulePage.jsx';
import { botStatus, runTone, botScheduleText, botChatStarters, latestReport } from './bots-view.js';

// The pieces a chat shows when it is the chat with a bot: a strip under the
// header saying what the bot is and does next, and the intro of an empty one.

const RUN_TAG = { good: 'tag tag-sage', warn: 'tag tag-brass', bad: 'tag tag-rose' };

function whenText(bot) {
  if (bot.lastStatus === 'running') return 'Running now';
  if (bot.enabled && bot.nextRunAt) return `Next ${whenLabel(bot.nextRunAt)}`;
  if (bot.lastRunAt) return `Last ran ${whenLabel(bot.lastRunAt)}`;
  return 'Not run yet';
}

// What the bot is, when it runs, and its controls.
export function BotBar({ bot, onRun, onManage, onClose }) {
  const status = botStatus(bot);
  const running = bot.lastStatus === 'running';
  return <div className="bot-bar" role="group" aria-label={`${bot.name}, bot`}>
    <div className="bot-bar-facts">
      {status && <span className={status.className}>{status.label}</span>}
      <span>{botScheduleText(bot, describeSchedule)}</span>
      <span>{whenText(bot)}</span>
      <span>{bot.runs === 1 ? '1 run' : `${bot.runs} runs`}</span>
    </div>
    <div className="bot-bar-actions">
      <button type="button" className="text-button small-button" onClick={onRun} disabled={running}
        title="Run the task now, unattended, in the background. The report arrives in this chat."><Icon name="play" size={13} /> Run now</button>
      <button type="button" className="text-button small-button" onClick={onManage} title="Mission, schedule, notebook and run history">
        <Icon name="settings" size={13} /> Notebook and settings</button>
      <button type="button" className="icon-button bot-bar-close" onClick={onClose} aria-label={`Close the chat with ${bot.name}`}
        title="Close this chat. The bot keeps the conversation and reopens it next time.">×</button>
    </div>
  </div>;
}

function LatestReport({ run }) {
  const [open, setOpen] = useState(false);
  return <div className="bot-latest">
    <button type="button" className="bot-run-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className={RUN_TAG[runTone(run.outcome)] ?? 'tag'}>{run.outcome}</span>
      <span>Last report{run.started ? ` · ${whenLabel(run.started)}` : ''}</span>
    </button>
    {open && <div className="report"><Markdown text={run.report} /></div>}
  </div>;
}

// The empty chat with a bot: who it is, what it last reported, and ways in.
export function BotWelcome({ bot, onStart }) {
  const run = latestReport(bot);
  return <section id="welcome" className="welcome bot-welcome">
    <p className="welcome-date"><Icon name="bot" size={14} /> Bot · {botScheduleText(bot, describeSchedule)}</p>
    <h1>{bot.name}</h1>
    <Meander id="meander-bot" />
    <p className="welcome-lead bot-mission">{bot.mission}</p>
    <p className="page-note">The report of every run arrives here. Ask what it found, tell it what to do differently, or have it do the task while you watch. What you teach it here goes into its notebook, so its unattended runs follow it too.</p>
    {run && <LatestReport run={run} />}
    <div className="starters">
      {botChatStarters(bot).map(item => <button key={item.label} type="button" className="starter" onClick={() => onStart(item.text)}>{item.label}</button>)}
    </div>
  </section>;
}
