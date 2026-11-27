// Process ownership (src/process-owner.js).

process.env.TZ = 'America/New_York';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-process-owner-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1';
const { CONFIG_DIR } = await import('../src/constants.js');
const { processAlive, PROCESS_STARTED_AT, bootTime } = await import('../src/process-owner.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

test('an owner that started before the last boot is dead even when its PID is in use', () => {
  assert.equal(processAlive(process.pid, PROCESS_STARTED_AT), true);
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(process.pid, bootTime() - 10 * 60_000), false);
  assert.ok(PROCESS_STARTED_AT <= Date.now());
});
