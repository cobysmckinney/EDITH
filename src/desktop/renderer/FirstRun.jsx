import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { LogoMark } from './Logo.jsx';
import { inputsFor, useSubmission } from './EditorForm.jsx';
import { Button, FormError, CopyButton, Field } from './ui.jsx';
import { CheckResult, ModelPicker, ClaudeCodeNote, ProviderAddress, useModelQuery, useProviderCheck } from './ProvidersSettings.jsx';
import { presetModel, findPreset, hasResource, isOtherService, otherService, serviceMenuValue, OTHER_PRESET } from '../../provider-presets.js';
import {
  FIRST_RUN_SERVICES, BLANK_CONNECTION, serviceOf, missingForCheck, checkFields, saveFields, checkPassed, connectionAddress, modelQueryReady,
  NO_KEY_REQUEST, FIRST_RUN_MODES, DEFAULT_FIRST_RUN_MODE, PLANS_FIRST_NOTE,
} from './first-run-view.js';

const api = window.orion;

// First run in three screens (#755, board M5): what Orion is, connecting a
// model, and how much it asks. It takes the whole window until setup is
// done; "Set up in Settings instead" leaves it for the full provider form
// (Settings, Models), the path earlier releases had. Microsoft 365 and
// browser sign-ins are not part of it: they are offered when first needed.

// The screen's heading takes the keyboard when the screen changes, so a
// screen reader starts at the top of the new one.
function Heading({ children }) {
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <h1 id="first-run-title" ref={heading} tabIndex={-1}>{children}</h1>;
}

function WelcomeScreen({ onNext }) {
  return <>
    <Heading>Welcome to Orion</Heading>
    <p className="first-run-lead">Research a question, prepare a document or handle a task on the web.</p>
    <ul className="first-run-list">
      <li><Icon name="folder" />Attach files or choose a folder to work in.</li>
      <li><Icon name="globe" />Watch Orion browse and take over at any time.</li>
      <li><Icon name="shield" />Orion asks before making changes unless you choose otherwise.</li>
    </ul>
    <div className="first-run-actions">
      <Button id="first-run-start" variant="primary" onClick={onNext}>Get started</Button>
    </div>
  </>;
}

