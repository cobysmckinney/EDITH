import React, { useEffect, useState } from 'react';
import { latestOnly } from './latest-only.js';
import { Icon } from './Icons.jsx';
import { Field, ConfirmButton, Toggle, SettingsGroup, SettingRow, MODE_LABEL, providerOff, offUntilLabel, savedWindow } from './ui.jsx';
import { PALANTIR_HINT, presetConnection, ENVISION_TIMEOUT_SECONDS, ENVISION_ADDED_MODELS, isEnvisionModelName, PROVIDER_PRESETS, OTHER_PRESET, DEFAULT_TOOL_MODE, formKey, presetModel, findPreset, presetForProvider, hasResource, presetAddress, resourceOf, needsToolCheck } from '../../provider-presets.js';
import { profileView } from '../../model-profiles.js';

const api = window.wingman;
const FIRST_PRESET = PROVIDER_PRESETS[0];
const BLANK = { timeoutSeconds: String(ENVISION_TIMEOUT_SECONDS), envisionModels: [], kind: 'api', service: FIRST_PRESET.id, name: '', apiUrl: FIRST_PRESET.apiUrl, resource: '', apiKey: '', toolMode: FIRST_PRESET.toolMode, model: '', contextTokens: '', profile: '' };
const SHOWN_MODELS = 200;

// The form's values for a saved provider, or a new one.
function initialValues(provider) {
  if (!provider) return BLANK;
  const model = provider.models[0] ?? '';
  const service = (provider.kind ?? 'api') === 'api' ? presetForProvider(provider) : OTHER_PRESET;
  return { ...BLANK, ...provider, service, resource: resourceOf(findPreset(service), provider.apiUrl),
    apiKey: '', timeoutSeconds: String(provider.timeoutSeconds ?? ENVISION_TIMEOUT_SECONDS), envisionModels: provider.addedModels ?? [], model, contextTokens: windowOf(provider, model), profile: provider.profile ?? '' };
}

function windowOf(provider, model) {
  const tokens = provider?.windows?.[model];
  return Number.isInteger(tokens) ? String(tokens) : '';
}

const checkFailed = check => Boolean(check.error || check.reachable === false || check.auth === 'rejected');

// An Envision provider's models: the built-in ones, then the names added to
// it. A name is added only once a query with it answers (Wingman checks it
// again on save unless this check just did).
function EnvisionModels({ preset, values, provider, checking, onChange, onCheck }) {
  const [name, setName] = useState('');
  const [problem, setProblem] = useState('');
  const added = values.envisionModels;
  const add = async () => {
    const typed = name.trim().replace(/ +/g, ' ');
    setProblem('');
    if (!isEnvisionModelName(typed)) { setProblem('Use up to 64 letters and digits, with single spaces, periods, hyphens, underscores or parentheses.'); return; }
    if (preset.models.includes(typed) || added.includes(typed)) { onChange({ model: typed }); setName(''); return; }
    if (added.length >= ENVISION_ADDED_MODELS) { setProblem(`Remove a model first: at most ${ENVISION_ADDED_MODELS} can be added.`); return; }
    const result = await onCheck(typed);
    if (!result || checkFailed(result)) return;
    onChange({ envisionModels: [...added, typed], model: typed, contextTokens: windowOf(provider, typed) }, true);
    setName('');
  };
  const remove = model => onChange({ envisionModels: added.filter(entry => entry !== model), ...(values.model === model ? { model: preset.models[0] } : {}) });
  return <>
    <select id="provider-model" value={values.model} onChange={event => onChange({ model: event.target.value, contextTokens: windowOf(provider, event.target.value) })}>
      {[...preset.models, ...added].map(model => <option key={model}>{model}</option>)}
    </select>
    <div className="model-row">
      <input value={name} onChange={event => setName(event.target.value)} placeholder="Another model's exact name" aria-label="Model to add" autoComplete="off" spellCheck={false}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} />
      <button type="button" className="outline-button" disabled={checking || !name.trim()} onClick={add}>Add model</button>
    </div>
    {problem && <p className="form-error" role="alert">{problem}</p>}
    {added.length > 0 && <div className="envision-models" aria-label="Added models">
      {added.map(model => <span key={model} className="tag">{model}
        <button type="button" className="text-button small-button" aria-label={`Remove ${model}`} onClick={() => remove(model)}>Remove</button></span>)}
    </div>}
    <small>Text only. Replies arrive all at once. Tools use the text bridge. Wingman shortens messages to fit the 256 KiB request limit. Sampling settings and output limits do not apply. Add model sends “Reply with OK” to check the name.</small>
  </>;
}

