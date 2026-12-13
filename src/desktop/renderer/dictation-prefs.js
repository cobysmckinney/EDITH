// The user's dictation preferences (Settings, General, Dictation): which
// microphone to use, whether to take out filler words, and how long a
// pause ends dictation. They are kept in this window's storage: a
// microphone's id only means something to the page that listed it.
import { readStoredText, writeStoredText } from './stored-flag.js';

const DICTATION_PREFS_KEY = 'wingman.dictation';
export const PAUSE_CHOICES = [0, 2, 3, 5, 10];
export const DEFAULT_DICTATION_PREFS = Object.freeze({ microphone: null, removeFillers: true, autoStopSeconds: 3 });

const shortText = (value, limit) => (typeof value === 'string' && value.length <= limit ? value : '');

// Anything stored that is not a valid choice falls back to the default.
export function normalizeDictationPrefs(value) {
  const prefs = value && typeof value === 'object' ? value : {};
  const id = shortText(prefs.microphone?.id, 512);
  return {
    microphone: id ? { id, label: shortText(prefs.microphone.label, 200) } : null,
    removeFillers: typeof prefs.removeFillers === 'boolean' ? prefs.removeFillers : DEFAULT_DICTATION_PREFS.removeFillers,
    autoStopSeconds: PAUSE_CHOICES.includes(prefs.autoStopSeconds) ? prefs.autoStopSeconds : DEFAULT_DICTATION_PREFS.autoStopSeconds,
  };
}

const defaultStorage = () => globalThis.localStorage;

export function readDictationPrefs(storage = defaultStorage()) {
  try { return normalizeDictationPrefs(JSON.parse(readStoredText(DICTATION_PREFS_KEY, '{}', storage))); }
  catch { return normalizeDictationPrefs({}); }
}

// Storage unavailable: the choice is kept for this showing only.
export function writeDictationPrefs(changes, storage = defaultStorage()) {
  const prefs = normalizeDictationPrefs({ ...readDictationPrefs(storage), ...changes });
  writeStoredText(DICTATION_PREFS_KEY, JSON.stringify(prefs), storage);
  return prefs;
}

// The microphones getUserMedia can open, without the browser's "default"
// and "communications" aliases (the default one is offered separately).
// label is empty until the page may use the microphone.
export function listMicrophones(devices) {
  const inputs = (devices ?? []).filter(device => device?.kind === 'audioinput');
  const aliases = new Set(['default', 'communications', '']);
  const defaultLabel = String(inputs.find(device => device.deviceId === 'default')?.label ?? '').replace(/^Default\s*-\s*/i, '');
  const microphones = inputs.filter(device => !aliases.has(device.deviceId))
    .map((device, index) => ({ id: device.deviceId, label: device.label || `Microphone ${index + 1}`, named: Boolean(device.label) }));
  return { defaultLabel, microphones };
}

// The device to ask getUserMedia for: the saved one by id, else one with
// the same name (ids can change when a device is plugged in elsewhere), else
// null for the system default. missing: a microphone was chosen but is not
// connected now.
export function chooseMicrophone(saved, microphones) {
  if (!saved) return { id: null, missing: false };
  const match = microphones.find(device => device.id === saved.id)
    ?? (saved.label ? microphones.find(device => device.named && device.label === saved.label) : undefined);
  return match ? { id: match.id, missing: false } : { id: null, missing: true };
}
