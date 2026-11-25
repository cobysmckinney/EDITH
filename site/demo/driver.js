// Lets the host page drive the demo: it types a scenario's request into the
// real composer and sends it, as a person would. Messages come from the
// same-origin page that embeds the demo:
//   { source: 'edith-site', type: 'run', scenario: '<id>' }
//   { source: 'edith-site', type: 'visible' }   (autoplays the first time)
// and the demo reports { source: 'edith-demo', type: 'busy', busy } back while
// it types (chats run side by side, so a new task can start while others work).
import { SCENARIOS } from './scenarios.js';

const TYPE_MS = 16;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, timeoutMs = 8000) {
  for (const start = Date.now(); Date.now() - start < timeoutMs; await pause(50)) if (check()) return true;
  return false;
}

function setValue(field, value) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

// The splash has gone and the composer can take a message.
const composerReady = () => {
  const input = document.getElementById('input');
  return input && !input.disabled && !document.querySelector('.splash');
};

export function startDriver() {
  let running = false;
  let autoplayed = false;
  const report = () => window.parent?.postMessage({ source: 'edith-demo', type: 'busy', busy: running }, window.location.origin);

  async function run(id) {
    const scenario = SCENARIOS.find(item => item.id === id);
    if (!scenario || running) return;
    running = true; report();
    try {
      if (!await until(composerReady)) return;
      // A fresh chat for each scenario; the app reuses the shown one when it is empty.
      document.getElementById('new-chat')?.click();
      if (!await until(() => composerReady() && !document.querySelector('#messages .turn'))) return;
      const input = document.getElementById('input');
      for (let length = 1; length <= scenario.request.length; length += 2) {
        setValue(input, scenario.request.slice(0, length));
        await pause(TYPE_MS);
      }
      setValue(input, scenario.request);
      await pause(250);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    } finally {
      running = false;
      report();
    }
  }

  window.addEventListener('message', event => {
    if (event.origin !== window.location.origin || event.data?.source !== 'edith-site') return;
    if (event.data.type === 'run') run(String(event.data.scenario));
    if (event.data.type === 'visible' && !autoplayed) { autoplayed = true; run(SCENARIOS[0].id); }
  });
}
