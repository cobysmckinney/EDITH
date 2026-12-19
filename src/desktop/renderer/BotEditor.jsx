import React, { useLayoutEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Button, FormError, Field, Toggle, SettingRow, SettingsGroup } from './ui.jsx';
import { EditorDialog, EditorForm, useFields, useSubmission } from './EditorForm.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { taskCountText } from './bots-view.js';
import { BotAvatar, useBotProfiles } from './BotAvatar.jsx';
import { AvatarEditor, AvatarPicker } from './AvatarPicker.jsx';
import { WhenFields } from './ScheduleParts.jsx';
import { MAX_NAME_CHARS, MAX_PROMPT_CHARS } from '../../schedule-spec.js';
import { DEFAULT_WHEN, canBecomeBot, describeSchedule, isHealthJob, scheduleFrom } from './schedule-view.js';
import { MODE_NAMES, JOB_APPROVAL_MODES, UNATTENDED_MODE_NOTES } from '../../approval-wording.js';
import { DEFAULT_MISSION, briefingTask, editorForm, starterProfiles } from './bot-editor.js';

function ApprovalMode({ value, onChange, id = 'bot-approval-mode' }) {
  return <Field label="Approval mode for unattended runs" hint={UNATTENDED_MODE_NOTES[value]}>
    <select id={id} value={value} onChange={event => onChange(event.target.value)}>
      {JOB_APPROVAL_MODES.map(id => <option key={id} value={id}>{MODE_NAMES[id].label}</option>)}
    </select>
  </Field>;
}

function Starters({ starters, form, onChoose }) {
  const { label, name, instructions, look } = form;
  const selected = label ?? 'Custom';
  const drafts = { ...form.templates, [selected]: { label, name, instructions, look } };
  // Trying another template keeps what you typed and the face you made.
  // Share the computer and approval choices across the whole editor.
  const choose = starter => {
    if (selected === starter.label) return;
    const { label, name, instructions, look } = drafts[starter.label] ?? starter;
    onChoose({ label, name, instructions, look, templates: drafts });
  };
  return <div className="bot-starters" role="group" aria-label="Start with">
    {starters.map(starter => {
      const look = drafts[starter.label]?.look ?? starter.look;
      return <button type="button" key={starter.label} aria-pressed={selected === starter.label} onClick={() => choose(starter)}>
        {starter.name || look !== starter.look ? <BotAvatar look={look} size={30} /> : <Icon name="plus" size={19} />}
        {starter.label}
      </button>;
    })}
  </div>;
}

// A profile edit never rewrites a task or reschedules the original mission,
// even when another process changed it.
export function BotEditor({ entry, draft, duplicate, profiles, limits, onSave, onCancel, onDuplicate, onRemove }) {
  const { lookFor } = useBotProfiles();
  const [starters] = useState(() => starterProfiles(profiles, lookFor));
  const [initial] = useState(() => editorForm(entry, lookFor, duplicate, starters));
  const [restored, setRestored] = useState(() => draft?.current?.form);
  const { values: form, setValues: setForm, input } = useFields(restored ?? initial);
  useLayoutEffect(() => {
    if (draft) draft.current = form === initial ? null : { form };
  }, [draft, form]);
  const [expanded, setExpanded] = useState(false);
  const creating = !entry || duplicate;
  const firstTask = creating ? briefingTask(form) : null;
  const change = fields => setForm(previous => ({ ...previous, ...fields }));
  const closePreview = () => setExpanded(false);
  const cancel = () => { if (draft) draft.current = null; onCancel(); };
  const submit = async () => {
    // A new visit starts fresh while Create is pending. Only restore a
    // refused submission if another editor hasn't since claimed the slot.
    const pending = {};
    if (draft) draft.current = pending;
    const { name, instructions, look, approvalMode, computer } = form;
    try { await onSave({ name: name.trim(), instructions: instructions.trim() || DEFAULT_MISSION, firstTask, look, approvalMode, computer }); }
    catch (error) {
      if (draft?.current === pending) draft.current = { form };
      throw error;
    }
  };
  return <>
    <EditorForm className="bot-editor" onSubmit={submit}
      onCancel={cancel} submitLabel={creating ? 'Create bot' : 'Save changes'}
      actions={!creating && <>
        <Button variant="text" className="duplicate" icon="copy" iconSize={16} onClick={onDuplicate}>Duplicate</Button>
        <Button variant="text" icon="trash" className="delete-profile" onClick={onRemove}>Delete bot</Button>
      </>}>
      {creating && <Starters starters={starters} form={form} onChoose={change} />}
      {restored && <div className="page-note spread">
        <span role="status">Draft restored</span>
        <Button small variant="text" onClick={() => { setForm(initial); setRestored(null); }}>Start over</Button>
      </div>}
      {duplicate && !form.label && <p className="page-note">The copy starts with a fresh notebook, no messages or scheduled tasks, and Asks first for unattended runs.</p>}
      <div className="bot-form">
        <div className="bot-fields">
          <Field label="Bot name">
            <input {...input('name')} maxLength={MAX_NAME_CHARS} required pattern=".*\S.*"
              autoFocus autoComplete="off" placeholder="Project planner" />
          </Field>
          <Field label={creating ? 'Instructions (optional)' : 'What should this bot do?'}>
            <textarea rows={6} {...input('instructions')}
              maxLength={limits?.mission ?? 8000} required={!creating} placeholder={DEFAULT_MISSION} />
          </Field>
          {form.label === 'Briefing' && <div className="brief-schedule">
            <Toggle id="schedule-brief" label="Daily brief" checked={Boolean(firstTask)} onChange={daily => change({ daily })}
              description={firstTask ? 'Local time · Read and summarize' : 'Only when you ask'} />
            {firstTask && <input aria-label="Daily brief time" type="time" required {...input('time')} />}
          </div>}
          <details><summary>Run instructions · {MODE_NAMES[form.approvalMode].label}</summary>
            <ApprovalMode value={form.approvalMode} onChange={approvalMode => change({ approvalMode })} />
            <p className="page-note">Applies when you run the bot’s instructions in the background. Each scheduled task has its own approval mode.</p>
          </details>
          {creating && <details>
            <summary>Local computer · {form.computer.ownFolder && form.computer.ownBrowser ? 'Separate folder and browser' : 'Customize'}</summary>
            <ComputerOptions settings={form.computer} onChange={computer => change({ computer })} />
          </details>}
        </div>
        <AvatarPicker name={form.name} look={form.look} onChange={look => change({ look })}
          onExpand={() => setExpanded(true)} />
      </div>
    </EditorForm>
    {expanded && <EditorDialog className="avatar-dialog" label="Bot appearance" onCancel={closePreview}>
      <AvatarEditor name={form.name} initial={form.look} onCancel={closePreview} onSave={look => { change({ look }); closePreview(); }} />
    </EditorDialog>}
  </>;
}

