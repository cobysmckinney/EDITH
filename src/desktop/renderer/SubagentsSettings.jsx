import React, { useState } from 'react';
import { LoadError } from './LoadError.jsx';
import { Icon } from './Icons.jsx';
import { EditorForm, useFields } from './EditorForm.jsx';
import { Button, Field, Toggle, ConfirmButton, SettingsGroup, useLoader } from './ui.jsx';

const api = window.orion;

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
  const { values, setValues, input } = useFields({ model: profile.model, maxRounds: String(profile.maxRounds), maxToolCalls: String(profile.maxToolCalls) });
  const submit = () => onSave({ model: values.model.trim() || null, maxRounds: Number(values.maxRounds), maxToolCalls: Number(values.maxToolCalls) });
  const reset = () => setValues({ model: '', maxRounds: String(profile.defaultMaxRounds), maxToolCalls: String(profile.defaultMaxToolCalls) });
  const actions = <>
    {!profile.builtIn && <ConfirmButton confirmLabel="Confirm delete" onConfirm={onDelete}><Icon name="trash" size={14} /> Delete</ConfirmButton>}
    <Button variant="text" className="editor-reset" onClick={reset}>Reset to defaults</Button>
  </>;
  return <EditorForm className="subagent-editor" aria-label={`Customize ${profile.name}`} onSubmit={submit} submitLabel="Save" actions={actions} onCancel={onCancel}>
    <div className="editor-grid">
      <div className="wide"><Field label="Model" hint="Choose a model from an enabled provider or use the bot’s model.">
        <input {...input('model')} list="subagent-models"
          placeholder={profile.defaultModel ? `${profile.defaultModel} (from its file)` : 'Same as the bot'} aria-label="Model" />
      </Field></div>
      <Field label="Replies" hint={`At most ${limits.maxRounds}. Default ${profile.defaultMaxRounds}.`}>
        <input type="number" min="1" max={limits.maxRounds} {...input('maxRounds')} required />
      </Field>
      <Field label="Tool calls" hint={`At most ${limits.maxToolCalls}. Default ${profile.defaultMaxToolCalls}.`}>
        <input type="number" min="1" max={limits.maxToolCalls} {...input('maxToolCalls')} required />
      </Field>
      <p className="wide subagent-tools caption">Tools: {profile.tools}</p>
    </div>
  </EditorForm>;
}

function SubagentRow({ profile, limits, expanded, onExpand, onToggle, onSave, onDelete }) {
  const model = profile.model || profile.defaultModel || 'Bot’s model';
  return <div className={`subagent-row${profile.enabled ? '' : ' is-off'}`}>
    <div className="subagent-head hstack">
      <div className="row-main">
        <div className="row-title hstack"><span>{profile.name}</span>
          <span className={`tag ${profile.readOnly ? '' : 'tag-brass'}`}>{profile.readOnly ? 'Read-only' : 'Can make changes'}</span>
          {!profile.builtIn && <span className="tag">Personal</span>}
        </div>
        <p className="subagent-description subtext">{profile.description}</p>
        <p className="row-sub">{model} · {profile.maxRounds} replies · {profile.maxToolCalls} tool calls</p>
      </div>
      <Button variant="text" small icon="pencil" aria-expanded={expanded} onClick={onExpand}> Customize</Button>
      <Toggle hideLabel label={`Use ${profile.name}`} checked={profile.enabled} onChange={onToggle} />
    </div>
    {expanded && <SubagentEditor profile={profile} limits={limits} onSave={onSave} onDelete={onDelete} onCancel={onExpand} />}
  </div>;
}

const BLANK = { name: '', description: '', access: 'read-only', tools: 'read-only', toolList: '', instructions: '' };

