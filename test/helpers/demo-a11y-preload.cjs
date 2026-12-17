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

Object.defineProperty(window, 'wingman', {
  configurable: true,
  get: () => api,
  set: (value) => { api = wrap(value); },
});

window.a11yDemo = {
  deliver: (event) => { for (const listener of [...listeners]) listener(event); },
};
