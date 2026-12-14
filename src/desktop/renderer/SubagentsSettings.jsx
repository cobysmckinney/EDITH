import React, { useState } from 'react';
import { Icon } from './Icons.jsx';
import { Field, Toggle, Switch, ConfirmButton, SettingsGroup, useLoader } from './ui.jsx';

const api = window.wingman;

// The whole settings object the main process expects, from a view, with
// one subagent's fields changed. Values equal to its defaults are dropped
// there, so sending every subagent is safe.
function settingsFrom(view, name, change = {}) {
  return {
    enabled: view.enabled,
    profiles: Object.fromEntries(view.profiles.map(profile => [profile.name, {
      enabled: profile.enabled, model: profile.model || null, maxRounds: profile.maxRounds, maxToolCalls: profile.maxToolCalls,
      ...(profile.name === name ? change : {}),
    }])),
  };
}

// Every model the saved providers list, for the model field's suggestions.
function knownModels(providers) {
  return [...new Set((providers?.providers ?? []).flatMap(provider => provider.models ?? []))].sort();
}

function SubagentEditor({ profile, limits, onSave, onDelete, onCancel }) {
  const [values, setValues] = useState({ model: profile.model, maxRounds: String(profile.maxRounds), maxToolCalls: String(profile.maxToolCalls) });
  const [error, setError] = useState('');
  const change = (key, value) => setValues(previous => ({ ...previous, [key]: value }));
  const submit = event => {
    event.preventDefault();
    setError('');
    onSave({ model: values.model.trim() || null, maxRounds: Number(values.maxRounds), maxToolCalls: Number(values.maxToolCalls) })
      .catch(problem => setError(problem.message));
  };
  const reset = () => setValues({ model: '', maxRounds: String(profile.defaultMaxRounds), maxToolCalls: String(profile.defaultMaxToolCalls) });
  return <form className="editor subagent-editor" onSubmit={submit} aria-label={`Customize ${profile.name}`}>
    <div className="editor-grid">
      <div className="wide"><Field label="Model" hint="A saved, enabled provider must serve it; otherwise the chat's model is used.">
        <input value={values.model} onChange={event => change('model', event.target.value)} list="subagent-models"
          placeholder={profile.defaultModel ? `${profile.defaultModel} (from its file)` : 'Same as the chat'} aria-label="Model" />
      </Field></div>
      <Field label="Replies" hint={`At most ${limits.maxRounds}. Default ${profile.defaultMaxRounds}.`}>
        <input type="number" min="1" max={limits.maxRounds} value={values.maxRounds} onChange={event => change('maxRounds', event.target.value)} required />
      </Field>
      <Field label="Tool calls" hint={`At most ${limits.maxToolCalls}. Default ${profile.defaultMaxToolCalls}.`}>
        <input type="number" min="1" max={limits.maxToolCalls} value={values.maxToolCalls} onChange={event => change('maxToolCalls', event.target.value)} required />
      </Field>
      <p className="wide subagent-tools">Tools: {profile.tools}</p>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      {!profile.builtIn && <ConfirmButton confirmLabel="Confirm delete" onConfirm={onDelete}><Icon name="trash" size={14} /> Delete</ConfirmButton>}
      <button type="button" className="text-button editor-reset" onClick={reset}>Reset to defaults</button>
      <button type="button" className="text-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">Save</button>
    </div>
  </form>;
}

function SubagentRow({ profile, limits, expanded, onExpand, onToggle, onSave, onDelete }) {
  const model = profile.model || profile.defaultModel || 'Chat’s model';
  return <div className={`subagent-row${profile.enabled ? '' : ' is-off'}`}>
    <div className="subagent-head">
      <div className="row-main">
        <div className="row-title"><span>{profile.name}</span>
          <span className={`tag ${profile.readOnly ? '' : 'tag-brass'}`}>{profile.readOnly ? 'Read-only' : 'Can make changes'}</span>
          {!profile.builtIn && <span className="tag">Personal</span>}
        </div>
        <p className="subagent-description">{profile.description}</p>
        <p className="row-sub">{model} · {profile.maxRounds} replies · {profile.maxToolCalls} tool calls</p>
      </div>
      <button type="button" className="text-button small-button" aria-expanded={expanded} onClick={onExpand}>
        <Icon name="pencil" size={14} /> Customize
      </button>
      <Switch label={`Use ${profile.name}`} checked={profile.enabled} onChange={onToggle} />
    </div>
    {expanded && <SubagentEditor profile={profile} limits={limits} onSave={onSave} onDelete={onDelete} onCancel={onExpand} />}
  </div>;
}

const BLANK = { name: '', description: '', access: 'read-only', tools: 'read-only', toolList: '', instructions: '' };

