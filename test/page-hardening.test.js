// Web features Wingman's pages do without on the pinned Chromium (#827).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DISABLED_PAGE_FEATURES, DISABLED_PROCESS_FEATURES, hardenedPagePreferences, hardenRendererProcesses, withFeatures } from '../src/desktop/page-hardening.js';

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// A stand-in for Electron's app with its command line.
function fakeApp({ ready = false, switches = {} } = {}) {
  const calls = [];
  return {
    calls, switches,
    isReady: () => ready,
    enableSandbox: () => calls.push('enableSandbox'),
    commandLine: {
      getSwitchValue: (name) => switches[name] ?? '',
      appendSwitch: (name, value) => { switches[name] = value; calls.push(`appendSwitch ${name}`); },
    },
  };
}

test('pages go without device APIs and WebXR', () => {
  assert.deepEqual(hardenedPagePreferences(), { disableBlinkFeatures: 'WebUSB,WebHID,Serial,WebBluetooth,WebXR' });
  assert.deepEqual([...DISABLED_PROCESS_FEATURES], ['WebGPUService']);
  assert.ok(Object.isFrozen(DISABLED_PAGE_FEATURES));
});

test('feature names are added to a list once, keeping what is there', () => {
  assert.equal(withFeatures('', ['WebGPUService']), 'WebGPUService');
  assert.equal(withFeatures(undefined, ['A', 'B']), 'A,B');
  assert.equal(withFeatures('Other, WebGPUService', ['WebGPUService']), 'Other,WebGPUService');
  assert.equal(withFeatures('Other', ['WebGPUService']), 'Other,WebGPUService');
});

test('before Electron is ready, WebGPU is turned off and every renderer is sandboxed', () => {
  const app = fakeApp({ switches: { 'disable-features': 'SomethingElse' } });
  assert.deepEqual(hardenRendererProcesses(app), { applied: true, reason: null });
  assert.equal(app.switches['disable-features'], 'SomethingElse,WebGPUService');
  assert.deepEqual(app.calls, ['appendSwitch disable-features', 'enableSandbox']);
});

test('once Electron is ready nothing is changed, and that is recorded', () => {
  const app = fakeApp({ ready: true });
  const recorded = [];
  assert.deepEqual(hardenRendererProcesses(app, { record: (reason) => recorded.push(reason) }), { applied: false, reason: 'too_late' });
  assert.deepEqual(app.calls, []);
  assert.deepEqual(recorded, ['too_late']);
});

// Both modules import Electron, so their wiring is read from the source.
test('browser tabs, artifact pages and both Electron entry points use the hardening', () => {
  assert.match(source('src/desktop/browser-view.js'), /const TAB_PREFERENCES = Object\.freeze\(\{[^}]*\.\.\.hardenedPagePreferences\(\) \}\)/);
  // Last, so no caller's extra preferences turn it off.
  assert.match(source('src/desktop/artifact-session.js'), /\.\.\.extra, \.\.\.hardenedPagePreferences\(\) \};/);
  assert.match(source('src/desktop/main.js'), /^hardenRendererProcesses\(app, /m);
  assert.match(source('src/desktop/pdf-print-main.js'), /hardenRendererProcesses\(app\);/);
});
