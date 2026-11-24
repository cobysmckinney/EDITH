import React, { memo, useEffect, useState } from 'react';
import { BRAND } from './brand.js';
import { Icon } from './Icons.jsx';
import { Author, Markdown } from './Message.jsx';
import { formatElapsed, formatStepDuration, liveStatus, splitTurn, thinkingDuration, workSummary } from './turns.js';

// One run of EDITH's work. While it runs, reasoning, tool steps and text show
// in order as they happen. Once it finishes, everything before the answer
// folds into a single summary line that can be expanded again.

// Re-renders every second while `active`, for elapsed-time labels.
function useNow(active) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const Spinner = () => <span className="spinner" aria-hidden="true" />;
const Disclosure = ({ open }) => <span className={`work-icon disclosure${open ? ' open' : ''}`} aria-hidden="true"><Icon name="chevron" size={14} /></span>;

// Reasoning is an indicator by default; its text shows when opened (or when
// "Show reasoning" / /thinking is on).
function ThinkingRow({ entry, duration, active, showReasoning }) {
  const [open, setOpen] = useState(showReasoning);
  useEffect(() => { setOpen(showReasoning); }, [showReasoning]);
  const label = active ? `Thinking · ${formatElapsed(duration)}` : `Thought for ${formatElapsed(duration)}`;
  return <div className="work-row thinking-row">
    <button type="button" className="work-row-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      {active ? <Spinner /> : <Disclosure open={open} />}
      <span>{label}</span>
    </button>
    {open && entry.text && <div className="work-detail reasoning-text">{entry.text}</div>}
  </div>;
}

function StepRow({ entry }) {
  const [open, setOpen] = useState(false);
  const running = entry.status === 'running';
  const failed = entry.status === 'failed';
  const stopped = entry.status === 'stopped';
  const expandable = !running && Boolean(entry.detail);
  return <div className={`work-row step-row${failed ? ' step-failed' : ''}${stopped ? ' step-stopped' : ''}`}>
    <button type="button" className="work-row-head" aria-expanded={expandable ? open : undefined}
      disabled={!expandable} onClick={() => setOpen((value) => !value)}>
      {running ? <Spinner /> : <span className="work-icon step-status" aria-label={failed ? 'Failed' : stopped ? 'Stopped' : 'Done'}>{failed ? '✗' : stopped ? '■' : '✓'}</span>}
      <span className="step-label">{entry.label}</span>
      {entry.summary && <span className="step-summary">{entry.summary}</span>}
      {!running && Number.isFinite(entry.duration_ms) && <span className="step-duration">{formatStepDuration(entry.duration_ms)}</span>}
    </button>
    {open && expandable && <pre className="work-detail">{entry.detail}</pre>}
  </div>;
}

function LiveRow({ label, since, now }) {
  return <div className="work-row live-row" role="status">
    <Spinner />
    <span>{label} · {formatElapsed(now - since)}</span>
  </div>;
}

function TurnItem({ entries, index, endAt, active, showReasoning }) {
  const entry = entries[index];
  if (entry.role === 'THINKING') {
    return <ThinkingRow entry={entry} duration={thinkingDuration(entries, index, endAt)}
      active={active && index === entries.length - 1} showReasoning={showReasoning} />;
  }
  if (entry.role === 'STEP') return <StepRow entry={entry} />;
  return <Markdown text={entry.text} />;
}

// Memoized: only the active turn receives the changing phase, so a finished
// turn re-renders only when its own entries or details change.
export const Turn = memo(function Turn({ entries, turn, phase, phaseSince, showReasoning }) {
  const active = !turn.finishedAt;
  const now = useNow(active);
  const [open, setOpen] = useState(false);
  const endAt = turn.finishedAt ?? now;
  const item = (offset) => (entry, index) => <TurnItem key={entry.id} entries={entries} index={offset + index}
    endAt={endAt} active={active} showReasoning={showReasoning} />;

  if (active) {
    const status = liveStatus(entries, phase);
    return <article className="message turn">
      <Author label={BRAND} />
      <div className="turn-body">
        {entries.map(item(0))}
        {status && <LiveRow label={status} since={Math.max(phaseSince, turn.startedAt)} now={now} />}
      </div>
    </article>;
  }

  if (!entries.length) return null;
  const { work, answer } = splitTurn(entries);
  return <article className="message turn">
    <Author label={BRAND} />
    <div className="turn-body">
      {work.length > 0 && <div className="work">
        <button type="button" className="work-row-head work-summary" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <Disclosure open={open} />
          <span>{workSummary(entries, turn, now)}</span>
        </button>
        {open && <div className="work-items">{work.map(item(0))}</div>}
      </div>}
      {answer.map(item(work.length))}
    </div>
  </article>;
});
