// Keep both copies of the install command and the selected platform in sync.
const COMMANDS = {
  windows: { prompt: 'PS>', command: 'irm https://agent.ascii.computer/install.ps1 | iex',
    note: 'Run in PowerShell. Windows asks for administrator access once to install Orion in Program Files.' },
  macos: { prompt: '$', command: 'curl -fsSL https://agent.ascii.computer/install.sh | bash',
    note: 'Run in Terminal. Requires Node.js 24 or newer. Adds the orion command.' },
  linux: { prompt: '$', command: 'curl -fsSL https://agent.ascii.computer/install.sh | bash',
    note: 'Run in a terminal. Requires Node.js 24 or newer. Adds the orion command.' },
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
  const path = entry.command.lastIndexOf('/');
  for (const card of document.querySelectorAll('[data-install]')) {
    const panel = card.querySelector('[role=tabpanel]');
    panel.id = card.classList.contains('large') ? 'install-command' : 'quick-command';
    for (const tab of card.querySelectorAll('[data-os]')) {
      const selected = tab.dataset.os === os;
      tab.id = panel.id + '-' + tab.dataset.os;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-controls', panel.id);
      tab.setAttribute('aria-selected', String(selected));
      if (selected) panel.setAttribute('aria-labelledby', tab.id);
    }
    card.querySelector('[data-prompt]').textContent = entry.prompt;
    // Prefer a break before the script name to splitting the host on phones.
    card.querySelector('[data-command]').replaceChildren(entry.command.slice(0, path), document.createElement('wbr'), entry.command.slice(path));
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
    const destination = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (index < 0 || !Number.isInteger(destination)) return;
    event.preventDefault();
    const next = tabs[(destination + tabs.length) % tabs.length];
    next.focus(); showOs(next.dataset.os);
  });
}
showOs(detected ?? 'windows');

async function copyCommand(code) {
  try { await navigator.clipboard.writeText(code.textContent); return true; } catch { /* select it for manual copying */ }
  const selection = getSelection();
  selection.selectAllChildren(code);
  try {
    if (document.execCommand?.('copy')) { selection.removeAllRanges(); return true; }
  } catch { /* leave the text selected */ }
  return false;
}

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const code = button.closest('[data-install]').querySelector('[data-command]');
    const label = button.querySelector('span');
    const done = await copyCommand(code);
    button.classList.toggle('copied', done);
    label.textContent = done ? 'Copied' : (detected === 'macos' ? 'Press ⌘C' : 'Press Ctrl+C');
    clearTimeout(button.resetTimer);
    button.resetTimer = setTimeout(() => { button.classList.remove('copied'); label.textContent = 'Copy'; }, 1800);
  });
}

// --- The live demo ------------------------------------------------------------
const frame = document.querySelector('[data-frame]');
const demo = document.querySelector('[data-demo]');
const tasks = [...document.querySelectorAll('[data-scenario]')];

const post = message => demo.contentWindow?.postMessage({ source: 'edith-site', ...message }, location.origin);
const markRunning = running => { for (const task of tasks) task.setAttribute('aria-pressed', String(task === running)); };
let demoLoaded = false, demoVisible = false, demoStarted = false, pendingTask;
function wake() {
  if (!demoLoaded || !demoVisible || demoStarted) return;
  post({ type: 'visible' });
  markRunning(tasks[0]);
  demoStarted = true;
}
function runTask(task) {
  markRunning(task);
  demoStarted = true;
  if (demoLoaded) post({ type: 'run', scenario: task.dataset.scenario });
  else {
    pendingTask = task;
    demo.loading = 'eager';
  }
}
demo.addEventListener('load', () => {
  demoLoaded = true;
  if (pendingTask) { runTask(pendingTask); pendingTask = null; }
  wake();
});
new IntersectionObserver(entries => { demoVisible = entries.some(entry => entry.isIntersecting); wake(); }, { threshold: .35 }).observe(frame);
for (const task of tasks) task.addEventListener('click', () => runTask(task));
addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== demo.contentWindow || event.data?.source !== 'edith-demo') return;
  if (event.data.type === 'busy') for (const task of tasks) task.disabled = Boolean(event.data.busy);
});