// The service, and for "Other" its API format: both formats are one choice.
function FirstRunService({ service, hint, onChoose }) {
  return <>
    <Field label="AI service" hint={hint}>
      <select id="first-run-service" value={serviceMenuValue(service)} onChange={event => onChoose(event.target.value)}>
        {FIRST_RUN_SERVICES.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
    </Field>
    {isOtherService(service) && <Field label="API format" hint="The request format the server speaks.">
      <select id="first-run-format" value={service === OTHER_PRESET ? 'openai' : 'google'} onChange={event => onChoose(otherService(event.target.value))}>
        <option value="openai">OpenAI-compatible (chat completions)</option>
        <option value="google">Google-compatible (Gemini API)</option>
      </select>
    </Field>}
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
  const { check, checking, models, resetCheck, testConnection } = useProviderCheck();
  const service = serviceOf(values.service);
  const preset = service.kind === 'api' ? findPreset(service.id) : null;

  const foundry = service.id === 'palantir' || service.id === 'envision-google';

  // Another service starts from nothing, so a key is never sent where it was
  // not typed for. Another API format for the same "Other" server keeps it.
  const chooseService = id => {
    resetCheck();
    setValues(previous => isOtherService(id) && isOtherService(previous.service) ? { ...previous, service: id }
      : { ...BLANK_CONNECTION, service: id, model: presetModel(findPreset(id)) });
    setError('');
  };
  // The models are listed as soon as the connection is complete.
  useModelQuery(modelQueryReady(values), JSON.stringify([values.service, connectionAddress(values), values.apiKey]),
    () => testConnection(checkFields(values, ''), 'Listing the models…'));
  const changeField = (key, value) => {
    resetCheck(key);
    setValues(previous => ({ ...previous, [key]: value }));
  };
  const connection = inputsFor(values, changeField);
  const changeModel = model => changeField('model', model);

  // Google and services with a fixed list test the given model directly.
  const runCheck = (model = preset?.models || preset?.dialect === 'google' ? values.model.trim() : '') =>
    testConnection(checkFields(values, model), model ? `Checking the connection with ${model}…` : 'Checking the connection…', missingForCheck(values));
  const pickModel = model => {
    setValues(previous => ({ ...previous, model }));
    if (service.kind === 'api' && model) runCheck(model);
  };

  const { submit, error, setError, saving } = useSubmission(async () => {
    const model = values.model.trim();
    if (!model) throw new Error(foundry ? 'Enter the full Foundry model RID.' : 'Choose a model. Test lists the ones this service offers.');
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
  });

  return <form onSubmit={submit} aria-labelledby="first-run-title">
    <Heading>Connect a model</Heading>
    <FirstRunService service={values.service} hint={preset?.keyHint} onChoose={chooseService} />
    {service.kind === 'codex' && <p className="first-run-hint">Install Codex and run codex login on this computer. Orion uses that sign-in. Test lists the available models.</p>}
    {service.kind === 'claude' && <div className="first-run-hint"><ClaudeCodeNote status={claudeCode} /></div>}
    <div className="first-run-fields">
      {hasResource(preset) && <Field label="Resource name" hint={`The name in your endpoint address, ${preset.apiUrl.replace('{resource}', 'name')}.`}>
        <input id="first-run-resource" {...connection('resource')} placeholder="my-resource" autoComplete="off" spellCheck={false} />
      </Field>}
      {service.kind === 'api' && <ProviderAddress setup preset={preset} id="first-run-url" {...connection('apiUrl')} />}
      {service.kind === 'api' && !preset?.keyless && <Field label={foundry ? 'Foundry token' : 'Key'} hint="Kept on this computer, readable only by you. Sent only to this service.">
        <input id="first-run-key" type="password" {...connection('apiKey')} autoComplete="off" placeholder={foundry ? 'Paste the token' : 'Paste the key'} />
      </Field>}
    </div>
    <div className="check-row wrap-row first-run-check">
      <Button id="first-run-test" disabled={checking} onClick={() => runCheck()}>{checking ? 'Testing…' : 'Test'}</Button>
      <CheckResult check={check} />
    </div>
    <div className="field first-run-model"><label htmlFor="first-run-model">Model</label>
      {preset?.models ? <>
        <select id="first-run-model" {...connection('model')}>
          {preset.models.map(model => <option key={model}>{model}</option>)}
        </select>
        <small>Text only. Tools use the text bridge. Test sends “Reply with OK” to this model.</small>
      </> : <>
      <ModelPicker id="first-run-model" models={models} value={values.model} querying={checking}
        placeholder={foundry ? 'Model RID' : 'Model ID'} onPick={pickModel} onChange={changeModel} />
      <small>{foundry ? 'Test checks streamed text and a simulated tool exchange for this RID.' : models?.length ? 'Choose a model; Orion then checks that it can use tools.'
        : modelQueryReady(values) ? 'Orion lists the models when the service answers. If it lists none, enter a model ID.'
        : 'Orion lists the models once the key is entered, or enter a model ID.'}</small></>}
    </div>
    <FormError>{error}</FormError>
    <div className="first-run-actions">
      <Button id="first-run-continue" type="submit" variant="primary" disabled={saving || checking}>{saving ? 'Connecting…' : 'Continue'}</Button>
      <Button onClick={onBack}>Back</Button>
      {service.kind === 'api' && <Button id="first-run-no-key" variant="text" onClick={onNoKey}>I don't have a key</Button>}
    </div>
    <p className="first-run-foot"><Button id="first-run-settings" variant="text" small onClick={onSettings}>Set up in Settings instead</Button></p>
  </form>;
}

// "I don't have a key": what to ask whoever runs the model server for.
function NoKeyScreen({ onBack }) {
  return <>
    <Heading>Ask for access</Heading>
    <p className="first-run-lead">Orion needs an AI model service. If someone runs one for you, send them this:</p>
    <pre id="first-run-request" className="first-run-copy">{NO_KEY_REQUEST}</pre>
    <p className="first-run-hint">When you have the address and the key, go back and choose your service, or Other server.</p>
    <div className="first-run-actions">
      <CopyButton text={NO_KEY_REQUEST} label="Copy" className="primary-button first-run-copy-button" />
      <Button onClick={onBack}>Back</Button>
    </div>
  </>;
}

// How much Orion asks: Asks first is chosen for you (#751).
function AskScreen({ onFinish }) {
  const [mode, setMode] = useState(DEFAULT_FIRST_RUN_MODE);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState('');
  const finish = async () => {
    setFinishing(true); setError('');
    try { await onFinish(mode); } catch (problem) { setError(problem.message); setFinishing(false); }
  };
  return <>
    <Heading>How much should Orion ask?</Heading>
    <p className="first-run-lead">You can change this below the message box whenever you need to.</p>
    <fieldset className="first-run-modes">
      <legend className="sr-only">How much Orion asks</legend>
      {FIRST_RUN_MODES.map(entry => <label key={entry.id} className={`first-run-mode${entry.id === mode ? ' selected' : ''}`}>
        <input type="radio" name="first-run-mode" value={entry.id} checked={entry.id === mode} onChange={() => setMode(entry.id)} />
        <span><strong>{entry.label}</strong><small>{entry.description}</small></span>
      </label>)}
    </fieldset>
    <p id="first-run-plans-note" className="first-run-hint">{PLANS_FIRST_NOTE}</p>
    <FormError>{error}</FormError>
    <div className="first-run-actions">
      <Button id="first-run-finish" variant="primary" disabled={finishing} onClick={finish}>{finishing ? 'Starting…' : 'Start using Orion'}</Button>
    </div>
  </>;
}

// providers: the providers view (its claudeCode says whether Claude Code is
// installed). onProvidersChanged(view) after Connect saved one; onFinish(mode)
// ends setup (a promise; its failure is shown); onUseSettings leaves for
// Settings, Models.
export function FirstRun({ providers, onProvidersChanged, onFinish, onUseSettings }) {
  const [screen, setScreen] = useState('welcome');
  const step = screen === 'welcome' ? 1 : screen === 'ask' ? 3 : 2;
  const [savedId, setSavedId] = useState(null);
  const connected = view => { onProvidersChanged(view); setScreen('ask'); };
  return <main className="first-run" aria-labelledby="first-run-title" data-screen={screen}>
    <div className="first-run-card">
      <div className="first-run-steps spread subtext"><LogoMark size={36} />Step {step} of 3</div>
      {screen === 'welcome' && <WelcomeScreen onNext={() => setScreen('connect')} />}
      {screen === 'connect' && <ConnectScreen claudeCode={providers?.claudeCode} savedId={savedId} onSaved={setSavedId} onConnected={connected} onNoKey={() => setScreen('no-key')}
        onBack={() => setScreen('welcome')} onSettings={onUseSettings} />}
      {screen === 'no-key' && <NoKeyScreen onBack={() => setScreen('connect')} />}
      {screen === 'ask' && <AskScreen onFinish={onFinish} />}
    </div>
  </main>;
}
