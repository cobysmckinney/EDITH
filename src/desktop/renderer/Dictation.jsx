import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { ConfirmButton, SettingsGroup } from './ui.jsx';
import { startRecording } from './dictation-recorder.js';

const api = window.edith;
const POLL_MS = 500;
const megabytes = bytes => `${Math.round(bytes / 1_000_000)} MB`;
const clock = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

// The dictation model's state from main, polled while it downloads. Null
// until known, and always null where the app has no dictation (the website
// demo) or this computer cannot run it.
export function useDictationStatus(onError) {
  const [view, setView] = useState(null);
  const refresh = useCallback(() => (api.dictation ? api.dictation.status().then(setView, onError) : Promise.resolve()), [onError]);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    if (view?.phase !== 'downloading') return undefined;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [view?.phase, refresh]);
  const act = action => () => api.dictation[action]().then(setView, error => { onError(error); refresh(); });
  return { view: view?.supported ? view : null, download: act('download'), cancel: act('cancel'), remove: act('remove') };
}

// What dictation needs and the download's progress (the composer's prompt
// and Settings both show it).
export function DictationSetup({ view, onDownload, onCancel, onRemove }) {
  const { model, progress } = view;
  const percent = progress?.total ? Math.min(100, Math.floor((progress.received / progress.total) * 100)) : 0;
  return <div className="dictation-setup">
    <p>Dictation turns your speech into text on this computer with {model.name}; your voice never leaves it.
      {!view.installed && ` It needs a one-time ${megabytes(model.size)} download.`}</p>
    <small className="page-note">{model.license}{model.licenseUrl && <> (<a href={model.licenseUrl} onClick={event => { event.preventDefault(); api.openExternal(model.licenseUrl).catch(() => {}); }}>terms</a>)</>}.</small>
    {view.phase === 'downloading' && <div className="dictation-progress" role="status">
      <progress max={100} value={percent} aria-label="Download progress" />
      <span>{percent}% of {megabytes(model.size)}</span>
      <button type="button" className="outline-button small-button" onClick={onCancel}>Cancel</button>
    </div>}
    {view.phase === 'error' && <p className="form-error" role="alert">{view.error}</p>}
    {view.phase !== 'downloading' && !view.installed && <button type="button" className="primary-button small-button dictation-download" onClick={onDownload}>
      Download ({megabytes(model.size)})</button>}
    {view.installed && onRemove && <div className="update-row">
      <span className="tag tag-sage">Ready</span>
      <ConfirmButton className="outline-button small-button" confirmLabel={`Remove (frees ${megabytes(model.size)})`} onConfirm={onRemove}>Remove the model</ConfirmButton>
    </div>}
  </div>;
}

// Settings, General: download or remove the model.
export function DictationSettings({ onError }) {
  const { view, download, cancel, remove } = useDictationStatus(onError);
  if (!view) return null;
  return <SettingsGroup id="settings-dictation" title="Dictation" description="The microphone button beside the message box.">
    <DictationSetup view={view} onDownload={download} onCancel={cancel} onRemove={remove} />
  </SettingsGroup>;
}

// The composer's microphone. Click to start, click again to stop and put
// the words where the cursor is (onText); Escape throws the recording away.
// Before the model is downloaded, a click offers the download instead.
export function DictationButton({ disabled, onText, onError }) {
  const { view, download, cancel } = useDictationStatus(onError);
  const [phase, setPhase] = useState('idle'); // idle | starting | recording | transcribing
  const [offer, setOffer] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const recording = useRef(null);
  const button = useRef(null);
  const mounted = useRef(true);

  const finish = useCallback(async () => {
    const active = recording.current;
    if (!active) return;
    recording.current = null;
    setPhase('transcribing');
    try {
      const samples = await active.stop();
      if (samples.length) onText(await api.dictation.transcribe(samples));
    } catch (error) { onError(error); }
    setPhase('idle');
  }, [onText, onError]);
  const discard = useCallback(() => { recording.current?.cancel(); recording.current = null; setPhase('idle'); }, []);

  // A chat switch or closed composer ends the recording without using it.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; recording.current?.cancel(); }; }, []);
  useEffect(() => {
    if (phase !== 'recording') return undefined;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(() => setSeconds((Date.now() - started) / 1000), 250);
    const escape = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); discard(); } };
    window.addEventListener('keydown', escape, true);
    return () => { clearInterval(timer); window.removeEventListener('keydown', escape, true); };
  }, [phase, discard]);
  useEffect(() => { if (view?.installed) setOffer(false); }, [view?.installed]);
  useEffect(() => {
    if (!offer) return undefined;
    const close = event => { if (event.key === 'Escape') { setOffer(false); button.current?.focus(); } };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [offer]);

  if (!view) return null;
  const start = async () => {
    setPhase('starting');
    api.dictation.prepare().catch(() => {});
    try {
      const started = await startRecording({ maxSeconds: view.maxSeconds, onLevel: setLevel, onLimit: finish });
      // Gone while the microphone was opening: release it at once.
      if (!mounted.current) { started.cancel(); return; }
      recording.current = started;
      setPhase('recording');
    } catch (error) { onError(error); setPhase('idle'); }
  };
  const click = () => {
    if (!view.installed) { setOffer(open => !open); return; }
    if (phase === 'recording') finish();
    else if (phase === 'idle') start();
  };
  const label = phase === 'recording' ? 'Stop dictating and insert the text' : phase === 'transcribing' ? 'Transcribing…' : 'Dictate';
  const title = phase === 'recording' ? 'Click to insert what you said, or press Escape to discard it'
    : view.installed ? 'Dictate: speak, then click again to insert the text' : 'Dictate (needs a one-time download)';

  return <div className="dictation">
    {offer && <div className="dictation-offer" role="dialog" aria-label="Set up dictation">
      <DictationSetup view={view} onDownload={download} onCancel={cancel} />
    </div>}
    {phase === 'recording' && <span className="dictation-time" aria-live="off">{clock(seconds)}</span>}
    <button ref={button} id="dictate" type="button" className={`icon-button dictate-button${phase === 'recording' ? ' recording' : ''}`}
      style={phase === 'recording' ? { '--level': level.toFixed(2) } : undefined}
      onClick={click} aria-label={label} aria-pressed={phase === 'recording'} aria-expanded={view.installed ? undefined : offer}
      title={title} disabled={(disabled && phase !== 'recording') || phase === 'starting' || phase === 'transcribing'}>
      {phase === 'transcribing' || phase === 'starting' ? <span className="spinner" /> : <Icon name={phase === 'recording' ? 'stop' : 'mic'} />}
    </button>
  </div>;
}
