import { validTaskEvidence } from './task-evidence.js';
import { parseSkillMetadata } from './skill-metadata.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { editFileTool, readFileTool } from './tools.js';

// Exact method equivalence, not semantic similarity. Ignore labels/provenance;
// compare bounded normalized operations and parameter shapes only.
export function methodFingerprint(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  const normalized = text => typeof text === 'string' && text.length <= 240
    ? text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : null;
  const fields = ['prerequisites', 'steps', 'verification', 'failureRecovery'];
  if (fields.some(key => !Array.isArray(metadata[key]) || !metadata[key].length || metadata[key].length > 20 ||
      metadata[key].some(item => !normalized(item)))) return null;
  if (!metadata.parameters || typeof metadata.parameters !== 'object' || Array.isArray(metadata.parameters) ||
      Object.keys(metadata.parameters).length > 20 || !Array.isArray(metadata.applications) || metadata.applications.length > 10) return null;
  const parameters = Object.entries(metadata.parameters).sort(([a], [b]) => a.localeCompare(b));
  if (parameters.some(([name, spec]) => !/^[a-z][a-z0-9_]{0,39}$/.test(name) ||
      !['string', 'number', 'boolean'].includes(spec?.type) || typeof spec.required !== 'boolean')) return null;
  const applications = metadata.applications.map(app => [normalized(app?.name), normalized(app?.version)]);
  if (applications.some(app => app.includes(null))) return null;
  const method = { fields: fields.map(key => metadata[key].map(normalized)), parameters,
    applications: applications.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
  return createHash('sha256').update(JSON.stringify(method)).digest('hex');
}

// Deliberately narrow: evidence proves only exact file revision read-back, not
// that a user's overall objective was fulfilled. Never copy source arguments,
// outputs, objective, paths, hashes or action IDs into a reusable workflow.
export function workflowCandidate(evidence, existingSkills = []) {
  const snapshot = evidence?.snapshot?.();
  const valid = validTaskEvidence(snapshot);
  if (!valid || valid.actions.some(action => action.state !== 'verified') ||
      valid.excludedActionIds?.length || valid.verifiedCount > (valid.actions.length + (valid.archived?.length ?? 0))) return null;
  const verified = [...valid.actions, ...(valid.archived ?? [])];
  if (!verified.length || verified.some(action => action.name !== 'edit_file' ||
      action.verification?.predicate !== 'revision_equal' && action.predicate !== 'revision_equal')) return null;
  const name = 'verified-file-update';

  const metadata = {
    version: 1, summary: 'Update an authorized file and read back its revision.',
    prerequisites: ['Confirm the intended file and user authorization', 'Check for an existing draft or conflicting change'],
    parameters: { destination: { type: 'string', required: true }, intended_change: { type: 'string', required: true } },
    applications: [],
    steps: ['Inspect the selected file and confirm the desired change', 'Request approval when required and write only the authorized file', 'Read back the exact file and compare the expected revision'],
    verification: ['Confirm the read-back revision matches the host-issued write receipt'],
    failureRecovery: ['If the write outcome is unknown, inspect the target before any retry', 'If verification fails, report partial completion without claiming success'],
    provenance: { level: 'proposed', source: 'host-field' },
  };
  const fingerprint = methodFingerprint(metadata);
  if (existingSkills.some(skill => skill.name?.toLowerCase() === name ||
      (fingerprint && methodFingerprint(skill.metadata) === fingerprint))) return null;
  const content = `\`\`\`edith-skill-metadata\n${JSON.stringify(metadata, null, 2)}\n\`\`\`\n\n# Verified file update (candidate)\n\nApply only to a new authorized file task. Review and adapt this candidate before saving; the prior task's verification does not prove the method on changed inputs.\n`;
  parseSkillMetadata(content);
  return { name, status: 'proposed', installed: false, metadata, content };
}

// Synthetic changed-input file exercise. This checks the generic file
// write/read-back mechanism, not the user's task or the method in the field.
export function rerunWorkflowFixture(candidate) {
  if (candidate?.status !== 'proposed' || candidate?.name !== 'verified-file-update' ||
      methodFingerprint(candidate.metadata) !== methodFingerprint(workflowCandidateFixtureMetadata())) return null;
  const directory = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'edith-method-fixture-'));
  try {
    const file = join(directory, 'fixture.txt');
    const original = 'fixture-before';
    const changed = 'fixture-changed-input';
    writeFileSync(file, original, { flag: 'wx' });
    writeFileSync(file, changed);
    if (readFileSync(file, 'utf8') !== changed) return null;
    const before = readFileTool({ filename: file });
    if (before.error || before.revision !== createHash('sha256').update(changed).digest('hex')) return null;
    const desired = 'fixture-after';
    const write = editFileTool({ path: file, old_str: changed, new_str: desired, expected_revision: before.revision });
    const after = readFileTool({ filename: file });
    if (write.error || write.action !== 'modified' || after.error || after.revision !== write.revision ||
        readFileSync(file, 'utf8') !== desired || original === changed) return null;
    const metadata = { ...candidate.metadata, provenance: { level: 'fixture-tested', source: 'host-fixture' } };
    const content = candidate.content.replace(JSON.stringify(candidate.metadata, null, 2), JSON.stringify(metadata, null, 2));
    parseSkillMetadata(content);
    return { ...candidate, metadata, content, status: 'fixture-tested', fixture: { changedInput: true, exactReadBack: true, actualFileTools: true } };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function workflowCandidateFixtureMetadata() {
  // Restrict reruns to the issued generic method shape, not arbitrary skills.
  return { prerequisites: ['Confirm the intended file and user authorization', 'Check for an existing draft or conflicting change'],
    parameters: { destination: { type: 'string', required: true }, intended_change: { type: 'string', required: true } },
    applications: [],
    steps: ['Inspect the selected file and confirm the desired change', 'Request approval when required and write only the authorized file', 'Read back the exact file and compare the expected revision'],
    verification: ['Confirm the read-back revision matches the host-issued write receipt'],
    failureRecovery: ['If the write outcome is unknown, inspect the target before any retry', 'If verification fails, report partial completion without claiming success'] };
}