// Setup and Settings check different fields. Both discard replies as soon as
// the connection changes, even if no replacement check has started yet.
// Typing a model filters the current list, so only that edit keeps it.
export function useProviderCheck() {
  const [requests] = useState(latestOnly);
  const [check, setCheck] = useState(null);
  const [models, setModels] = useState(null);
  const resetCheck = field => {
    requests.start();
    setCheck(null);
    if (field !== 'model') setModels(null);
  };
  const testConnection = async (fields, running, missing) => {
    const newest = requests.start();
    if (missing) { setCheck({ error: missing }); return null; }
    setCheck({ running });
    try {
      const result = await api.checkProvider(fields);
      if (!newest()) return null;
      const checked = { ...result, model: fields.model };
      setCheck(checked);
      if (result.models?.length) setModels(result.models);
      return checked;
    } catch (problem) {
      if (newest()) setCheck({ error: problem.message });
      return null;
    }
  };
  return { check, checking: Boolean(check?.running), models, setModels, resetCheck, testConnection };
}

// What the connection check found, in one line.
export function CheckResult({ check }) {
  if (!check) return null;
  if (check.running) return <p className="check-result" role="status">{check.running}</p>;
  const failed = checkFailed(check);
  return <p className={failed ? 'form-error check-result' : 'form-ok check-result'} role={failed ? 'alert' : 'status'}>{check.error || check.message}</p>;
}

// The models a check listed, filtered by what the model field holds.
export function ModelChoices({ models, filter, onPick }) {
  const needle = filter.trim().toLowerCase();
  const matching = needle ? models.filter(model => model.toLowerCase().includes(needle)) : models;
  if (!models.length) return null;
  return <div className="model-choices" role="listbox" aria-label="Available models">
    {matching.slice(0, SHOWN_MODELS).map(model => <button key={model} type="button" role="option" aria-selected={model === filter} onClick={() => onPick(model)}>{model}</button>)}
    {!matching.length && <p className="model-choices-note">No listed model matches. You can still use this ID.</p>}
    {matching.length > SHOWN_MODELS && <p className="model-choices-note">{matching.length - SHOWN_MODELS} more: type to narrow the list.</p>}
  </div>;
}

// Claude Code is the user's own install (#811): the editor says whether it
// was found and, when not, how to get it.
export function ClaudeCodeNote({ status }) {
  if (status && !status.installed) return <div className="wide" role="status">
    <p className="form-error">{status.problem}</p>
    {status.setupUrl && <button type="button" className="outline-button small-button" onClick={() => api.openExternal(status.setupUrl).catch(() => {})}>How to install Claude Code</button>}
  </div>;
  return <p className="wide">Wingman uses your own Claude Code{status?.path ? <> ({status.path})</> : null} and its sign-in on this computer. Check the connection to list the available models. Wingman handles tool actions and permissions.</p>;
}

