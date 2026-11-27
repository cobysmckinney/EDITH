import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Toggle, ConfirmButton, useLoader, SettingsGroup, SettingRow } from './ui.jsx';
import { ProvidersSettings } from './ProvidersSettings.jsx';
import { UpdatesSettings } from './UpdatesSettings.jsx';
import { SubagentsSettings } from './SubagentsSettings.jsx';
import { ConnectionsSettings } from './ConnectionsSettings.jsx';
import { DictationSettings } from './Dictation.jsx';
import { LEARNING_MODE_LABELS } from './learning-view.js';

const api = window.edith;

// One tab per area; only the chosen one is shown. Every change saves as it
// is made: toggles and choices at once, typed values when the field is left.
export const SETTINGS_TABS = [
  ['general', 'General', 'settings'],
  ['models', 'Models', 'layers'],
  ['subagents', 'Subagents', 'agents'],
  ['connections', 'Connections', 'link'],
  ['web', 'Web search', 'globe'],
  ['permissions', 'Permissions', 'shield'],
  ['system', 'Storage and updates', 'folder'],
];

function SettingsTabs({ tab, onTab }) {
  const select = id => () => onTab(id);
  const move = event => {
    const index = SETTINGS_TABS.findIndex(([id]) => id === tab);
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const [next] = SETTINGS_TABS[(index + step + SETTINGS_TABS.length) % SETTINGS_TABS.length];
    onTab(next);
    document.getElementById(`settings-tab-${next}`)?.focus();
  };
  return <nav className="settings-tabs" aria-label="Settings sections">
    <div role="tablist" aria-orientation="vertical" onKeyDown={move}>
      {SETTINGS_TABS.map(([id, label, icon]) => <button key={id} id={`settings-tab-${id}`} type="button" role="tab"
        aria-selected={tab === id} aria-controls={`settings-panel-${id}`} tabIndex={tab === id ? 0 : -1} onClick={select(id)}>
        <Icon name={icon} size={15} /> {label}
      </button>)}
    </div>
  </nav>;
}

// A typed value, saved when the field is left (or Enter is pressed) and
// only if it changed. Secrets are cleared after saving.
function TextSetting({ value, saved, onCommit, secret = false, ...input }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const commit = () => {
    if (secret ? draft === '' : draft === saved) return;
    onCommit(draft);
    if (secret) setDraft('');
  };
  return <input {...input} type={secret ? 'password' : input.type ?? 'text'} value={draft} autoComplete="off"
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }} />;
}