export function DeleteBotDialog({ bot, onDelete, onCancel }) {
  const [clear, setClear] = useState(false);
  const tasks = bot.schedule ? [bot, ...bot.tasks] : bot.tasks;
  const remove = async () => {
    const clearBrowser = Boolean(clear && bot.hasPrivateBrowser);
    try { await onDelete({ tasks: tasks.length, taskIds: tasks.map(task => task.id), clearBrowser }); }
    catch (error) { setClear(false); throw error; }
  };
  const label = `Delete ${bot.name}?`;
  return <EditorDialog label={label} className="task-dialog" onCancel={onCancel}>
    <EditorForm className="delete-bot" onCancel={onCancel} submitVariant="danger" submitLabel="Delete bot" savingLabel="Deleting…"
      onSubmit={remove}>
      <div className="profile-header"><h2><BotAvatar id={bot.id} size={36} />{label}</h2></div>
      <p className="row-text">This stops work in progress and deletes {tasks.length ? `${taskCountText(bot)}, the notebook and run records` : 'the notebook and run records'}.</p>
      <p className="row-text">Saved messages move to History. Files and shared sign-ins stay on this computer.</p>
      {bot.hasPrivateBrowser && <Toggle id="delete-bot-browser" label="Clear this bot’s separate browser" checked={clear} onChange={setClear}
        description="Sign out of websites and clear site data, cache and browsing history for this bot only." />}
      {tasks.length > 0 && <details>
        <summary>Review tasks</summary>
        <ul>{tasks.map(task => <li key={task.id}>{task.name} <span className="subtext">· {describeSchedule(task.schedule)}{!task.enabled && ' · Paused'}</span></li>)}</ul>
      </details>}
    </EditorForm>
  </EditorDialog>;
}

function ComputerOptions({ settings, onChange, disabled }) {
  return <>
    <Toggle id="bot-own-folder" label="Separate working folder" disabled={disabled} checked={settings.ownFolder}
      onChange={ownFolder => onChange({ ...settings, ownFolder })}
      description={settings.ownFolder ? 'Start work here and keep this bot’s downloads together.' : 'Use the original workspace and your usual Downloads folder.'} />
    <Toggle id="bot-own-browser" label="Separate browser profile" disabled={disabled} checked={settings.ownBrowser}
      onChange={ownBrowser => onChange({ ...settings, ownBrowser })}
      description={settings.ownBrowser ? 'Keep website sign-ins and browsing history separate. Sign in yourself in Browser.'
        : 'This bot and its tasks can use Orion’s shared website sign-ins and history.'} />
  </>;
}

