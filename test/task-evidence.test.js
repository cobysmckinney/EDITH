import test from 'node:test';
import { taskOutcome } from '../src/task-evidence.js';

test('host outcome distinguishes verified effects, partial submissions, blockers and unknowns', () => {
  const action = (state, extra = { name: 'edit_file', expectedRevision: 'a'.repeat(64) }) => ({ id: `task:1`, state, ...extra });
  assert.equal(taskOutcome({ actions: [], unresolved: () => [] }), 'Finished');
  assert.equal(taskOutcome({ actions: [action('verified')], unresolved: () => [] }), 'Verified');
  // Submitted and checkable (an edit with a revision), not yet checked.
  assert.equal(taskOutcome({ actions: [action('submitted')], unresolved: () => [action('submitted')] }), 'Partial');
  // Submitted with no way to check it: done, never Verified.
  const shell = action('submitted', { name: 'run_shell', expectedRevision: null });
  assert.equal(taskOutcome({ actions: [shell], unresolved: () => [shell] }), 'Finished');
  assert.equal(taskOutcome({ actions: [action('verified'), shell], unresolved: () => [shell] }), 'Finished');
  assert.equal(taskOutcome({ actions: [action('failed')], unresolved: () => [action('failed')] }), 'Blocked');
  assert.equal(taskOutcome({ actions: [action('outcome_unknown')], unresolved: () => [action('outcome_unknown')] }), 'Unknown');
});
import assert from 'node:assert/strict';
import { createTaskEvidence, validTaskEvidence, taskReceiptReport, openActions, uncheckedActions } from '../src/task-evidence.js';
import { canonicalPath, resolveAbsPath } from '../src/paths.js';
const fileTarget = value => typeof value === 'string' && value.length ? canonicalPath(resolveAbsPath(value)) : null;

const revisionA = 'a'.repeat(64), revisionB = 'b'.repeat(64);
test('file read of a different target or wrong revision cannot verify a write', () => {
  const ledger = createTaskEvidence('task-1');
  const action = ledger.record('edit_file', { path: '/tmp/A' }, { path: '/tmp/A', revision: revisionA, action: 'modified' }, 'mutating');
  assert.equal(action.state, 'submitted');
  ledger.record('read_file', { path: '/tmp/B' }, { revision: revisionA, content: 'x' }, 'read-only');
  assert.equal(ledger.unresolved().length, 1);
  ledger.record('read_file', { path: '/tmp/A' }, { revision: revisionB, content: 'x' }, 'read-only');
  assert.equal(ledger.unresolved().length, 1);
  ledger.record('read_file', { path: '/tmp/A' }, { revision: revisionA, content: 'x' }, 'read-only');
  assert.equal(ledger.unresolved().length, 0);
  assert.equal(action.state, 'verified');
});

test('one observation resolves only its matching action and custom success is not verification', () => {
  const ledger = createTaskEvidence('task-2');
  ledger.record('edit_file', { path: '/tmp/A' }, { path: '/tmp/A', revision: revisionA }, 'mutating');
  ledger.record('edit_file', { path: '/tmp/B' }, { path: '/tmp/B', revision: revisionB }, 'mutating');
  ledger.record('read_file', { path: '/tmp/A' }, { revision: revisionA }, 'read-only');
  assert.deepEqual(ledger.unresolved().map(x => x.target), [fileTarget('/tmp/B')]);
  ledger.record('custom', {}, { ok: true }, 'mutating');
  assert.equal(ledger.unresolved().length, 2);
  assert.equal(ledger.unresolved()[1].state, 'submitted');
});

test('one read-back does not verify two writes to the same target', () => {
  const ledger = createTaskEvidence('task-same-target');
  const first = ledger.record('edit_file', { path: '/tmp/A' }, { revision: revisionA }, 'mutating');
  const second = ledger.record('edit_file', { path: '/tmp/A' }, { revision: revisionA }, 'mutating');
  ledger.record('read_file', { filename: '/tmp/A' }, { revision: revisionA }, 'read-only');
  assert.equal(second.state, 'verified');
  assert.equal(first.state, 'submitted');
});

test('a file edited twice and read back once no longer holds the task open (#477)', async () => {
  const { openActions } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('task-twice');
  const first = ledger.record('edit_file', { path: '/tmp/twice' }, { revision: revisionA }, 'mutating');
  ledger.record('edit_file', { path: '/tmp/twice' }, { revision: revisionB }, 'mutating');
  // The later write carries the obligation until it is read back.
  assert.deepEqual(openActions(ledger).map(action => action.expectedRevision), [revisionB]);
  assert.equal(taskOutcome(ledger), 'Partial');
  ledger.record('read_file', { filename: '/tmp/twice' }, { revision: revisionB }, 'read-only');
  assert.equal(first.state, 'submitted', 'the record keeps the first write as it was');
  assert.deepEqual(openActions(ledger), []);
  assert.equal(taskOutcome(ledger), 'Verified');
  // Still superseded once the verified write has been archived.
  for (let i = 0; i < 95; i++) ledger.record('custom', { i }, { ok: true }, 'mutating');
  ledger.snapshot();
  assert(ledger.archived.length > 0);
  assert.deepEqual(openActions(ledger).filter(action => action.name === 'edit_file'), []);
  // A failed or different-file later change does not replace it.
  const other = createTaskEvidence('task-other');
  other.record('edit_file', { path: '/tmp/one' }, { revision: revisionA }, 'mutating');
  other.record('edit_file', { path: '/tmp/one' }, { error: 'disk full' }, 'mutating');
  other.record('edit_file', { path: '/tmp/two' }, { revision: revisionB }, 'mutating');
  assert.equal(openActions(other).filter(action => action.state === 'submitted').length, 2);
});

