// Demo fixtures installed by test/helpers/demo-window.js in the page's
// own world before the demo starts. This script has no Electron access.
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
    return window.a11yDemo.policy ? { ...data, policy: window.a11yDemo.policy } : data;
  };
  const providers = value.providers;
  value.useModel = async () => providers();
  value.outlook.threads = async () => ({ account: 'dev@example.org', rows: [{
    choice: 'conversation', title: 'Quarterly contract and delivery details for the regional planning team',
    from: 'vendor@example.org', received: new Date().toISOString(),
  }] });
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
  holdRequests(kind) {
    const [host, method] = {
      bot: [api.bots, 'create'], task: [api, 'createScheduledTask'], memory: [api, 'saveMemory'], rules: [api, 'permissions'],
      history: [api.browser, 'history'], provider: [api, 'checkProvider'], preferences: [api, 'setPreferences'], storage: [api, 'diagnostics'],
      export: [api, 'dataExport'], preview: [api, 'dataImportPreview'], import: [api, 'dataImport'],
    }[kind];
    const original = host[method];
    const calls = window.a11yDemo.calls = [];
    host[method] = value => {
      calls.last = value;
      const { promise, resolve, reject } = Promise.withResolvers();
      calls.push(result => result ? resolve(result) : reject(new Error('Sample refusal')));
      return promise;
    };
    calls.restore = () => { host[method] = original; };
  },
  // Record only which bot was requested. All reads still go through the
  // demo backend. The pstack example is offline and installs nothing.
  watchLibraries() {
    const owners = window.a11yDemo.owners = {};
    const { learning, memories, skills } = api;
    const { view, pstackCatalog, pstackPreview, pstackInstall } = learning;
    api.memories = id => { owners.memories = id; return memories(id); };
    api.skills = id => { owners.skills = id; return skills(id); };
    learning.view = id => { owners.learning = id; return view(id); };
    learning.pstackCatalog = async () => ['example'];
    learning.pstackPreview = async (id, name) => {
      owners.preview = id;
      return { id: 'review', name, content: '# Example\nShow <strong>exact text</strong>.' };
    };
    learning.pstackInstall = async (id, review) => { owners.install = { id, review }; };
    owners.restore = () => {
      Object.assign(api, { memories, skills });
      Object.assign(learning, { view, pstackCatalog, pstackPreview, pstackInstall });
    };
  },
  // No real sign-in. Long names and a second GitHub account exercise the
  // compact layout and the action for changing accounts.
  sampleAccounts() {
    const { connections } = api;
    const microsoft = connections.status;
    const github = connections.github.status;
    connections.status = async () => ({ microsoft: {
      signedIn: true, saved: true, phase: 'idle', refreshHours: 4,
      account: { name: 'Avery Reed', username: 'avery.reed@regional-planning.example', cloud: 'Global', abilities: ['read your mail', 'read your calendar'] },
    } });
    connections.github.status = async () => ({
      installed: true, phase: 'idle', accounts: ['planning-team', 'avery-reed'].map((login, index) => ({
        host: 'github.com', login, ok: true, active: index === 0, protocol: 'https', source: 'keyring', scopes: ['repo', 'workflow'],
      })),
    });
    window.a11yDemo.restoreAccounts = () => {
      connections.status = microsoft;
      connections.github.status = github;
    };
  },
  // Resolve one edit at a time without writing a settings file.
  async holdSettings() {
    const { saveSettings, getSettings } = api;
    const values = { ...await api.getSettings() };
    const edits = window.a11yDemo.edits = [];
    api.saveSettings = changes => {
      const { promise, resolve, reject } = Promise.withResolvers();
      edits.push({ changes, save: () => { Object.assign(values, changes); resolve({ ...values }); }, reject });
      return promise;
    };
    edits.holdRead = () => {
      const before = { ...values };
      const { promise, resolve } = Promise.withResolvers();
      api.getSettings = () => { edits.read = true; return promise; };
      edits.release = () => resolve(before);
    };
    edits.restore = () => { Object.assign(api, { saveSettings, getSettings }); };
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