function SubagentCreator({ onCreated, onCancel }) {
  const { values, input } = useFields(BLANK);
  return <EditorForm aria-label="New subagent" onSubmit={() => api.subagents.create(values).then(onCreated)}
    onCancel={onCancel} submitLabel="Create subagent" savingLabel="Creating…">
    <h2>New subagent</h2>
    <div className="editor-grid">
      <Field label="Name" hint="Lowercase letters, digits, - or _.">
        <input {...input('name')} placeholder="inbox-drafter" required maxLength={40} />
      </Field>
      <Field label="Access">
        <select {...input('access')}>
          <option value="read-only">Read-only: changes are refused</option>
          <option value="act">Can make changes, with your approvals</option>
        </select>
      </Field>
      <div className="wide"><Field label="Description" hint="Orion reads this to decide when to delegate to it.">
        <input {...input('description')} placeholder="Drafts replies to customer emails" required maxLength={300} />
      </Field></div>
      <Field label="Tools">
        <select {...input('tools')}>
          <option value="read-only">Every read-only tool</option>
          <option value="all">All tools</option>
          <option value="list">Only these tools</option>
        </select>
      </Field>
      {values.tools === 'list' ? <Field label="Tool names" hint="Separated by commas.">
        <input {...input('toolList')} placeholder="web_search, web_fetch, read_file" required />
      </Field> : <span />}
      <div className="wide"><Field label="Instructions" hint="Its role and how to work. It cannot contact you or see your messages.">
        <textarea rows={6} {...input('instructions')} required maxLength={8000} />
      </Field></div>
    </div>
  </EditorForm>;
}

// Settings, Subagents: delegation on or off, and per subagent whether Orion
// may use it, its model and its budget. Personal ones can be added here or as
// Markdown files in the subagents folder.
export function SubagentsSettings({ providers, onError }) {
  const request = useLoader(api.subagents.view);
  const { data, error, setData } = request;
  const [expanded, setExpanded] = useState(null);
  const [creating, setCreating] = useState(false);
  if (!data) return error ? <LoadError request={request} label="subagents" /> : <p className="page-note">Loading subagents…</p>;
  const save = settings => api.subagents.save(settings).then(setData);
  const report = promise => promise.catch(onError);
  const toggleRow = name => setExpanded(current => (current === name ? null : name));
  const newButton = !creating && <Button small icon="plus" onClick={() => { setCreating(true); setExpanded(null); }}>New subagent</Button>;
  return <>
    <SettingsGroup title="Delegation">
      <Toggle label="Let Orion use subagents" checked={data.enabled}
        description="Your bot can assign a specific job to a helper and use its report. You can also invite your own bots by typing @ in a message."
        onChange={enabled => report(save({ ...settingsFrom(data), enabled }))} />
    </SettingsGroup>
    <SettingsGroup id="settings-subagents" title="Subagents" action={newButton}
      description="Choose which helpers your bots can use. Your usual approvals apply.">
      {creating && <SubagentCreator onCreated={view => { setData(view); setCreating(false); }} onCancel={() => setCreating(false)} />}
      {data.profiles.map(profile => <SubagentRow key={profile.name} profile={profile} limits={data.limits}
        expanded={expanded === profile.name} onExpand={() => toggleRow(profile.name)}
        onToggle={enabled => report(save(settingsFrom(data, profile.name, { enabled })))}
        onSave={change => save(settingsFrom(data, profile.name, change)).then(() => setExpanded(null))}
        onDelete={() => report(api.subagents.remove(profile.name).then(view => { setData(view); setExpanded(null); }))} />)}
    </SettingsGroup>
    {!data.enabled && <p className="page-warning">Automatic delegation is off. You can still invite bots with @.</p>}
    {data.warnings.map(warning => <p key={warning} className="page-warning">{warning}</p>)}
    <p className="page-note">Personal subagents are Markdown files in your subagents folder; edit them there to change their instructions or tools.{' '}
      <button type="button" onClick={() => api.openFolder('subagents').catch(onError)}>Open the folder</button></p>
    <datalist id="subagent-models">{knownModels(providers).map(model => <option key={model} value={model} />)}</datalist>
  </>;
}