test('a matching change in flight is running, not unknown, and a refused begin leaves no record (#481)', () => {
  const ledger = createTaskEvidence('task-flight');
  const running = ledger.begin('slow_change', { entry: 'same' });
  assert.equal(ledger.unknownFor('slow_change', { entry: 'same' }), null);
  assert.equal(ledger.runningFor('slow_change', { entry: 'same' }).id, running.id);
  assert.equal(ledger.runningFor('slow_change', { entry: 'other' }), null);
  ledger.record('slow_change', { entry: 'same' }, { ok: true }, 'mutating', running.id);
  assert.equal(ledger.runningFor('slow_change', { entry: 'same' }), null);
  // An interrupted call (begun, then the process restarted) still blocks.
  const interrupted = ledger.begin('edit_file', { path: '/tmp/flight' });
  const restored = createTaskEvidence('task-flight', ledger.snapshot());
  assert.equal(restored.unknownFor('edit_file', { path: '/tmp/flight' }).id, interrupted.id);
  assert.equal(restored.runningFor('edit_file', { path: '/tmp/flight' }), null);
  // discard: a call refused right after it began stays out of the record.
  assert.equal(ledger.discard(interrupted.id), true);
  assert.equal(ledger.actions.some(action => action.id === interrupted.id), false);
  assert.equal(ledger.discard(running.id), false, 'a recorded action is never discarded');
});

test('pre-dispatch uncertainty is replaced by a receipt without creating a second action', () => {
  const ledger = createTaskEvidence('task-4');
  const pending = ledger.begin('edit_file', { path: '/tmp/A' });
  assert.equal(pending.state, 'outcome_unknown');
  const completed = ledger.record('edit_file', { path: '/tmp/A' }, { path: '/tmp/A', revision: revisionA }, 'mutating', pending.id);
  assert.equal(completed.id, pending.id);
  assert.equal(ledger.actions.length, 1);
  assert.equal(completed.state, 'submitted');
});

test('session metadata rejects a fabricated verified observation', () => {
  const ledger = createTaskEvidence('task-5');
  const action = ledger.record('edit_file', { path: '/tmp/A' }, { revision: revisionA }, 'mutating');
  action.state = 'verified';
  action.verification = { predicate: 'revision_equal', observation: { target: '/tmp/A', revision: revisionA, observedAt: new Date().toISOString() } };
  assert.equal(validTaskEvidence(ledger.snapshot()), null);
});

test('shell nonzero exits fail and a successful unrelated result cannot erase failure', () => {
  const ledger = createTaskEvidence('task-shell');
  const failed = ledger.record('run_shell', { command: 'false' }, { exit_code: 1 }, 'mutating');
  ledger.record('custom_read', {}, { ok: true }, 'read-only');
  assert.equal(failed.state, 'failed');
  assert.deepEqual(ledger.unresolved().map(action => action.id), [failed.id]);
});

test('an interrupted pre-dispatch action survives resume without being resubmitted', () => {
  const ledger = createTaskEvidence('task-crash');
  const pending = ledger.begin('edit_file', { path: '/tmp/A' });
  const resumed = createTaskEvidence('task-crash', structuredClone(ledger.snapshot()));
  assert.deepEqual(resumed.unresolved().map(action => [action.id, action.state]), [[pending.id, 'outcome_unknown']]);
  assert.equal(resumed.snapshot().actions.length, 1);
});

test('denied, failed, and unknown action states remain distinct', () => {
  const ledger = createTaskEvidence('task-3');
  const denied = ledger.record('custom', {}, { denied: true }, 'mutating');
  const failed = ledger.record('custom', {}, { error: 'failed' }, 'mutating');
  const unknown = ledger.record('custom', {}, { outcome_unknown: true }, 'mutating');
  assert.deepEqual([denied.state, failed.state, unknown.state], ['not_executed','failed','outcome_unknown']);
  assert.equal(ledger.unresolved().length, 3);
});

test('large verified history persists unresolved work and monotonic action IDs without silent loss', () => {
  const ledger = createTaskEvidence('task-many');
  const pending = ledger.begin('custom', {});
  for (let i = 0; i < 110; i++) {
    const action = ledger.record('edit_file', { path: `/tmp/file-${i}` }, { revision: revisionA }, 'mutating');
    ledger.record('read_file', { filename: `/tmp/file-${i}` }, { revision: revisionA }, 'read-only');
    assert.equal(action.state, 'verified');
  }
  const snapshot = ledger.snapshot();
  assert.notEqual(validTaskEvidence(snapshot), null);
  const resumed = createTaskEvidence('task-many', structuredClone(snapshot));
  assert.deepEqual(resumed.unresolved().map(action => action.id), [pending.id]);
  assert.notEqual(resumed.begin('custom', {}).id, pending.id);
  assert.equal(snapshot.verifiedCount + snapshot.actions.filter(action => action.state === 'verified').length, 110);
});