export function Computer({ bot, onSave }) {
  const primary = bot.id === MAIN_BOT;
  const current = bot.computer ?? { ownFolder: false, ownBrowser: false };
  const [draft, setDraft] = useState(null);
  const settings = draft ?? current;
  const [saved, setSaved] = useState(false);
  const changed = current.ownFolder !== settings.ownFolder || current.ownBrowser !== settings.ownBrowser;
  const { submit: apply, saving, error, setError } = useSubmission(async () => {
    await onSave(bot.id, 'computer', settings);
    setDraft(null);
    setSaved(true);
  });
  const open = () => window.orion.bots.openFolder(primary ? null : bot.id).catch(problem => setError(problem.message));
  return <SettingsGroup id="bot-computer" title="On this computer"
    description="Runs locally with your user account’s permissions. A separate folder organizes files and does not restrict which files the bot can access.">
    <SettingRow label="Working folder" description={bot.workspace}>
      {!bot.folderUnavailable && <Button small icon="folder" iconSize={15} onClick={open}> Open folder</Button>}
    </SettingRow>
    {primary
      ? <SettingRow label="Orion’s browser" description="Specialists with a shared browser profile also use these sign-ins and browsing history." />
      : <ComputerOptions settings={settings} onChange={next => { setDraft(next); setSaved(false); setError(''); }} disabled={saving} />}
    <p className="page-note">Scheduled tasks use the same computer as their bot. Bookmarks are shared across bots.</p>
    {bot.folderUnavailable && <p className="page-warning" role="status">
      This folder is unavailable. Put it back or create an empty folder for this bot. Orion won’t move your files or replace a link.
    </p>}
    {(changed || bot.folderUnavailable) && <div>
      <p className="page-note">Saving closes this bot’s tabs and stops its downloads. Existing files stay where they are.</p>
      <div className="row-actions">
        {changed && <Button variant="text" disabled={saving} onClick={() => { setDraft(null); setError(''); }}>Cancel</Button>}
        <Button variant="primary" disabled={saving} onClick={apply}>{changed ? 'Save computer settings' : 'Create folder'}</Button>
      </div>
    </div>}
    {saved && !changed && <p role="status" className="page-note">Computer settings saved.</p>}
    <FormError>{error}</FormError>
  </SettingsGroup>;
}

// An existing bot's original mission can still run on a schedule. Only
// that schedule uses the profile's instructions and can return to manual.
export function TaskEditor({ owner, entry, choices, onOwner, onSave, onCancel }) {
  const { lookFor } = useBotProfiles();
  const mission = entry?.type === 'bot';
  const item = entry?.item;
  const health = isHealthJob(item);
  const { values: form, input, change } = useFields(() => entry ? editorForm(entry, lookFor)
    : { ...DEFAULT_WHEN, name: '', instructions: '', approvalMode: 'ask' });
  const schedule = scheduleFrom(form);
  const convert = !mission && form.learns;
  const missing = choices && !choices.some(bot => bot.id === owner.id);
  const submit = () => onSave({ name: form.name.trim(), prompt: form.instructions.trim(), schedule,
    approvalMode: health ? undefined : form.approvalMode }, convert);
  return <EditorForm className="bot-editor" onSubmit={submit} onCancel={onCancel} submitLabel={convert ? 'Save as a bot' : entry ? 'Save changes' : 'Schedule task'}>
    <div className="bot-section-head profile-header">
      {choices && (missing || choices.length > 1) ? <div className="task-owner inline-row">
        {!missing && <BotAvatar id={owner.id} size={34} />}
        <select aria-label="Bot" value={missing ? '' : owner.id} required onChange={event => onOwner(choices.find(bot => bot.id === event.target.value))}>
          {missing && <option value="" disabled>Choose another bot</option>}
          {choices.map(bot => <option key={bot.id} value={bot.id}>{bot.qualifiedName ?? bot.name}</option>)}
        </select>
      </div> : <h2><BotAvatar id={owner.id} size={34} />{owner.name}</h2>}
      <span className="row-sub">{mission ? 'Run bot instructions' : entry ? 'Edit task' : 'New task'}</span>
    </div>
    <div className="bot-fields">
      {missing && <p role="status" className="page-warning">{owner.name} is no longer available. Choose another bot to keep this task.</p>}
      {mission ? <p className="row-text">{item.mission}</p> : <>
        <Field label="Task name">
          <input {...input('name')} maxLength={MAX_NAME_CHARS} required pattern=".*\S.*" autoFocus
            autoComplete="off" placeholder="Morning briefing" />
        </Field>
        {!health && <Field label="Instructions">
          <textarea rows={4} {...input('instructions')}
            maxLength={MAX_PROMPT_CHARS} required placeholder="What should the bot do each time? What should it report?" />
        </Field>}
      </>}
      <WhenFields form={form} input={input} allowManual={mission} schedule={schedule} item={item} />
      {item && !item.enabled && item.schedule && <p className="page-warning">This schedule is paused.</p>}
      {!health && !mission && <ApprovalMode id="task-approval-mode" value={form.approvalMode} onChange={mode => change('approvalMode', mode)} />}
      {!mission && canBecomeBot(item) && <Toggle id="bot-learns" label="Make this task a bot" checked={Boolean(convert)}
        onChange={learns => change('learns', learns)} description="Give this task its own profile and notebook. Past runs stay available. You can’t undo this." />}
    </div>
  </EditorForm>;
}
