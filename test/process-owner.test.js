// Process ownership (src/process-owner.js).

process.env.TZ = 'America/New_York';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixtureHome } from './helpers/fixture-home.js';
fixtureHome('process-owner', { env: { EDITH_LOG: '1' } });
const { CONFIG_DIR } = await import('../src/constants.js');
const { processAlive, PROCESS_STARTED_AT, bootTime } = await import('../src/process-owner.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });

test('an owner that started before the last boot is dead even when its PID is in use', () => {
  assert.equal(processAlive(process.pid, PROCESS_STARTED_AT), true);
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(process.pid, bootTime() - 10 * 60_000), false);
  assert.ok(PROCESS_STARTED_AT <= Date.now());
});
