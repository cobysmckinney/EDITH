import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { PageHeader, Toggle, Field, ConfirmButton, useLoader } from './ui.jsx';
import { ProvidersSettings } from './ProvidersSettings.jsx';
import { UpdatesSettings } from './UpdatesSettings.jsx';
import { LEARNING_MODE_LABELS } from './learning-view.js';

const api = window.edith;
const SECRET_FIELDS = new Set(['searchKey']);
// Endpoint, key and model belong to providers, edited in their own section.
const DISPLAY_ONLY = new Set(['keyConfigured', 'searchKeyConfigured', 'apiUrl', 'apiKey', 'model', 'toolMode']);

const SECTIONS = [
  ['providers', 'Model providers'], ['behavior', 'Behavior'], ['web', 'Web search'], ['context', 'Context and cost'],
  ['scheduling', 'Scheduling'], ['permissions', 'Permissions'], ['storage', 'Storage'], ['updates', 'Updates'],
];

function Section({ id, title, description, children }) {
  return <section id={`settings-${id}`} className="settings-section" aria-labelledby={`settings-${id}-title`}>
    <h2 id={`settings-${id}-title`}>{title}</h2>
    {description && <p>{description}</p>}
    <div className="settings-fields">{children}</div>
  </section>;
}

const DECISIONS = [['allow', 'Allow'], ['ask', 'Ask first'], ['deny', 'Block']];
const decisionTag = { allow: 'tag-sage', ask: 'tag-brass', deny: 'tag-rose' };

