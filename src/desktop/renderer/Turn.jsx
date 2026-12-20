import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { botExpression } from './bot-appearance.js';
import { BRAND } from './brand.js';
import { BotAvatar } from './BotAvatar.jsx';
import { Icon } from './Icons.jsx';
import { Author, MessageActions } from './Message.jsx';
import { Button, CopyButton, useClock, usePreferences } from './ui.jsx';
import { Markdown } from './Markdown.jsx';
import { Briefing } from './Briefing.jsx';
import { replyMarkdown } from './copy-markdown.js';
import { childSteps, formatElapsed, formatStepDuration, replyFlow, splitTurn, thinkingDuration } from './turns.js';
import { ArtifactCard } from './ArtifactPanel.jsx';
import { artifactCards } from './artifact-view.js';
import { foldSummary, liveLabel, outcomeView, outputPreview, stepParts } from './chat-store.js';

// One reply of Orion. While it runs, a compact work block shows reasoning,
// tool steps and a live status line as they happen, with the answer so far
// below it. Once it finishes, the work folds into one summary line and the
// answer stands on its own.

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
const Disclosure = ({ open }) => <span className={`disclosure${open ? ' open' : ''}`} aria-hidden="true"><Icon name="chevron" size={14} /></span>;

const STEP_ICONS = { done: '✓', failed: '✗', stopped: '■' };
const STEP_STATES = { running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

// A step's output, collapsed to its first lines when long.
function StepOutput({ text }) {
  const [all, setAll] = useState(false);
  const preview = outputPreview(text);
  return <div className="step-output">
    <div className="step-output-head spread caption">
      <span>Output{preview.truncated ? ` · ${preview.total} lines` : ''}</span>
      <CopyButton text={text} label="Copy output" />
    </div>
    <pre>{all ? text : preview.text}</pre>
    {preview.truncated && <Button variant="text" small onClick={() => setAll(value => !value)}>
      {all ? 'Show less' : `Show all ${preview.total} lines`}
    </Button>}
  </div>;
}

const lastLine = (text) => String(text ?? '').split('\n').findLast(line => line.trim())?.trim().slice(0, 200) ?? '';

// A running step's output so far (plain text, already bounded by the store),
// kept scrolled to the newest line unless the user scrolled up to read.
function LiveOutput({ text, id }) {
  const box = useRef(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const node = box.current;
    if (node && pinned.current) node.scrollTop = node.scrollHeight;
  }, [text]);
  const onScroll = () => {
    const node = box.current;
    if (node) pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
  };
  return <div className="step-detail step-live" id={id}>
    <div className="step-output-head spread caption"><span>Live output</span></div>
    {text ? <pre ref={box} onScroll={onScroll} aria-live="off">{text}</pre>
      : <p className="step-live-empty caption">No output yet.</p>}
  </div>;
}

