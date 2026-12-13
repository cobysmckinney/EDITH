import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BRAND } from './brand.js';
import { Icon } from './Icons.jsx';
import { Author, MessageActions } from './Message.jsx';
import { CopyButton, usePreferences } from './ui.jsx';
import { Markdown } from './Markdown.jsx';
import { replyMarkdown } from './copy-markdown.js';
import { childSteps, formatElapsed, formatStepDuration, replyFlow, splitTurn, thinkingDuration } from './turns.js';
import { ArtifactCard } from './ArtifactPanel.jsx';
import { artifactCards } from './artifact-view.js';
import { foldSummary, liveLabel, outcomeView, outputPreview, stepParts } from './chat-store.js';

// One reply of Wingman. While it runs, a compact work block shows reasoning,
// tool steps and a live status line as they happen, with the answer so far
// below it. Once it finishes, the work folds into one summary line and the
// answer stands on its own.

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

export const Spinner = () => <span className="spinner" aria-hidden="true" />;
const Disclosure = ({ open }) => <span className={`disclosure${open ? ' open' : ''}`} aria-hidden="true"><Icon name="chevron" size={14} /></span>;

const STEP_ICONS = { done: '✓', failed: '✗', stopped: '■' };
const STEP_STATES = { running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

// A step's output, collapsed to its first lines when long.
function StepOutput({ text }) {
  const [all, setAll] = useState(false);
  const preview = outputPreview(text);
  return <div className="step-output">
    <div className="step-output-head">
      <span>Output{preview.truncated ? ` · ${preview.total} lines` : ''}</span>
      <CopyButton text={text} label="Copy output" />
    </div>
    <pre>{all ? text : preview.text}</pre>
    {preview.truncated && <button type="button" className="text-button small-button" onClick={() => setAll(value => !value)}>
      {all ? 'Show less' : `Show all ${preview.total} lines`}
    </button>}
  </div>;
}

const lastLine = (text) => String(text ?? '').split('\n').reverse().find(line => line.trim())?.trim().slice(0, 200) ?? '';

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
    <div className="step-output-head"><span>Live output</span></div>
    {text ? <pre ref={box} onScroll={onScroll} aria-live="off">{text}</pre>
      : <p className="step-live-empty">No output yet.</p>}
  </div>;
}

