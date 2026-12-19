// Shared by the desktop accessibility checks and the design gallery.
// The demo uses the production renderer, with sample events in place of IPC.
import { app, BrowserWindow, session } from 'electron';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './machine-guard.js';
import { removeTreeSync } from '../../src/core/remove-tree.js';

const base = new URL('../../site/public/demo/', import.meta.url).href;

async function openWindow() {
  const offline = session.fromPartition('orion-demo');
  offline.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !url.startsWith(base) && !url.startsWith('data:') }));
  offline.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  const window = new BrowserWindow({ show: false, backgroundColor: '#000000',
    webPreferences: { session: offline, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  // Windows clamps the initial window to the display. Size the hidden
  // content after creation so the wide layout fits even on a small runner.
  window.setContentSize(1280, 860);
  const page = window.webContents;
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-navigate', event => event.preventDefault());
  // Give the hidden window a renderer before sending DevTools commands.
  // The fixtures run only in the demo's world, with no Electron preload.
  await page.loadURL('about:blank');
  page.debugger.attach('1.3');
  await page.debugger.sendCommand('Page.enable');
  await page.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: readFileSync(new URL('./demo-a11y-preload.cjs', import.meta.url), 'utf8'),
  });
  await page.loadURL(base + 'index.html');
  await page.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  return window;
}

export function runDemo(run) {
  const fixture = mkdtempSync(join(tmpdir(), 'orion-demo-'));
  app.setPath('userData', join(fixture, 'electron'));
  let code = 0;
  setTimeout(() => { console.error('The offline demo timed out after 5 minutes.'); app.exit(1); }, 5 * 60_000).unref();
  app.whenReady().then(openWindow).then(run).catch(error => {
    console.error(error);
    code = 1;
  }).finally(() => {
    for (const view of BrowserWindow.getAllWindows()) view.destroy();
    try { removeTreeSync(fixture); } catch { /* the runtime may still hold a file */ }
    app.exit(code);
  });
}
