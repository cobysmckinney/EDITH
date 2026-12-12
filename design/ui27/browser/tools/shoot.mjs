// Screenshots of the browser QoL direction boards (design/ui27/browser):
// serves the repository over http (the boards link the real
// src/desktop/style.css), drives headless Chrome over the DevTools protocol
// with Node's built-in WebSocket, and saves per direction:
//   <board>-<light|dark>-1280.png        the whole board
//   <board>-main-<light|dark>-1280.png   scene 1 (the panel at rest)
//   <board>-main-<light|dark>-480.png    scene 1 at 480 px
//
//   node design/ui27/browser/tools/shoot.mjs              every direction
//   node design/ui27/browser/tools/shoot.mjs a-classic    one
//   node design/ui27/browser/tools/shoot.mjs --scenes --out=DIR   also every scene, both widths
//
// Needs Node 22+ and Chrome (CHROME env var, or the default Windows path).

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, resolve, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../../../..');
const boardDir = resolve(here, '..');
const args = process.argv.slice(2);
const outArg = args.find(arg => arg.startsWith('--out='))?.slice(6);
const outDir = outArg ? resolve(outArg) : join(boardDir, 'screenshots');
const allScenes = args.includes('--scenes');
const chrome = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const HEIGHT = { 1280: 860, 480: 800 };
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };

function serve() {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://x').pathname);
    let file = normalize(join(root, path));
    if (!file.startsWith(root + sep) && file !== root) { response.writeHead(403).end(); return; }
    if (path.endsWith('/')) file = join(file, 'index.html');
    if (!existsSync(file)) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    response.end(readFileSync(file));
  });
  return new Promise(done => server.listen(0, '127.0.0.1', () => done(server)));
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'browser-qol-chrome-'));
  const child = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200; i++) {
    await new Promise(r => setTimeout(r, 100));
    try {
      const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
      if (port && path) return { child, profile, url: `ws://127.0.0.1:${port}${path}` };
    } catch {}
  }
  child.kill();
  throw new Error('Chrome did not start its DevTools endpoint');
}

function connect(url) {
  const socket = new WebSocket(url);
  let next = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { ok, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else ok(message.result);
    } else for (const listen of listeners) listen(message);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, reject) => {
    const id = next++;
    pending.set(id, { ok, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const once = (method, sessionId) => new Promise(ok => {
    const listen = message => { if (message.method === method && message.sessionId === sessionId) { listeners.delete(listen); ok(message.params); } };
    listeners.add(listen);
  });
  return new Promise(ok => { socket.onopen = () => ok({ send, once, listen: fn => listeners.add(fn), close: () => socket.close() }); });
}

const png = (file, data) => writeFileSync(file, Buffer.from(data, 'base64'));

// Loads a board at a width and theme; returns the boxes of its scenes.
async function load(cdp, sessionId, url, width, theme) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: HEIGHT[width], deviceScaleFactor: 1, mobile: false }, sessionId);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, sessionId);
  const loaded = cdp.once('Page.loadEventFired', sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  await loaded;
  await cdp.send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => new Promise(r => setTimeout(r, 250)))', awaitPromise: true }, sessionId);
  const { cssContentSize } = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
  const height = Math.max(HEIGHT[width], Math.ceil(cssContentSize.height));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  await new Promise(r => setTimeout(r, 150));
  const { result } = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify([...document.querySelectorAll(".scene")].map(s => { const r = s.getBoundingClientRect(); return { id: s.id.replace("scene-", ""), x: 0, y: r.top + scrollY - 10, width: innerWidth, height: r.height + 20 }; }))', returnByValue: true }, sessionId);
  return { height, scenes: JSON.parse(result.value) };
}

async function main() {
  const picked = args.filter(arg => !arg.startsWith('--'));
  const boards = readdirSync(boardDir).filter(file => /^[a-c]-.*\.html$/.test(file))
    .filter(file => !picked.length || picked.some(id => file.startsWith(id))).map(file => file.replace(/\.html$/, ''));
  mkdirSync(outDir, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await launchChrome();
  try {
    const cdp = await connect(browser.url);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    cdp.listen(message => {
      if (message.method === 'Runtime.exceptionThrown') console.error('page error:', message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') console.error('console error:', message.params.args.map(a => a.value ?? a.description).join(' '));
    });
    for (const name of boards) {
      const url = `${base}/design/ui27/browser/${name}.html`;
      for (const theme of ['light', 'dark']) {
        for (const width of [1280, 480]) {
          const { height, scenes } = await load(cdp, sessionId, url, width, theme);
          if (width === 1280) {
            const whole = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
            png(join(outDir, `${name}-${theme}-1280.png`), whole.data);
          }
          const main = scenes[0];
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...main, scale: 1 } }, sessionId);
          png(join(outDir, `${name}-main-${theme}-${width}.png`), shot.data);
          if (allScenes) for (const box of scenes.slice(1)) {
            const scene = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...box, scale: 1 } }, sessionId);
            png(join(outDir, `${name}-scene${box.id}-${theme}-${width}.png`), scene.data);
          }
          console.log(`${name} ${theme} ${width}x${height}`);
        }
      }
    }
    cdp.close();
  } finally {
    browser.child.kill();
    server.close();
    setTimeout(() => { try { rmSync(browser.profile, { recursive: true, force: true }); } catch {} }, 500);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