// nested: a subagent's own steps, listed under its row. They show while it
// works and fold with the row's details once it has finished. A running
// step expands to its live output; once it finishes, the result replaces it.
const StepRow = memo(function StepRow({ entry, nested = [] }) {
  const [open, setOpen] = useState(false);
  const { action, target } = stepParts(entry.label);
  const running = entry.status === 'running';
  const detailId = `${entry.id}-detail`;
  const agent = nested.length > 0 || String(entry.label ?? '').startsWith('Subagent ');
  // A running subagent shows its own steps below instead of output.
  const expandable = !running || !agent;
  const liveLine = running ? lastLine(entry.live) : '';
  return <li className={`step step-${entry.status}${agent ? ' step-agent' : ''}`}>
    <button type="button" className="step-head" aria-expanded={expandable ? open : undefined} aria-controls={expandable ? detailId : undefined}
      disabled={!expandable} onClick={() => setOpen(value => !value)}>
      <span className="step-icon" role="img" aria-label={STEP_STATES[entry.status] ?? entry.status}>
        {running ? <Spinner /> : STEP_ICONS[entry.status] ?? '•'}
      </span>
      <span className="step-action">{action}</span>
      {target && <span className="step-target" title={entry.target || undefined}>{target}</span>}
      {entry.summary && !running && <span className="step-summary">{entry.summary}</span>}
      {liveLine && <span className="step-summary step-live-line">{liveLine}</span>}
      <span className="step-duration">{running ? '' : formatStepDuration(entry.duration_ms)}</span>
    </button>
    {open && running && expandable && <LiveOutput text={entry.live ?? ''} id={detailId} />}
    {open && !running && <div className="step-detail" id={detailId}>
      <dl className="step-facts">
        <dt>Action</dt><dd>{action}</dd>
        {target && <><dt>Target</dt><dd>{entry.target || target}</dd></>}
        <dt>Result</dt><dd>{STEP_STATES[entry.status]}{entry.summary ? ` · ${entry.summary}` : ''}</dd>
      </dl>
      {entry.detail ? <StepOutput text={entry.detail} /> : null}
    </div>}
    {nested.length > 0 && (running || open) && <ol className="step-children" aria-label={`${action} steps`}>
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

function WorkItem({ entries, index, endAt, active, showReasoning, nested }) {
  const entry = entries[index];
  if (entry.role === 'THINKING') {
    return <ThinkingRow entry={entry} duration={thinkingDuration(entries, index, endAt)} active={active && index === entries.length - 1}
      showReasoning={showReasoning} />;
  }
  if (entry.role === 'STEP') return <StepRow entry={entry} nested={nested} />;
  return <li className="work-line interim"><Markdown text={entry.text} /></li>;
}

// A subagent's steps render inside its row, not at the top level.
function WorkList({ entries, count, endAt, active, showReasoning }) {
  const children = childSteps(entries);
  return <ol className="work-list">
    {entries.slice(0, count).map((entry, index) => entry.parent ? null : <WorkItem key={entry.id} entries={entries} index={index} endAt={endAt}
      active={active} showReasoning={showReasoning} nested={children.get(entry.id)} />)}
  </ol>;
}

function LiveStatus({ label, since, now }) {
  return <div className="live-status"><Spinner /><span>{label}</span><span className="live-time">{formatElapsed(now - since)}</span></div>;
}

function Answer({ entries }) {
  if (!entries.length) return null;
  return <div className="answer">{entries.map(entry => <Markdown key={entry.id} text={entry.text} />)}</div>;
}

// The documents this reply created: one card each, opening it in the panel.
function Artifacts({ entries, onOpen }) {
  const cards = artifactCards(entries);
  if (!cards.length) return null;
  return <div className="artifact-cards" aria-label="Files">
    {cards.map(artifact => <ArtifactCard key={artifact.id} artifact={artifact} onOpen={onOpen} />)}
  </div>;
}

const FILE_KINDS = { created: 'Created', changed: 'Changed', moved: 'Moved here', copied: 'Copied here', saved: 'Downloaded' };

// The files a finished reply wrote, each with "Show in folder" (which only
// selects it in the file manager; nothing is opened).
function ReplyFiles({ files, onReveal }) {
  if (!files?.files?.length) return null;
  return <section className="reply-files" aria-label="Files from this reply">
    <h3 className="reply-files-head"><Icon name="folder" size={14} /> Files</h3>
    <ul>
      {files.files.map(file => <li key={file.id} className="reply-file">
        <span className="reply-file-name" title={file.folder ? `${file.name} in ${file.folder}` : file.name}>{file.name}</span>
        <span className="reply-file-kind">{FILE_KINDS[file.kind] ?? ''}</span>
        {file.folder && <span className="reply-file-folder">{file.folder}</span>}
        {onReveal && <button type="button" className="text-button small-button" onClick={() => onReveal(file.id)} aria-label={`Show ${file.name} in its folder`}>Show in folder</button>}
      </li>)}
    </ul>
    {files.more > 0 && <p className="reply-files-more">and {files.more} more</p>}
  </section>;
}

function OutcomeBadge({ outcome }) {
  const view = outcomeView(outcome);
  return view ? <span className={`outcome outcome-${view.tone}`}>{view.label}</span> : null;
}

// Memoized: only the active turn receives the changing phase, so a finished
// turn re-renders only when its own entries or details change.
// author: who replies (a bot's name in the chat with that bot).
// onRevealFile(id): "Show in folder" for a file the reply wrote.
// onOpenArtifact(id): show one of the reply's documents in the Files panel.
export const Turn = memo(function Turn({ entries: all, turn, phase, phaseSince, showReasoning, author = BRAND, onRevealFile, onOpenArtifact }) {
  const active = !turn.finishedAt;
  const now = useNow(active);
  const [open, setOpen] = useState(false);
  // Tokens and cost on the fold line only when the user wants them.
  const { showUsage } = usePreferences();
  const endAt = turn.finishedAt ?? now;
  // Artifact cards are shown under the answer, not in the flow of the work.
  const entries = replyFlow(all);
  const { work, answer } = splitTurn(entries);
  // Reasoning alone has nothing to list unless it is shown.
  const listed = work.some(entry => entry.role !== 'THINKING' || (showReasoning && entry.text.trim()));

  if (active) {
    const status = liveLabel(entries, phase);
    return <article className="turn turn-active" aria-label={`${author} reply, in progress`} aria-busy="true">
      <Author label={author} />
      <div className="work work-live">
        {listed && <WorkList entries={entries} count={work.length} endAt={endAt} active showReasoning={showReasoning} />}
        {status && status !== 'Ready' && <LiveStatus label={status} since={Math.max(phaseSince, turn.startedAt)} now={now} />}
      </div>
      <Answer entries={answer} />
      <Artifacts entries={all} onOpen={onOpenArtifact} />
    </article>;
  }

  if (!all.length) {
    if (!outcomeView(turn.outcome)) return null;
    return <article className="turn"><Author label={author}><OutcomeBadge outcome={turn.outcome} /></Author></article>;
  }
  const summary = foldSummary(entries, turn, { showUsage });
  return <article className={`turn turn-${outcomeView(turn.outcome)?.tone ?? 'done'}`} aria-label={`${author} reply`}>
    <Author label={author}><OutcomeBadge outcome={turn.outcome} /></Author>
    {work.length > 0 && <div className={`work work-folded${summary.attention ? ' work-attention' : ''}`}>
      {listed ? <button type="button" className="work-summary" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <Disclosure open={open} /><span>{summary.text}</span>
      </button> : <p className="work-summary">{summary.text}</p>}
      {open && listed && <WorkList entries={entries} count={work.length} endAt={endAt} active={false} showReasoning={showReasoning} />}
    </div>}
    <Answer entries={answer} />
    <Artifacts entries={all} onOpen={onOpenArtifact} />
    <ReplyFiles files={turn.files} onReveal={onRevealFile} />
    <MessageActions text={replyMarkdown(entries)} />
  </article>;
});