test('verified archive retains concrete receipt references across recovery without evicting unknown work', () => {
  let ledger = createTaskEvidence('task-archive');
  const unknown = ledger.begin('custom', {});
  for (let i = 0; i < 160; i++) {
    const args = { path: `/tmp/archive-${i}` };
    const action = ledger.begin('edit_file', args);
    ledger.record('edit_file', args, { revision: revisionA }, 'mutating', action.id);
    ledger.record('read_file', { filename: args.path }, { revision: revisionA }, 'read-only');
    ledger = createTaskEvidence('task-archive', structuredClone(ledger.snapshot()));
  }
  const saved = ledger.snapshot();
  assert.equal(saved.archived.length + saved.actions.filter(a => a.state === 'verified').length, 160);
  assert.deepEqual(saved.archived[0], { id: 'task-archive:2', name: 'edit_file', target: fileTarget('/tmp/archive-0'),
    expectedRevision: revisionA, verifiedAt: saved.archived[0].verifiedAt, predicate: 'revision_equal',
    artifact: { version: 1, sourceActionId: 'task-archive:2', kind: 'file', uri: fileTarget('/tmp/archive-0'),
      revision: revisionA, observedAt: saved.archived[0].artifact.observedAt, privacy: 'private' } });
  assert(saved.archived[0].artifact.observedAt <= saved.archived[0].verifiedAt);
  assert.deepEqual(ledger.unresolved().map(a => a.id), [unknown.id]);
  assert.equal(validTaskEvidence({ ...saved, archived: [...saved.archived, { ...saved.archived[0], id: unknown.id }] }), null);
  // The receipt is kept as unknown. Its retry gate was released by the reads
  // that followed each restore (an inspection, test/task-engine.test.js).
  assert.equal(ledger.actions.find(action => action.id === unknown.id).state, 'outcome_unknown');
  assert.equal(ledger.unknownFor('custom', {}), null);
  assert.equal(Number(ledger.begin('custom', {}).id.split(':').at(-1)), 162);
});

test('receipt report exposes only host IDs and states, never targets or private values', async () => {
  const { taskReceiptReport } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('task-private');
  const action = ledger.record('edit_file', { path: '/tmp/private-document' }, { revision: revisionA }, 'mutating');
  ledger.record('read_file', { filename: '/tmp/private-document' }, { revision: revisionA }, 'read-only');
  const unknown = ledger.begin('custom', { secret: 'credential' });
  const report = taskReceiptReport(ledger.snapshot());
  assert.match(report, new RegExp(`verified ${action.id}`));
  assert.match(report, new RegExp(`unresolved ${unknown.id} \\(outcome_unknown\\)`));
  assert(!/private-document|credential|\/tmp\/|[a-f0-9]{64}/.test(report));
});

test('the verified archive rolls: the oldest receipts go and the count keeps them', () => {
  const ledger = createTaskEvidence('task-exhaust');
  const unknown = ledger.begin('custom', {});
  for (let i = 0; i < 199; i++) {
    ledger.record('edit_file', { path: `/tmp/exhaust-${i}` }, { revision: revisionA }, 'mutating');
    ledger.record('read_file', { filename: `/tmp/exhaust-${i}` }, { revision: revisionA }, 'read-only');
    ledger.snapshot();
  }
  const next = ledger.begin('custom', { other: true });
  assert.equal(next.id, 'task-exhaust:201');
  // Begun and never recorded: running in this process, unknown once restored.
  assert.equal(ledger.runningFor('custom', {}).id, unknown.id);
  const snapshot = ledger.snapshot();
  assert.notEqual(validTaskEvidence(snapshot), null);
  assert.equal(createTaskEvidence('task-exhaust', snapshot).unknownFor('custom', {}).id, unknown.id);
  // The oldest verified receipts left the archive; the newest are kept.
  assert.equal(snapshot.archived.length, 100);
  assert(Number(snapshot.archived[0].id.split(':')[1]) > 2);
  assert.equal(snapshot.verifiedCount + ledger.actions.filter(a => a.state === 'verified').length, 199);
  assert.equal(taskOutcome(ledger), 'Unknown');
});

test('a full record drops its oldest action instead of refusing the next one', () => {
  const ledger = createTaskEvidence('task-full');
  for (let i = 0; i < 150; i++) ledger.record('custom', { i }, { ok: true }, 'mutating');
  assert.equal(ledger.actions.length, 100);
  assert.equal(ledger.actions[0].id, 'task-full:51');
  assert.equal(ledger.actions.at(-1).id, 'task-full:150');
  assert.equal(ledger.droppedUnresolved(), 50);
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.droppedUnresolved, 50);
  const resumed = createTaskEvidence('task-full', structuredClone(snapshot));
  assert.equal(resumed.droppedUnresolved(), 50);
  assert.equal(resumed.record('custom', { i: 150 }, { ok: true }, 'mutating').id, 'task-full:151');
  assert.match(taskReceiptReport(resumed.snapshot()), /51 older unresolved receipts dropped/);
});