// nested: a subagent's own steps, listed under its row. They show while it
// works and fold with the row's details once it has finished. A running
// step expands to its live output; once it finishes, the result replaces it.
const StepRow = memo(function StepRow({ entry, nested = [], elapsed, revealBoard = false }) {
  // While work streams the board stays quiet. Expanding a finished
  // reply shows the whole exchange in one click.
  const [open, setOpen] = useState(Boolean(revealBoard && entry.speaker));
  const { action, target } = stepParts(entry.label);
  const suffix = entry.speaker && target.endsWith('~' + entry.speaker) ? '~' + entry.speaker : '';
  const running = entry.status === 'running';
  const detailId = `${entry.id}-detail`;
  const agent = Boolean(entry.speaker) || nested.length > 0 || String(entry.label ?? '').startsWith('Subagent ');
  // A running subagent shows its own steps below instead of output.
  const expandable = !running || !agent;
  const liveLine = running ? lastLine(entry.live) : '';
  return <li className={`step step-${entry.status}${agent ? ' step-agent' : ''}`}>
    <button type="button" className="step-head" aria-expanded={expandable ? open : undefined} aria-controls={expandable ? detailId : undefined}
      disabled={!expandable} onClick={() => setOpen(value => !value)}>
      <span className="step-icon" role="img" aria-label={STEP_STATES[entry.status] ?? entry.status}>
        {entry.speaker ? <BotAvatar id={entry.speaker} size={20} state={running ? 'working' : 'still'} />
          : running ? <Spinner /> : STEP_ICONS[entry.status] ?? '•'}
      </span>
      {entry.speaker ? <>
        <span className="step-speaker truncate" title={target}>{suffix ? target.slice(0, -suffix.length) : target}</span>
        {suffix && <span className="main-label">{suffix}</span>}
      </> : <span className="step-action">{action}</span>}
      {!entry.speaker && target && <span className="step-target" title={entry.target || undefined}>{target}</span>}
      {entry.summary && !running && !(entry.speaker && open && entry.summary === 'Posted') && <span className="step-summary truncate">{entry.summary}</span>}
      {liveLine && <span className="step-summary truncate step-live-line">{liveLine}</span>}
      <span className={elapsed ? 'step-duration live-time' : 'step-duration'}>{running ? elapsed : formatStepDuration(entry.duration_ms)}</span>
    </button>
    {open && running && expandable && <LiveOutput text={entry.live ?? ''} id={detailId} />}
    {open && !running && entry.speaker && <div className="board-post" id={detailId}>{entry.detail || entry.summary}</div>}
    {open && !running && !entry.speaker && <div className="step-detail" id={detailId}>
      <dl className="step-facts">
        <dt>Action</dt><dd>{action}</dd>
        {target && <><dt>Target</dt><dd>{entry.target || target}</dd></>}
        <dt>Result</dt><dd>{STEP_STATES[entry.status]}{entry.summary ? ` · ${entry.summary}` : ''}</dd>
      </dl>
      {entry.detail ? <StepOutput text={entry.detail} /> : null}
    </div>}
    {nested.length > 0 && (running || open) && <ol className="step-children vstack" aria-label={`${action} steps`}>
      {nested.map(child => <StepRow key={child.id} entry={child} />)}
    </ol>}
  </li>;
});

// Reasoning gets a row only with "Show reasoning" on (#742); otherwise the
// one thinking indicator is the live status line ("Thinking").
function ThinkingRow({ entry, duration, active, showReasoning }) {
  const [open, setOpen] = useState(false);
  if (!showReasoning || !entry.text.trim()) return null;
  const label = active ? `Thinking · ${formatElapsed(duration)}` : `Thought for ${formatElapsed(duration)}`;
  return <li className="work-line thinking">
    <button type="button" className="step-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {active ? <Spinner /> : <Disclosure open={open} />}<span>{label}</span>
    </button>
    {(open || active) && <div className="reasoning-text">{entry.text}</div>}
  </li>;
}

// The running step is the live status line when it already says exactly
// what the bot is doing. Parallel work and browser handoffs keep their own
// status. Nested steps stay with their parent.
function WorkList({ work, entries, endAt, active, showReasoning, status, since }) {
  const children = childSteps(entries);
  const current = status && work.find(entry => entry.role === 'STEP' && !entry.parent && entry.status === 'running' && entry.label === status);
  const elapsed = status && formatElapsed(endAt - since);
  return <div className={active ? 'work work-live' : 'work'}>
    {work.length > 0 && <ol className="work-list vstack">
      {work.map((entry, index) => {
        if (entry.parent) return null;
        if (entry.role === 'THINKING') return <ThinkingRow key={entry.id} entry={entry} duration={thinkingDuration(entries, index, endAt)}
          active={active && index === entries.length - 1} showReasoning={showReasoning} />;
        if (entry.role === 'STEP') return <StepRow key={entry.id} entry={entry} nested={children.get(entry.id)} revealBoard={!active} elapsed={entry === current ? elapsed : ''} />;
        return <li key={entry.id} className="work-line interim"><Markdown text={entry.text} /></li>;
      })}
    </ol>}
    {status && !current && <div className="live-status"><Spinner /><span>{status}</span><span className="live-time">{elapsed}</span></div>}
  </div>;
}

function Answer({ entries, active }) {
  if (!entries.length) return null;
  return <div className="answer">{entries.map(entry => <Briefing key={entry.id} entry={entry} text={entry.text} active={active} />)}</div>;
}

// The documents this reply created: one card each, opening it in the panel.
function Artifacts({ entries, onOpen }) {
  const cards = artifactCards(entries);
  if (!cards.length) return null;
  return <div className="artifact-cards vstack" aria-label="Files">
    {cards.map(artifact => <ArtifactCard key={artifact.id} artifact={artifact} onOpen={onOpen} />)}
  </div>;
}

const FILE_KINDS = { created: 'Created', changed: 'Changed', moved: 'Moved here', copied: 'Copied here', saved: 'Downloaded' };

