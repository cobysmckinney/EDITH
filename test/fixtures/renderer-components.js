// The desktop renderer's components in a test: the website demo's stand-in
// main process (site/demo/backend.js, replaying runs recorded from the real
// app) as window.wingman, .jsx compiled by the transform the renderer build
// uses (Vite's, from rolldown), and rendering to markup with
// react-dom/server. Import this before any renderer module: they read
// window.wingman when they load. The hooks apply in this test's process only.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/utils';
import { createDemoBackend } from '../../site/demo/backend.js';
import { createStore, receiveEvents, hydrate } from '../../src/desktop/renderer/chat-store.js';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.jsx')) return nextLoad(url, context);
    const path = fileURLToPath(url);
    const { code, errors } = transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } });
    if (errors.length) throw new Error(`${path}: ${errors.map(error => error.message).join('; ')}`);
    return { format: 'module', source: code, shortCircuit: true };
  },
});

const recording = JSON.parse(readFileSync(new URL('../../site/demo/recorded.json', import.meta.url), 'utf8'));
const immediate = { schedule: fn => setImmediate(fn), cancel: clearImmediate };

// The window's storage, kept in memory.
const stored = new Map();
const localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, String(value)), removeItem: key => stored.delete(key) };
Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true });
globalThis.window ??= globalThis;
window.wingman = createDemoBackend(recording, immediate).api;
const React = (await import('react')).default;
const { renderToStaticMarkup } = await import('react-dom/server');

// The markup of a component with these props.
export const markup = (Component, props = {}) => renderToStaticMarkup(React.createElement(Component, props));

// Plays a request in a new demo backend into the renderer's own store, as
// test/site.test.js does, stopping at the first question unless `answer`
// is given. Resolves { store, chatId }.
export async function play(text, answer = null) {
  const backend = createDemoBackend(recording, immediate);
  const { api } = backend;
  let store = createStore();
  api.chats.onEvent(event => { store = receiveEvents(store, [event]); });
  const { activeChatId } = await api.ready();
  store = receiveEvents(store, [{ type: 'chats:status', ...(await api.chats.list()) }]);
  store = hydrate(store, activeChatId, await api.chats.snapshot(activeChatId));
  await api.chats.submit(activeChatId, text);
  for (let i = 0; i < 20_000 && backend.isWorking(); i++) {
    const prompt = store.chats[activeChatId].prompt;
    if (prompt && !answer) break;
    if (prompt) await api.chats.answer(activeChatId, prompt.id, answer);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { store, chatId: activeChatId };
}
