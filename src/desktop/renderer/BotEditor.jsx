import React, { useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Field, Toggle } from './ui.jsx';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor, AvatarPicker } from './AvatarPicker.jsx';
import { WhenFields, RunControls, ScheduleReports } from './ScheduleParts.jsx';
import { DEFAULT_WHEN, canBecomeBot, describeSchedule, isHealthJob, scheduleFrom } from './schedule-view.js';
import { MODE_NAMES, JOB_APPROVAL_MODES, UNATTENDED_MODE_NOTES } from '../../approval-wording.js';
import { BOT_STARTERS, DEFAULT_MISSION, editorForm } from './bot-editor.js';

const SECTIONS = ['Profile', 'Notebook', 'Schedule', 'Runs'];

function Starters({ selected, onChoose }) {
  return <div className="bot-starters" role="group" aria-label="Start with">
    {BOT_STARTERS.map(starter => <button type="button" key={starter.label} aria-pressed={selected === starter.label}
      onClick={() => onChoose(starter)}>
      {starter.name ? <BotAvatar look={starter.look} size={30} /> : <Icon name="plus" size={19} />}
      {starter.label}
    </button>)}
  </div>;
}

// Profile and Schedule edit one draft. Switching sections or previewing a
// face never writes a bot, and the notebook still saves independently.
export function BotEditor({ entry, section, limits, onSave, onCancel, onDuplicate, onAction, onOpenSession, children }) {
  const { lookFor } = useBotProfiles();
  const [form, setForm] = useState(() => editorForm(entry, lookFor, section === 'duplicate'));
  const [tab, setTab] = useState(section || 'profile');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const preview = useRef(null);
  const [expanded, setExpanded] = useState(false);
  const creating = !entry || section === 'duplicate';
  const bot = !creating && entry.type === 'bot' ? entry.item : null;
  const task = entry?.type === 'task' ? entry.item : null;
  const health = isHealthJob(task);
  const schedule = scheduleFrom(form);
  const manual = form.kind === 'manual';
  const timing = tab === 'schedule';
  const canLearn = creating || canBecomeBot(task);
  const becomesBot = task && form.learns;
  const change = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  const submit = async event => {
    event.preventDefault();
    if (saving) return;
    const name = form.name.trim();
    const instructions = form.instructions.trim() || (manual && creating ? DEFAULT_MISSION : '');
    if (!name || (!health && !instructions)) {
      setTab('profile');
      setError(!name ? 'Enter a name.' : 'Add instructions before saving.');
      return;
    }
    if (!manual && !schedule) { setError('Enter a schedule.'); return; }
    setSaving(true);
    try {
      await onSave({ name, instructions, schedule, learns: form.learns, look: form.look, approvalMode: health ? undefined : form.approvalMode });
    } catch (problem) { setError(problem.message); }
    finally { setSaving(false); }
  };
  const options = !health && <>
    <Field label="Approval mode for unattended runs" hint={UNATTENDED_MODE_NOTES[form.approvalMode]}>
      <select id="bot-approval-mode" value={form.approvalMode} onChange={event => change('approvalMode', event.target.value)}>
        {JOB_APPROVAL_MODES.map(id => <option key={id} value={id}>{MODE_NAMES[id].label}</option>)}
      </select>
    </Field>
    {canLearn && <Toggle id="bot-learns" label="Learns from each run" checked={form.learns}
      onChange={learns => setForm({ ...form, learns, kind: !learns && manual ? DEFAULT_WHEN.kind : form.kind })}
      description={becomesBot
        ? 'This turns the task into a bot with messages and a notebook. Past runs stay available. You can’t undo this.'
        : 'A bot keeps messages and a notebook. Turn this off for a scheduled task instead.'} />}
  </>;
  const closePreview = () => preview.current.close();
  return <>
    {bot && <>
      <div className="bot-section-head profile-header">
        <h2><BotAvatar id={bot.id} size={40} />{bot.name}</h2>
        <div className="row-controls"><RunControls item={bot} onAction={onAction} /></div>
      </div>
      <div className="segmented bot-sections" role="group" aria-label="Manage bot">
        {SECTIONS.map(label => <button key={label} type="button" aria-pressed={tab === label.toLowerCase()}
          onClick={() => setTab(label.toLowerCase())}>{label}</button>)}
      </div>
      <div hidden={tab !== 'notebook'}>{children}</div>
      {tab === 'runs' && <ScheduleReports bot={bot} onOpenSession={onOpenSession} />}
    </>}
    <form className="editor bot-editor" onSubmit={submit} hidden={tab === 'runs' || tab === 'notebook'}>
      {creating && <Starters selected={form.label} onChoose={starter => { setForm({ ...form, ...starter }); setError(''); }} />}
      {section === 'duplicate' && <p className="page-note">This copy starts on demand with no messages or notes. Unattended runs start in Asks first.</p>}
      <div className="bot-form">
        <div className="bot-fields">
          {!timing && <>
            <Field label={form.learns ? 'Bot name' : 'Task name'}>
              <input value={form.name} onChange={event => change('name', event.target.value)} maxLength={80} required
                autoFocus autoComplete="off" placeholder="Trip planner" />
            </Field>
            {!health && <Field label={form.learns ? 'What should this bot do?' : 'Instructions'}>
              <textarea rows={5} value={form.instructions} onChange={event => change('instructions', event.target.value)}
                maxLength={limits?.mission ?? 8000} required={!creating || !manual}
                placeholder={creating && manual ? DEFAULT_MISSION : 'Describe the task, what to skip and what to report.'} />
            </Field>}
          </>}
          <div className="when-fields"><WhenFields form={form} change={change} allowManual={form.learns && !task} /></div>
          <p className="page-note">{manual ? 'Runs only when you ask. You can add a schedule later.'
            : schedule && `${describeSchedule(schedule)}. ${form.learns ? 'The bot will send you a report.' : 'Reports appear in Manage bots.'}`}</p>
          {bot && !bot.enabled && !manual && <p className="page-warning">This schedule is paused. Resume it to run automatically.</p>}
          {manual && !timing ? <details><summary>More options · {MODE_NAMES[form.approvalMode].label}</summary>{options}</details> : options}
        </div>
        {form.learns && !timing && <AvatarPicker name={form.name} look={form.look} onChange={look => change('look', look)}
          onExpand={() => { setExpanded(true); preview.current.showModal(); }} />}
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="editor-actions">
        {bot && !timing && <button type="button" className="text-button duplicate" onClick={onDuplicate}><Icon name="copy" size={16} />Duplicate</button>}
        <button type="button" className="text-button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary-button" disabled={saving}>{creating ? form.learns ? 'Create bot' : 'Schedule task'
          : becomesBot ? 'Save as a bot' : 'Save changes'}</button>
      </div>
    </form>
    <dialog ref={preview} aria-label="Bot appearance" className="avatar-dialog" onClose={() => setExpanded(false)}>
      {expanded && <AvatarEditor name={form.name} initial={form.look} onCancel={closePreview}
        onSave={look => { change('look', look); closePreview(); }} />}
    </dialog>
  </>;
}