test('a dropped unknown action no longer blocks a repeat, and a task that dropped one is never Verified', () => {
  const ledger = createTaskEvidence('task-forgot');
  ledger.record('custom', { only: 1 }, { outcome_unknown: true }, 'mutating');
  assert(ledger.unknownFor('custom', { only: 1 }));
  for (let i = 0; i < 100; i++) {
    ledger.record('edit_file', { path: `/tmp/forgot-${i}` }, { revision: revisionA }, 'mutating');
    ledger.record('read_file', { filename: `/tmp/forgot-${i}` }, { revision: revisionA }, 'read-only');
  }
  // Verified actions are archived first; the unknown one is the oldest left.
  ledger.snapshot();
  for (let i = 0; i < 100; i++) ledger.record('edit_file', { path: `/tmp/later-${i}` }, { revision: revisionB }, 'mutating');
  assert.equal(ledger.unknownFor('custom', { only: 1 }), null);
  assert.equal(ledger.droppedUnresolved(), 1);
  for (let i = 0; i < 100; i++) ledger.record('read_file', { filename: `/tmp/later-${i}` }, { revision: revisionB }, 'read-only');
  assert.equal(ledger.unresolved().length, 0);
  assert.equal(taskOutcome(ledger), 'Finished');
});

test('only a record of nothing but running calls is full', () => {
  const ledger = createTaskEvidence('task-running');
  for (let i = 0; i < 100; i++) ledger.begin('custom', { i });
  assert.throws(() => ledger.begin('custom', { i: 100 }), /capacity/);
  assert.equal(ledger.unresolved().length, 100);
});

test('each subagent run keeps its own rolling record, saved with the task', () => {
  const ledger = createTaskEvidence('task-family');
  ledger.record('custom', { root: true }, { ok: true }, 'mutating');
  const child = ledger.startChild();
  assert.equal(child.taskId, 'task-family-s1');
  for (let i = 0; i < 130; i++) child.record('custom', { i }, { ok: true }, 'mutating');
  // The child's actions fill its own record, never the task's.
  assert.equal(ledger.actions.length, 1);
  assert.equal(child.actions.length, 100);
  assert.equal(child.droppedUnresolved(), 30);
  assert.equal(ledger.unresolved().length, 101);
  assert.equal(taskOutcome(ledger), 'Finished');
  child.close();
  const snapshot = structuredClone(ledger.snapshot());
  assert.equal(snapshot.subrecords.length, 1);
  assert.notEqual(validTaskEvidence(snapshot), null);
  const resumed = createTaskEvidence('task-family', snapshot);
  assert.deepEqual(resumed.records().map(record => record.taskId), ['task-family', 'task-family-s1']);
  assert.equal(resumed.unresolved().length, 101);
  assert.equal(resumed.startChild().taskId, 'task-family-s2');
  // Nested or duplicated subagent records are refused whole.
  assert.equal(validTaskEvidence({ ...snapshot, subrecords: [{ ...snapshot.subrecords[0], subrecords: [] }] }), null);
  assert.equal(validTaskEvidence({ ...snapshot, subrecords: [snapshot.subrecords[0], snapshot.subrecords[0]] }), null);
  assert.equal(validTaskEvidence({ ...snapshot, nextChild: 0 }), null);
});

test('an unknown or running change in one record holds back the same change in the others', () => {
  const ledger = createTaskEvidence('task-shared');
  const first = ledger.startChild();
  const second = ledger.startChild();
  const running = first.begin('edit_file', { path: '/tmp/shared' });
  assert.equal(second.runningFor('edit_file', { path: '/tmp/shared' }).id, running.id);
  assert.equal(ledger.runningFor('edit_file', { path: '/tmp/shared' }).id, running.id);
  first.record('edit_file', { path: '/tmp/shared' }, { timed_out: true }, 'mutating', running.id);
  assert.equal(second.unknownFor('edit_file', { path: '/tmp/shared' }).id, running.id);
  assert.equal(taskOutcome(ledger), 'Unknown');
  // A look from any record releases the gate; a read in the task verifies a
  // subagent's change.
  second.record('read_file', { filename: '/tmp/shared' }, { revision: revisionB }, 'read-only');
  assert.equal(ledger.unknownFor('edit_file', { path: '/tmp/shared' }), null);
  const edit = second.record('edit_file', { path: '/tmp/other' }, { revision: revisionA }, 'mutating');
  ledger.record('read_file', { filename: '/tmp/other' }, { revision: revisionA }, 'read-only');
  assert.equal(edit.state, 'verified');
  // /scope on the task reaches a subagent's action.
  assert.equal(ledger.exclude(running.id), true);
  assert.equal(taskOutcome(ledger), 'Verified');
});

test('the task keeps its latest subagent records; older finished ones are counted', () => {
  const ledger = createTaskEvidence('task-many-children');
  const live = ledger.startChild();
  for (let i = 0; i < 25; i++) {
    const child = ledger.startChild();
    child.record('custom', { i }, { ok: true }, 'mutating');
    child.close();
  }
  const ids = ledger.records().map(record => record.taskId);
  assert.equal(ids.length, 21);
  assert(ids.includes(live.taskId));
  assert.equal(ledger.droppedUnresolved(), 6);
  assert.notEqual(validTaskEvidence(ledger.snapshot()), null);
});

