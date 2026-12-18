import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { LogoMark } from './Logo.jsx';
import { CopyButton, Field } from './ui.jsx';
import { CheckResult, ModelChoices, ClaudeCodeNote } from './ProvidersSettings.jsx';
import { PALANTIR_HINT, presetModel, findPreset, hasResource, OTHER_PRESET } from '../../provider-presets.js';
import {
  FIRST_RUN_SERVICES, BLANK_CONNECTION, serviceOf, missingForCheck, checkFields, saveFields, checkPassed,
  NO_KEY_REQUEST, FIRST_RUN_MODES, DEFAULT_FIRST_RUN_MODE, PLANS_FIRST_NOTE,
} from './first-run-view.js';

const api = window.wingman;

// First run in three screens (#755, board M5): what Wingman is, connecting a
// model, and how much it asks. It takes the whole window until setup is
// done; "Set up in Settings instead" leaves it for the full provider form
// (Settings, Models), the path earlier releases had. Microsoft 365 and
// browser sign-ins are not part of it: they are offered when first needed.

function Steps({ at }) {
  return <div className="first-run-steps" role="img" aria-label={`Step ${at} of 3`}>
    {[1, 2, 3].map(step => <span key={step} className={step <= at ? 'on' : ''} />)}
  </div>;
}

// The screen's heading takes the keyboard when the screen changes, so a
// screen reader starts at the top of the new one.
function Heading({ children }) {
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <h1 id="first-run-title" ref={heading} tabIndex={-1}>{children}</h1>;
}

function WelcomeScreen({ onNext }) {
  return <>
    <LogoMark size={48} small={false} />
    <Heading>Welcome to Wingman</Heading>
    <p className="first-run-lead">Wingman is a general-purpose AI agent that works for you on this computer: research, admin, documents, and tasks on websites.</p>
    <ul className="first-run-list">
      <li><Icon name="folder" size={18} /><span>Files and folders you point it to<small>What you attach to a chat, or a folder you choose for it.</small></span></li>
      <li><Icon name="globe" size={18} /><span>Its own browser, beside the chat<small>You watch it work on websites and can take over at any time.</small></span></li>
      <li><Icon name="shield" size={18} /><span>It asks first<small>Wingman asks before it changes anything, until you choose otherwise.</small></span></li>
    </ul>
    <div className="first-run-actions">
      <button id="first-run-start" type="button" className="primary-button" onClick={onNext}>Get started</button>
    </div>
    <Steps at={1} />
  </>;
}