function ProviderEditor({ provider, onSaved, onCancel, useAfterSave, claudeCode }) {
  const [values, setValues] = useState(() => initialValues(provider));
  const { check, checking, models, setModels, resetCheck, testConnection } = useProviderCheck();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  // The person chose the tool mode: saving keeps it, with no check first.
  const [modeChosen, setModeChosen] = useState(false);
  const preset = values.kind === 'api' ? findPreset(values.service) : null;
  const envision = preset?.dialect === 'envision';
  const palantir = preset?.id === 'palantir';
  const foundry = palantir || preset?.id === 'envision-google';
  const google = preset?.dialect === 'google';
  // An address the person types: any OpenAI- or Google-compatible server.
  const typedAddress = !preset || preset.customAddress;
  const change = (key, value) => setValues(previous => ({ ...previous, [key]: value }));
  // Address, key or service changed: what an earlier check found no longer applies.
  const changeConnection = (key, value) => {
    resetCheck(key);
    change(key, value);
    if (foundry && !modeChosen) change('toolMode', preset.toolMode);
  };
  // An Azure resource's name is part of its address.
  const changeResource = resource => {
    setValues(previous => ({ ...previous, resource, apiUrl: presetAddress(findPreset(previous.service), resource) }));
    resetCheck();
  };
  const chooseService = service => {
    resetCheck();
    const next = findPreset(service);
    // A typed address stays while the choice is still one for a typed address.
    const typed = id => !findPreset(id) || findPreset(id).customAddress;
    setValues(previous => ({ ...previous, service, apiUrl: !typed(service) ? presetAddress(next, previous.resource) : typed(previous.service) ? previous.apiUrl : '',
      toolMode: next ? next.toolMode : DEFAULT_TOOL_MODE, model: presetModel(next), apiKey: '', profile: '', contextTokens: '',
      envisionModels: provider?.addedModels ?? [] }));
    setModeChosen(false);
  };
  const chooseKind = kind => {
    resetCheck();
    setValues(previous => ({ ...previous, kind, model: kind === 'api' ? presetModel(findPreset(previous.service)) : '', apiKey: '', contextTokens: '', profile: '', toolMode: kind === 'api' ? (findPreset(previous.service)?.toolMode ?? DEFAULT_TOOL_MODE) : 'bridge' }));
    setModeChosen(false);
  };
  // A keyless local server is sent a placeholder; a saved key is kept by
  // leaving it blank, while the address is still the one it was saved for.
  const keyToSend = () => formKey(values.apiKey, { preset, provider, apiUrl: values.apiUrl });
  const connectionFields = model => {
    const fields = { kind: values.kind, name: values.name || preset?.name || '', model: model ?? '' };
    if (values.kind === 'api') Object.assign(fields, presetConnection(preset, values.apiUrl), { apiKey: keyToSend() });
    if (envision) fields.timeoutSeconds = values.timeoutSeconds;
    if (provider) fields.id = provider.id;
    return fields;
  };
  const runCheck = async (model = values.model.trim(), capabilities = false) => {
    const fields = connectionFields(model);
    if (capabilities) fields.probe = 'capabilities';
    const running = capabilities ? 'Testing system instructions and a simulated tool exchange…'
      : !envision && model && values.kind === 'api' ? `Checking the connection and tool calls with ${model}…` : 'Checking the connection…';
    const result = await testConnection(fields, running);
    if (result?.toolMode) { change('toolMode', result.toolMode); setModeChosen(false); }
    return result;
  };
  const pickModel = model => {
    setValues(previous => ({ ...previous, model, contextTokens: windowOf(provider, model) }));
    setModels(null);
    if (values.kind === 'api') runCheck(model);
  };
  const submit = async event => {
    event.preventDefault();
    setError(''); setSaving(true);
    try {
      // A local server being added: native mode when the check finds native
      // tool calls get through; otherwise it keeps the text bridge.
      let toolMode = values.toolMode;
      // What the newest check of this model found about system messages
      // goes with the save (#791).
      let checked = check?.model === values.model.trim() ? check : null;
      if (values.kind === 'api' && needsToolCheck({ preset, provider, model: values.model, check, modeChosen })) {
        checked = await runCheck(values.model.trim());
        toolMode = checked?.toolMode ?? toolMode;
      }
      const fields = { ...connectionFields(values.model.trim()), toolMode };
      if (values.kind === 'api') fields.dialect ??= 'openai';
      if (envision) fields.envisionModels = values.envisionModels.join('\n');
      if (values.kind === 'api') { fields.contextTokens = values.contextTokens.trim(); fields.profile = values.profile; }
      if (values.kind === 'api' && typeof checked?.instructionRole === 'string') fields.instructionRole = checked.instructionRole;
      if (!fields.model) delete fields.model;
      const view = await api.saveProvider(fields);
      const saved = provider ? view.providers.find(entry => entry.id === provider.id) : view.providers.at(-1);
      await onSaved(view, useAfterSave && saved && fields.model ? { id: saved.id, model: fields.model } : null);
    } catch (problem) { setError(problem.message); }
    finally { setSaving(false); }
  };
  // The model profile (src/model-profiles.js): detected from the address
  // as typed, unless one is chosen.
  const profiles = profileView({ kind: values.kind, dialect: preset?.dialect, apiUrl: values.apiUrl, profile: values.profile || null });
  const keyHint = foundry ? 'Check connection tests streamed text, then tries a simulated tool call. It reads no files.'
    : envision ? 'Check connection sends “Reply with OK”. Test capabilities sends up to three prompts with a simulated file listing. It reads no files.'
    : preset?.keyless ? 'Not needed for this local server; leave it blank.'
    : 'Kept in your Wingman data folder, readable only by you. For a local server that needs none, enter any placeholder.';
  const nativeNote = check?.nativeTools === 'pass' ? 'The check found native tool calls work.' : check?.nativeTools === 'fail' ? 'The check found native tool calls do not get through.' : '';
  return <form className="editor" onSubmit={submit} aria-label={provider ? `Edit ${provider.name}` : 'Add a provider'}>
    <h2>{provider ? `Edit ${provider.name}` : 'Add a provider'}</h2>
    <div className="editor-grid">
      <Field label="Connection">
        <select value={values.kind} onChange={event => chooseKind(event.target.value)}>
          <option value="api">API endpoint and key</option><option value="codex">Codex — local ChatGPT sign-in</option><option value="claude">Claude Code — local sign-in</option>
        </select>
      </Field>
      {values.kind === 'api' && <Field label="Service" hint={preset ? preset.keyHint : 'Any OpenAI-compatible server: enter its address and key.'}>
        <select id="provider-service" value={values.service} onChange={event => chooseService(event.target.value)}>
          {PROVIDER_PRESETS.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          <option value={OTHER_PRESET}>Other (OpenAI-compatible)</option>
        </select>
      </Field>}
      {values.kind === 'codex' && <p className="wide">Install Codex and run codex login on this computer. Wingman uses that local sign-in. Check the connection to list the available models. Wingman handles tool actions and permissions.</p>}
      {values.kind === 'claude' && <ClaudeCodeNote status={claudeCode} />}
      <Field label="Name" hint="How it appears in the model picker.">
        <input value={values.name} onChange={event => change('name', event.target.value)} placeholder={preset?.name ?? (values.kind === 'api' ? 'My server' : '')} />
      </Field>
      {values.kind === 'api' && <>
      {envision && <div className="wide"><Field label="Envision query URL" hint="Paste the complete HTTPS address, including the version. Wingman verifies the address before sending your token.">
        <input type="url" value={values.apiUrl} onChange={event => changeConnection('apiUrl', event.target.value)} autoComplete="off" spellCheck={false} required />
      </Field></div>}
      {typedAddress && <div className="wide"><Field label="API endpoint" hint={palantir ? PALANTIR_HINT : google ? 'Google-compatible base URL, without /models. Most end in /v1beta.' : 'OpenAI-compatible base URL, without /chat/completions. Most end in /v1.'}>
        <input type="url" value={values.apiUrl} onChange={event => changeConnection('apiUrl', event.target.value)} placeholder={palantir ? 'https://foundry.example.com' : google ? 'https://example.com/v1beta' : 'https://example.com/v1'} required />
      </Field></div>}
      {hasResource(preset) && <div className="wide"><Field label="Resource name" hint={values.apiUrl ? `Endpoint: ${values.apiUrl}` : `The name in your endpoint address, ${preset.apiUrl.replace('{resource}', 'name')}.`}>
        <input value={values.resource} onChange={event => changeResource(event.target.value)} placeholder="my-resource" autoComplete="off" spellCheck={false}
          pattern="[A-Za-z0-9][A-Za-z0-9\-]{0,62}[A-Za-z0-9]" title="2 to 64 letters, digits and hyphens, starting and ending with a letter or digit." required />
      </Field></div>}
      <div className="wide"><Field label={foundry ? 'Foundry token' : envision ? 'Bearer token' : 'API key'} hint={keyHint}>
        <input type="password" value={values.apiKey} onChange={event => changeConnection('apiKey', event.target.value)} autoComplete="off"
          placeholder={provider?.keyConfigured && provider.apiUrl === values.apiUrl ? 'Saved. Leave blank to keep it.' : envision || foundry ? 'Paste the token' : preset?.keyless ? 'Not needed' : 'Paste the API key'} required={!provider?.keyConfigured && !preset?.keyless} />
      </Field></div>
      </>}
      <div className="wide check-row">
        <button type="button" className="outline-button" disabled={checking} onClick={() => runCheck()}>{checking ? 'Checking…' : 'Check connection'}</button>
        {envision && <button type="button" className="outline-button" disabled={checking}
          onClick={() => runCheck(values.model, true)}>Test capabilities</button>}
        <CheckResult check={check} />
      </div>
      <div className="field wide"><label htmlFor="provider-model">Model</label>
        {envision ? <EnvisionModels preset={preset} values={values} provider={provider} checking={checking}
          onCheck={model => runCheck(model)}
          onChange={(changes, checked = false) => {
            // A newly chosen model voids the last check, except the one that just added it.
            if (changes.model !== undefined && !checked) resetCheck('model');
            setValues(previous => ({ ...previous, ...changes }));
          }} />
        : <>
        <div className="model-row">
          <input id="provider-model" value={values.model} onChange={event => { changeConnection('model', event.target.value); change('contextTokens', windowOf(provider, event.target.value)); }}
            placeholder={foundry ? 'Model RID' : models ? 'Type to search the list' : 'Model ID'} autoComplete="off" required={foundry} />
        </div>
        {models && <ModelChoices models={models} filter={values.model} onPick={pickModel} />}
        <small>{foundry ? 'Check connection tests the entered model RID directly.' : models ? 'Choose a model; Wingman then checks its tool calls.' : provider ? 'Added to this provider’s recent models. Check the connection to list its models.' : 'Check the connection to list the models, or type an ID.'}</small></>}
      </div>
      {values.kind === 'api' && <>
      {envision ? <Field label="Query timeout (seconds)" hint="Allow 1 to 300 seconds for a complete reply. A shorter global request timeout still applies.">
        <input type="number" min="1" max="300" required value={values.timeoutSeconds} onChange={event => changeConnection('timeoutSeconds', event.target.value)} />
      </Field> : <Field label="Tool mode" hint={nativeNote || 'Text bridge works through any gateway; native function calling is faster where it gets through.'}>
        <select value={values.toolMode} onChange={event => { change('toolMode', event.target.value); setModeChosen(true); }}>
          <option value="native">Native function calling</option><option value="bridge">Text bridge</option>
        </select>
      </Field>}
      <Field label="Context window" hint={envision ? 'Tokens this model takes. Blank: Envision’s 256 KiB request limit decides.' : 'Tokens this model takes. Blank: what the server reports, else 32,000 assumed.'}>
        <input inputMode="numeric" value={values.contextTokens} onChange={event => change('contextTokens', event.target.value)} placeholder="Detected" aria-label="Context window in tokens" />
      </Field>
      {!envision && <Field label="Model profile" hint={`${profiles.description} It decides how Wingman lays out requests for this provider.`}>
        <select id="provider-profile" value={values.profile} onChange={event => change('profile', event.target.value)}>
          <option value="">Detected: {profiles.detectedLabel}</option>
          {profiles.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
        </select>
      </Field>}
      </>}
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
      description="Each new request goes to the next provider that serves the chosen model; a failing or rate-limited provider is skipped. Providers must use the same API dialect and tool mode."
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
  const addButton = editing !== 'new' && <button type="button" className="outline-button small-button add-provider" onClick={() => setEditing('new')}><Icon name="plus" size={14} /> Add a provider</button>;
  return <SettingsGroup id="settings-providers" title="Providers" action={addButton}
    description="The services Wingman can send your messages to. Switch providers below the message box.">
      {view.providers.map(provider => editing === provider.id
        ? <ProviderEditor key={provider.id} provider={provider} onSaved={saved} onCancel={() => setEditing(null)} claudeCode={view.claudeCode} />
        : <div key={provider.id} className="provider-row">
          <div className="row-main">
            <div className="row-title"><span>{provider.name}</span>
              {provider.id === view.active && <span className="tag tag-sage">In use</span>}
              {provider.id !== view.active && view.balance?.providers.some(entry => entry.id === provider.id) && <span className="tag tag-brass">Balancing</span>}
              <span className="tag">{MODE_LABEL[provider.toolMode]}</span>
              {provider.modelProfile && <span className="tag" title={`Model profile${provider.modelProfile.chosen ? ', chosen in Edit' : ', detected'}: ${provider.modelProfile.description}`}>{provider.modelProfile.label}</span>}
              {(!provider.kind || provider.kind === 'api') && !provider.keyConfigured && <span className="tag tag-rose">No key</span>}
              {provider.kind === 'claude' && view.claudeCode && !view.claudeCode.installed && <span className="tag tag-rose" title={view.claudeCode.problem}>Claude Code not installed</span>}
              {providerOff(provider) && <span className="tag tag-rose" title="It reported a usage limit. Wingman uses it again the next day.">Usage limit, off {offUntilLabel(provider)}</span>}
            </div>
            <div className="row-sub">{provider.kind === 'codex' ? 'Local Codex sign-in' : provider.kind === 'claude' ? (view.claudeCode?.installed === false ? 'Claude Code is not installed on this computer. Edit for how to get it' : 'Your Claude Code and its sign-in') : provider.dialect === 'envision' ? `Envision · ${provider.timeoutSeconds}s timeout` : provider.dialect === 'google' ? `Google API · ${provider.apiUrl}` : provider.apiUrl}{provider.id === view.active && view.model ? `, ${view.model}` : ''}{view.balance?.enabled && provider.catalogSize ? `, ${provider.catalogSize} models listed` : ''}</div>
          </div>
          <div className="provider-actions">
            {providerOff(provider) && <button type="button" className="outline-button small-button" title="Use it again now, for example after raising its limit"
              onClick={() => enable(provider.id)}>Re-enable</button>}
            {provider.id !== view.active && <button type="button" className="outline-button small-button" onClick={() => useFirstModel(provider)}>Use</button>}
            <button type="button" className="text-button small-button" onClick={() => setEditing(provider.id)}><Icon name="pencil" size={14} /> Edit</button>
            {provider.id !== view.active && <ConfirmButton className="text-button small-button" confirmLabel="Confirm delete" onConfirm={() => remove(provider.id)}>Delete</ConfirmButton>}
          </div>
        </div>)}
    {editing === 'new' && <ProviderEditor claudeCode={view.claudeCode} onSaved={saved} onCancel={view.providers.length ? () => setEditing(null) : null} useAfterSave={!view.providers.length} />}
    <BalancingSettings view={view} onChanged={onChanged} onError={onError} />
  </SettingsGroup>;
}

// One model whose server does not report its context window: the window in
// tokens, saved for that model in its provider.
function WindowRow({ item, onChanged, onError }) {
  const [tokens, setTokens] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const save = async event => {
    event.preventDefault();
    const value = Number(tokens.replace(/[\s,._]/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0) { setProblem('Enter the window in tokens, for example 131072.'); return; }
    setSaving(true); setProblem('');
    try { onChanged(await api.setModelWindow(item.providerId, item.model, value)); }
    catch (error) { setProblem(error.message); onError?.(error); }
    finally { setSaving(false); }
  };
  const assumed = (item.assumedTokens ?? 32_000).toLocaleString('en-US');
  return <SettingRow label={item.model} description={`${item.provider ? `On ${item.provider}. ` : ''}The server does not report it; Wingman assumes ${assumed} tokens.`}>
    <form className="window-form" onSubmit={save}>
      <input className="short-input" inputMode="numeric" value={tokens} onChange={event => setTokens(event.target.value)} placeholder={assumed}
        aria-label={`Context window of ${item.model} in tokens`} aria-invalid={problem ? true : undefined} />
      <button type="submit" className="outline-button small-button" disabled={saving || !tokens.trim()}>{saving ? 'Saving…' : 'Set context window'}</button>
    </form>
    {problem && <p className="form-error" role="alert">{problem}</p>}
  </SettingRow>;
}

// Context window (#742, board M6): the models the open chats found without a
// reported window. Never a message in the chat; the model picker marks them
// and links here.
export function ContextWindowSettings({ unknown = [], view, onChanged, onError }) {
  const open = unknown.filter(item => !savedWindow(view, item));
  if (!open.length) return null;
  return <SettingsGroup id="settings-context-window" title="Context window"
    description="How many tokens a model takes. A larger window lets Wingman keep more of your message history before it needs to shorten it.">
    {open.map(item => <WindowRow key={`${item.providerId}\n${item.model}`} item={item} onChanged={onChanged} onError={onError} />)}
  </SettingsGroup>;
}
