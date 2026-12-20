import React, { useState } from 'react';
import { Button, Empty, useLoader, useMinute, useOfferedFilter } from './ui.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { Markdown } from './Markdown.jsx';
import { Confirmation } from './Dialogs.jsx';
import { LoadError } from './LoadError.jsx';
import { useSubmission } from './EditorForm.jsx';
import { formatDate } from './date-format.js';
import { MAIN_BOT } from './bot-appearance.js';

const api = window.orion;
const states = {
  verified: 'Verified', submitted: 'Submitted', outcome_unknown: 'Check result',
  failed: 'Failed', not_executed: 'Did not run', unchanged: 'Unchanged',
};

function when(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? formatDate(date, { dateStyle: 'medium', timeStyle: 'short' }) : 'Time unavailable';
}

const actionLabels = new Map([
  ['browser', 'Browser action'], ['graph_request', 'Microsoft 365 request'], ['a shell command', 'Shell command'],
  ['memory_save', 'Save memory'], ['schedule_task', 'Schedule task'], ['notify', 'Notification'],
]);

function actionLabel(label) {
  return actionLabels.get(label) ?? label.replace(/^edit_file on /, 'Edit ').replace(/^move_path on /, 'Move ');
}

function Receipts({ actions }) {
  if (!actions.length) return null;
  return <><ul className="receipt-list">{actions.map(action => <li key={action.id}>
    <span className="receipt-state" data-state={action.state}>{states[action.state] ?? 'Check result'}</span>
    <span>{actionLabel(action.label)}
      {action.fileChecked && <span className="caption"> · File contents matched</span>}
      {action.inspectedAt && <span className="caption"> · Checked {when(action.inspectedAt)}, still uncertain</span>}
    </span>
    <span className="caption">{when(action.at)}</span>
  </li>)}</ul>
    {actions.some(action => action.state === 'submitted') && <p className="subtext">Submitted actions have no independent confirmation yet.</p>}
    {actions.some(action => action.state === 'outcome_unknown') && <p className="subtext">Check the destination before retrying. The change may already have happened.</p>}
  </>;
}

function RunDetail({ id, onOpenSession }) {
  const detail = useLoader(() => api.review.detail(id), null, id);
  const run = detail.data;
  return <div className="review-details">
    <LoadError request={detail} label="report" loading />
    {run && <>
      <Receipts actions={run.actions} />
      {run.errors.length > 0 && <p>{run.errors.join('\n')}</p>}
      <Markdown text={(run.report || 'No written report.') + (run.truncated ? '…' : '')} />
      {run.sessionId && onOpenSession && <Button small onClick={() => onOpenSession(run.sessionId)}>Open saved run</Button>}
    </>}
  </div>;
}

function ReviewRow({ item, handlers, onMark, saving }) {
  const [open, setOpen] = useState(false);
  const followUp = useSubmission(() => handlers.reviewRun(item, when(item.started)));
  const issues = [item.refused > 0 && `${item.refused} skipped for approval`,
    item.gaps > 0 && `${item.gaps} ${item.gaps === 1 ? 'gap' : 'gaps'}`].filter(Boolean);
  return <li className="review-row">
    <div className="review-meta">
      {item.bot !== item.task && <strong>{item.bot}</strong>}<span className="caption">{when(item.started)}</span>
      <span className="review-status">{issues.join(' · ') || item.outcome}</span>
    </div>
    <h2>{item.task}{item.watch?.subject && ` · ${item.watch.subject}`}</h2>
    {open ? <RunDetail id={item.id} onOpenSession={item.owner === MAIN_BOT ? handlers.openSession : null} /> : <p className="subtext">{item.summary || 'No written report.'}</p>}
    {followUp.error && <p role="alert">{followUp.error}</p>}
    <div className="page-actions">
      {item.watch && <Button small variant="primary" icon="clock" onClick={() => handlers.openRun({ jobId: item.watch.id })}>Open watch</Button>}
      <Button small variant={item.watch ? 'outline' : 'primary'} icon="chat" disabled={saving || followUp.saving} onClick={() => followUp.run()}>Review in chat</Button>
      <Button small aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide report' : 'View report'}</Button>
      <Button small icon="check" disabled={saving || followUp.saving} onClick={() => onMark(item, true)}>Mark reviewed</Button>
    </div>
  </li>;
}

