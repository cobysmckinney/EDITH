// Saved sessions and recovery checkpoints (src/sessions.js).

process.env.TZ = 'America/New_York';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-sessions-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1';
const { CONFIG_DIR, SESSION_DIR, OPEN_CHATS_PATH } = await import('../src/constants.js');
const schedule = await import('../src/schedule.js');
const sessions = await import('../src/sessions.js');
const { PROCESS_STARTED_AT } = await import('../src/process-owner.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));
const state = (text = 'fixture task') => ({ messages: [{ role: 'user', content: text }], model: 'm', toolMode: 'native' });
const job = (id, overrides = {}) => ({ id, name: `Job ${id}`, schedule: 'every 1h', prompt: 'read only', enabled: true,
  next_run_at: new Date(Date.now() - 60_000).toISOString(), last_run_at: null, last_status: null, runs: 0, ...overrides });

// What a listing holds of a loaded session: the listed fields, no task state.
const LISTED = ['id', 'file', 'title', 'customTitle', 'savedAt', 'model', 'workspace', 'directory', 'toolMode', 'conversationId',
  'recovery', 'owner', 'kept', 'scheduled', 'automatic', 'botChat'];
const listedShape = (loaded) => ({ ...Object.fromEntries(LISTED.filter(key => loaded[key] != null).map(key => [key, loaded[key]])),
  messageCount: loaded.messages.length });

test('listSessions does not re-read unchanged session files and saveSession counts by directory listing', () => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  for (let index = 0; index < 3; index++) sessions.saveSession(state(`task ${index}`));
  assert.equal(sessions.listSessions().length, 3);
  const reads = mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    assert.equal(sessions.listSessions().length, 3);
    sessions.saveSession(state('fourth'));
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(sessions.listSessions().length, 4);
    assert.equal(reads.mock.callCount(), 0, 'a file this process wrote is listed from what was written');
  } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  // What is listed that way is what reading the file back gives.
  for (const listed of sessions.listSessions()) assert.deepEqual(listed, listedShape(sessions.loadSession(listed.id)));
  const newest = sessions.listSessions().find(entry => entry.title === 'fourth');
  fs.writeFileSync(newest.file, fs.readFileSync(newest.file, 'utf8').replace('fourth', 'fifth'));
  assert.equal(sessions.listSessions()[0].title, 'fifth');
});

test('a listing carries the listed fields, not the task state, and stores only those (#525)', async () => {
  const { LISTING_PATH, LISTING_VERSION } = await import('../src/session-listing-store.js');
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  const taskEvidence = { version: 1, taskId: 'task-1', objective: 'x'.repeat(5_000), actions: [], observations: [] };
  const saved = sessions.saveSession({ ...state('with a task'), taskEvidence, plan: [{ text: 'step', status: 'pending' }], taskNotes: ['a note'] });
  const loaded = sessions.loadSession(saved.id);
  assert.ok(loaded.taskEvidence, 'the session file keeps its task');
  const listed = sessions.listSessions().find(entry => entry.id === saved.id);
  assert.deepEqual(listed, listedShape(loaded));
  for (const field of ['taskEvidence', 'taskUpdate', 'taskWorkspace', 'plan', 'taskNotes', 'activeSkills', 'summary', 'messages']) {
    assert.equal(Object.hasOwn(listed, field), false, field);
  }
  assert.deepEqual(sessions.savedSessionInfo(saved.id), listed);
  const stored = JSON.parse(fs.readFileSync(LISTING_PATH, 'utf8'));
  assert.equal(stored.version, LISTING_VERSION);
  assert.deepEqual(stored.sessions[`${saved.id}.json`].metadata, listed);
  assert.doesNotMatch(fs.readFileSync(LISTING_PATH, 'utf8'), /xxxxx/, 'the task objective is not in the stored listing');
});

