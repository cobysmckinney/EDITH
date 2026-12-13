import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSkillMetadata } from '../src/skill-metadata.js';
import { namedSkills, skillIndex } from '../src/built-in-skills.js';

const block = metadata => `\`\`\`edith-skill-metadata\n${JSON.stringify(metadata)}\n\`\`\`\n\n# Workflow\nGeneric steps.\n`;
const valid = { version: 1, summary: 'Review source records safely.', prerequisites: ['Source available'], parameters: { source: { type: 'string', required: true } }, applications: [{ name: 'Example App', version: '2.x' }], steps: ['Collect records', 'Verify outcomes'], verification: ['Read back exact target'], failureRecovery: ['Stop on uncertain writes'], provenance: { level: 'proposed', source: 'user-reviewed' }, helpers: [{ path: 'helpers/check.mjs', tested: true }] };

test('legacy Markdown remains loadable and indexed by its first paragraph', () => {
  const skill = parseSkillMetadata('# Legacy\n\nDo the thing.');
  assert.equal(skill.metadata, null);
  assert.match(skill.content, /Do the thing/);
  assert.match(skillIndex([{ name: 'legacy', ...skill }])[0].content, /Do the thing/);
});

test('structured metadata loads selectively with a bounded summary rather than injecting full steps', () => {
  const skill = { name: 'record-review', ...parseSkillMetadata(block(valid)) };
  assert.equal(skill.metadata.provenance.level, 'proposed');
  assert.doesNotMatch(skill.content, /edith-skill-metadata/);
  assert.doesNotMatch(skillIndex([skill])[0].content, /Collect records/);
  // Named, it is sent whole (src/protocol.js, deliveries).
  assert.deepEqual(namedSkills([skill], 'use record-review'), ['record-review']);
  assert.match(skill.content, /Collect records/);
});

test('malformed, private or untested helper metadata is refused, not silently treated as legacy instructions', () => {
  for (const bad of [
    '{oops', JSON.stringify({ ...valid, extra: 'ignored?' }),
    JSON.stringify({ ...valid, summary: 'send to someone@example.org' }),
    JSON.stringify({ ...valid, steps: ['Read /home/alice/private.csv'] }),
    JSON.stringify({ ...valid, helpers: [{ path: '../secrets.mjs', tested: true }] }),
    JSON.stringify({ ...valid, helpers: [{ path: 'helpers/check.mjs', tested: false }] }),
  ]) assert.throws(() => parseSkillMetadata(`\`\`\`edith-skill-metadata\n${bad}\n\`\`\n# workflow`));
});

test('invalid metadata list is rejected at parsing boundary', () => {
  assert.throws(() => parseSkillMetadata(block({ ...valid, prerequisites: 'not a list' })));
});