function GeneralSettings({ values, commit, onEditGuidance }) {
  return <>
    <SettingsGroup title="Safety" description="Rules for individual tools are under Permissions.">
      <Toggle label="Confirm actions" description="Ask before anything that changes files, runs commands or uses the computer."
        checked={values.confirmTools} onChange={value => commit({ confirmTools: value })} />
      <Toggle label="Session recovery" description="Save checkpoints so interrupted work can be resumed."
        checked={values.recoveryEnabled} onChange={value => commit({ recoveryEnabled: value })} />
    </SettingsGroup>
    <SettingsGroup title="Learning and instructions">
      {values.learningMode && <SettingRow label="Learn from my work" description="After multi-step tasks EDITH saves reusable skills and lasting facts as memories, and a bot updates its notebook from your chats with it. Review or undo them on the Skills, Memory and Bots pages.">
        <select value={values.learningMode} onChange={event => commit({ learningMode: event.target.value })} aria-label="Learn from my work">
          {Object.entries(LEARNING_MODE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </SettingRow>}
      <Toggle label="Use AGENTS.md" description="Include this workspace's instructions with every request."
        checked={values.agentsEnabled} onChange={value => commit({ agentsEnabled: value })} />
      <SettingRow label="Workspace instructions" description="Opens AGENTS.md in the current chat.">
        <button type="button" className="outline-button small-button" onClick={onEditGuidance}><Icon name="pencil" size={14} /> Edit</button>
      </SettingRow>
    </SettingsGroup>
    {values.maxWorkingChats !== undefined && <WindowSettings values={values} commit={commit} />}
    <SettingsGroup title="Scheduled tasks">
      <Toggle label="Run scheduled tasks while EDITH is open" description="Turn off to leave them to npm start scheduler, or to pause them all."
        checked={values.schedulerEnabled} onChange={value => commit({ schedulerEnabled: value })} />
    </SettingsGroup>
  </>;
}

const MAX_WORKING_CHOICES = Array.from({ length: 16 }, (_, index) => index + 1);
const ON_CLOSE_LABELS = { ask: 'Ask each time', background: 'Keep them working in the background', stop: 'Stop them and quit' };

// The window and its chats: these also change while chats are working.
function WindowSettings({ values, commit }) {
  return <SettingsGroup title="Working chats">
    <SettingRow label="Chats working at once" description="How many chats may run a task at the same time. Each one uses the model and may use the computer.">
      <select value={values.maxWorkingChats} onChange={event => commit({ maxWorkingChats: Number(event.target.value) })} aria-label="Chats working at once">
        {MAX_WORKING_CHOICES.map(count => <option key={count} value={count}>{count}</option>)}
      </select>
    </SettingRow>
    <SettingRow label="Closing the window while chats work" description="In the background they finish without a window, and EDITH closes when the last one ends.">
      <select value={values.onClose} onChange={event => commit({ onClose: event.target.value })} aria-label="Closing the window while chats work">
        {Object.entries(ON_CLOSE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </SettingRow>
    <Toggle label="Tell me when a chat finishes or needs me" description="While EDITH is not in front: flashes the taskbar and shows a notification with the chat's name."
      checked={values.notifyChats} onChange={value => commit({ notifyChats: value })} />
    <Toggle label="Keep the PC awake while chats work" disabled={values.keepAwakeFromEnvironment}
      description={values.keepAwakeFromEnvironment ? 'Set by EDITH_KEEP_AWAKE in the environment EDITH was started with.' : 'Stops idle sleep while a chat or scheduled task works. The screen may still turn off and lock.'}
      checked={values.keepAwake} onChange={value => commit({ keepAwake: value })} />
  </SettingsGroup>;
}

function ContextSettings({ values, saved, commit }) {
  return <>
    <SettingsGroup title="Long conversations">
      <SettingRow label="When a conversation gets long" description="How older messages are kept within the model's limit.">
        <select value={values.compaction} onChange={event => commit({ compaction: event.target.value })} aria-label="When a conversation gets long">
          <option value="model">Summarize with the model</option>
          <option value="deterministic">Keep a plain record</option>
        </select>
      </SettingRow>
      <SettingRow label="Context window" description="In tokens, if you know your model's limit. Empty uses a character budget.">
        <TextSetting inputMode="numeric" className="short-input" value={values.contextTokens} saved={saved.contextTokens}
          onCommit={value => commit({ contextTokens: value })} placeholder="200000" aria-label="Context window" />
      </SettingRow>
    </SettingsGroup>
    <SettingsGroup title="Usage and cost" description="Only used for the totals and estimates in Activity and Usage.">
      <Toggle label="Ask for token counts" description="Needed for usage totals on most providers. Turn off if your gateway rejects stream_options."
        checked={values.streamUsage} onChange={value => commit({ streamUsage: value })} />
      <SettingRow label="Prices" description="Dollars per million tokens: input, cached input, output.">
        <div className="price-grid">
          {[['priceInput', 'Input'], ['priceCachedInput', 'Cached'], ['priceOutput', 'Output']].map(([key, label]) =>
            <TextSetting key={key} inputMode="decimal" value={values[key]} saved={saved[key]} onCommit={value => commit({ [key]: value })}
              placeholder={label} aria-label={`${label} price`} />)}
        </div>
      </SettingRow>
    </SettingsGroup>
  </>;
}

function WebSettings({ values, saved, commit }) {
  const needsKey = ['brave', 'tavily'].includes(values.searchProvider);
  return <SettingsGroup title="Web search" description="Where web_search looks things up. Pages are read directly either way.">
    <SettingRow label="Search provider">
      <select value={values.searchProvider} onChange={event => commit({ searchProvider: event.target.value })} aria-label="Search provider">
        <option value="duckduckgo">DuckDuckGo (no key needed)</option>
        <option value="brave">Brave Search API</option>
        <option value="tavily">Tavily</option>
        <option value="searxng">SearXNG (your instance)</option>
      </select>
    </SettingRow>
    {needsKey && <SettingRow label="API key" description={values.searchKeyConfigured ? 'A key is saved. Enter a new one to replace it.' : 'Saved when you leave the field.'}>
      <TextSetting secret value="" saved="" onCommit={value => commit({ searchKey: value })}
        placeholder={values.searchKeyConfigured ? 'Saved' : 'Provider key'} aria-label="Search API key" />
    </SettingRow>}
    {values.searchProvider === 'searxng' && <SettingRow label="SearXNG address">
      <TextSetting type="url" value={values.searchUrl} saved={saved.searchUrl} onCommit={value => commit({ searchUrl: value })}
        placeholder="https://search.example.org" aria-label="SearXNG address" />
    </SettingRow>}
  </SettingsGroup>;
}

const DECISIONS = [['allow', 'Allow'], ['ask', 'Ask first'], ['deny', 'Block']];
const decisionTag = { allow: 'tag-sage', ask: 'tag-brass', deny: 'tag-rose' };
const BLANK_RULE = { tool: '', decision: 'allow', command: '', path: '', operation: '' };

function RuleForm({ onAdded, onCancel }) {
  const [rule, setRule] = useState(BLANK_RULE);
  const [error, setError] = useState('');
  const change = (key, value) => setRule(previous => ({ ...previous, [key]: value }));
  const add = event => {
    event.preventDefault();
    setError('');
    api.addPermission(rule).then(onAdded).catch(problem => setError(problem.message));
  };
  return <form className="editor" onSubmit={add} aria-label="Add a rule">
    <h2>Add a rule</h2>
    <div className="rule-form">
      <input value={rule.tool} onChange={event => change('tool', event.target.value)} placeholder="Tool, e.g. run_shell or *" aria-label="Tool" required />
      <select value={rule.decision} onChange={event => change('decision', event.target.value)} aria-label="Decision">
        {DECISIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <input className="wide" value={rule.path} onChange={event => change('path', event.target.value)} placeholder="Path, e.g. ~/Work/** (optional)" aria-label="Path pattern" />
      <input className="wide" value={rule.command} onChange={event => change('command', event.target.value)} placeholder="Command pattern, e.g. ^git status$ (optional)" aria-label="Command pattern" />
      <input className="wide" value={rule.operation} onChange={event => change('operation', event.target.value)} placeholder="Computer or browser operation, e.g. click (optional)" aria-label="Computer or browser operation" />
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      <button type="button" className="text-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button">Add rule</button>
    </div>
  </form>;
}

function Permissions({ onError }) {
  const { data, setData } = useLoader(api.permissions);
  const [adding, setAdding] = useState(false);
  const remove = index => api.removePermission(index).then(setData).catch(onError);
  return <SettingsGroup id="settings-permissions" title="Rules"
    description="The first matching rule wins. Block applies even when EDITH works without asking; Always allow in an approval adds a rule here."
    action={!adding && <button type="button" className="outline-button small-button" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> Add a rule</button>}>
    {adding && <RuleForm onAdded={next => { setData(next); setAdding(false); }} onCancel={() => setAdding(false)} />}
    {data?.rules.length ? data.rules.map((item, index) => <div className="rule-row" key={`${index}-${JSON.stringify(item)}`}>
      <div className="row-main">
        <span className={`tag ${decisionTag[item.decision] ?? ''}`}>{DECISIONS.find(([id]) => id === item.decision)?.[1] ?? item.decision}</span>
        <strong>{item.tool === '*' ? 'Any tool' : item.tool}</strong>
        {item.command && <code>command matches {item.command}</code>}
        {item.path && <code>path {item.path}</code>}
        {item.operation && <code>{item.operation}</code>}
      </div>
      <ConfirmButton className="text-button small-button" confirmLabel="Confirm remove" onConfirm={() => remove(index)}>Remove</ConfirmButton>
    </div>) : data && !adding && <p className="settings-empty">No rules yet. Without rules, Confirm actions (General) decides.</p>}
    {data?.warnings.map(warning => <p key={warning} className="form-error">{warning}</p>)}
  </SettingsGroup>;
}

const FOLDERS = [['memory', 'Memory'], ['skills', 'Skills'], ['subagents', 'Subagents'], ['attachments', 'Attachments'], ['runs', 'Scheduled run reports'], ['logs', 'Event log'], ['debug', 'Debug packs']];

function Storage({ onError }) {
  const { data } = useLoader(api.diagnostics);
  const open = name => api.openFolder(name).catch(onError);
  const logSize = data ? `${(data.logs.bytes / 1_048_576).toFixed(1)} MB in ${data.logs.files} ${data.logs.files === 1 ? 'file' : 'files'}` : '';
  return <SettingsGroup id="settings-storage" title="Storage"
    description="Everything EDITH keeps lives in your .edith folder. The event log and debug packs hold metadata only: no conversation text, arguments or keys.">
    <div className="folder-list">
      {FOLDERS.map(([name, label]) => <button key={name} type="button" className="outline-button small-button" onClick={() => open(name)}><Icon name="folder" size={14} /> {label}</button>)}
    </div>
    {data && <p className="settings-empty">Event log: {logSize}, kept for 30 days. Debug packs: {data.packs.length} saved; EDITH adds one whenever something goes wrong.</p>}
  </SettingsGroup>;
}

function SaveStatus({ saving, error, saved }) {
  if (error) return <p className="form-error settings-status" role="alert">{error}</p>;
  return <p className="settings-status" role="status" aria-live="polite">
    {saving ? 'Saving…' : saved ? <><Icon name="check" size={14} /> Saved</> : ''}
  </p>;
}

export function SettingsPanel({ initial, tab, onTab, onSave, onEditGuidance, providers, onProvidersChanged, onUseModel, onStartTour, saving, error, onError }) {
  const [values, setValues] = useState(null);
  const [saved, setSaved] = useState(false);
  const initialRef = useRef(initial);
  initialRef.current = initial;
  useEffect(() => { if (initial) setValues({ ...initial }); }, [initial]);
  useEffect(() => {
    if (!saved) return undefined;
    const timer = setTimeout(() => setSaved(false), 2500);
    return () => clearTimeout(timer);
  }, [saved]);
  // Shows the change at once; puts the saved value back if it is refused.
  const commit = async changes => {
    setSaved(false);
    setValues(previous => ({ ...previous, ...changes }));
    const ok = await onSave(changes);
    if (ok === false) setValues(previous => ({ ...previous, ...Object.fromEntries(Object.keys(changes).map(key => [key, initialRef.current?.[key] ?? previous[key]])) }));
    else setSaved(true);
  };
  const current = SETTINGS_TABS.find(([id]) => id === tab) ?? SETTINGS_TABS[0];
  const [id, label] = current;
  const settingsReady = Boolean(values);

  return <main className="page settings-page" aria-label="Settings">
    <PageHeader title="Settings"><SaveStatus saving={saving} error={error} saved={saved} /></PageHeader>
    <div className="settings-layout">
      <SettingsTabs tab={id} onTab={onTab} />
      <div id={`settings-panel-${id}`} className="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${id}`}>
        <h2 className="settings-panel-title">{label}</h2>
        {id === 'models' && <ProvidersSettings view={providers} onChanged={onProvidersChanged} onUse={onUseModel} onError={onError} />}
        {id === 'subagents' && <SubagentsSettings providers={providers} onError={onError} />}
        {id === 'connections' && <ConnectionsSettings onError={onError} />}
        {id === 'permissions' && <Permissions onError={onError} />}
        {id === 'system' && <><Storage onError={onError} /><UpdatesSettings onError={onError} onStartTour={onStartTour} /></>}
        {['general', 'models', 'web'].includes(id) && (!settingsReady ? <p className="page-note">Loading settings…</p> : <>
          {id === 'general' && <GeneralSettings values={values} commit={commit} onEditGuidance={onEditGuidance} />}
          {id === 'models' && <ContextSettings values={values} saved={initial} commit={commit} />}
          {id === 'web' && <WebSettings values={values} saved={initial} commit={commit} />}
        </>)}
        {id === 'general' && settingsReady && <DictationSettings onError={onError} />}
      </div>
    </div>
  </main>;
}