function SubagentCreator({ onCreated, onCancel }) {
  const [values, setValues] = useState(BLANK);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const change = (key, value) => setValues(previous => ({ ...previous, [key]: value }));
  const submit = async event => {
    event.preventDefault();
    setError(''); setSaving(true);
    try { onCreated(await api.subagents.create(values)); } catch (problem) { setError(problem.message); } finally { setSaving(false); }
  };
  return <form className="editor" onSubmit={submit} aria-label="New subagent">
    <h2>New subagent</h2>
    <div className="editor-grid">
      <Field label="Name" hint="Lowercase letters, digits, - or _.">
        <input value={values.name} onChange={event => change('name', event.target.value)} placeholder="inbox-drafter" required maxLength={40} />
      </Field>
      <Field label="Access">
        <select value={values.access} onChange={event => change('access', event.target.value)}>
          <option value="read-only">Read-only: changes are refused</option>
          <option value="act">Can make changes, with your approvals</option>
        </select>
      </Field>
      <div className="wide"><Field label="Description" hint="Wingman reads this to decide when to delegate to it.">
        <input value={values.description} onChange={event => change('description', event.target.value)} placeholder="Drafts replies to customer emails" required maxLength={300} />
      </Field></div>
      <Field label="Tools">
        <select value={values.tools} onChange={event => change('tools', event.target.value)}>
          <option value="read-only">Every read-only tool</option>
          <option value="all">All tools</option>
          <option value="list">Only these tools</option>
        </select>
      </Field>
      {values.tools === 'list' ? <Field label="Tool names" hint="Separated by commas.">
        <input value={values.toolList} onChange={event => change('toolList', event.target.value)} placeholder="web_search, web_fetch, read_file" required />
      </Field> : <span />}
      <div className="wide"><Field label="Instructions" hint="Its role and how to work. It cannot talk to you or see the chat.">
        <textarea rows={6} value={values.instructions} onChange={event => change('instructions', event.target.value)} required maxLength={8000} />
      </Field></div>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="text-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button" disabled={saving}>{saving ? 'Creating…' : 'Create subagent'}</button>
    </div>
  </form>;
}

// Settings, Subagents: delegation on or off, and per subagent whether Wingman
// may use it, its model and its budget. Personal ones can be added here or as
// Markdown files in the subagents folder.
export function SubagentsSettings({ providers, onError }) {
  const { data, error, setData } = useLoader(api.subagents.view);
  const [expanded, setExpanded] = useState(null);
  const [creating, setCreating] = useState(false);
  if (!data) return error ? <p className="load-error">{error}</p> : <p className="page-note">Loading subagents…</p>;
  const save = settings => api.subagents.save(settings).then(setData);
  const report = promise => promise.catch(onError);
  const toggleRow = name => setExpanded(current => (current === name ? null : name));
  const newButton = !creating && <button type="button" className="outline-button small-button" onClick={() => { setCreating(true); setExpanded(null); }}>
    <Icon name="plus" size={14} /> New subagent
  </button>;
  return <>
    <SettingsGroup title="Delegation">
      <Toggle label="Let Wingman use subagents" checked={data.enabled}
        description="Wingman can hand self-contained work to a subagent with its own context, tools and budget. Only its report comes back to the chat."
        onChange={enabled => report(save({ ...settingsFrom(data), enabled }))} />
    </SettingsGroup>
    <SettingsGroup id="settings-subagents" title="Subagents" action={newButton}
      description="Switch one off and Wingman stops delegating to it. Changes a subagent makes still go through your usual approvals.">
      {creating && <SubagentCreator onCreated={view => { setData(view); setCreating(false); }} onCancel={() => setCreating(false)} />}
      {data.profiles.map(profile => <SubagentRow key={profile.name} profile={profile} limits={data.limits}
        expanded={expanded === profile.name} onExpand={() => toggleRow(profile.name)}
        onToggle={enabled => report(save(settingsFrom(data, profile.name, { enabled })))}
        onSave={change => save(settingsFrom(data, profile.name, change)).then(() => setExpanded(null))}
        onDelete={() => report(api.subagents.remove(profile.name).then(view => { setData(view); setExpanded(null); }))} />)}
    </SettingsGroup>
    {!data.enabled && <p className="page-warning">Delegation is off, so Wingman works on everything itself. The subagents above keep their settings.</p>}
    {data.warnings.map(warning => <p key={warning} className="page-warning">{warning}</p>)}
    <p className="page-note">Personal subagents are Markdown files in your subagents folder; edit them there to change their instructions or tools.{' '}
      <button type="button" onClick={() => api.openFolder('subagents').catch(onError)}>Open the folder</button></p>
    <datalist id="subagent-models">{knownModels(providers).map(model => <option key={model} value={model} />)}</datalist>
  </>;
}