// The files a finished reply wrote, each with "Show in folder" (which only
// selects it in the file manager; nothing is opened).
function ReplyFiles({ files, onReveal }) {
  if (!files?.files?.length) return null;
  return <section className="reply-files" aria-label="Files from this reply">
    <h3 className="reply-files-head hstack"><Icon name="folder" size={14} /> Files</h3>
    <ul>
      {files.files.map(file => <li key={file.id} className="reply-file hstack">
        <span className="reply-file-name truncate" title={file.folder ? `${file.name} in ${file.folder}` : file.name}>{file.name}</span>
        <span className="reply-file-kind caption">{FILE_KINDS[file.kind] ?? ''}</span>
        {file.folder && <span className="reply-file-folder truncate caption">{file.folder}</span>}
        {onReveal && <Button variant="text" small onClick={() => onReveal(file.id)} aria-label={`Show ${file.name} in its folder`}>Show in folder</Button>}
      </li>)}
    </ul>
    {files.more > 0 && <p className="reply-files-more caption">and {files.more} more</p>}
  </section>;
}

// Memoized: only the active turn receives the changing phase, so a finished
// turn re-renders only when its own entries or details change.
// author: who replies (a bot's name in the chat with that bot).
// onRevealFile(id): "Show in folder" for a file the reply wrote.
// onOpenArtifact(id): show one of the reply's documents in the Files panel.
export const Turn = memo(function Turn({ entries: all, turn, phase, phaseSince, needsUser, showReasoning, author = BRAND, onRevealFile, onOpenArtifact, onHistory }) {
  const active = !turn.finishedAt;
  const now = useClock(active ? 1000 : 0);
  // A live reply gives one finishing nod. Reopening history never replays it.
  const [live, setLive] = useState(active);
  useEffect(() => {
    if (active || !live) return;
    const timer = setTimeout(() => setLive(false), 1800);
    return () => clearTimeout(timer);
  }, [active, live]);
  const [open, setOpen] = useState(false);
  // Tokens and cost on the fold line only when the user wants them.
  const { showUsage } = usePreferences();
  const endAt = turn.finishedAt ?? now;
  // Artifact cards are shown under the answer, not in the flow of the work.
  const entries = replyFlow(all);
  const { work, answer } = splitTurn(entries);
  // Reasoning alone has nothing to list unless it is shown.
  const listed = work.some(entry => entry.role !== 'THINKING' || (showReasoning && entry.text.trim()));

  const outcome = !active && outcomeView(turn.outcome);
  if (!active && !all.length && !outcome) return null;
  const status = active && liveLabel(entries, phase);
  const summary = !active && work.length > 0 && foldSummary(entries, turn, { showUsage });
  const speakers = summary && [...new Set(work.map(step => step.speaker).filter(Boolean))];
  const summaryClass = summary?.attention ? 'work-summary work-attention' : 'work-summary';
  const tone = active ? 'active' : outcome?.tone ?? 'done';
  const face = active ? botExpression(needsUser ? 'attention' : 'working', status)
    : live && turn.outcome === 'Finished' ? 'done' : 'still';
  return <article className={`turn turn-${tone}`} aria-label={`${author} reply${active ? ', in progress' : ''}`} aria-busy={active || undefined}>
    <Author label={author} state={face}>
      {outcome && <span className={`outcome outcome-${tone}`}>{outcome.label}</span>}
      {summary && (listed ? <button type="button" className={summaryClass} aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <Disclosure open={open} />
        {speakers.length > 0 && <span className="board-team"><span className="sr-only">Bot board</span>
          {speakers.map(id => <BotAvatar key={id} id={id} size={17} />)}</span>}
        <span>{summary.text}</span>
      </button> : <p className={summaryClass}>{summary.text}</p>)}
    </Author>
    {(active || (open && listed)) && <WorkList work={listed ? work : []} entries={entries} endAt={endAt} active={active}
      showReasoning={showReasoning} status={status} since={Math.max(phaseSince ?? 0, turn.startedAt)} />}
    <Answer entries={answer} active={active} />
    <Artifacts entries={all} onOpen={onOpenArtifact} />
    {!active && all.length > 0 && <>
      <ReplyFiles files={turn.files} onReveal={onRevealFile} />
      {onHistory && <Button small variant="text" className="turn-history" icon="undo" onClick={onHistory}>Action history</Button>}
      <MessageActions text={replyMarkdown(entries)} request={['Finished', 'Verified'].includes(turn.outcome) && turn.request} />
    </>}
  </article>;
});