export function ReviewPage({ review, handlers }) {
  const now = useMinute();
  const waiting = review.waiting ?? [];
  const [last, setLast] = useState(null);
  const [limit, setLimit] = useState(25);
  const items = review.data?.items ?? [];
  const owners = new Map(items.map(item => [item.owner, item.bot]));
  const [owner, setOwner] = useOfferedFilter([...owners.keys()]);
  const filtered = owner ? items.filter(item => item.owner === owner) : items;
  const { run, saving, error } = useSubmission(async (item, done) => {
    await api.review.mark(item.id, done);
    setLast(done ? item : null);
    await review.reload();
  });
  return <main className="page review-page" aria-label="Needs review">
    {waiting.length > 0 && <section aria-label="Waiting now">
      <h2>Waiting now</h2>
      <ul className="review-list">{waiting.map(row => {
        const minutes = Math.max(0, Math.floor((now - row.since) / 60000));
        return <li className="review-row review-wait" key={row.key}>
          <BotAvatar id={row.owner} state="waiting" size={36} />
          <div><strong>{row.bot}</strong> <span className="caption">{minutes ? `${minutes} min` : 'Just now'}</span>
            <div className="subtext">{row.reason}{row.title && row.title !== row.bot && ` · ${row.title}`}</div></div>
          <Button small onClick={() => review.openWaiting(row)}>{row.browser ? 'Open browser' : 'Open chat'}</Button>
        </li>;
      })}</ul>
    </section>}
    <div className="page-toolbar">
      <h2>{waiting.length ? 'Scheduled issues' : review.data ? `${filtered.length} ${filtered.length === 1 ? 'run' : 'runs'}` : 'Scheduled runs'}</h2>
      {owners.size > 1 && <select aria-label="Filter by bot" value={owner} onChange={event => setOwner(event.target.value)}>
        <option value="">All bots</option>
        {[...owners].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>}
      <Button small icon="reload" onClick={review.reload}>Refresh</Button>
    </div>
    <p className="subtext">Review in chat drafts a follow-up for you. Mark reviewed removes the run from this list.</p>
    <LoadError request={review} label="scheduled runs" loading />
    {error && <p role="alert">{error}</p>}
    {last && <div className="review-notice" role="status">Reviewed {last.task}
      <Button small icon="undo" disabled={saving} onClick={() => run(last, false)}>Undo</Button></div>}
    {review.data?.unreadable > 0 && <p role="alert">{review.data.unreadable} run records could not be read.</p>}
    {review.data && !items.length && !review.error && !review.data.unreadable &&
      <Empty title={waiting.length ? 'No scheduled issues.' : 'You’re caught up.'}>Scheduled runs that fail, skip steps or need a check will appear here.</Empty>}
    <ul className="review-list">{filtered.slice(0, limit).map(item =>
      <ReviewRow key={item.id} item={item} handlers={handlers} saving={saving} onMark={run} />)}</ul>
    {filtered.length > limit && <Button small onClick={() => setLimit(limit + 25)}>Show more runs</Button>}
    <p className="page-note">Includes the latest 50 saved runs per task.</p>
  </main>;
}

export function ChangesPage({ chatId, refresh }) {
  const changes = useLoader(() => api.chats.changes(chatId), refresh, chatId);
  const [confirm, setConfirm] = useState(null);
  const [notice, setNotice] = useState('');
  const { run, saving, error } = useSubmission(async () => {
    const { file, scope } = confirm;
    setConfirm(null);
    setNotice('');
    if (file) await api.chats.undoChange(chatId, scope, file.id);
    else await api.chats.clearChanges(chatId, scope);
    setNotice(file ? 'File change undone.' : 'File history cleared.');
    await changes.reload();
  });
  const { actions = [], files = [], scope } = changes.data ?? {};
  return <main className="page review-page" aria-label="Action history" aria-busy={saving}>
    <LoadError request={changes} label="action history" loading />
    {error && <p role="alert">{error}</p>}
    {notice && <p className="review-notice" role="status">{notice}</p>}
    {changes.data && <>
      <h2>Latest task</h2>
      {actions.length ? <Receipts actions={actions} /> : <p className="subtext">No recorded actions for this task.</p>}
      <div className="page-toolbar">
        <h2>File changes in this chat</h2>
        {files.length > 0 && <Button small disabled={saving} onClick={() => setConfirm({ scope })}>Clear file history</Button>}
      </div>
      <p className="subtext">Orion keeps plain local restore copies for eligible edits and records moves for up to seven days. These stay separate from chat saves and exports. Undo checks that the file is unchanged.</p>
      {!files.length && <Empty title="No restorable changes">New files, folders and files larger than 4 MiB are excluded.</Empty>}
      <ul className="review-list">{files.map(file => <li className="review-row" key={file.id}>
        <div className="review-meta"><strong>{file.kind === 'edit' ? 'Edited' : 'Moved'}</strong><span className="caption">{when(file.savedAt)}</span>
          {file.undoneAt ? <span>Undone</span> : <Button small disabled={saving} icon="undo" onClick={() => setConfirm({ file, scope })}>Undo {file.kind}</Button>}</div>
        <p>{file.path}</p>
        {file.originalPath && <p className="subtext">From {file.originalPath}</p>}
        {!file.undoneAt && <p className="caption">Available until {when(file.expiresAt)}</p>}
      </li>)}</ul>
    </>}
    {confirm && <Confirmation id="confirm-file-change" title={confirm.file ? 'Undo this file change?' : 'Clear file history?'}
      onCancel={() => setConfirm(null)} action={<Button variant="primary" onClick={() => run()}>{confirm.file ? 'Undo change' : 'Clear history'}</Button>}>
      {confirm.file ? confirm.file.kind === 'edit' ? `Restore the previous contents of ${confirm.file.path}?` :
        `Move ${confirm.file.path} back to ${confirm.file.originalPath}?` :
        'This permanently removes the restore copies and move history for this conversation. Your current files will stay in place.'}
    </Confirmation>}
  </main>;
}
