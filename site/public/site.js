// agent.ascii.computer: the install command for this computer and the live
// demo frame (sizing, and the task buttons that drive it).

const COMMANDS = {
  windows: { prompt: 'PS>', command: 'irm https://agent.ascii.computer/install.ps1 | iex',
    note: 'Run in PowerShell. Needs nothing else installed. Windows asks for an administrator once, to put the desktop runtime under Program Files.' },
  macos: { prompt: '$', command: 'curl -fsSL https://agent.ascii.computer/install.sh | bash',
    note: 'Run in Terminal. Needs Node.js 22.13 or newer. Adds the edith command for the terminal interface.' },
  linux: { prompt: '$', command: 'curl -fsSL https://agent.ascii.computer/install.sh | bash',
    note: 'Run in a terminal. Needs Node.js 22.13 or newer. Adds the edith command for the terminal interface.' },
};

function detectOs() {
  const platform = (navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
  const agent = navigator.userAgent.toLowerCase();
  if (platform.includes('win') || agent.includes('windows')) return 'windows';
  if (platform.includes('mac') || /mac os|macintosh/.test(agent)) return /iphone|ipad/.test(agent) ? null : 'macos';
  if (platform.includes('linux') || agent.includes('linux')) return agent.includes('android') ? null : 'linux';
  return null;
}

const detected = detectOs();

function showOs(os) {
  const entry = COMMANDS[os];
  for (const card of document.querySelectorAll('[data-install]')) {
    for (const tab of card.querySelectorAll('[data-os]')) tab.setAttribute('aria-selected', String(tab.dataset.os === os));
    card.querySelector('[data-prompt]').textContent = entry.prompt;
    card.querySelector('[data-command]').textContent = entry.command;
    card.querySelector('[data-note]').textContent = entry.note;
    const badge = card.querySelector('[data-detected]');
    badge.hidden = os !== detected;
  }
  for (const item of document.querySelectorAll('[data-os-only]')) item.hidden = !item.dataset.osOnly.split(' ').includes(os);
}

for (const tab of document.querySelectorAll('[data-install] [data-os]')) tab.addEventListener('click', () => showOs(tab.dataset.os));
// Arrow keys move between the tabs of one list.
for (const list of document.querySelectorAll('[data-install] [role=tablist]')) {
  list.addEventListener('keydown', event => {
    const tabs = [...list.querySelectorAll('[role=tab]')];
    const index = tabs.indexOf(document.activeElement);
    if (index < 0 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    next.focus(); showOs(next.dataset.os);
  });
}
showOs(detected ?? 'windows');

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back to a selection */ }
  const area = Object.assign(document.createElement('textarea'), { value: text });
  area.setAttribute('readonly', ''); area.className = 'offscreen';
  document.body.append(area); area.select();
  const done = document.execCommand?.('copy') ?? false;
  area.remove();
  return done;
}

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const text = button.closest('[data-install]').querySelector('[data-command]').textContent;
    const label = button.querySelector('span');
    const done = await copyText(text);
    button.classList.toggle('copied', done);
    label.textContent = done ? 'Copied' : 'Press Ctrl+C';
    clearTimeout(button.resetTimer);
    button.resetTimer = setTimeout(() => { button.classList.remove('copied'); label.textContent = 'Copy'; }, 1800);
  });
}

// --- The live demo ------------------------------------------------------------
// The app is laid out for a desktop window, so on narrower screens the frame
// keeps a desktop-sized page and scales it down; phones get the app's own
// narrow layout.
const DESKTOP_WIDTH = 1180;
const frame = document.querySelector('[data-frame]');
const demo = document.querySelector('[data-demo]');
const tasks = [...document.querySelectorAll('[data-scenario]')];

function sizeDemo() {
  const width = frame.clientWidth;
  const height = width < 640 ? 620 : 720;
  const virtual = width < 640 ? width : Math.max(width, DESKTOP_WIDTH);
  const scale = width / virtual;
  demo.style.width = `${virtual}px`;
  demo.style.height = `${height / scale}px`;
  demo.style.transform = scale < 1 ? `scale(${scale})` : '';
  frame.style.height = `${height}px`;
}
new ResizeObserver(sizeDemo).observe(frame);
sizeDemo();

const post = message => demo.contentWindow?.postMessage({ source: 'edith-site', ...message }, location.origin);
const markRunning = running => { for (const task of tasks) task.setAttribute('aria-pressed', String(task === running)); };
let demoLoaded = false, demoVisible = false, demoStarted = false;
// The demo plays its first scenario by itself the first time it is seen.
const wake = () => {
  if (!demoLoaded || !demoVisible) return;
  post({ type: 'visible' });
  if (!demoStarted) markRunning(tasks[0]);
  demoStarted = true;
};
demo.addEventListener('load', () => { demoLoaded = true; wake(); });
new IntersectionObserver(entries => { demoVisible = entries.some(entry => entry.isIntersecting); wake(); }, { threshold: .35 }).observe(frame);

for (const task of tasks) {
  task.addEventListener('click', () => {
    demoStarted = true;
    markRunning(task);
    post({ type: 'run', scenario: task.dataset.scenario });
  });
}
addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== demo.contentWindow || event.data?.source !== 'edith-demo') return;
  if (event.data.type === 'busy') for (const task of tasks) task.disabled = Boolean(event.data.busy);
});
