import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskEvidence } from '../src/task-evidence.js';
import { workflowCandidate, rerunWorkflowFixture, methodFingerprint } from '../src/workflow-candidate.js';

const evidence = () => createTaskEvidence('task-123', null, 'Update private customer@example.org /home/alice/records.csv');
const verified = () => {
  const task = evidence();
  const action = task.begin('edit_file', { path: '/home/alice/records.csv' });
  task.record('edit_file', { path: '/home/alice/records.csv' }, { revision: 'a'.repeat(64) }, 'mutating', action.id);
  // Construct host-attested verification through normal ledger read-back.
  task.record('read_file', { filename: '/home/alice/records.csv' }, { content: 'sample', revision: 'a'.repeat(64) });
  return task;
};

test('no candidate from exit zero, pending, failed, or unverified task', () => {
  assert.equal(workflowCandidate(evidence()), null);
  const task = evidence();
  const action = task.begin('run_shell', { command: 'true' });
  task.record('run_shell', { command: 'true' }, { exit_code: 0 }, 'mutating', action.id);
  assert.equal(workflowCandidate(task), null);
});

test('host-verified file action produces review-only generalized candidate with no IDs, paths or samples', () => {
  const task = verified();
  assert.equal(task.actions[0].state, 'verified');
  const candidate = workflowCandidate(task);
  assert.equal(candidate.status, 'proposed');
  assert.equal(candidate.installed, false);
  assert.equal(candidate.metadata.provenance.level, 'proposed');
  assert.match(candidate.content, /read back/i);
  assert.doesNotMatch(JSON.stringify(candidate), /task-123|alice|records\.csv|customer@|sample|\/home\/|a{64}/);
});

test('existing workflow name blocks duplicate suggestion', () => {
  assert.equal(workflowCandidate(verified(), [{ name: 'verified-file-update' }]), null);
});

test('equivalent structured method under another name blocks suggestion, unlike a distinct method', () => {
  const candidate = workflowCandidate(verified());
  const equivalent = structuredClone(candidate.metadata);
  equivalent.summary = 'Different title';
  equivalent.provenance = { level: 'field-verified', source: 'host-field' };
  equivalent.steps = equivalent.steps.map(step => `  ${step.toUpperCase()}! `);
  assert.equal(methodFingerprint(equivalent), methodFingerprint(candidate.metadata));
  assert.equal(workflowCandidate(verified(), [{ name: 'another-name', metadata: equivalent }]), null);
  equivalent.steps[0] = 'Export data to a remote destination';
  assert.ok(workflowCandidate(verified(), [{ name: 'another-name', metadata: equivalent }]));
});

test('changed-input fixture rerun is host-tested only and never embeds samples or IDs', () => {
  const candidate = workflowCandidate(verified());
  const result = rerunWorkflowFixture(candidate);
  assert.equal(result.status, 'fixture-tested');
  assert.equal(result.metadata.provenance.source, 'host-fixture');
  assert.equal(result.installed, false);
  assert.deepEqual(result.fixture, { changedInput: true, exactReadBack: true, actualFileTools: true });
  assert.doesNotMatch(JSON.stringify(result), /task-123|alice|records\.csv|customer@|sample|\/home\/|a{64}|fixture-before|fixture-after/);
  assert.equal(rerunWorkflowFixture(null), null);
});
