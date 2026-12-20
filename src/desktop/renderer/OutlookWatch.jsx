import React, { useState } from 'react';
import { WATCH_MINUTES, watchTiming } from '../../outlook-watch.js';
import { MAIN_BOT } from './bot-appearance.js';
import { EditorDialog, EditorForm } from './EditorForm.jsx';
import { Field, Button, SearchField, SettingsLink, useLoader, useMinute } from './ui.jsx';
import { Markdown } from './Markdown.jsx';
import { formatDate } from './date-format.js';

const when = ms => formatDate(ms, { dateStyle: 'medium', timeStyle: 'short' });
const intervalName = minutes => minutes < 60 ? minutes + ' minutes' : minutes === 60 ? '1 hour' : minutes / 60 + ' hours';

function tomorrow() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function OutlookWatch({ owner, onSave, onCancel, context, scheduler }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState('');
  const [mode, setMode] = useState('reply');
  const [minutes, setMinutes] = useState(30);
  const [until, setUntil] = useState(tomorrow);
  const now = useMinute();
  const api = window.orion;
  const threads = useLoader(() => api.outlook.threads(query), null, query);
  const selected = !threads.error && threads.data?.rows.find(row => row.choice === choice);
  const deadline = new Date(until).getTime();
  let timing, problem;
  try { timing = watchTiming(minutes, deadline, now); } catch (error) { problem = error.message; }
  function find() {
    setChoice('');
    if (search.trim() === query) threads.reload();
    else setQuery(search.trim());
  }
  async function save() {
    if (!selected || search.trim() !== query) throw new Error('Search and select the Outlook conversation to watch.');
    if (problem) throw new Error(problem);
    const view = await api.outlook.watch(choice, owner.id === MAIN_BOT ? null : owner.id, mode, minutes, deadline);
    onSave(view);
  }
  return <EditorDialog className="task-dialog" label="Watch for a reply" onCancel={onCancel}>
    <EditorForm className="bot-editor" onSubmit={save} onCancel={onCancel} submitLabel={scheduler?.enabled === false ? 'Save watch' : 'Start watching'}
      savingLabel="Checking thread…" submitDisabled={!selected || search.trim() !== query || !!problem}>
      <h2>Watch for a reply</h2>
      {context && <div className="row-text watch-context"><Markdown text={context} /></div>}
      {threads.data?.needsSignIn ? <p role="alert">
        Sign in to Microsoft 365 and save the connection on this computer to check for replies. <SettingsLink tab="connections" />
      </p> : <div className="bot-fields watch-fields">
        <p className="subtext">{owner.name} · {threads.data?.account || 'Microsoft 365'}</p>
        <div className="watch-search">
          <SearchField autoFocus label="Find an Outlook subject" placeholder="Find an Outlook subject"
            value={search} maxLength={120} onChange={setSearch}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); find(); } }} />
          <Button onClick={find}>Search</Button>
        </div>
        {threads.error ? <p role="alert">{threads.error} <SettingsLink tab="connections" /></p> : !threads.data ? <p role="status">Checking Outlook…</p> :
          !threads.data.rows.length ? <p role="status">No conversations found. Try another subject.</p> :
          <Field label="Conversation" hint={selected && `${selected.title.length > 40 ? selected.title + ' · ' : ''}${selected.from} · ${when(Date.parse(selected.received))}`}>
            <select required value={choice} onChange={event => setChoice(event.target.value)}>
              <option value="">Choose a thread…</option>
              {threads.data.rows.map(row => <option key={row.choice} value={row.choice}>
                {row.choice === choice ? row.title : `${row.title} · ${row.from} · ${when(Date.parse(row.received))}`}
              </option>)}
            </select>
          </Field>}
        {selected && <>
          <div className="when-fields">
            <Field label="Notify me"><select value={mode} onChange={event => setMode(event.target.value)}>
              <option value="reply">Reply received</option><option value="deadline">Still waiting at deadline</option>
            </select></Field>
            <Field label="Check every"><select value={minutes} onChange={event => setMinutes(Number(event.target.value))}>
              {WATCH_MINUTES.map(value => <option key={value} value={value}>{intervalName(value)}</option>)}
            </select></Field>
          </div>
          <Field label="Deadline (local time)"><input type="datetime-local" required value={until} onChange={event => setUntil(event.target.value)} /></Field>
          <div className="schedule-preview" aria-live="polite">
            {timing ? <strong>Next check {when(timing.next)} · Up to {timing.checks} {timing.checks === 1 ? 'check' : 'checks'}</strong> : problem}
            {scheduler?.enabled === false && <p className="page-warning">Scheduled tasks are off. <SettingsLink tab="behavior" anchor="scheduling" /></p>}
          </div>
        </>}
        <p className="page-note">Orion checks headers until a reply or the deadline, without a model or mail changes. Checks need this computer awake. Orion reports gaps.</p>
      </div>}
    </EditorForm>
  </EditorDialog>;
}

export function WatchDetails({ watch, checks }) {
  return <div className="row-text">
    <p>{watch.account} · {watch.mode === 'reply' ? 'Reply received' : 'Still waiting at deadline'}</p>
    <p>Last checked {when(watch.checked)} · Deadline {when(watch.deadline)}</p>
    {checks > 0 && <p className="subtext">{checks} scheduled {checks === 1 ? 'check' : 'checks'}</p>}
    {watch.gap && <p className="page-warning">{watch.gap}</p>}
    {watch.link && <Button small onClick={() => window.orion.openExternal(watch.link)}>Open Outlook thread</Button>}
  </div>;
}
