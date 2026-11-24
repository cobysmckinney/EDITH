import React, { useEffect, useState } from 'react';
import { Icon } from './Icons.jsx';
import { Field, ConfirmButton, Toggle, MODE_LABEL, providerOff, offUntilLabel } from './ui.jsx';

const api = window.edith;
const BLANK = { kind: 'api', name: '', apiUrl: '', apiKey: '', toolMode: 'native', model: '' };

function ProviderEditor({ provider, onSaved, onCancel, useAfterSave }) {
  const [values, setValues] = useState(provider ? { ...BLANK, ...provider, apiKey: '', model: provider.models[0] ?? '' } : BLANK);
  const [models, setModels] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const change = (key, value) => setValues(previous => ({ ...previous, [key]: value }));
  const browse = () => api.providerModels(provider.id).then(setModels, problem => setError(problem.message));
  const submit = async event => {
    event.preventDefault();
    setError(''); setSaving(true);
    try {
      const fields = { kind: values.kind, name: values.name, apiUrl: values.apiUrl, apiKey: values.apiKey, toolMode: values.toolMode, model: values.model.trim() };
      if (provider) fields.id = provider.id;
      if (!fields.model) delete fields.model;
      const view = await api.saveProvider(fields);
      const saved = provider ? view.providers.find(entry => entry.id === provider.id) : view.providers.at(-1);
      await onSaved(view, useAfterSave && saved && fields.model ? { id: saved.id, model: fields.model } : null);
    } catch (problem) { setError(problem.message); }
    finally { setSaving(false); }
  };
  return <form className="editor" onSubmit={submit} aria-label={provider ? `Edit ${provider.name}` : 'Add a provider'}>
    <h2>{provider ? `Edit ${provider.name}` : 'Add a provider'}</h2>
    <div className="editor-grid">
      <Field label="Connection">
        <select value={values.kind} onChange={event => setValues(previous => ({ ...previous, kind: event.target.value, model: '', apiKey: '', toolMode: event.target.value === 'api' ? 'native' : 'bridge' }))}>
          <option value="api">API endpoint and key</option><option value="codex">Codex — local ChatGPT sign-in</option><option value="claude">Claude Code — local sign-in</option>
        </select>
      </Field>
      {values.kind !== 'api' && <p className="wide">{values.kind === 'codex' ? 'Install Codex and run codex login on this computer.' : 'Sign in with Claude Code on this computer.'} EDITH uses that local sign-in. Save, then Browse to check available models. EDITH handles tool actions and permissions.</p>}
      <Field label="Name" hint="How it appears in the model picker.">
        <input value={values.name} onChange={event => change('name', event.target.value)} placeholder="OpenRouter" />
      </Field>
      {values.kind === 'api' && <><Field label="Tool mode" hint="Text bridge for gateways that drop tool calls, such as Gemini Enterprise.">
        <select value={values.toolMode} onChange={event => change('toolMode', event.target.value)}>
          <option value="native">Native function calling</option><option value="bridge">Text bridge</option>
        </select>
      </Field>
      <div className="wide"><Field label="API endpoint" hint="OpenAI-compatible base URL, without /chat/completions.">
        <input type="url" value={values.apiUrl} onChange={event => change('apiUrl', event.target.value)} placeholder="https://openrouter.ai/api/v1" required />
      </Field></div>
      <div className="wide"><Field label="API key" hint="Kept in your .edith folder, readable only by you. For a local server that needs none, enter any placeholder.">
        <input type="password" value={values.apiKey} onChange={event => change('apiKey', event.target.value)} autoComplete="off"
          placeholder={provider?.keyConfigured ? 'Saved. Leave blank to keep it.' : 'Enter an API key'} required={!provider?.keyConfigured} />
      </Field></div>
      </>}
      <div className="field wide"><label htmlFor="provider-model">Model</label>
        <div className="model-row">
          <input id="provider-model" value={values.model} onChange={event => change('model', event.target.value)} placeholder="Model ID" />
          {provider && values.kind === (provider.kind || 'api') && <button type="button" className="outline-button" onClick={browse}>Browse</button>}
        </div>
        {models && <div className="model-choices" role="listbox" aria-label="Available models">
          {models.map(model => <button key={model} type="button" onClick={() => { change('model', model); setModels(null); }}>{model}</button>)}
        </div>}
        <small>{provider ? 'Added to this provider’s recent models.' : 'Save first to browse this provider’s models; you can also type an ID.'}</small>
      </div>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="editor-actions">
      {onCancel && <button type="button" className="text-button" onClick={onCancel}>Cancel</button>}
      <button type="submit" className="primary-button" disabled={saving}>{saving ? 'Saving…' : useAfterSave ? 'Save and use' : 'Save provider'}</button>
    </div>
  </form>;
}

function balanceSummary(view) {
  const serving = view.balance?.providers ?? [];
  if (!view.model) return 'Choose a model to see which providers serve it.';
  if (serving.length > 1) return `${view.model} is balanced across ${serving.map(entry => entry.name).join(', ')}.`;
  return `Only one provider is known to serve ${view.model}. Refresh model lists, or add the model to another provider.`;
}

