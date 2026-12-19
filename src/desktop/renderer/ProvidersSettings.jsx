import React, { useEffect, useState } from 'react';
import { latestOnly } from './latest-only.js';
import { EditorForm, inputsFor, useFields, useSubmission } from './EditorForm.jsx';
import { Button, FormError, Field, ConfirmButton, Toggle, SettingsGroup, SettingRow, MODE_LABEL, providerOff, offUntilLabel, savedWindow } from './ui.jsx';
import { PALANTIR_HINT, presetConnection, ENVISION_TIMEOUT_SECONDS, ENVISION_ADDED_MODELS, isEnvisionModelName, OFFERED_PRESETS, OTHER_PRESET, DEFAULT_TOOL_MODE, formKey, presetModel, findPreset, presetForProvider, hasResource, presetAddress, resourceOf, needsToolCheck,
  serviceMenu, serviceMenuValue, isOtherService, otherService, canQueryModels, sameAddress, editConnection } from '../../provider-presets.js';
import { profileView } from '../../model-profiles.js';

const api = window.orion;
const FIRST_PRESET = findPreset(OFFERED_PRESETS[0]);
// How long the form waits after the last change to the address or key
// before it lists the models on its own.
const QUERY_DELAY_MS = 700;
const MANUAL_MODEL = '\u0000manual';
const BLANK = { timeoutSeconds: String(ENVISION_TIMEOUT_SECONDS), envisionModels: [], kind: 'api', service: FIRST_PRESET.id, name: '', apiUrl: FIRST_PRESET.apiUrl, resource: '', apiKey: '', toolMode: FIRST_PRESET.toolMode, model: '', contextTokens: '', profile: '' };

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
// it. A name is added only once a query with it answers (Orion checks it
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
      <Button disabled={checking || !name.trim()} onClick={add}>Add model</Button>
    </div>
    <FormError>{problem}</FormError>
    {added.length > 0 && <div className="envision-models" aria-label="Added models">
      {added.map(model => <span key={model} className="tag">{model}
        <Button variant="text" small aria-label={`Remove ${model}`} onClick={() => remove(model)}>Remove</Button></span>)}
    </div>}
    <small>Text only. Replies arrive all at once. Tools use the text bridge. Orion shortens messages to fit the 256 KiB request limit. Sampling settings and output limits do not apply. Add model sends “Reply with OK” to check the name.</small>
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

