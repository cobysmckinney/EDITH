import React, { createContext, useContext } from 'react';
import { Icon } from './Icons.jsx';
import { whenLabel } from './ui.jsx';
import { BRAND } from './brand.js';
import { outcomeTagClass } from './outcome-tags.js';
import { skillsBriefText } from './learning-view.js';

// What ran since the user last left Wingman: each opens that bot's chat or
// that task's run.
function RecentRuns({ runs, onOpenRun }) {
  if (!Array.isArray(runs) || !runs.length) return null;
  return <div className="brief-runs" aria-label="Since you last looked">
    {runs.map(run => <button key={`${run.jobId}-${run.started}`} type="button" className="brief-row" onClick={() => onOpenRun?.(run)}>
      <Icon name={run.bot ? 'bot' : 'clock'} size={17} />
      <span><strong>{run.name}</strong> <span className={outcomeTagClass(run.outcome)}>{run.outcome}</span></span>
      <span>{whenLabel(run.started)}</span>
    </button>)}
  </div>;
}

function greeting(hour) {
  if (hour < 5) return 'Working late';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

// Starters fill the composer; they never send on their own.
const STARTERS = [
  { label: 'Research a question', text: 'Research ' },
  { label: 'Remember something', text: 'Remember that ' },
  { label: 'Schedule a daily briefing', text: 'Every weekday at 8:00, ' },
  { label: 'Do something on a website', text: 'On the web, ' },
];

function BriefRow({ icon, title, detail, onClick, upcoming }) {
  return <button type="button" className={`brief-row ${upcoming ? 'upcoming' : ''}`} onClick={onClick}>
    <Icon name={icon} size={17} /><span><strong>{title}</strong></span><span>{detail}</span>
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
    <button type="button" className="icon-button whats-new-dismiss" onClick={onDismiss} aria-label="Dismiss What's new" title="Dismiss">×</button>
  </section>;
}

// The empty conversation: today's date, what Wingman has lined up, and a way
// into each capability.
export function Welcome({ overview, onStart, onNavigate, onAttach, onOpenRun }) {
  const now = new Date();
  // Next up: a task or a bot.
  const next = overview?.next;
  const whatsNew = useContext(WhatsNewContext);
  return <section id="welcome" className="welcome">
    <p className="welcome-date">{now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</p>
    <h1>{greeting(now.getHours())}</h1>
    <WhatsNewCard {...(whatsNew ?? {})} />
    <p className="welcome-lead">Ask for research, admin work, or help with websites, files and documents. {BRAND} shows its steps as it works.</p>
    {overview && <div className="brief">
      <BriefRow icon={next?.bot ? 'bot' : 'clock'} upcoming={Boolean(next)} onClick={() => onNavigate(next ? 'schedule' : 'bots')}
        title={next ? next.name : 'Nothing scheduled'} detail={next ? whenLabel(next.at) : 'Set up a recurring task'} />
      {overview.newResults > 0 && <BriefRow icon="clock" onClick={() => onNavigate('bots')}
        title={overview.newResults === 1 ? '1 scheduled task has a new result' : `${overview.newResults} scheduled tasks have new results`} detail="Open Bots" />}
      <RecentRuns runs={overview.recentRuns} onOpenRun={onOpenRun} />
      <BriefRow icon="memory" onClick={() => onNavigate('memory')}
        title={overview.memories ? `Remembers ${overview.memories} ${overview.memories === 1 ? 'thing' : 'things'} about you` : 'Nothing remembered yet'}
        detail={overview.memories ? 'Review memory' : `Tell ${BRAND} what to keep`} />
      <BriefRow icon="layers" onClick={() => onNavigate('skills')}
        title={skillsBriefText(overview.personalSkills).title} detail={skillsBriefText(overview.personalSkills).detail} />
    </div>}
    <div className="starters">
      {STARTERS.map(item => <button key={item.label} type="button" className="starter" onClick={() => onStart(item.text)}>{item.label}</button>)}
      <button type="button" className="starter" onClick={onAttach}>Look at a file</button>
    </div>
  </section>;
}