test('scope exclusions round-trip without erasing historical unknown effects', () => {
  const ledger = createTaskEvidence('task-scoped', null, 'submit one item');
  const unknown = ledger.begin('custom', {});
  assert.equal(ledger.exclude(unknown.id), true);
  const saved = structuredClone(ledger.snapshot());
  const restored = createTaskEvidence('task-scoped', saved);
  assert.equal(restored.objective, 'submit one item');
  assert.deepEqual(restored.unresolved(), []);
  assert.equal(restored.unknownFor('custom', {}).id, unknown.id);
  assert.equal(restored.exclude(unknown.id), false);
  assert.equal(validTaskEvidence({ ...saved, excludedActionIds: ['task-scoped:999'] }), null);
});

test('completed file output stores a private versioned reference through archive and restore', () => {
  const ledger = createTaskEvidence('art-file');
  const action = ledger.begin('edit_file', { path: '/tmp/output.txt' });
  ledger.record('edit_file', { path: '/tmp/output.txt' }, { revision: revisionA, content: 'TOP SECRET' }, 'mutating', action.id);
  assert.deepEqual(action.artifact, { version: 1, sourceActionId: action.id, kind: 'file', uri: fileTarget('/tmp/output.txt'),
    revision: revisionA, observedAt: action.observedAt, privacy: 'private' });
  assert(!JSON.stringify(ledger.snapshot()).includes('TOP SECRET'));
  ledger.record('read_file', { filename: '/tmp/output.txt' }, { revision: revisionA }, 'read-only');
  for (let i = 0; i < 91; i++) {
    const args = { path: `/tmp/other-${i}` };
    const receipt = ledger.begin('edit_file', args);
    ledger.record('edit_file', args, { revision: revisionB }, 'mutating', receipt.id);
    ledger.record('read_file', { filename: args.path }, { revision: revisionB }, 'read-only');
  }
  const restored = createTaskEvidence('art-file', structuredClone(ledger.snapshot()));
  assert.deepEqual(restored.snapshot().archived.find(item => item.id === action.id).artifact, action.artifact);
});

test('inspectable saved-record response is a reference, never verification or arbitrary result text', () => {
  const ledger = createTaskEvidence('art-record');
  const action = ledger.begin('save_record');
  ledger.record('save_record', {}, { ok: true, artifact: { kind: 'saved_record', uri: 'https://example.test/records/42', revision: revisionB, content: 'SECRET' } }, 'mutating', action.id);
  assert.equal(action.state, 'submitted');
  assert.deepEqual(action.artifact, { version: 1, sourceActionId: action.id, kind: 'saved_record',
    uri: 'https://example.test/records/42', revision: revisionB, observedAt: action.observedAt, privacy: 'private' });
  assert(!JSON.stringify(ledger.snapshot()).includes('SECRET'));
  assert.equal(createTaskEvidence('art-record', structuredClone(ledger.snapshot())).actions[0].state, 'submitted');
});