// Lists the models on its own once the connection is complete (ready), and
// again whenever it changes (signature), after a short pause in typing.
// query: the listing check; it is not run for a connection that changed
// before the pause ended.
export function useModelQuery(ready, signature, query) {
  useEffect(() => {
    if (!ready) return undefined;
    const timer = setTimeout(query, QUERY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ready, signature]);
}

// The model: a dropdown of the listed models once a query found some, with
// "Enter a model ID" for one the list leaves out; a typed ID otherwise.
// A model that is not in the list (a saved one, say) shows as typed.
//   onPick(model): a model chosen from the list; onChange(text): typing.
export function ModelPicker({ id, models, value, querying, placeholder, required, onPick, onChange }) {
  const [manual, setManual] = useState(false);
  const listed = models?.length ? models : null;
  const typed = value.trim();
  if (listed && !manual && (!typed || listed.includes(typed))) {
    return <select id={id} value={typed} required={required}
      onChange={event => event.target.value === MANUAL_MODEL ? setManual(true) : onPick(event.target.value)}>
      <option value="">Choose a model ({listed.length} listed)</option>
      {listed.map(model => <option key={model} value={model}>{model}</option>)}
      <option value={MANUAL_MODEL}>Enter a model ID…</option>
    </select>;
  }
  return <div className="model-row">
    <input id={id} value={value} onChange={event => onChange(event.target.value)} placeholder={querying ? 'Listing the models…' : placeholder}
      autoComplete="off" spellCheck={false} required={required} />
    {listed && <Button variant="text" small onClick={() => { setManual(false); if (!listed.includes(typed)) onChange(''); }}>Choose from the list</Button>}
  </div>;
}

// The service menu, and for "Other" the API format beside it. Both "Other"
// formats are one menu choice (src/provider-presets.js).
//   current: the saved provider's service, listed even when no longer offered.
export function ServiceChoice({ id, label, hint, current, service, onChoose }) {
  return <>
    <Field label={label} hint={hint}>
      <select id={id} value={serviceMenuValue(service)} onChange={event => onChoose(event.target.value)}>
        {serviceMenu(current).map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
    </Field>
    {isOtherService(service) && <Field label="API format" hint="The request format the server speaks.">
      <select id={`${id}-format`} value={service === OTHER_PRESET ? 'openai' : 'google'} onChange={event => onChoose(otherService(event.target.value))}>
        <option value="openai">OpenAI-compatible (chat completions)</option>
        <option value="google">Google-compatible (Gemini API)</option>
      </select>
    </Field>}
  </>;
}

// Claude Code is the user's own install (#811): the editor says whether it
// was found and, when not, how to get it.
export function ClaudeCodeNote({ status }) {
  if (status && !status.installed) return <div className="wide" role="status">
    <p className="form-error">{status.problem}</p>
    {status.setupUrl && <Button small onClick={() => api.openExternal(status.setupUrl).catch(() => {})}>How to install Claude Code</Button>}
  </div>;
  return <p className="wide">Orion uses your own Claude Code{status?.path ? <> ({status.path})</> : null} and its sign-in on this computer. Check the connection to list the available models. Orion handles tool actions and permissions.</p>;
}

// Setup and Settings use the same address for the selected service.
// Presets with a fixed server or an Azure resource take no free-form URL.
export function ProviderAddress({ preset, setup, ...input }) {
  const envision = preset?.dialect === 'envision';
  if (preset && !envision && !preset.customAddress) return null;
  const palantir = preset?.id === 'palantir';
  const google = preset?.dialect === 'google';
  const hint = envision ? 'Paste the complete HTTPS address, including the version. Orion verifies the address before sending your token.'
    : palantir ? PALANTIR_HINT : google ? 'Google-compatible base URL, without /models. Most end in /v1beta.'
    : 'OpenAI-compatible base URL, without /chat/completions. Most end in /v1.';
  const placeholder = envision ? undefined : palantir ? 'https://foundry.example.com' : google ? 'https://example.com/v1beta' : 'https://example.com/v1';
  const field = <Field label={envision ? 'Envision query URL' : setup ? 'Server address' : 'API endpoint'} hint={hint}>
    <input type="url" {...input} autoComplete="off" spellCheck={false} placeholder={placeholder} required={!setup} />
  </Field>;
  return setup ? field : <div className="wide">{field}</div>;
}

function ProviderEditor({ provider, onSaved, onCancel, useAfterSave, claudeCode }) {
  const { values, setValues, change, input } = useFields(() => initialValues(provider));
  const { check, checking, models, resetCheck, testConnection } = useProviderCheck();
  // The person chose the tool mode: saving keeps it, with no check first.
  const [modeChosen, setModeChosen] = useState(false);
  const preset = values.kind === 'api' ? findPreset(values.service) : null;
  const envision = preset?.dialect === 'envision';
  const foundry = preset?.id === 'palantir' || preset?.id === 'envision-google';
  // Address, key or service changed: what an earlier check found no longer applies.
  const changeConnection = (key, value) => {
    resetCheck(key);
    setValues(previous => editConnection(previous, key, value));
    if (foundry && !modeChosen) change('toolMode', preset.toolMode);
  };
  const connection = inputsFor(values, changeConnection);
  // An Azure resource's name is part of its address.
  const changeResource = resource => {
    setValues(previous => ({ ...editConnection(previous, 'resource', resource), apiUrl: presetAddress(findPreset(previous.service), resource) }));
    resetCheck();
  };
  const chooseService = service => {
    resetCheck();
    const next = findPreset(service);
    // A typed address stays while the choice is still one for a typed address.
    const typed = id => !findPreset(id) || findPreset(id).customAddress;
    setValues(previous => {
      // Another format for the same "Other" server keeps its key and model.
      const sameServer = isOtherService(service) && isOtherService(previous.service);
      return { ...previous, service, apiUrl: !typed(service) ? presetAddress(next, previous.resource) : typed(previous.service) ? previous.apiUrl : '',
        toolMode: next ? next.toolMode : DEFAULT_TOOL_MODE, model: sameServer ? previous.model : presetModel(next), apiKey: sameServer ? previous.apiKey : '',
        profile: '', contextTokens: sameServer ? previous.contextTokens : '', envisionModels: provider?.addedModels ?? [] };
    });
    setModeChosen(false);
  };
  // The models are listed as soon as the connection is complete: a local
  // sign-in at once, an API service once it has an address and a key.
  const [savedService] = useState(() => provider && (provider.kind ?? 'api') === 'api' ? presetForProvider(provider) : '');
  const keySaved = Boolean(provider?.keyConfigured) && sameAddress(provider.apiUrl, values.apiUrl);
  const queryReady = values.kind !== 'api' || canQueryModels({ preset, apiUrl: values.apiUrl, apiKey: values.apiKey, keySaved });
  useModelQuery(queryReady, JSON.stringify([values.kind, values.service, values.apiUrl, values.apiKey]),
    () => testConnection(connectionFields(''), 'Listing the models…'));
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
    if (values.kind === 'api' && model) runCheck(model);
  };
  const submit = async () => {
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
  };
  // The model profile (src/model-profiles.js): detected from the address
  // as typed, unless one is chosen.
  const profiles = profileView({ kind: values.kind, dialect: preset?.dialect, apiUrl: values.apiUrl, profile: values.profile || null });
  const keyHint = foundry ? 'Check connection tests streamed text, then tries a simulated tool call. It reads no files.'
    : envision ? 'Check connection sends “Reply with OK”. Test capabilities sends up to three prompts with a simulated file listing. It reads no files.'
    : preset?.keyless ? 'Not needed for this local server; leave it blank.'
    : 'Kept in your Orion data folder, readable only by you. For a local server that needs none, enter any placeholder.';
  const nativeNote = check?.nativeTools === 'pass' ? 'The check found native tool calls work.' : check?.nativeTools === 'fail' ? 'The check found native tool calls do not get through.' : '';
  return <EditorForm onSubmit={submit} onCancel={onCancel} aria-label={provider ? `Edit ${provider.name}` : 'Add a provider'}
    savingLabel="Saving…" submitLabel={useAfterSave ? 'Save and use' : 'Save provider'}>
    <h2>{provider ? `Edit ${provider.name}` : 'Add a provider'}</h2>
    <div className="editor-grid">
      <Field label="Connection">
        <select value={values.kind} onChange={event => chooseKind(event.target.value)}>
          <option value="api">API endpoint and key</option><option value="codex">Codex — local ChatGPT sign-in</option><option value="claude">Claude Code — local sign-in</option>
        </select>
      </Field>
      {values.kind === 'api' && <ServiceChoice id="provider-service" label="Service" hint={preset ? preset.keyHint : 'Any OpenAI-compatible server: enter its address and key.'}
        current={savedService} service={values.service} onChoose={chooseService} />}
      {values.kind === 'codex' && <p className="wide">Install Codex and run codex login on this computer. Orion uses that local sign-in and lists its models. Orion handles tool actions and permissions.</p>}
      {values.kind === 'claude' && <ClaudeCodeNote status={claudeCode} />}
      <Field label="Name" hint="How it appears in the model picker.">
        <input {...input('name')} placeholder={preset?.name ?? (values.kind === 'api' ? 'My server' : '')} />
      </Field>
      {values.kind === 'api' && <>
      <ProviderAddress preset={preset} {...connection('apiUrl')} />
      {hasResource(preset) && <div className="wide"><Field label="Resource name" hint={values.apiUrl ? `Endpoint: ${values.apiUrl}` : `The name in your endpoint address, ${preset.apiUrl.replace('{resource}', 'name')}.`}>
        <input value={values.resource} onChange={event => changeResource(event.target.value)} placeholder="my-resource" autoComplete="off" spellCheck={false}
          pattern="[A-Za-z0-9][A-Za-z0-9\-]{0,62}[A-Za-z0-9]" title="2 to 64 letters, digits and hyphens, starting and ending with a letter or digit." required />
      </Field></div>}
      <div className="wide"><Field label={foundry ? 'Foundry token' : envision ? 'Bearer token' : 'API key'} hint={keyHint}>
        <input type="password" {...connection('apiKey')} autoComplete="off"
          placeholder={provider?.keyConfigured && provider.apiUrl === values.apiUrl ? 'Saved. Leave blank to keep it.' : envision || foundry ? 'Paste the token' : preset?.keyless ? 'Not needed' : 'Paste the API key'} required={!keySaved && !preset?.keyless} />
      </Field></div>
      </>}
      <div className="wide check-row wrap-row">
        <Button disabled={checking} onClick={() => runCheck()}>{checking ? 'Checking…' : 'Check connection'}</Button>
        {envision && <Button disabled={checking} onClick={() => runCheck(values.model, true)}>Test capabilities</Button>}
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
        <ModelPicker id="provider-model" models={models} value={values.model} querying={checking} required={foundry}
          placeholder={foundry ? 'Model RID' : 'Model ID'} onPick={pickModel}
          onChange={model => { changeConnection('model', model); change('contextTokens', windowOf(provider, model)); }} />
        <small>{foundry ? 'Check connection tests the entered model RID directly.' : models?.length ? 'Choose a model; Orion then checks its tool calls.'
          : queryReady ? 'Orion lists the models when the connection answers. If it lists none, enter a model ID.'
          : 'Orion lists the models once the address and key are entered, or enter a model ID.'}</small></>}
      </div>
      {values.kind === 'api' && <>
      {envision ? <Field label="Query timeout (seconds)" hint="Allow 1 to 300 seconds for a complete reply. A shorter global request timeout still applies.">
        <input type="number" min="1" max="300" required {...connection('timeoutSeconds')} />
      </Field> : <Field label="Tool mode" hint={nativeNote || 'Text bridge works through any gateway; native function calling is faster where it gets through.'}>
        <select value={values.toolMode} onChange={event => { change('toolMode', event.target.value); setModeChosen(true); }}>
          <option value="native">Native function calling</option><option value="bridge">Text bridge</option>
        </select>
      </Field>}
      <Field label="Context window" hint={envision ? 'Tokens this model takes. Blank: Envision’s 256 KiB request limit decides.' : 'Tokens this model takes. Blank: what the server reports, else 32,000 assumed.'}>
        <input inputMode="numeric" {...input('contextTokens')} placeholder="Detected" aria-label="Context window in tokens" />
      </Field>
      {!envision && <Field label="Model profile" hint={`${profiles.description} It decides how Orion lays out requests for this provider.`}>
        <select id="provider-profile" {...input('profile')}>
          <option value="">Detected: {profiles.detectedLabel}</option>
          {profiles.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
        </select>
      </Field>}
      </>}
    </div>
  </EditorForm>;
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
  const apiProviders = view.providers.filter(provider => (provider.kind ?? 'api') === 'api');
  const { run, saving: busy, error: notice, setError } = useSubmission(async action => {
    const { view: next, failed } = await action();
    onChanged(next);
    if (failed.length) setError(`Could not list models from ${failed.join(', ')}.`);
  }, onError);
  if (apiProviders.length < 2) return null;
  return <div className="balance-settings vstack">
    <Toggle id="provider-balance" label="Load balance across providers" checked={view.balance?.enabled === true} disabled={busy}
      description="Each new request goes to the next provider that serves the chosen model; a failing or rate-limited provider is skipped. Providers must use the same API dialect and tool mode."
      onChange={enabled => run(() => api.setBalancing(enabled))} />
    {view.balance?.enabled && <div className="balance-status spread">
      <p>{balanceSummary(view)}</p>
      <Button variant="text" small disabled={busy} onClick={() => run(() => api.refreshProviderCatalogs())}>
        {busy ? 'Refreshing…' : 'Refresh model lists'}
      </Button>
    </div>}
    <FormError>{notice}</FormError>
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
  const addButton = editing !== 'new' && <Button small className="add-provider" icon="plus" onClick={() => setEditing('new')}> Add a provider</Button>;
  return <SettingsGroup id="settings-providers" title="Providers" action={addButton}
    description="The services Orion can send your messages to. Switch providers below the message box.">
      {view.providers.map(provider => editing === provider.id
        ? <ProviderEditor key={provider.id} provider={provider} onSaved={saved} onCancel={() => setEditing(null)} claudeCode={view.claudeCode} />
        : <div key={provider.id} className="provider-row hstack">
          <div className="row-main">
            <div className="row-title hstack"><span>{provider.name}</span>
              {provider.id === view.active && <span className="tag tag-sage">In use</span>}
              {provider.id !== view.active && view.balance?.providers.some(entry => entry.id === provider.id) && <span className="tag tag-brass">Balancing</span>}
              <span className="tag">{MODE_LABEL[provider.toolMode]}</span>
              {provider.modelProfile && <span className="tag" title={`Model profile${provider.modelProfile.chosen ? ', chosen in Edit' : ', detected'}: ${provider.modelProfile.description}`}>{provider.modelProfile.label}</span>}
              {(!provider.kind || provider.kind === 'api') && !provider.keyConfigured && <span className="tag tag-rose">No key</span>}
              {provider.kind === 'claude' && view.claudeCode && !view.claudeCode.installed && <span className="tag tag-rose" title={view.claudeCode.problem}>Claude Code not installed</span>}
              {providerOff(provider) && <span className="tag tag-rose" title="It reported a usage limit. Orion uses it again the next day.">Usage limit, off {offUntilLabel(provider)}</span>}
            </div>
            <div className="row-sub">{provider.kind === 'codex' ? 'Local Codex sign-in' : provider.kind === 'claude' ? (view.claudeCode?.installed === false ? 'Claude Code is not installed on this computer. Edit for how to get it' : 'Your Claude Code and its sign-in') : provider.dialect === 'envision' ? `Envision · ${provider.timeoutSeconds}s timeout` : provider.dialect === 'google' ? `Google API · ${provider.apiUrl}` : provider.apiUrl}{provider.id === view.active && view.model ? `, ${view.model}` : ''}{view.balance?.enabled && provider.catalogSize ? `, ${provider.catalogSize} models listed` : ''}</div>
          </div>
          <div className="provider-actions">
            {providerOff(provider) && <Button small title="Use it again now, for example after raising its limit" onClick={() => enable(provider.id)}>Re-enable</Button>}
            {provider.id !== view.active && <Button small onClick={() => useFirstModel(provider)}>Use</Button>}
            <Button variant="text" small icon="pencil" onClick={() => setEditing(provider.id)}> Edit</Button>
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
  const { submit: save, saving, error: problem, setError } = useSubmission(async () => {
    const value = Number(tokens.replace(/[\s,._]/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0) { setError('Enter the window in tokens, for example 131072.'); return; }
    onChanged(await api.setModelWindow(item.providerId, item.model, value));
  }, onError);
  const assumed = (item.assumedTokens ?? 32_000).toLocaleString('en-US');
  return <SettingRow label={item.model} description={`${item.provider ? `On ${item.provider}. ` : ''}The server does not report it; Orion assumes ${assumed} tokens.`}>
    <form className="window-form wrap-row" aria-busy={saving} onSubmit={save}>
      <input className="short-input" inputMode="numeric" disabled={saving} value={tokens} onChange={event => setTokens(event.target.value)} placeholder={assumed}
        aria-label={`Context window of ${item.model} in tokens`} aria-invalid={problem ? true : undefined} />
      <Button type="submit" small disabled={saving || !tokens.trim()}>{saving ? 'Saving…' : 'Set context window'}</Button>
    </form>
    <FormError>{problem}</FormError>
  </SettingRow>;
}

// Context window (#742, board M6): the models the open chats found without a
// reported window. Never a message in the chat; the model picker marks them
// and links here.
export function ContextWindowSettings({ unknown = [], view, onChanged, onError, requested }) {
  const open = unknown.filter(item => !savedWindow(view, item));
  if (!open.length && !requested) return null;
  return <SettingsGroup id="settings-context-window" title="Context window"
    description="How many tokens a model takes. A larger window lets Orion keep more of your message history before it needs to shorten it.">
    {!open.length && <p className="subtext">No models need a window size right now. If a model doesn’t report its limit, you can enter it here.</p>}
    {open.map(item => <WindowRow key={`${item.providerId}\n${item.model}`} item={item} onChanged={onChanged} onError={onError} />)}
  </SettingsGroup>;
}