function Permissions({ onError }) {
  const { data, setData } = useLoader(api.permissions);
  const [rule, setRule] = useState({ tool: '', decision: 'allow', command: '', path: '', operation: '' });
  const [error, setError] = useState('');
  const change = (key, value) => setRule(previous => ({ ...previous, [key]: value }));
  const add = event => {
    event.preventDefault();
    setError('');
    api.addPermission(rule).then(next => { setData(next); setRule({ tool: '', decision: 'allow', command: '', path: '', operation: '' }); })
      .catch(problem => setError(problem.message));
  };
  const remove = index => api.removePermission(index).then(setData).catch(onError);
  return <Section id="permissions" title="Permissions" description="Rules for specific actions. The first matching rule wins. Block applies even when EDITH works without asking; choosing Always allow in an approval adds a rule here.">
    <div>
      {data?.rules.length ? data.rules.map((item, index) => <div className="rule-row" key={`${index}-${JSON.stringify(item)}`}>
        <div className="row-main">
          <span className={`tag ${decisionTag[item.decision] ?? ''}`}>{DECISIONS.find(([id]) => id === item.decision)?.[1] ?? item.decision}</span>
          <strong>{item.tool === '*' ? 'Any tool' : item.tool}</strong>
          {item.command && <code>command matches {item.command}</code>}
          {item.path && <code>path {item.path}</code>}
          {item.operation && <code>{item.operation}</code>}
        </div>
        <ConfirmButton className="text-button small-button" confirmLabel="Confirm remove" onConfirm={() => remove(index)}>Remove</ConfirmButton>
      </div>) : <p className="page-note">No rules yet. Without rules, the Confirm actions setting decides.</p>}
      {data?.warnings.map(warning => <p key={warning} className="form-error">{warning}</p>)}
    </div>
    <form className="rule-form" onSubmit={add} aria-label="Add a rule">
      <input value={rule.tool} onChange={event => change('tool', event.target.value)} placeholder="Tool, e.g. run_shell or *" aria-label="Tool" required />
      <input value={rule.path} onChange={event => change('path', event.target.value)} placeholder="Path, e.g. ~/Work/** (optional)" aria-label="Path pattern" />
      <select value={rule.decision} onChange={event => change('decision', event.target.value)} aria-label="Decision">
        {DECISIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <input value={rule.command} onChange={event => change('command', event.target.value)} placeholder="Command pattern, e.g. ^git status$ (optional)" aria-label="Command pattern" />
      <input value={rule.operation} onChange={event => change('operation', event.target.value)} placeholder="Computer operation, e.g. click (optional)" aria-label="Computer operation" />
      <button type="submit" className="outline-button">Add rule</button>
      {error && <p className="form-error wide" role="alert">{error}</p>}
    </form>
  </Section>;
}

function Storage({ onError }) {
  const { data } = useLoader(api.diagnostics);
  const open = name => api.openFolder(name).catch(onError);
  const logSize = data ? `${(data.logs.bytes / 1_048_576).toFixed(1)} MB in ${data.logs.files} ${data.logs.files === 1 ? 'file' : 'files'}` : '';
  return <Section id="storage" title="Storage" description="Everything EDITH keeps lives in your .edith folder. The event log and debug packs hold metadata only: no conversation text, arguments or keys.">
    <div className="folder-list">
      {[['memory', 'Memory'], ['skills', 'Skills'], ['attachments', 'Attachments'], ['runs', 'Scheduled run reports'], ['logs', 'Event log'], ['debug', 'Debug packs']]
        .map(([name, label]) => <button key={name} type="button" className="outline-button small-button" onClick={() => open(name)}><Icon name="folder" size={14} /> {label}</button>)}
    </div>
    {data && <p className="page-note">Event log: {logSize}, kept for 30 days. Debug packs: {data.packs.length} saved; EDITH adds one whenever something goes wrong.</p>}
  </Section>;
}

export function SettingsPanel({ initial, onSave, onEditGuidance, providers, onProvidersChanged, onUseModel, onStartTour, saving, error, onError }) {
  const [values, setValues] = useState(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (initial) setValues({ ...initial, searchKey: '' }); }, [initial]);
  const change = (key, value) => { setSaved(false); setValues(previous => ({ ...previous, [key]: value })); };
  const submit = event => {
    event.preventDefault();
    const changes = Object.fromEntries(Object.entries(values).filter(([key, value]) =>
      !DISPLAY_ONLY.has(key) && (SECRET_FIELDS.has(key) ? value !== '' : value !== initial?.[key])));
    onSave(changes).then(ok => setSaved(ok !== false));
  };
  const jump = id => event => { event.preventDefault(); document.getElementById(`settings-${id}`)?.scrollIntoView({ block: 'start' }); };

  return <main className="page" aria-label="Settings">
    <PageHeader title="Settings" description="Which models and accounts EDITH uses, what it may do without asking, and where it keeps things." />
    {!values ? <p className="page-note">Loading settings…</p> : <div className="settings-layout">
      <nav className="settings-toc" aria-label="Settings sections">
        {SECTIONS.map(([id, label]) => <a key={id} href={`#settings-${id}`} onClick={jump(id)}>{label}</a>)}
      </nav>
      <div>
        <ProvidersSettings view={providers} onChanged={onProvidersChanged} onUse={onUseModel} onError={onError} />
        <form id="settings-form" onSubmit={submit}>
          <Section id="behavior" title="Behavior" description="How EDITH uses tools and keeps your work safe.">
            <Toggle label="Confirm actions" description="Ask before anything that changes files, runs commands or uses the computer. Rules under Permissions refine this."
              checked={values.confirmTools} onChange={value => change('confirmTools', value)} />
            <Toggle label="Session recovery" description="Save checkpoints so interrupted work can be resumed."
              checked={values.recoveryEnabled} onChange={value => change('recoveryEnabled', value)} />
            <Toggle label="Use AGENTS.md" description="Include this workspace's instructions with every request."
              checked={values.agentsEnabled} onChange={value => change('agentsEnabled', value)} />
            {values.learningMode && <Field label="Learn from my work" hint="After multi-step tasks EDITH reviews what it did and saves reusable skills. Review and undo them on the Skills page.">
              <select value={values.learningMode} onChange={event => change('learningMode', event.target.value)}>
                {Object.entries(LEARNING_MODE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </Field>}
            <div><button type="button" className="outline-button small-button" onClick={onEditGuidance}><Icon name="pencil" size={14} /> Edit AGENTS.md</button></div>
          </Section>

          <Section id="web" title="Web search" description="Where web_search looks things up. Pages are read directly either way.">
            <Field label="Search provider">
              <select value={values.searchProvider} onChange={event => change('searchProvider', event.target.value)}>
                <option value="duckduckgo">DuckDuckGo (no key needed)</option>
                <option value="brave">Brave Search API</option>
                <option value="tavily">Tavily</option>
                <option value="searxng">SearXNG (your instance)</option>
              </select>
            </Field>
            {['brave', 'tavily'].includes(values.searchProvider) && <Field label="Search API key">
              <input type="password" value={values.searchKey} onChange={event => change('searchKey', event.target.value)}
                placeholder={values.searchKeyConfigured ? 'Saved. Leave blank to keep it.' : 'Enter the provider key'} autoComplete="off" />
            </Field>}
            {values.searchProvider === 'searxng' && <Field label="SearXNG address">
              <input type="url" value={values.searchUrl} onChange={event => change('searchUrl', event.target.value)} placeholder="https://search.example.org" />
            </Field>}
          </Section>

          <Section id="context" title="Context and cost" description="How long conversations are kept within the model's limits, and how usage is counted.">
            <Field label="When a conversation gets long">
              <select value={values.compaction} onChange={event => change('compaction', event.target.value)}>
                <option value="model">Summarize older messages with the model</option>
                <option value="deterministic">Keep a plain record without asking the model</option>
              </select>
            </Field>
            <Field label="Context window" hint="In tokens, if you know your model's limit. Leave empty to use a character budget.">
              <input inputMode="numeric" value={values.contextTokens} onChange={event => change('contextTokens', event.target.value)} placeholder="200000" />
            </Field>
            <Toggle label="Ask for token counts" description="Needed for usage totals on most providers. Turn off if your gateway rejects stream_options."
              checked={values.streamUsage} onChange={value => change('streamUsage', value)} />
            <div className="field"><span>Prices, in dollars per million tokens</span>
              <div className="price-grid">
                <input inputMode="decimal" value={values.priceInput} onChange={event => change('priceInput', event.target.value)} placeholder="Input" aria-label="Input price" />
                <input inputMode="decimal" value={values.priceCachedInput} onChange={event => change('priceCachedInput', event.target.value)} placeholder="Cached input" aria-label="Cached input price" />
                <input inputMode="decimal" value={values.priceOutput} onChange={event => change('priceOutput', event.target.value)} placeholder="Output" aria-label="Output price" />
              </div>
              <small>Optional. Used only for the estimates in Activity.</small>
            </div>
          </Section>

          <Section id="scheduling" title="Scheduling">
            <Toggle label="Run scheduled tasks while EDITH is open" description="Turn off to leave them to npm start scheduler, or to pause them all."
              checked={values.schedulerEnabled} onChange={value => change('schedulerEnabled', value)} />
          </Section>

          <div className="settings-actions">
            {error ? <p className="form-error" role="alert">{error}</p> : saved && <p className="form-ok" role="status">Settings saved.</p>}
            <button type="submit" className="primary-button" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
          </div>
        </form>
        <Permissions onError={onError} />
        <Storage onError={onError} />
        <UpdatesSettings onError={onError} onStartTour={onStartTour} />
      </div>
    </div>}
  </main>;
}
