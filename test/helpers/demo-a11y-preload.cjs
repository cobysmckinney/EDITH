// Preload of the accessibility check's window (test/accessibility-smoke.js),
// which shows the built website demo. It runs in the page's own world
// before the demo's script. It lets the check show the Windows panel without
// a real remote desktop, and reach setup, which the demo never asks for.
// window.a11yDemo.deliver(event) hands an event to the renderer as the demo
// backend would, and a provider "saved" on the Connect screen leads on to
// the last screen (the demo refuses to save one).
'use strict';

let api;
const listeners = new Set();

function wrap(value) {
  const onEvent = value.chats.onEvent;
  value.chats.onEvent = (callback) => {
    listeners.add(callback);
    const off = onEvent(callback);
    return () => { listeners.delete(callback); off(); };
  };
  value.saveProvider = async (fields) => ({ providers: [{ id: 'a11y-check', name: fields.name, kind: fields.kind, models: [fields.model] }] });
  const profiles = value.bots.view;
  value.bots.view = async () => {
    const data = await profiles();
    return { ...data, bots: data.bots.map(bot => ({ ...bot, hasPrivateBrowser: true })) };
  };
  const overview = value.overview;
  value.overview = async (...args) => {
    const data = await overview(...args);
    return window.a11yDemo.windows ? { ...data, policy: window.a11yDemo.policy, featurePacks: { windowsAdmin: true } } : data;
  };
  value.rdp.hosts = async () => [{ name: 'lab', address: 'lab.example.invalid', transport: 'winrm', production: true, read_only: true,
    connection: 'WinRM 5985 · current Windows identity', target: 'Remote Desktop target: lab' }];
  value.rdp.connect = async () => { throw new Error('Disconnect the current remote desktop first.'); };
  value.rdp.setBounds = async (chatId, id, bounds) => {
    window.a11yDemo.surface = { chatId, id, bounds };
    return true;
  };
  const providers = value.providers;
  value.useModel = async () => providers();
  return value;
}

Object.defineProperty(window, 'orion', {
  configurable: true,
  get: () => api,
  set: (value) => { api = wrap(value); },
});

window.a11yDemo = {
  deliver: (event) => { for (const listener of [...listeners]) listener(event); },
  // Deliver the activation now, but hold the reply until another bot is selected.
  holdBotOpen() {
    const open = api.bots.chat;
    const hold = Promise.withResolvers();
    window.a11yDemo.releaseOpen = hold.resolve;
    api.bots.chat = async id => {
      api.bots.chat = open;
      const result = await open(id);
      await hold.promise;
      return result;
    };
  },
  holdCreation(task) {
    const host = task ? api : api.bots;
    const method = task ? 'createScheduledTask' : 'create';
    const original = host[method];
    const saves = window.a11yDemo.saves = [];
    host[method] = () => {
      const { promise, resolve, reject } = Promise.withResolvers();
      saves.push(result => result ? resolve(result) : reject(new Error('Sample refusal')));
      return promise;
    };
    saves.restore = () => { host[method] = original; };
  },
  holdProviderCheck() {
    const { checkProvider } = api;
    api.checkProvider = () => {
      api.checkProvider = checkProvider;
      window.a11yDemo.connection = Promise.withResolvers();
      return window.a11yDemo.connection.promise;
    };
  },
  // Resolve one edit at a time without writing a settings file.
  async holdSettings() {
    const { saveSettings } = api;
    const values = { ...await api.getSettings() };
    const edits = window.a11yDemo.edits = [];
    api.saveSettings = changes => {
      const { promise, resolve, reject } = Promise.withResolvers();
      edits.push({ changes, save: () => { Object.assign(values, changes); resolve({ ...values }); }, reject });
      return promise;
    };
    edits.restore = () => { api.saveSettings = saveSettings; };
  },
  // The picker can finish after another chat is on screen. No real dialog,
  // file or message is used.
  enableAttachments() {
    const { attachDialog, submit } = api.chats;
    const files = window.a11yDemo.files = { opened: false, picker: Promise.withResolvers(), sent: [] };
    api.chats.attachDialog = () => { files.opened = true; return files.picker.promise; };
    api.chats.submit = async (id, text, ids) => { files.sent.push({ id, text, ids }); };
    files.restore = () => { Object.assign(api.chats, { attachDialog, submit }); };
  },
  // Exercise the built composer without granting microphone permission or
  // loading the speech model. The test decides when each pending step ends.
  enableDictation() {
    const mic = window.a11yDemo.mic = { devices: Promise.withResolvers(), words: Promise.withResolvers(), opens: 0, stops: 0 };
    const original = { ...api.dictation };
    const model = { name: 'Test speech model', license: 'Test license', size: 1024 };
    api.dictation.status = async () => ({ supported: true, installed: true, phase: 'idle', maxSeconds: 300, model });
    api.dictation.prepare = async () => true;
    api.dictation.transcribe = async (_samples, { draft }) => draft ? 'preview' : mic.words.promise;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: Object.assign(new EventTarget(), {
      enumerateDevices: () => mic.devices.promise,
      getUserMedia: async () => {
        mic.opens++;
        return { getTracks: () => [{ stop() { mic.stops++; } }] };
      },
    }) });
    const { AudioContext, AudioWorkletNode } = window;
    window.AudioContext = class {
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource() { return { connect: node => node }; }
      async close() {}
    };
    window.AudioWorkletNode = class {
      port = { postMessage: () => this.port.onmessage({ data: { flushed: true, samples: new Float32Array() } }) };
      connect() { mic.speak = () => this.port.onmessage({ data: { samples: new Float32Array(16000).fill(0.1), level: 0.1 } }); }
    };
    mic.restore = () => {
      Object.assign(api.dictation, original);
      delete navigator.mediaDevices;
      Object.assign(window, { AudioContext, AudioWorkletNode });
    };
  },
};
