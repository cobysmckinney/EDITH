// Preload of the accessibility check's window (test/accessibility-smoke.js),
// which shows the built website demo. It runs in the page's own world
// before the demo's script and changes nothing the demo shows. It only lets
// the check reach first-run setup, which the demo never asks for:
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