// Connect: a service, its key (and address or resource where it needs one),
// Test, a model. Continue saves the provider with what the check found
// (tool mode, system messages; #791) and makes it the default. savedId: the
// provider an earlier Continue saved (null: none yet), and onSaved(id) when
// one is: Back and Continue again edit it instead of adding a second one.
// FirstRun keeps it, because Back leaves this screen and forgets its own
// state (#997).
function ConnectScreen({ claudeCode, savedId, onSaved, onConnected, onNoKey, onBack, onSettings }) {
  const [values, setValues] = useState(BLANK_CONNECTION);
  const [check, setCheck] = useState(null);
  const [models, setModels] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const checks = useRef(0);
  const service = serviceOf(values.service);
  const preset = service.kind === 'api' ? findPreset(service.id) : null;

  const palantir = service.id === 'palantir';
  const foundry = palantir || service.id === 'envision-google';

  // Another service starts from nothing, so a key is never sent where it was not typed for.
  const chooseService = id => { checks.current++; setValues({ ...BLANK_CONNECTION, service: id, model: presetModel(findPreset(id)) }); setCheck(null); setModels(null); setError(''); };
  // The address or key changed: what an earlier check found no longer applies.
  const changeConnection = (key, value) => { checks.current++; setValues(previous => ({ ...previous, [key]: value })); setCheck(null); setModels(null); };

  // With a Google model, tests generation directly. The newest
  // check wins. Returns its result, or null.
  const runCheck = async (model = preset?.models || preset?.dialect === 'google' ? values.model.trim() : '') => {
    const number = ++checks.current;
    const missing = missingForCheck(values);
    if (missing) { setCheck({ error: missing }); return null; }
    setCheck({ running: model ? `Checking the connection with ${model}…` : 'Checking the connection…' });
    try {
      const result = await api.checkProvider(checkFields(values, model));
      if (number !== checks.current) return null;
      setCheck({ ...result, model });
      if (result.models?.length) setModels(result.models);
      return { ...result, model };
    } catch (problem) {
      if (number === checks.current) setCheck({ error: problem.message });
      return null;
    }
  };
  const pickModel = model => {
    setValues(previous => ({ ...previous, model }));
    setModels(null);
    if (service.kind === 'api') runCheck(model);
  };

  const submit = async event => {
    event.preventDefault();
    const model = values.model.trim();
    setError('');
    if (!model) { setError(foundry ? 'Enter the full Foundry model RID.' : 'Choose a model. Test lists the ones this service offers.'); return; }
    setSaving(true);
    try {
      let checked = check?.model === model && checkPassed(check) ? check : null;
      if (!checked && service.kind === 'api') {
        checked = await runCheck(model);
        if (!checkPassed(checked)) return;
      }
      const fields = saveFields(values, checked);
      if (savedId) fields.id = savedId;
      const saved = await api.saveProvider(fields);
      const provider = savedId ? saved.providers.find(entry => entry.id === savedId) : saved.providers.at(-1);
      if (!provider) throw new Error('The provider was not saved. Try again.');
      onSaved(provider.id);
      onConnected(await api.useModel(provider.id, model));
    } catch (problem) { setError(problem.message); }
    finally { setSaving(false); }
  };

  const checking = Boolean(check?.running);
  return <form onSubmit={submit} aria-labelledby="first-run-title">
    <Heading>Connect a model</Heading>
    <p className="first-run-lead">Wingman needs an AI model service to think with. Choose yours.</p>
    <div className="first-run-services" role="group" aria-label="Service">
      {FIRST_RUN_SERVICES.map(entry => <button key={entry.id} type="button" className="first-run-service" data-service={entry.id}
        aria-pressed={entry.id === values.service} onClick={() => chooseService(entry.id)}>{entry.name}</button>)}
    </div>
    {preset && <p className="first-run-hint">{preset.keyHint}</p>}
    {service.id === OTHER_PRESET && <p className="first-run-hint">Any OpenAI-compatible server: its address and a key for it.</p>}
    {service.kind === 'codex' && <p className="first-run-hint">Install Codex and run codex login on this computer. Wingman uses that sign-in. Test lists the available models.</p>}
    {service.kind === 'claude' && <div className="first-run-hint"><ClaudeCodeNote status={claudeCode} /></div>}
    <div className="first-run-fields">
      {hasResource(preset) && <Field label="Resource name" hint={`The name in your endpoint address, ${preset.apiUrl.replace('{resource}', 'name')}.`}>
        <input id="first-run-resource" value={values.resource} onChange={event => changeConnection('resource', event.target.value)} placeholder="my-resource" autoComplete="off" spellCheck={false} />
      </Field>}
      {service.id === 'envision' && <Field label="Envision query URL" hint="Paste the full HTTPS address, including the version. Wingman checks it before sending the token.">
        <input id="first-run-url" type="url" value={values.apiUrl} onChange={event => changeConnection('apiUrl', event.target.value)} autoComplete="off" spellCheck={false} />
      </Field>}
      {service.id === OTHER_PRESET && <Field label="Server address" hint="Its OpenAI-compatible base address. Most end in /v1.">
        <input id="first-run-url" type="url" value={values.apiUrl} onChange={event => changeConnection('apiUrl', event.target.value)} placeholder="https://example.com/v1" autoComplete="off" spellCheck={false} />
      </Field>}
      {preset?.customAddress && <Field label="Server address" hint={palantir ? PALANTIR_HINT : "Its Google-compatible base address, without /models. Most end in /v1beta."}>
        <input id="first-run-url" type="url" value={values.apiUrl} onChange={event => changeConnection('apiUrl', event.target.value)} placeholder={palantir ? "https://foundry.example.com" : "https://example.com/v1beta"} autoComplete="off" spellCheck={false} />
      </Field>}
      {service.kind === 'api' && !preset?.keyless && <Field label={foundry ? 'Foundry token' : 'Key'} hint="Kept on this computer, readable only by you. Sent only to this service.">
        <input id="first-run-key" type="password" value={values.apiKey} onChange={event => changeConnection('apiKey', event.target.value)} autoComplete="off" placeholder={foundry ? 'Paste the token' : 'Paste the key'} />
      </Field>}
    </div>
    <div className="check-row first-run-check">
      <button id="first-run-test" type="button" className="outline-button" disabled={checking} onClick={() => runCheck()}>{checking ? 'Testing…' : 'Test'}</button>
      <CheckResult check={check} />
    </div>
    <div className="field first-run-model"><label htmlFor="first-run-model">Model</label>
      {preset?.models ? <>
        <select id="first-run-model" value={values.model} onChange={event => changeConnection('model', event.target.value)}>
          {preset.models.map(model => <option key={model}>{model}</option>)}
        </select>
        <small>Text only. Tools use the text bridge. Test sends “Reply with OK” to this model.</small>
      </> : <>
      <input id="first-run-model" value={values.model} onChange={event => {
        checks.current++; setCheck(null);
        setValues(previous => ({ ...previous, model: event.target.value }));
      }}
        placeholder={foundry ? 'Model RID' : models ? 'Type to search the list' : 'Model ID'} autoComplete="off" spellCheck={false} />
      {models && <ModelChoices models={models} filter={values.model} onPick={pickModel} />}
      <small>{foundry ? 'Test checks streamed text and a simulated tool exchange for this RID.' : models ? 'Choose a model; Wingman then checks that it can use tools.' : 'Test lists the models, or type an ID.'}</small></>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="first-run-actions">
      <button id="first-run-continue" type="submit" className="primary-button" disabled={saving || checking}>{saving ? 'Connecting…' : 'Continue'}</button>
      <button type="button" className="outline-button" onClick={onBack}>Back</button>
      {service.kind === 'api' && <button id="first-run-no-key" type="button" className="text-button" onClick={onNoKey}>I don't have a key</button>}
    </div>
    <p className="first-run-foot"><button id="first-run-settings" type="button" className="text-button small-button" onClick={onSettings}>Set up in Settings instead</button></p>
    <Steps at={2} />
  </form>;
}

// "I don't have a key": what to ask whoever runs the model server for.
function NoKeyScreen({ onBack }) {
  return <>
    <Heading>Ask for access</Heading>
    <p className="first-run-lead">Wingman needs an AI model service. If someone runs one for you, send them this:</p>
    <pre id="first-run-request" className="first-run-copy">{NO_KEY_REQUEST}</pre>
    <p className="first-run-hint">When you have the address and the key, go back and choose your service, or Other server.</p>
    <div className="first-run-actions">
      <CopyButton text={NO_KEY_REQUEST} label="Copy" className="primary-button first-run-copy-button" />
      <button type="button" className="outline-button" onClick={onBack}>Back</button>
    </div>
    <Steps at={2} />
  </>;
}

// How much Wingman asks: Asks first is chosen for you (#751).
function AskScreen({ onFinish }) {
  const [mode, setMode] = useState(DEFAULT_FIRST_RUN_MODE);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState('');
  const finish = async () => {
    setFinishing(true); setError('');
    try { await onFinish(mode); } catch (problem) { setError(problem.message); setFinishing(false); }
  };
  return <>
    <Heading>How much should Wingman ask?</Heading>
    <p className="first-run-lead">You can change this for any chat from the message box.</p>
    <fieldset className="first-run-modes">
      <legend className="sr-only">How much Wingman asks</legend>
      {FIRST_RUN_MODES.map(entry => <label key={entry.id} className={`first-run-mode${entry.id === mode ? ' selected' : ''}`}>
        <input type="radio" name="first-run-mode" value={entry.id} checked={entry.id === mode} onChange={() => setMode(entry.id)} />
        <span><strong>{entry.label}</strong><small>{entry.description}</small></span>
      </label>)}
    </fieldset>
    <p id="first-run-plans-note" className="first-run-hint">{PLANS_FIRST_NOTE}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="first-run-actions">
      <button id="first-run-finish" type="button" className="primary-button" disabled={finishing} onClick={finish}>{finishing ? 'Starting…' : 'Start using Wingman'}</button>
    </div>
    <Steps at={3} />
  </>;
}

// providers: the providers view (its claudeCode says whether Claude Code is
// installed). onProvidersChanged(view) after Connect saved one; onFinish(mode)
// ends setup (a promise; its failure is shown); onUseSettings leaves for
// Settings, Models.
export function FirstRun({ providers, onProvidersChanged, onFinish, onUseSettings }) {
  const [screen, setScreen] = useState('welcome');
  const [savedId, setSavedId] = useState(null);
  const connected = view => { onProvidersChanged(view); setScreen('ask'); };
  return <main className="first-run" aria-labelledby="first-run-title" data-screen={screen}>
    <div className="first-run-card">
      {screen === 'welcome' && <WelcomeScreen onNext={() => setScreen('connect')} />}
      {screen === 'connect' && <ConnectScreen claudeCode={providers?.claudeCode} savedId={savedId} onSaved={setSavedId} onConnected={connected} onNoKey={() => setScreen('no-key')}
        onBack={() => setScreen('welcome')} onSettings={onUseSettings} />}
      {screen === 'no-key' && <NoKeyScreen onBack={() => setScreen('connect')} />}
      {screen === 'ask' && <AskScreen onFinish={onFinish} />}
    </div>
  </main>;
}
