import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { ConfirmButton, SettingRow, SettingsGroup, Toggle } from './ui.jsx';
import { levelHeight, startRecording } from './dictation-recorder.js';
import { createDictationStream } from './dictation-stream.js';
import { cleanDictation } from './dictation-text.js';
import { PAUSE_CHOICES, chooseMicrophone, listMicrophones, readDictationPrefs, writeDictationPrefs } from './dictation-prefs.js';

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

// Settings, General: download or remove the model, and once it is
// installed, the microphone, filler words and the pause that ends dictation.
export function DictationSettings({ onError }) {
  const { view, download, cancel, remove } = useDictationStatus(onError);
  if (!view) return null;
  return <SettingsGroup id="settings-dictation" title="Dictation" description="The microphone button beside the message box.">
    <DictationSetup view={view} onDownload={download} onCancel={cancel} onRemove={remove} />
    {view.installed && <DictationOptions />}
  </SettingsGroup>;
}

const pauseLabel = seconds => (seconds ? `After ${seconds} seconds of silence` : 'Never (click to stop)');

// The microphones this computer has, kept current as they are plugged in.
function useMicrophones() {
  const [devices, setDevices] = useState({ defaultLabel: '', microphones: [] });
  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!media?.enumerateDevices) return undefined;
    let live = true;
    const refresh = () => media.enumerateDevices().then(list => { if (live) setDevices(listMicrophones(list)); }, () => {});
    refresh();
    media.addEventListener('devicechange', refresh);
    return () => { live = false; media.removeEventListener('devicechange', refresh); };
  }, []);
  return devices;
}

function DictationOptions() {
  const [prefs, setPrefs] = useState(readDictationPrefs);
  const { defaultLabel, microphones } = useMicrophones();
  const change = changes => setPrefs(writeDictationPrefs(changes));
  const chosen = prefs.microphone ? chooseMicrophone(prefs.microphone, microphones) : null;
  const selected = !chosen ? '' : chosen.id ?? 'missing';
  const pick = id => {
    const device = microphones.find(item => item.id === id);
    change({ microphone: device ? { id: device.id, label: device.named ? device.label : '' } : null });
  };
  return <>
    <SettingRow label="Microphone" description="Which microphone dictation listens to.">
      <select value={selected} onChange={event => pick(event.target.value)} aria-label="Microphone">
        <option value="">System default{defaultLabel ? ` (${defaultLabel})` : ''}</option>
        {selected === 'missing' && <option value="missing" disabled>{prefs.microphone.label || 'The chosen microphone'} (not connected)</option>}
        {microphones.map(device => <option key={device.id} value={device.id}>{device.label}</option>)}
      </select>
    </SettingRow>
    <Toggle label="Remove filler words" description="Leave out um, uh, er and hmm. Words such as like or so are kept."
      checked={prefs.removeFillers} onChange={value => change({ removeFillers: value })} />
    <SettingRow label="Stop when I pause" description="Dictation ends by itself after this much silence.">
      <select value={prefs.autoStopSeconds} onChange={event => change({ autoStopSeconds: Number(event.target.value) })} aria-label="Stop when I pause">
        {PAUSE_CHOICES.map(seconds => <option key={seconds} value={seconds}>{pauseLabel(seconds)}</option>)}
      </select>
    </SettingRow>
  </>;
}

const WAVE_BARS = 24;
const silentWave = () => new Array(WAVE_BARS).fill(0);

// The microphone's loudness over the last few seconds, newest on the right,
// so the user can see it is picking them up.
export function DictationWave({ levels }) {
  return <span className="dictation-wave" aria-hidden="true">
    {levels.map((level, index) => <i key={index} style={{ '--height': level.toFixed(2) }} />)}
  </span>;
}

const notConnected = label => new Error(`${label || 'The microphone chosen in Settings'} is not connected, so EDITH is listening with the system default microphone.`);