test('a stored listing from the previous version or with entries a listing cannot sort is read from the files again', async () => {
  const store = await import('../src/session-listing-store.js');
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  const saved = sessions.saveSession(state('stored'));
  sessions.listSessions();
  const entry = JSON.parse(fs.readFileSync(store.LISTING_PATH, 'utf8')).sessions[`${saved.id}.json`];
  fs.writeFileSync(store.LISTING_PATH, JSON.stringify({ version: 1, sessions: { [`${saved.id}.json`]: entry } }));
  assert.deepEqual(store.readStoredListing(), [], 'a version 1 listing (with task state) is not used');
  const { savedAt, ...unsorted } = entry.metadata;
  fs.writeFileSync(store.LISTING_PATH, JSON.stringify({ version: store.LISTING_VERSION, sessions: {
    good: entry, noSavedAt: { key: entry.key, metadata: unsorted }, noId: { key: entry.key, metadata: { ...entry.metadata, id: 7 } } } }));
  assert.deepEqual(store.readStoredListing().map(([name]) => name), ['good']);
});

test('recovery checkpoints skip reloading their own file and write compact JSON', () => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  const id = `recovery-${sessions.makeSessionId()}`;
  sessions.saveRecovery(state(), id, 'owner-a');
  const reads = mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try { sessions.saveRecovery(state('next'), id, 'owner-a'); } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(reads.mock.callCount(), 0);
  const text = fs.readFileSync(sessions.sessionPath(id), 'utf8');
  assert.doesNotMatch(text, /\n/);
  const saved = sessions.loadSession(id);
  assert.equal(saved.owner.startedAt, PROCESS_STARTED_AT);
  assert.throws(() => sessions.saveRecovery(state(), id, 'owner-b'), /another instance/);
  // Pretty-printed legacy files still load.
  fs.writeFileSync(sessions.sessionPath('legacy-pretty'), JSON.stringify(sessions.serializeSession(state('legacy')), null, 2));
  assert.equal(sessions.loadSession('legacy-pretty').title, 'legacy');
});

test('scheduled pruning respects pinned records and the job saved in the file', () => {
  const jobId = 'daily';
  const pinned = sessions.saveSession(state('Important'), { scheduledJob: jobId }).id;
  sessions.updateSavedConversation([pinned], { kept: true });
  const other = sessions.saveSession(state('Other'), { scheduledJob: 'daily-2026-01-01T' }).id;
  const old = sessions.saveSession(state('Old'), { scheduledJob: jobId }).id;
  sessions.pruneScheduledSessions(jobId, 0);
  assert.equal(sessions.sessionExists(old), false);
  assert.equal(sessions.sessionExists(pinned), true);
  assert.equal(sessions.sessionExists(other), true);
});

test('scheduled pruning leaves open chats and the run just saved after a clock correction', (t) => {
  const scheduledJob = 'clock';
  const open = sessions.saveSession(state('Open'), { scheduledJob }).id;
  const old = sessions.saveSession(state('Old'), { scheduledJob }).id;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 60_000 });
  const newest = sessions.saveSession(state('Latest'), { scheduledJob }).id;
  fs.writeFileSync(OPEN_CHATS_PATH, JSON.stringify({ chats: [{ sessionId: open }] }));
  try { sessions.pruneScheduledSessions(scheduledJob, 1, newest); }
  finally { fs.unlinkSync(OPEN_CHATS_PATH); }
  assert.equal(sessions.sessionExists(open), true);
  assert.equal(sessions.sessionExists(old), false);
  assert.equal(sessions.sessionExists(newest), true);
});

test('scheduled-run sessions are pruned per job', () => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  sessions.ensureSessionDir();
  const saved = [];
  for (let index = 0; index < 7; index++) {
    // Ids order by their millisecond timestamp; two saves in the same
    // millisecond have no defined order, so give each run its own.
    const started = Date.now();
    while (Date.now() === started) { /* wait for the next millisecond */ }
    sessions.pruneScheduledSessions('abc12345', 4);
    saved.push(sessions.saveSession({ ...state(`run ${index}`), title: '[Scheduled] Check' }, { scheduledJob: 'abc12345' }).id);
  }
  sessions.saveSession({ ...state('other job'), title: '[Scheduled] Other' }, { scheduledJob: 'abc12345-x' });
  const scheduled = sessions.listSessions().filter(entry => entry.scheduled === 'abc12345');
  assert.equal(scheduled.length, 5);
  assert.deepEqual(scheduled.map(entry => entry.id).sort(), saved.slice(-5).sort());
  assert.equal(sessions.listSessions().filter(entry => entry.scheduled === 'abc12345-x').length, 1);
  assert.throws(() => sessions.saveSession(state(), { scheduledJob: '../x' }), /Invalid scheduled job id/);
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
});
