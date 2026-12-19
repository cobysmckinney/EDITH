// One start of the desktop app for the kill stage (test/desktop-kill-smoke.js
// starts it with the desktop runtime and reads what it prints). It runs the
// app through the boot guard, as src/main.js does, in the fixture home the
// stage names (WINGMAN_KILL_FIXTURE), then plays its phase:
//   --phase=work   start a long task and say when its command runs
//   --phase=check  the relaunch after the kill (see the stage)
//   --phase=clean  the launch after a clean quit
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { useDesktopFixture } from '../scripts/desktop-fixture.js';

const phase = process.argv.find(arg => arg.startsWith('--phase='))?.slice('--phase='.length);
const fixture = process.env.WINGMAN_KILL_FIXTURE;
const say = (type, fields = {}) => console.log(`KILL-SMOKE ${JSON.stringify({ type, ...fields })}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function drive() {
  if (!fixture || !['work', 'check', 'clean'].includes(phase)) throw new Error('Run this through test/desktop-kill-smoke.js.');
  os.homedir = () => fixture;
  syncBuiltinESMExports();
  useDesktopFixture(app, fixture);
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dataDir = join(fixture, '.edith');
  const { launchRelease } = await import('../src/update/boot-guard.js');
  await launchRelease(['electron', join(root, 'src', 'main.js'), 'desktop'], { packageRoot: root, start: () => import('../src/desktop/main.js') });
  await app.whenReady();
  for (let i = 0; !BrowserWindow.getAllWindows().length && i < 400; i++) await sleep(25);
  const window = BrowserWindow.getAllWindows()[0];
  if (window.webContents.isLoading()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
  window.webContents.setBackgroundThrottling(false);
  const js = code => window.webContents.executeJavaScript(code);
  const until = async (code, tries = 800) => {
    for (let i = 0; i < tries; i++) { if (await js(code)) return; await sleep(25); }
    throw new Error(`Timed out: ${code}`);
  };
  const waitFor = async (check, tries = 800) => {
    for (let i = 0; i < tries; i++) { if (await check()) return; await sleep(25); }
    throw new Error(`Timed out: ${check}`);
  };
  const packs = () => { try { return readdirSync(join(dataDir, 'debug')).filter(name => name.endsWith('incident-previous_run_unclean.txt')); } catch { return []; } };
  await until("!!document.getElementById('input') && !!document.querySelector('#bots-list [data-bot-id=main].selected')");

  if (phase === 'work') {
    await js(`(() => {
      const field = document.getElementById('input');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'Run the long task');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await until("!!document.querySelector('.turn-active .step-running')");
    // The checkpoint naming the command as pending is written before it runs.
    await waitFor(() => readdirSync(join(dataDir, 'sessions')).some(name => name.startsWith('recovery-')));
    await sleep(1000);
    say('ready-to-kill');
    return;
  }

  if (phase === 'check') {
    await until("!!document.getElementById('unclean-exit')");
    const text = await js("document.getElementById('unclean-exit').textContent");
    assert.match(text, /^Wingman closed unexpectedly at [^.]+\. Your work was restored\.Details×$/);
    assert.equal(await js("document.querySelectorAll('#unclean-exit').length"), 1);
    assert.equal(packs().length, 1, 'one previous_run_unclean pack');
    // Wingman reopens, and the command running at the kill is shown with
    // its outcome unknown, never as not run.
    await until("(document.getElementById('messages')?.textContent ?? '').includes('Run the long task')");
    await until("(document.getElementById('messages')?.textContent ?? '').includes('Outcome unknown: run_shell was still running when Wingman closed.')");
    // Details opens that pack in the Activity drawer.
    await js("document.querySelector('#unclean-exit .outline-button').click()");
    await until("(document.querySelector('.pack-contents')?.textContent ?? '').includes('previous_run_unclean')");
    assert.match(await js("document.querySelector('.pack-contents').textContent"), /Last run: {2}started /);
    await js("document.querySelector('#unclean-exit .icon-button').click()");
    await until("!document.getElementById('unclean-exit')");
    assert.equal(await js('window.wingman.uncleanExit.notice()'), null);
    // A renderer that crashes in native code leaves a dump here, and nothing is sent.
    const preload = join(fixture, 'crash-preload.cjs');
    writeFileSync(preload, 'process.crash();\n');
    const crasher = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
    crasher.loadURL('about:blank').catch(() => {});
    const dumps = () => { try { return readdirSync(join(dataDir, 'crashes'), { recursive: true }).filter(name => String(name).endsWith('.dmp')); } catch { return []; } };
    await waitFor(() => dumps().length > 0, 1200);
    if (!crasher.isDestroyed()) crasher.destroy();
    say('passed', { dumps: dumps().length });
    app.quit();
    return;
  }

  // clean: the run before quit cleanly.
  await sleep(2000);
  assert.equal(await js("!!document.getElementById('unclean-exit')"), false);
  assert.equal(await js('window.wingman.uncleanExit.notice()'), null);
  assert.equal(packs().length, 1, 'no new pack');
  say('passed');
  app.quit();
}

drive().catch(error => { say('failed', { message: String(error?.stack ?? error) }); app.exit(1); });
