import React, { createContext, useContext } from 'react';
import { Icon, CloseButton } from './Icons.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { useMinute, whenLabel } from './ui.jsx';
import { botChatStarters, latestReport, upcomingDayLabel } from './bots-view.js';
import { RunItem } from './ScheduleParts.jsx';
import { formatTime } from './date-format.js';
import { BRAND } from './brand.js';
import { outcomeTagClass } from './outcome-tags.js';
import { skillsBriefText } from './learning-view.js';

// What ran since the user last left Wingman: each opens that bot's chat or
// that task's run.
function RecentRuns({ runs, now, onOpenRun }) {
  if (!Array.isArray(runs) || !runs.length) return null;
  return <div className="brief-runs" role="group" aria-label="Since you last looked">
    {runs.map(run => <BriefRow key={`${run.jobId}-${run.started}`} icon={run.bot ? 'bot' : 'clock'} title={run.name}
      onClick={() => onOpenRun?.(run)} detail={<><span className={outcomeTagClass(run.outcome)}>{run.outcome}</span> {whenLabel(run.started, now)}</>} />)}
  </div>;
}

function greeting(hour) {
  if (hour < 5) return 'Working late';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

// Count down the last hour. Further out, give the actual time on the
// calendar, including when tomorrow is less than 24 hours away.
function nextRunLabel(iso, now) {
  const time = Date.parse(iso);
  return time - now >= 3_600_000 ? `${upcomingDayLabel(time, now)} at ${formatTime(time)}` : whenLabel(iso, now);
}

// Starters fill the composer; they never send on their own.
const STARTERS = [
  { icon: 'search', label: 'Research', hint: 'Research a question', text: 'Research ' },
  { icon: 'memory', label: 'Remember', hint: 'Remember something', text: 'Remember that ' },
  { icon: 'clock', label: 'Schedule', hint: 'Schedule a daily briefing', text: 'Every weekday at 8:00, ' },
  { icon: 'globe', label: 'Browse', hint: 'Do something on a website', text: 'On the web, ' },
];

function BriefRow({ icon, title, detail, onClick, hint }) {
  return <button type="button" className="brief-row" title={hint} onClick={onClick}>
    <Icon name={icon} size={17} /><strong>{title}</strong><span>{detail}</span><Icon name="chevron" size={15} />
  </button>;
}

// After an update (#736, board M7): { card, onDismiss, onTour, onNotes }
// from App, or null. card: startupNotice's (whats-new-view.js).
export const WhatsNewContext = createContext(null);

// "What's new in Wingman 27.2": a few lines from the release notes the
// update carried, shown on the welcome screen until dismissed (×). It never
// takes the keyboard.
export function WhatsNewCard({ card, onDismiss, onTour, onNotes }) {
  if (!card) return null;
  return <section id="whats-new" className="whats-new" aria-labelledby="whats-new-title">
    <h2 id="whats-new-title">{card.title}</h2>
    {card.lines.length > 0 && <ul>{card.lines.map(line => <li key={line}>{line}</li>)}</ul>}
    <div className="whats-new-foot">
      {card.tour && <button type="button" className="outline-button small-button" onClick={onTour}>Show me</button>}
      <button type="button" className="text-button small-button" onClick={onNotes}>All release notes</button>
    </div>
    <CloseButton className="whats-new-dismiss" label="Dismiss What's new" title="Dismiss" onClick={onDismiss} />
  </section>;
}

// The tour, offered the first time (#755, board M5): it starts only when
// asked. offer: { onShow, onDismiss }.
function TourOffer({ offer }) {
  if (!offer) return null;
  return <section id="tour-offer" className="tour-offer" aria-labelledby="tour-offer-title">
    <h2 id="tour-offer-title">New here? Take the one-minute tour</h2>
    <p>See how to message {BRAND}, follow its work, answer requests and switch bots.</p>
    <div className="tour-offer-actions">
      <button id="tour-offer-show" type="button" className="primary-button small-button" onClick={offer.onShow}>Show me</button>
      <button id="tour-offer-dismiss" type="button" className="text-button small-button" onClick={offer.onDismiss}>Not now</button>
    </div>
    <CloseButton label="Dismiss the tour offer" onClick={offer.onDismiss} />
  </section>;
}

// Keep the same message box mounted between the greeting and shortcuts.
export function Greeting({ bot }) {
  const now = new Date(useMinute());
  return <div className="welcome">
    <BotAvatar id={bot?.id} size={76} state={bot?.lastStatus === 'running' ? 'working' : 'idle'} />
    {!bot && <p className="welcome-date">{now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</p>}
    <h1>{bot?.name ?? greeting(now.getHours())}</h1>
    {bot && <p className="bot-mission">{bot.mission}</p>}
  </div>;
}

export function Welcome({ bot, overview, tourOffer, onStart, onNavigate, onAttach, onOpenRun }) {
  const now = useMinute();
  const { next, memories, personalSkills, newResults } = overview ?? {};
  const whatsNew = useContext(WhatsNewContext);
  const skills = skillsBriefText(personalSkills);
  const starters = bot ? botChatStarters(bot) : STARTERS;
  const last = latestReport(bot);
  return <section id="welcome">
    <div className="starters">
      {starters.map(({ icon, label, hint, text }) => <button key={label} type="button" className="starter" title={hint ?? text} onClick={() => onStart(text)}>
        {icon && <Icon name={icon} size={16} />}{label}</button>)}
      {!bot && <button type="button" className="starter" title="Look at a file" onClick={onAttach}><Icon name="doc" size={16} />File</button>}
    </div>
    {last && <ul className="bot-runs bot-latest"><RunItem run={last} bot={bot} latest onOpenSession={session => onOpenRun({ session })} /></ul>}
    {!bot && <WhatsNewCard {...(whatsNew ?? {})} />}
    {!bot && <TourOffer offer={tourOffer} />}
    {!bot && overview && <div className="brief">
      <BriefRow icon={next?.bot ? 'bot' : 'clock'} title="Upcoming" onClick={() => onNavigate(next ? 'schedule' : 'bots')}
        detail={next ? `${next.name} · ${nextRunLabel(next.at, now)}` : 'Set up a recurring task'} />
      {newResults > 0 && <BriefRow icon="clock" onClick={() => onNavigate('bots')} title="New results"
        detail={`${newResults} scheduled ${newResults === 1 ? 'task' : 'tasks'} · Manage bots`} />}
      <RecentRuns now={now} runs={overview.recentRuns} onOpenRun={onOpenRun} />
      <BriefRow icon="memory" title="Memory" onClick={() => onNavigate('memory')}
        detail={memories ? `Review ${memories} saved ${memories === 1 ? 'memory' : 'memories'}` : `Tell ${BRAND} what to keep`} />
      <BriefRow icon="layers" title="Skills" onClick={() => onNavigate('skills')} detail={skills.title} hint={skills.detail} />
    </div>}
  </section>;
}
