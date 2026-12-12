// Screenshots of the UI 27 boards: serves the repository over http (so a
// board can link the real src/desktop/style.css), drives headless Chrome over
// the DevTools protocol with Node's built-in WebSocket, and saves one
// full-page PNG per board, theme and width.
//
//   node design/ui27/tools/shoot.mjs                 every board
//   node design/ui27/tools/shoot.mjs m01 m12         only these boards
//   node design/ui27/tools/shoot.mjs m12 --scenes --out=DIR   also one PNG per scene
//   node design/ui27/tools/shoot.mjs --url=/site/public/demo/ --name=current
//
// Output: design/ui27/screenshots/<board>-<theme>-<width>.png
// Needs Node 22+ and Chrome (CHROME env var, or the default Windows path).

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, resolve, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../../..');
const boardDir = resolve(here, '..');
const outArg = process.argv.find(arg => arg.startsWith('--out='))?.slice(6);
const outDir = outArg ? resolve(outArg) : join(boardDir, 'screenshots');
const chrome = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const WIDTHS = [1280, 480];
const THEMES = ['light', 'dark'];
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
  const profile = mkdtempSync(join(tmpdir(), 'ui27-chrome-'));
  const child = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  // Chrome writes the file in two steps and keeps it open for a moment: read
  // it until it holds both lines.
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
      const { resolve: ok, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else ok(message.result);
    } else for (const listen of listeners) listen(message);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, reject) => {
    const id = next++;
    pending.set(id, { resolve: ok, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const once = (method, sessionId) => new Promise(ok => {
    const listen = message => { if (message.method === method && message.sessionId === sessionId) { listeners.delete(listen); ok(message.params); } };
    listeners.add(listen);
  });
  return new Promise(ok => { socket.onopen = () => ok({ send, once, listen: fn => listeners.add(fn), close: () => socket.close() }); });
}

async function shoot(cdp, sessionId, url, width, theme, file, scenes = false) {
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
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  writeFileSync(file, Buffer.from(data, 'base64'));
  // --scenes: each scene also on its own, for reading one at a time.
  if (scenes) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify([...document.querySelectorAll(".scene")].map(s => { const r = s.getBoundingClientRect(); return { id: s.id.replace("scene-", ""), x: 0, y: r.top + scrollY, width: innerWidth, height: r.height }; }))', returnByValue: true }, sessionId);
    for (const box of JSON.parse(result.value)) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { ...box, scale: 1 } }, sessionId);
      writeFileSync(file.replace(/.png$/, `-${box.id}.png`), Buffer.from(shot.data, 'base64'));
    }
  }
  return height;
}

async function main() {
  const args = process.argv.slice(2);
  const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const picked = args.filter(arg => !arg.startsWith('--'));
  const jobs = option('url')
    ? [{ name: option('name') ?? 'page', path: option('url') }]
    : readdirSync(boardDir).filter(file => /^m\d\d-.*\.html$/.test(file))
      .filter(file => !picked.length || picked.some(id => file.startsWith(id)))
      .map(file => ({ name: file.replace(/\.html$/, ''), path: `/design/ui27/${file}` }));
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
    // A board that throws would screenshot blank: report it.
    cdp.listen(message => {
      if (message.method === 'Runtime.exceptionThrown') console.error('page error:', message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') console.error('console error:', message.params.args.map(a => a.value ?? a.description).join(' '));
    });
    for (const job of jobs) {
      for (const theme of THEMES) for (const width of WIDTHS) {
        const file = join(outDir, `${job.name}-${theme}-${width}.png`);
        const height = await shoot(cdp, sessionId, base + job.path, width, theme, file, args.includes('--scenes'));
        console.log(`${job.name} ${theme} ${width}x${height}`);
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
