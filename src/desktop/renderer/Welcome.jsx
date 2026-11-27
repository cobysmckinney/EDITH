import React from 'react';
import { Icon } from './Icons.jsx';
import { whenLabel } from './ui.jsx';
import { BRAND } from './brand.js';
import { runTone } from './bots-view.js';

const RUN_TAG = { good: 'tag tag-sage', warn: 'tag tag-brass', bad: 'tag tag-rose' };

// What ran since the user last left EDITH: each opens that bot's chat or
// that task's run.
function RecentRuns({ runs, onOpenRun }) {
  if (!Array.isArray(runs) || !runs.length) return null;
  return <div className="brief-runs" aria-label="Since you last looked">
    {runs.map(run => <button key={`${run.jobId}-${run.started}`} type="button" className="brief-row" onClick={() => onOpenRun?.(run)}>
      <Icon name={run.bot ? 'bot' : 'clock'} size={17} />
      <span><strong>{run.name}</strong> <span className={RUN_TAG[runTone(run.outcome)] ?? 'tag'}>{run.outcome}</span></span>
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
  { label: 'Work in an app on screen', text: 'On my screen, ' },
];

// A running Greek key, drawn once under the greeting like the band on a
// stele. Each 20-unit tile is a squared spiral joined along the baseline.
export function Meander({ id = 'meander-key' }) {
  return <svg className="meander" height="16" aria-hidden="true" focusable="false">
    <defs>
      <pattern id={id} width="20" height="20" patternUnits="userSpaceOnUse" patternTransform="scale(.8)">
        <path d="M0 19H20M19 19V1H3v14h12V5H7v6h4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" />
      </pattern>
    </defs>
    <rect width="100%" height="16" fill={`url(#${id})`} />
  </svg>;
}

function BriefRow({ icon, title, detail, onClick, upcoming }) {
  return <button type="button" className={`brief-row ${upcoming ? 'upcoming' : ''}`} onClick={onClick}>
    <Icon name={icon} size={17} /><span><strong>{title}</strong></span><span>{detail}</span>
  </button>;
}

// The empty conversation: today's date, what EDITH has lined up, and a way
// into each capability.
export function Welcome({ overview, onStart, onNavigate, onAttach, onOpenRun }) {
  const now = new Date();
  // Next up: a task or a bot (older main processes only send nextJob).
  const next = overview?.next ?? overview?.nextJob;
  return <section id="welcome" className="welcome">
    <p className="welcome-date">{now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</p>
    <h1>{greeting(now.getHours())}</h1>
    <Meander />
    <p className="welcome-lead">Ask for research, admin work or something on your screen. {BRAND} shows its steps as it works.</p>
    {overview && <div className="brief">
      <BriefRow icon={next?.bot ? 'bot' : 'clock'} upcoming={Boolean(next)} onClick={() => onNavigate(next?.bot ? 'bots' : 'schedule')}
        title={next ? next.name : 'Nothing scheduled'} detail={next ? whenLabel(next.at) : 'Set up a recurring task'} />
      {overview.newResults > 0 && <BriefRow icon="clock" onClick={() => onNavigate('schedule')}
        title={overview.newResults === 1 ? '1 scheduled task has a new result' : `${overview.newResults} scheduled tasks have new results`} detail="Open Schedule" />}
      <RecentRuns runs={overview.recentRuns} onOpenRun={onOpenRun} />
      <BriefRow icon="memory" onClick={() => onNavigate('memory')}
        title={overview.memories ? `Remembers ${overview.memories} ${overview.memories === 1 ? 'thing' : 'things'} about you` : 'Nothing remembered yet'}
        detail={overview.memories ? 'Review memory' : `Tell ${BRAND} what to keep`} />
      <BriefRow icon="layers" onClick={() => onNavigate('skills')}
        title={`${overview.skills} ${overview.skills === 1 ? 'workflow' : 'workflows'} ready`} detail="Browse skills" />
    </div>}
    <div className="starters">
      {STARTERS.map(item => <button key={item.label} type="button" className="starter" onClick={() => onStart(item.text)}>{item.label}</button>)}
      <button type="button" className="starter" onClick={onAttach}>Look at a file</button>
    </div>
  </section>;
}