test('malformed, credential-bearing, mismatched and oversized artifact references fail closed on restore', () => {
  const ledger = createTaskEvidence('art-bad');
  const action = ledger.record('edit_file', { path: '/tmp/output.txt' }, { revision: revisionA }, 'mutating');
  const saved = ledger.snapshot();
  for (const artifact of [
    { version: 1, sourceActionId: action.id, kind: 'file', uri: '/tmp/output.txt', revision: revisionA, observedAt: action.observedAt, privacy: 'public' },
    { version: 1, sourceActionId: 'art-bad:999', kind: 'file', uri: '/tmp/output.txt', revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
    { version: 1, sourceActionId: action.id, kind: 'file', uri: '../relative', revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
    { version: 1, sourceActionId: action.id, kind: 'file', uri: '/tmp/' + 'x'.repeat(4100), revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
    { version: 2, sourceActionId: action.id, kind: 'file', uri: '/tmp/output.txt', revision: revisionA, observedAt: action.observedAt, privacy: 'private' },
  ]) assert.equal(validTaskEvidence({ ...saved, actions: [{ ...action, artifact }] }), null);
  for (const uri of ['https://user:pass@example.test/r', 'https://example.test/r?token=secret', 'javascript:alert(1)', 'https://example.test/r#frag']) {
    const bad = ledger.record('save_record', {}, { ok: true, artifact: { kind: 'saved_record', uri, revision: revisionB } }, 'mutating');
    assert.equal(bad.artifact, undefined);
  }
});

// 5. Unknown untargeted actions block only the identical operation.
test("an inspection matches a resource digest across restart and across task records", () => {
  const ledger = createTaskEvidence("inspect");
  const key = "private-account/private-item";
  const args = { path: "private-item" };
  const item = ledger.begin("update", args, key);
  ledger.record("update", args, { outcome_unknown: true }, "mutating", item.id);
  const snapshot = ledger.snapshot();
  assert.match(snapshot.actions[0].inspectionHash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-account|private-item/);
  const restored = createTaskEvidence("inspect", snapshot);
  restored.record("list_files", {}, {}, "read-only");
  restored.record("read", {}, {}, "read-only", null, null, "other-item");
  restored.record("read", {}, { error: "failed" }, "read-only", null, null, key);
  assert.equal(restored.unknownFor("update", args).id, item.id);
  const child = restored.startChild("reader");
  child.record("read", {}, {}, "read-only", null, null, key);
  assert.equal(restored.unknownFor("update", args), null);
  assert.equal(restored.actions[0].state, "outcome_unknown", "inspection is not verification");
  snapshot.actions[0].inspectionHash = "untrusted";
  assert.equal(validTaskEvidence(snapshot), null);
});

test("an unknown run_shell outcome blocks only the same command, across restore", () => {
  const evidence = createTaskEvidence("task-shell");
  const action = evidence.begin("run_shell", { command: "slow-command" });
  evidence.record("run_shell", { command: "slow-command" }, { timed_out: true, error: "timed out" }, "mutating", action.id);
  assert.equal(evidence.unknownFor("run_shell", { command: "other-command" }), null);
  assert.equal(evidence.unknownFor("run_shell", { command: "slow-command" })?.id, action.id);
  const restored = createTaskEvidence("task-shell", evidence.snapshot());
  assert.equal(restored.unknownFor("run_shell", { command: "other-command" }), null);
  assert.equal(restored.unknownFor("run_shell", { command: "slow-command" })?.id, action.id);
  assert(!JSON.stringify(evidence.snapshot()).includes("slow-command"), "only a digest of the arguments is stored");
});

test("legacy untargeted unknown records without a digest still block by name", () => {
  const snapshot = { version: 1, taskId: "legacy", actions: [{ id: "legacy:1", name: "run_shell", target: null, state: "outcome_unknown", expectedRevision: null, observedAt: new Date().toISOString() }], observations: [] };
  assert.equal(createTaskEvidence("legacy", snapshot).unknownFor("run_shell", { command: "anything" })?.id, "legacy:1");
});

// 6. The live record holds only what the saved record accepts (#644).
test("a path too long to store names no target, so the record stays saveable (#644)", () => {
  const evidence = createTaskEvidence("task-long-path", null, "edit a file");
  const path = "a".repeat(5000);
  const action = evidence.begin("edit_file", { path });
  assert.equal(action.target, null);
  assert(validTaskEvidence(evidence.snapshot()), "valid while the call runs");
  evidence.record("edit_file", { path }, { error: "ENAMETOOLONG" }, "mutating", action.id);
  evidence.record("read_file", { path }, { revision: revisionA }, "read-only");
  const saved = validTaskEvidence(evidence.snapshot());
  assert(saved, "valid once the call is recorded");
  assert.deepEqual(saved.actions.map((item) => [item.target, item.state]), [[null, "failed"]]);
  // A path within the limit is a target as before.
  assert.equal(evidence.begin("edit_file", { path: "/tmp/A" }).target, fileTarget("/tmp/A"));
});

test("an objective over the saved limit is cut, and a blank one is left out (#644)", () => {
  const long = createTaskEvidence("task-long-objective", null, `/learn ${"x".repeat(50000)}`);
  assert.equal(long.objective.length, 50000);
  assert.equal(validTaskEvidence(long.snapshot()).objective, long.objective);
  for (const blank of ["", "   "]) {
    const evidence = createTaskEvidence("task-blank-objective", null, blank);
    assert.equal(evidence.objective, undefined);
    assert(validTaskEvidence(evidence.snapshot()));
  }
  assert.equal(createTaskEvidence("task-objective", null, "Tidy the folder").objective, "Tidy the folder");
});

// 7. An edit that wrote nothing, and a verified action the record lets go (#647).
test("an edit that changes nothing does not replace the real edit before it (#647)", () => {
  const evidence = createTaskEvidence("task-noop");
  const args = { path: "/tmp/noop-647" };
  const edit = evidence.record("edit_file", args, { path: args.path, action: "modified", revision: revisionA }, "mutating");
  const noop = evidence.record("edit_file", args, { path: args.path, action: "unchanged" }, "mutating");
  assert.equal(noop.unchanged, true);
  assert.deepEqual(openActions(evidence).map((action) => action.id), [edit.id], "the real edit is still to be checked");
  assert.deepEqual(uncheckedActions(evidence), [], "an edit that wrote nothing leaves nothing to check");
  assert.equal(taskOutcome(evidence), "Partial");
  const restored = createTaskEvidence("task-noop", evidence.snapshot());
  assert.equal(taskOutcome(restored), "Partial", "the saved record says the same");
  for (const record of [evidence, restored]) {
    record.record("read_file", args, { revision: revisionA }, "read-only");
    assert.equal(record.actions[0].state, "verified", "the read verifies the latest edit that wrote something");
    assert.equal(taskOutcome(record), "Verified");
    assert.match(taskReceiptReport(record.snapshot()), /unresolved none/);
  }
});

test("an edit that changes nothing still settles a failed attempt at the same file (#647)", () => {
  const evidence = createTaskEvidence("task-noop-retry");
  const args = { path: "/tmp/noop-retry-647" };
  evidence.record("edit_file", args, { path: args.path, action: "old_str_not_found", error: "old_str was not found" }, "mutating");
  assert.equal(taskOutcome(evidence), "Blocked");
  evidence.record("edit_file", args, { path: args.path, action: "unchanged" }, "mutating");
  assert.equal(taskOutcome(evidence), "Finished");
  // Only an edit_file that ran and returned no revision can carry the mark.
  const forged = evidence.snapshot();
  forged.actions[0] = { ...forged.actions[0], unchanged: true };
  assert.equal(validTaskEvidence(forged), null);
});

test("a verified action the rolling record lets go is still counted as verified (#647)", () => {
  const evidence = createTaskEvidence("task-dropped-verified");
  const args = { path: "/tmp/dropped-647" };
  const edit = evidence.record("edit_file", args, { path: args.path, revision: revisionA }, "mutating");
  // No longer counted as open (/scope-drop), then read back all the same.
  assert.equal(evidence.exclude(edit.id), true);
  evidence.record("read_file", args, { revision: revisionA }, "read-only");
  assert.equal(edit.state, "verified");
  // Nothing here can be archived, so the full record lets its oldest action go.
  for (let i = 0; i < 100; i++) evidence.record("run_shell", { command: `step ${i}` }, { exit_code: 0 }, "mutating");
  const saved = validTaskEvidence(evidence.snapshot());
  assert(saved);
  assert.equal(saved.actions.some((action) => action.id === edit.id), false, "the record rolled past it");
  assert.equal(saved.verifiedCount, 1);
  assert.equal(saved.droppedUnresolved, undefined);
  assert.match(taskReceiptReport(saved), /; verified 1 \(1 older receipts no longer listed\)/);
  // An edit that wrote nothing is not counted as unresolved when it is let go.
  const noops = createTaskEvidence("task-dropped-noop");
  noops.record("edit_file", args, { path: args.path, action: "unchanged" }, "mutating");
  for (let i = 0; i < 100; i++) noops.record("run_shell", { command: `step ${i}` }, { exit_code: 0 }, "mutating");
  assert.equal(noops.droppedUnresolved(), 0);
});

// 8. Retries and replacements across the records of one task (#643).
test("a retry or a replacement counts in whichever record of the task it was made (#643)", () => {
  const args = { path: "/tmp/family-643" };
  const failed = { path: args.path, error: "old_str was not found" };
  const written = (revision) => ({ path: args.path, action: "modified", revision });
  // The task's own failed edit, then a subagent's edit of the same file.
  const handedOver = createTaskEvidence("task-handed-over");
  handedOver.record("edit_file", args, failed, "mutating");
  assert.equal(taskOutcome(handedOver), "Blocked");
  const worker = handedOver.startChild();
  worker.record("edit_file", args, written(revisionA), "mutating");
  assert.equal(taskOutcome(handedOver), "Partial", "only the subagent's edit is still to be checked");
  worker.record("read_file", args, { revision: revisionA }, "read-only");
  assert.equal(taskOutcome(handedOver), "Verified");
  assert.equal(taskOutcome(createTaskEvidence("task-handed-over", handedOver.snapshot())), "Verified", "the saved record says the same");
  // A subagent's failed edit, then the task's own.
  const takenBack = createTaskEvidence("task-taken-back");
  takenBack.startChild().record("edit_file", args, failed, "mutating");
  assert.equal(taskOutcome(takenBack), "Blocked");
  takenBack.record("edit_file", args, written(revisionA), "mutating");
  takenBack.record("read_file", args, { revision: revisionA }, "read-only");
  assert.equal(taskOutcome(takenBack), "Verified");
  // The task's edit, replaced by a subagent's: only the later one can be read back.
  const replaced = createTaskEvidence("task-replaced");
  replaced.record("edit_file", args, written(revisionA), "mutating");
  const second = replaced.startChild();
  second.record("edit_file", args, written(revisionB), "mutating");
  second.record("read_file", args, { revision: revisionB }, "read-only");
  assert.equal(taskOutcome(replaced), "Verified");
  assert.deepEqual(openActions(replaced), []);
});

test("an earlier success in another record settles nothing that failed after it (#643)", () => {
  const args = { path: "/tmp/family-order-643" };
  const evidence = createTaskEvidence("task-order");
  const worker = evidence.startChild();
  worker.record("edit_file", args, { path: args.path, action: "modified", revision: revisionA }, "mutating");
  worker.record("read_file", args, { revision: revisionA }, "read-only");
  evidence.record("edit_file", args, { path: args.path, error: "old_str was not found" }, "mutating");
  assert.equal(taskOutcome(evidence), "Blocked");
  // Another file, or another tool, settles nothing either.
  const other = evidence.startChild();
  other.record("edit_file", { path: "/tmp/family-other-643" }, { revision: revisionB }, "mutating");
  other.record("run_shell", { command: "true" }, { exit_code: 0 }, "mutating");
  assert.equal(taskOutcome(evidence), "Blocked");
  // Results recorded one after another in different records never share a time.
  const times = [...evidence.actions, ...worker.actions, ...other.actions].map((action) => action.observedAt);
  assert.equal(new Set(times).size, times.length);
});

test("a retry that was verified and archived still settles the attempt before it (#643)", () => {
  const args = { path: "/tmp/archived-retry-643" };
  const verifiedEdit = (record, path, revision) => {
    record.record("edit_file", { path }, { path, action: "modified", revision }, "mutating");
    record.record("read_file", { path }, { revision }, "read-only");
  };
  const evidence = createTaskEvidence("task-archived-retry");
  evidence.record("edit_file", args, { path: args.path, error: "old_str was not found" }, "mutating");
  // The retry is a subagent's; a second failed attempt is retried in the task's own record.
  const worker = evidence.startChild();
  verifiedEdit(worker, args.path, revisionA);
  const own = { path: "/tmp/archived-own-643" };
  evidence.record("edit_file", own, { path: own.path, error: "old_str was not found" }, "mutating");
  verifiedEdit(evidence, own.path, revisionA);
  assert.equal(taskOutcome(evidence), "Verified");
  // Long tasks archive their verified actions.
  for (const record of [evidence, worker]) {
    for (let i = 0; i < 95; i++) verifiedEdit(record, `/tmp/archived-643-${i}`, revisionB);
    record.snapshot();
    assert(record.archived.length > 90 && record.actions.every((action) => action.state !== "verified"));
  }
  assert.deepEqual(openActions(evidence), []);
  assert.equal(taskOutcome(evidence), "Verified");
  assert.equal(taskOutcome(createTaskEvidence("task-archived-retry", evidence.snapshot())), "Verified");
});

// The computer tool is gone (27.1, #828); tasks saved by 6.4 still restore.
test('a task saved by 6.4 with computer actions restores, and its unverified one no longer holds the task open', () => {
  const hash = 'c'.repeat(64);
  const at = (minute) => `2026-12-01T10:0${minute}:00.000Z`;
  const verifiedObservation = { target: 'window:w_b', revision: null, observedAt: at(3), kind: 'computer_verified', actionId: 'task-old:2', predicateHash: hash };
  const saved = { version: 1, taskId: 'task-old', nextSerial: 2, verifiedCount: 0,
    actions: [
      { id: 'task-old:1', name: 'computer', target: 'window:w_a', state: 'submitted', expectedRevision: null, observedAt: at(1),
        expectedPredicateHash: hash, operation: 'set_value' },
      { id: 'task-old:2', name: 'computer', target: 'window:w_b', state: 'verified', expectedRevision: null, observedAt: at(2),
        expectedPredicateHash: hash, operation: 'set_value', verification: { predicate: 'cua_verify_state', observation: verifiedObservation } },
    ],
    observations: [{ target: 'window:w_a', revision: null, observedAt: at(2), kind: 'computer_state', actionId: 'task-old:1' }, verifiedObservation] };
  assert.notEqual(validTaskEvidence(structuredClone(saved)), null);
  const restored = createTaskEvidence('task-old', structuredClone(saved));
  assert.deepEqual(restored.actions.map((action) => action.state), ['submitted', 'verified']);
  assert.deepEqual(openActions(restored), []);
  assert.deepEqual(uncheckedActions(restored).map((action) => action.id), ['task-old:1']);
  assert.equal(taskOutcome(restored), 'Finished');
});

test('a call recorded before it returned counts as running until it does, in every record of the task, and never after a restart', async () => {
  const ledger = createTaskEvidence('task-unreturned');
  let finish;
  const call = new Promise(resolve => { finish = resolve; });
  const action = ledger.begin('post_update', { body: 'same' });
  assert.equal(ledger.untilReturned(action.id, call), true);
  // Stopped: the result is recorded as unknown while the tool keeps working.
  ledger.record('post_update', { body: 'same' }, { error: 'Cancelled while awaiting operation.', cancelled: true }, 'mutating', action.id);
  assert.equal(action.state, 'outcome_unknown');
  assert.equal(ledger.stillReturning(action.id), true);
  assert.equal(ledger.unknownFor('post_update', { body: 'same' }), null);
  assert.equal(ledger.runningFor('post_update', { body: 'same' }).id, action.id);
  assert.equal(ledger.runningFor('post_update', { body: 'other' }), null, 'only the same operation is held back');
  // A subagent of the same task sees it running too.
  const child = ledger.startChild();
  assert.equal(child.runningFor('post_update', { body: 'same' }).id, action.id);
  assert.equal(child.stillReturning(action.id), true);
  // A look taken meanwhile says nothing about the call's result.
  ledger.record('list_files', { path: '/tmp' }, { files: [] }, 'read-only');
  assert.equal(action.inspectedAt, undefined);
  // A saved record has no handler left running after a restart.
  const restored = createTaskEvidence('task-unreturned', structuredClone(ledger.snapshot()));
  assert.equal(restored.stillReturning(action.id), false);
  assert.equal(restored.unknownFor('post_update', { body: 'same' }).id, action.id);
  // It returns: unknown until something is looked at, then released.
  finish({ ok: true });
  await call;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ledger.stillReturning(action.id), false);
  assert.equal(ledger.runningFor('post_update', { body: 'same' }), null);
  assert.equal(ledger.unknownFor('post_update', { body: 'same' }).id, action.id);
  ledger.record('list_files', { path: '/tmp' }, { files: [] }, 'read-only');
  assert.equal(ledger.unknownFor('post_update', { body: 'same' }), null);
  // A call that fails also releases it, and an unknown action id is ignored.
  const second = ledger.begin('post_update', { body: 'again' });
  const failing = Promise.reject(new Error('boom'));
  ledger.untilReturned(second.id, failing);
  await failing.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ledger.stillReturning(second.id), false);
  assert.equal(ledger.untilReturned('task-unreturned:999', Promise.resolve()), false);
});

test('the rolling record never lets go of a call that has not returned', () => {
  const ledger = createTaskEvidence('task-unreturned-roll');
  const held = ledger.begin('post_update', { n: 0 });
  ledger.untilReturned(held.id, new Promise(() => {}));
  ledger.record('post_update', { n: 0 }, { cancelled: true }, 'mutating', held.id);
  for (let i = 1; i <= 120; i++) ledger.record('custom', { i }, { ok: true }, 'mutating');
  assert.ok(ledger.actions.some(action => action.id === held.id));
  assert.equal(ledger.runningFor('post_update', { n: 0 }).id, held.id);
});