// Load balancing: the chosen model is spread across every saved API provider
// that lists it, moving to another provider when one fails or is rate limited.
function BalancingSettings({ view, onChanged, onError }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const apiProviders = view.providers.filter(provider => (provider.kind ?? 'api') === 'api');
  const run = async action => {
    setBusy(true); setNotice('');
    try {
      const { view: next, failed } = await action();
      onChanged(next);
      if (failed.length) setNotice(`Could not list models from ${failed.join(', ')}.`);
    } catch (problem) { onError(problem); }
    finally { setBusy(false); }
  };
  if (apiProviders.length < 2) return null;
  return <div className="balance-settings">
    <Toggle id="provider-balance" label="Load balance across providers" checked={view.balance?.enabled === true}
      description="Each new request goes to the next provider that serves the chosen model; a failing or rate-limited provider is skipped. Providers must use the same tool mode."
      onChange={enabled => run(() => api.setBalancing(enabled))} />
    {view.balance?.enabled && <div className="balance-status">
      <p>{balanceSummary(view)}</p>
      <button type="button" className="text-button small-button" disabled={busy} onClick={() => run(() => api.refreshProviderCatalogs())}>
        {busy ? 'Refreshing…' : 'Refresh model lists'}
      </button>
    </div>}
    {notice && <p className="form-error" role="alert">{notice}</p>}
  </div>;
}

// Model providers: API endpoints and local vendor sign-ins. The chat picker switches between them.
export function ProvidersSettings({ view, onChanged, onUse, onError }) {
  const [editing, setEditing] = useState(null);
  useEffect(() => { if (view && !view.providers.length) setEditing('new'); }, [view]);
  if (!view) return null;
  const saved = async (next, use) => {
    onChanged(next);
    setEditing(null);
    if (use) await onUse(use.id, use.model);
  };
  const remove = id => api.deleteProvider(id).then(onChanged, onError);
  const enable = id => api.enableProvider(id).then(onChanged, onError);
  const useFirstModel = provider => provider.models[0] ? onUse(provider.id, provider.models[0]) : setEditing(provider.id);
  return <section id="settings-providers" className="settings-section" aria-labelledby="settings-providers-title">
    <h2 id="settings-providers-title">Model providers</h2>
    <p>The services EDITH can send your messages to. Switch between them from the model picker in the chat.</p>
    <div className="provider-list">
      {view.providers.map(provider => editing === provider.id
        ? <ProviderEditor key={provider.id} provider={provider} onSaved={saved} onCancel={() => setEditing(null)} />
        : <div key={provider.id} className="provider-row">
          <div className="row-main">
            <div className="row-title"><span>{provider.name}</span>
              {provider.id === view.active && <span className="tag tag-sage">In use</span>}
              {provider.id !== view.active && view.balance?.providers.some(entry => entry.id === provider.id) && <span className="tag tag-brass">Balancing</span>}
              <span className="tag">{MODE_LABEL[provider.toolMode]}</span>
              {(!provider.kind || provider.kind === 'api') && !provider.keyConfigured && <span className="tag tag-rose">No key</span>}
              {providerOff(provider) && <span className="tag tag-rose" title="It reported a usage limit. EDITH uses it again the next day.">Usage limit, off {offUntilLabel(provider)}</span>}
            </div>
            <div className="row-sub">{provider.kind === 'codex' ? 'Local Codex sign-in' : provider.kind === 'claude' ? 'Local Claude Code sign-in' : provider.apiUrl}{provider.id === view.active && view.model ? `, ${view.model}` : ''}{view.balance?.enabled && provider.catalogSize ? `, ${provider.catalogSize} models listed` : ''}</div>
          </div>
          <div className="provider-actions">
            {providerOff(provider) && <button type="button" className="outline-button small-button" title="Use it again now, for example after raising its limit"
              onClick={() => enable(provider.id)}>Re-enable</button>}
            {provider.id !== view.active && <button type="button" className="outline-button small-button" onClick={() => useFirstModel(provider)}>Use</button>}
            <button type="button" className="text-button small-button" onClick={() => setEditing(provider.id)}><Icon name="pencil" size={14} /> Edit</button>
            {provider.id !== view.active && <ConfirmButton className="text-button small-button" confirmLabel="Confirm delete" onConfirm={() => remove(provider.id)}>Delete</ConfirmButton>}
          </div>
        </div>)}
    </div>
    {editing === 'new'
      ? <ProviderEditor onSaved={saved} onCancel={view.providers.length ? () => setEditing(null) : null} useAfterSave={!view.providers.length} />
      : <button type="button" className="outline-button small-button add-provider" onClick={() => setEditing('new')}><Icon name="plus" size={14} /> Add a provider</button>}
    <BalancingSettings view={view} onChanged={onChanged} onError={onError} />
  </section>;
}
