import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { shellEnvironment } from '../shell-environment.js';
import { scaleBounds } from './zoom.js';
import { isRdpName } from './rdp-address.js';
import { powerShellChildEnv, powerShellHost } from '../windows-system.js';
import { machinePolicy } from '../machine-policy.js';
import { refuseLiveRemoteUnderTests } from '../test-remote-guard.js';

const source = fileURLToPath(new URL('./RemoteDesktop.cs', import.meta.url));

export function targetOf(address, port) {
  if (typeof address !== 'string' || address.includes('%') || (!isRdpName(address) && !isIP(address)) ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Enter a computer name or IP address and a port from 1 to 65535.');
  }
  return { address, port };
}

// Only a fixed program on the command line. The target is data, never
// PowerShell source. No credentials, saved profiles or connection files.
const bootstrap = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$refs = @('System.Windows.Forms','System.Drawing')
if ($PSVersionTable.PSEdition -eq 'Core') {
  $refs += @('System.Drawing.Primitives','System.ComponentModel.Primitives','System.ComponentModel.TypeConverter',
    'System.Windows.Forms.Primitives','System.ComponentModel','System.Console','System.Runtime.InteropServices',
    'System.Threading.Thread','System.Collections.Concurrent','System.Threading')
  foreach ($name in 'System.Private.Windows.Core','System.Private.Windows.GdiPlus') {
    if (Test-Path (Join-Path $PSHOME ($name + '.dll'))) { $refs += $name }
  }
}
Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:WINGMAN_RDP_SOURCE)) -ReferencedAssemblies $refs
[RemoteDesktop]::Run([long]$env:WINGMAN_RDP_PARENT, $env:WINGMAN_RDP_HOST, [int]$env:WINGMAN_RDP_PORT, $env:WINGMAN_RDP_TEST -eq '1')
`;

export function startControl({ address, port }, parent, test = false) {
  if (test !== true) refuseLiveRemoteUnderTests('Remote Desktop');
  const host = powerShellHost();
  return spawn(host.path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', bootstrap], {
    cwd: dirname(host.path), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...powerShellChildEnv(host, shellEnvironment()), WINGMAN_RDP_SOURCE: source, WINGMAN_RDP_HOST: address,
      WINGMAN_RDP_PORT: String(port), WINGMAN_RDP_PARENT: String(parent), WINGMAN_RDP_TEST: test ? '1' : '0' },
  });
}

// How long the helper has to leave after 'stop' before it is ended.
const STOP_GRACE_MS = 1500;

function running(child) {
  return child.exitCode === null && !child.signalCode && !child.killed;
}

// Ask the helper to disconnect and leave; end it if it does not. A pipe that
// is already closed, or a kill that fails, never throws into the caller.
function stopChild(child) {
  if (!running(child)) return;
  try {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('stop\n');
  } catch { /* the pipe is gone: end the process below */ }
  const force = setTimeout(() => {
    try { if (running(child)) child.kill(); } catch { /* already gone */ }
  }, STOP_GRACE_MS);
  force.unref();
  child.once('exit', () => clearTimeout(force));
}

export function createRemoteDesktop({ confirm, launch, notify, timeout = 20000, policy = machinePolicy() }) {
  let current = null, sequence = 0;
  const state = chatId => current?.chatId === chatId ? current.view : null;
  function update(session, phase, reason = null) {
    if (session !== current) return;
    const previous = session.view.phase;
    session.view = { ...session.view, phase, reason };
    if (phase === 'failed') session.view.failedAt = previous;
    if (session.finished) session.complete.resolve(phase);
    try { notify(session.chatId, session.view); } catch {
      // Never leave a smart-card session running without its controls.
      if (!session.finished) finish(session, 'failed');
      return;
    }
    if (phase === 'signed-in') session.complete.resolve(phase);
  }
  function finish(session, phase, reason) {
    if (!session || current !== session || session.finished) return;
    session.finished = true;
    session.dialog.abort();
    clearTimeout(session.timer);
    if (session.child) stopChild(session.child);
    update(session, phase, reason);
  }
  function reset() {
    finish(current, 'ended');
    current = null;
  }
  // The helper waits for a visible rectangle before creating the control.
  // Start this deadline whichever arrives last, the rectangle or 'ready'.
  function watchDisplay(session) {
    clearTimeout(session.timer);
    if (session.visible) session.timer = setTimeout(() => finish(session, 'failed'), timeout);
  }
  function begin(chatId, address, port) {
    if (policy.disableRemoteDesktop) throw new Error('Remote Desktop is disabled by your administrator.');
    const target = targetOf(address, port);
    if (current && !current.finished) throw new Error('Disconnect the current remote desktop first.');
    const session = { chatId, complete: Promise.withResolvers(), dialog: new AbortController(), view: { ...target, id: ++sequence, phase: 'confirming' } };
    current = session;
    update(session, 'confirming');
    if (!session.finished) session.started = start(session, target);
    return session;
  }
  async function start(session, target) {
    try {
      const approved = await confirm(target, session.dialog.signal);
      if (current !== session || session.finished) return;
      if (!approved) { finish(session, 'cancelled'); return; }
      update(session, 'starting');
      if (session.finished) return;
      const child = session.child = launch(target);
      const failed = () => finish(session, 'failed');
      // Keep listening: a later error (a failed kill) must not go unhandled.
      child.on('error', failed);
      child.stdin.on('error', failed);
      child.once('close', failed);
      session.timer = setTimeout(failed, timeout);
      const lines = createInterface({ input: child.stdout });
      // readline forwards errors from the pipe as its own error events.
      lines.on('error', failed);
      lines.once('close', failed);
      lines.on('line', line => {
        if (current !== session || session.finished) return;
        if (line === 'ready' && session.view.phase === 'starting') {
          watchDisplay(session);
          update(session, 'ready');
        } else if (line === 'preparing' && session.view.phase === 'ready' && !session.preparing) {
          session.preparing = true;
          // The panel can stay hidden indefinitely. Bound ActiveX setup
          // only once the first visible rectangle reaches the helper.
          clearTimeout(session.timer);
          session.timer = setTimeout(failed, timeout);
        } else if (['connecting', 'connected', 'signed-in'].includes(line)) {
          clearTimeout(session.timer);
          update(session, line);
        } else if (/^ended -?\d{1,10}$/.test(line)) {
          finish(session, 'ended', Number(line.slice(6)));
        }
      });
    } catch { finish(session, 'failed'); }
  }
  // A chat may request a connection, never confirm one or supply credentials.
  // A stop while signing in cancels that request only. Once signed in the
  // session belongs to the user until they disconnect or leave this chat.
  async function request(chatId, address, port, signal) {
    if (signal?.aborted) return 'cancelled';
    if (current && !current.finished) {
      const view = state(chatId);
      return view?.phase === 'signed-in' && view.port === port && typeof address === 'string'
        && view.address.toLowerCase() === address.toLowerCase() ? 'signed-in' : 'busy';
    }
    const session = begin(chatId, address, port);
    const stop = () => {
      if (session.view.phase !== 'signed-in') finish(session, 'cancelled');
    };
    const limit = setTimeout(stop, 5 * 60_000);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      return await session.complete.promise;
    } finally {
      signal?.removeEventListener('abort', stop);
      clearTimeout(limit);
    }
  }
  function bounds(chatId, id, box, scale) {
    if (state(chatId)?.id !== id || current.finished || !current.child) return false;
    const pixels = scaleBounds(box, scale);
    const message = pixels ? [pixels.x, pixels.y, pixels.width, pixels.height].join(' ') : 'hide';
    const session = current, input = session.child.stdin;
    if (input.destroyed || input.writableEnded) { finish(session, 'failed'); return false; }
    try { input.write(message + '\n'); } catch { finish(session, 'failed'); return false; }
    if (session.visible !== Boolean(pixels)) {
      session.visible = Boolean(pixels);
      if (session.view.phase === 'ready' && !session.preparing) watchDisplay(session);
    }
    return true;
  }
  return {
    async connect(chatId, address, port) { await begin(chatId, address, port).started; },
    request, state, bounds, reset,
    disconnect(chatId, id) { if (state(chatId)?.id === id) finish(current, 'ended'); },
    showChat(chatId) { if (current && current.chatId !== chatId) reset(); },
    endChat(chatId) { if (current?.chatId === chatId) reset(); },
  };
}
