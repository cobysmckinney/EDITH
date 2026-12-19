import React, { useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Field, Toggle } from './ui.jsx';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor, AvatarPicker } from './AvatarPicker.jsx';
import { WhenFields } from './ScheduleParts.jsx';
import { DEFAULT_WHEN, canBecomeBot, describeSchedule, isHealthJob, scheduleFrom } from './schedule-view.js';
import { MODE_NAMES, JOB_APPROVAL_MODES, UNATTENDED_MODE_NOTES } from '../../approval-wording.js';
import { BOT_STARTERS, DEFAULT_MISSION, editorForm } from './bot-editor.js';

function ApprovalMode({ value, onChange, id = 'bot-approval-mode' }) {
  return <Field label="Approval mode for unattended runs" hint={UNATTENDED_MODE_NOTES[value]}>
    <select id={id} value={value} onChange={event => onChange(event.target.value)}>
      {JOB_APPROVAL_MODES.map(id => <option key={id} value={id}>{MODE_NAMES[id].label}</option>)}
    </select>
  </Field>;
}

function Starters({ selected, onChoose }) {
  return <div className="bot-starters" role="group" aria-label="Start with">
    {BOT_STARTERS.map(starter => <button type="button" key={starter.label} aria-pressed={selected === starter.label}
      onClick={() => onChoose(starter)}>
      {starter.name ? <BotAvatar look={starter.look} size={30} /> : <Icon name="plus" size={19} />}
      {starter.label}
    </button>)}
  </div>;
}

// Drafts stay here until Save. A profile edit never rewrites a task or
// reschedules the original mission, even when another process changed it.
export function BotEditor({ entry, duplicate, limits, onSave, onCancel, onDuplicate }) {
  const { lookFor } = useBotProfiles();
  const [form, setForm] = useState(() => editorForm(entry, lookFor, duplicate));
  const [expanded, setExpanded] = useState(false);
  const preview = useRef(null);
  const creating = !entry || duplicate;
  const change = fields => setForm(previous => ({ ...previous, ...fields }));
  const closePreview = () => preview.current.close();
  return <>
    <EditorForm onSubmit={() => onSave({ ...form, name: form.name.trim(), instructions: form.instructions.trim() || DEFAULT_MISSION })}
      onCancel={onCancel} submitLabel={creating ? 'Create bot' : 'Save changes'} onDuplicate={!creating && onDuplicate}>
      {creating && <Starters selected={form.label} onChoose={change} />}
      {duplicate && <p className="page-note">The copy starts with a fresh notebook, no messages or scheduled tasks, and Asks first for unattended runs.</p>}
      <div className="bot-form">
        <div className="bot-fields">
          <Field label="Bot name">
            <input value={form.name} onChange={event => change({ name: event.target.value })} maxLength={200} required pattern=".*\S.*"
              autoFocus autoComplete="off" placeholder="Trip planner" />
          </Field>
          <Field label="What should this bot do?">
            <textarea rows={6} value={form.instructions} onChange={event => change({ instructions: event.target.value })}
              maxLength={limits?.mission ?? 8000} required={!creating} placeholder={DEFAULT_MISSION} />
          </Field>
          <details><summary>Run instructions · {MODE_NAMES[form.approvalMode].label}</summary>
            <ApprovalMode value={form.approvalMode} onChange={approvalMode => change({ approvalMode })} />
            <p className="page-note">Applies when you run the bot’s instructions in the background. Each scheduled task has its own approval mode.</p>
          </details>
        </div>
        <AvatarPicker name={form.name} look={form.look} onChange={look => change({ look })}
          onExpand={() => { setExpanded(true); preview.current.showModal(); }} />
      </div>
    </EditorForm>
    <dialog ref={preview} aria-label="Bot appearance" className="avatar-dialog" onClose={() => setExpanded(false)}>
      {expanded && <AvatarEditor name={form.name} initial={form.look} onCancel={closePreview}
        onSave={look => { change({ look }); closePreview(); }} />}
    </dialog>
  </>;
}

function EditorForm({ children, onSubmit, onCancel, submitLabel, onDuplicate }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const submit = async event => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    try { await onSubmit(); }
    catch (problem) { setError(problem.message); }
    finally { setSaving(false); }
  };
  return <form className="editor bot-editor" onSubmit={submit}>
    {children}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      {onDuplicate && <button type="button" className="text-button duplicate" onClick={onDuplicate}><Icon name="copy" size={16} />Duplicate</button>}
      <button type="button" className="text-button" onClick={onCancel} disabled={saving}>Cancel</button>
      <button type="submit" className="primary-button" disabled={saving}>{submitLabel}</button>
    </div>
  </form>;
}

// An existing bot's original mission can still run on a schedule. Only
// that schedule uses the profile's instructions and can return to manual.
export function TaskEditor({ owner, entry, choices, onOwner, onSave, onCancel }) {
  const { lookFor } = useBotProfiles();
  const mission = entry?.type === 'bot';
  const item = entry?.item;
  const health = isHealthJob(item);
  const [form, setForm] = useState(() => entry ? editorForm(entry, lookFor)
    : { ...DEFAULT_WHEN, name: '', instructions: '', approvalMode: 'ask' });
  const change = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  const schedule = scheduleFrom(form);
  const convert = !mission && form.learns;
  const submit = () => onSave({ name: form.name.trim(), prompt: form.instructions.trim(), schedule,
    approvalMode: health ? undefined : form.approvalMode }, convert);
  return <EditorForm onSubmit={submit} onCancel={onCancel} submitLabel={convert ? 'Save as a bot' : entry ? 'Save changes' : 'Schedule task'}>
    <div className="bot-section-head profile-header">
      <h2><BotAvatar id={owner.id} size={34} />{owner.name}</h2>
      <span className="row-sub">{mission ? 'Run bot instructions' : entry ? 'Edit task' : 'New task'}</span>
    </div>
    <div className="bot-fields">
      {choices && <Field label="Bot">
        <select value={owner.id} onChange={event => onOwner(choices.find(bot => bot.id === event.target.value))}>
          {choices.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </select>
      </Field>}
      {mission ? <p className="row-text">{item.mission}</p> : <>
        <Field label="Task name">
          <input value={form.name} onChange={event => change('name', event.target.value)} maxLength={200} required autoFocus
            autoComplete="off" placeholder="Morning briefing" />
        </Field>
        {!health && <Field label="Instructions">
          <textarea rows={4} value={form.instructions} onChange={event => change('instructions', event.target.value)}
            maxLength={8000} required placeholder="What should the bot do each time? What should it report?" />
        </Field>}
      </>}
      <div className="when-fields"><WhenFields form={form} change={change} allowManual={mission} /></div>
      {schedule && <p className="page-note">{describeSchedule(schedule)} · Local time</p>}
      {item && !item.enabled && item.schedule && <p className="page-warning">This schedule is paused.</p>}
      {!health && !mission && <ApprovalMode id="task-approval-mode" value={form.approvalMode} onChange={mode => change('approvalMode', mode)} />}
      {!mission && canBecomeBot(item) && <Toggle id="bot-learns" label="Make this task a bot" checked={Boolean(convert)}
        onChange={learns => change('learns', learns)} description="Give this task its own profile and notebook. Past runs stay available. You can’t undo this." />}
    </div>
  </EditorForm>;
}