// The composer's microphone. Click to start: the words appear in the message
// box while the user speaks (onStart, then onText with all the text so far).
// Click again, press Enter, or pause (Settings, Dictation) to stop: onEnd
// gets the final text. Escape throws the recording away: onEnd(null).
// Before the model is downloaded, a click offers the download instead.
export function DictationButton({ disabled, field, onStart, onText, onEnd, onError }) {
  const { view, download, cancel } = useDictationStatus(onError);
  const [phase, setPhase] = useState('idle'); // idle | starting | recording | finishing
  const [offer, setOffer] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [levels, setLevels] = useState(silentWave);
  const [pauseSeconds, setPauseSeconds] = useState(0);
  const session = useRef(null); // { stream, recording, ending }
  const button = useRef(null);
  const mounted = useRef(true);
  // The stream outlives a render; it always calls the latest props.
  const props = useRef(null);
  props.current = { onStart, onText, onEnd, onError };

  const finish = useCallback(async () => {
    const active = session.current;
    if (!active || active.ending) return;
    active.ending = true;
    setPhase('finishing');
    let words = active.stream.text;
    try {
      await active.recording?.stop();
      words = await active.stream.finish();
    } catch (error) { props.current.onError(error); }
    if (session.current !== active) return;
    session.current = null;
    if (!mounted.current) return;
    props.current.onEnd(words);
    setPhase('idle');
  }, []);
  const discard = useCallback(() => {
    const active = session.current;
    if (!active) return;
    session.current = null;
    active.recording?.cancel();
    active.stream.cancel();
    props.current.onEnd(null);
    setPhase('idle');
  }, []);

  // A chat switch or closed composer ends the recording without using it.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const active = session.current;
      session.current = null;
      active?.recording?.cancel();
      active?.stream.cancel();
    };
  }, []);
  useEffect(() => {
    if (phase !== 'recording') return undefined;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(() => setSeconds((Date.now() - started) / 1000), 250);
    const keys = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); discard(); }
      // Enter in the message box stops dictating; it does not send.
      else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.target === field?.current) {
        event.preventDefault(); event.stopPropagation(); finish();
      }
    };
    window.addEventListener('keydown', keys, true);
    return () => { clearInterval(timer); window.removeEventListener('keydown', keys, true); };
  }, [phase, discard, finish, field]);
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
    const prefs = readDictationPrefs();
    const active = { stream: null, recording: null, ending: false };
    const current = () => session.current === active;
    active.stream = createDictationStream({
      transcribe: (samples, options) => api.dictation.transcribe(samples, options),
      clean: text => cleanDictation(text, prefs),
      onText: words => { if (current()) props.current.onText(words); },
      onPause: () => { if (current()) finish(); },
      onError: error => { if (current()) props.current.onError(error); },
      pauseSeconds: prefs.autoStopSeconds, maxSeconds: view.maxSeconds,
    });
    session.current = active;
    setLevels(silentWave());
    setPauseSeconds(prefs.autoStopSeconds);
    props.current.onStart();
    try {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const choice = chooseMicrophone(prefs.microphone, listMicrophones(devices).microphones);
      const recording = await startRecording({ deviceId: choice.id, maxSeconds: view.maxSeconds,
        onAudio: samples => active.stream.push(samples),
        onLevel: loudness => setLevels(previous => [...previous.slice(1), levelHeight(loudness)]),
        onLimit: () => { if (current()) finish(); } });
      // Gone while the microphone was opening: release it at once.
      if (!mounted.current || !current()) { recording.cancel(); return; }
      active.recording = recording;
      setPhase('recording');
      if (choice.missing || recording.fellBack) props.current.onError(notConnected(prefs.microphone?.label));
    } catch (error) {
      if (!current()) return;
      session.current = null;
      active.stream.cancel();
      props.current.onEnd(null);
      props.current.onError(error);
      setPhase('idle');
    }
  };
  const click = () => {
    if (!view.installed) { setOffer(open => !open); return; }
    if (phase === 'recording') finish();
    else if (phase === 'idle') start();
  };
  const recording = phase === 'recording';
  const label = recording ? 'Stop dictating' : phase === 'finishing' ? 'Finishing the text…' : 'Dictate';
  const title = recording ? `Click or press Enter to finish${pauseSeconds ? `, or pause for ${pauseSeconds} seconds` : ''}. Escape discards what you said.`
    : view.installed ? 'Dictate: your words appear as you speak' : 'Dictate (needs a one-time download)';

  return <div className="dictation">
    {offer && <div className="dictation-offer" role="dialog" aria-label="Set up dictation">
      <DictationSetup view={view} onDownload={download} onCancel={cancel} />
    </div>}
    {recording && <DictationWave levels={levels} />}
    {recording && <span className="dictation-time" aria-live="off">{clock(seconds)}</span>}
    <button ref={button} id="dictate" type="button" className={`icon-button dictate-button${recording ? ' recording' : ''}`}
      onClick={click} aria-label={label} aria-pressed={recording} aria-expanded={view.installed ? undefined : offer}
      title={title} disabled={(disabled && !recording) || phase === 'starting' || phase === 'finishing'}>
      {phase === 'finishing' || phase === 'starting' ? <span className="spinner" /> : <Icon name={recording ? 'stop' : 'mic'} />}
    </button>
  </div>;
}
