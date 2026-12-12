// Learning-loop data and actions for the desktop Skills page and the chat's
// "learned" notices. Every argument from the renderer is validated here.
import { saveConfigAsync } from '../config.js';
import { readUserSkillFiles, skillLoadFailuresView } from '../extensions.js';
import { readLearningConfig, listSuggestions, LEARNING_MODES } from '../learning/state.js';
import { skillHistory, undoSkillChange, restoreSkillVersion, listArchivedSkills, restoreArchivedSkill, archiveSkill, skillStats, SKILL_FILE_NAME, ARCHIVED_SKILL_ID } from '../learning/skill-store.js';
import { approveSuggestion, rejectSuggestion } from '../learning/apply.js';
import { renderSkillBody } from '../learning/skill-file.js';
import { skillSource, editSkill, suggestionProposal, approveEditedSuggestion } from '../learning/skill-edit.js';
import { recordDiagnostic } from '../diagnostics.js';

const checkName = name => {
  if (typeof name !== 'string' || !SKILL_FILE_NAME.test(name)) throw new Error('Invalid skill name.');
  return name;
};
const checkVersion = version => {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid version.');
  return version;
};
const SUGGESTION_ID = /^s-[0-9a-f-]{1,40}$/;
// The most a skill file may hold. What an edit may contain is decided in
// src/learning/skill-edit.js; this only bounds what is accepted over IPC.
const MAX_EDIT_CHARS = 32_000;
const checkText = text => {
  if (typeof text !== 'string' || text.length > MAX_EDIT_CHARS) throw new Error('Invalid skill text.');
  return text;
};

// A suggested skill (new, update or merge) as the text an approval would
// save, with a line diff against the skill it would change (empty for a new
// skill). The user may edit that text before approving.
function proposalFields(item) {
  let proposal = null;
  try { proposal = suggestionProposal(item); } catch { /* listed without a diff */ }
  return proposal ? { preview: proposal.text, diff: proposal.diff, editable: true } : {};
}

function suggestionView(item) {
  const base = { id: item.id, kind: item.kind, createdAt: item.createdAt, reason: String(item.reason ?? '').slice(0, 300) };
  if (item.kind === 'memory') return { ...base, name: item.memory?.name ?? '', title: item.memory?.description ?? '', preview: item.memory?.content ?? '' };
  if (item.kind === 'archive') return { ...base, name: item.name, title: `Archive ${item.name}`, preview: '' };
  if (item.kind === 'merge') return { ...base, name: item.into, title: `Merge ${item.from.join(', ')} into ${item.into}`, preview: renderSkillBody({ ...item.skill, name: item.into }), ...proposalFields(item) };
  return { ...base, mode: item.mode, name: item.skill?.name ?? '', title: item.skill?.description ?? '', preview: item.skill ? renderSkillBody(item.skill) : '', ...proposalFields(item) };
}

// The queue as the Learning pages show it. One that cannot be read shows as
// empty; the file is left as it is (listSuggestions throws for every change).
function viewedSuggestions() {
  try { return listSuggestions(); } catch { return []; }
}

export function learningView() {
  const config = readLearningConfig();
  const queued = viewedSuggestions();
  return {
    mode: config.mode, dailyLimit: config.dailyLimit,
    // Suggested memories are reviewed on the Memory page, the rest on Skills.
    suggestions: queued.filter(item => item.kind !== 'memory').map(suggestionView),
    memorySuggestions: queued.filter(item => item.kind === 'memory').map(suggestionView),
    // One row per archived copy. name is the copy's id ("<skill>" or "<skill>.<number>"): what unarchive takes.
    archived: listArchivedSkills().map(({ id, description }) => ({ name: id, description })),
    // Files in the skills folder that did not load: { file, reason }, never their text.
    skillWarnings: skillLoadFailuresView(readUserSkillFiles().failures),
  };
}

// Usage numbers for built-in and hand-written skills (learned ones carry
// theirs in their own file and arrive with the skill list).
export function statsFor(name) {
  try { return skillStats(name); } catch { return null; }
}

export function setLearningMode(mode) {
  if (!LEARNING_MODES.includes(mode)) throw new Error('Choose auto, suggest or off.');
  // Saved without holding up the window while another process has the file (resolves the view).
  return saveConfigAsync({ LEARNING: mode }).then(() => {
    recordDiagnostic('learning_mode', { mode });
    return learningView();
  });
}

export function historyView(name) {
  return skillHistory(checkName(name)).map(({ version, current, updated, text, diff }) => ({ version, current, updated, text, diff }));
}

export function undoFromDesktop(name, version = null) {
  const result = undoSkillChange(checkName(name), version === null ? undefined : checkVersion(version));
  recordDiagnostic('learning_undo', { action: result.action });
  return result;
}

export function restoreVersionFromDesktop(name, version) {
  return restoreSkillVersion(checkName(name), checkVersion(version));
}

// The Markdown the Skills page editor opens. version is what an edit replaces.
export function sourceFromDesktop(name) {
  const { version, text } = skillSource(checkName(name));
  return { name, version, text };
}

// Saves an edit from the Skills page as the skill's next version. version is
// the one the editor opened: an edit never silently replaces a newer one.
export function editFromDesktop(name, text, version) {
  const result = editSkill({ name: checkName(name), text: checkText(text), version: checkVersion(version) });
  recordDiagnostic('learning_edit', { action: result.action });
  return result;
}

export function archiveFromDesktop(name) { return archiveSkill(checkName(name)); }
export function unarchiveFromDesktop(id) {
  if (typeof id !== 'string' || !ARCHIVED_SKILL_ID.test(id)) throw new Error('Invalid skill name.');
  return restoreArchivedSkill(id);
}

// text: the suggested skill as the user edited it ("Edit, then approve").
export function suggestionFromDesktop(id, decision, text = null) {
  if (typeof id !== 'string' || !SUGGESTION_ID.test(id)) throw new Error('Invalid suggestion.');
  if (decision === 'reject') { rejectSuggestion(id); return learningView(); }
  if (decision !== 'approve') throw new Error('Choose approve or reject.');
  if (text !== null) {
    const edited = approveEditedSuggestion(id, checkText(text));
    recordDiagnostic('learning_suggestion', { decision: 'approve_edited', outcome: edited.status });
    return learningView();
  }
  const result = approveSuggestion(id);
  recordDiagnostic('learning_suggestion', { decision, outcome: result.status });
  // Not applied: the suggestion is kept, so say what stands in the way.
  if (result.status !== 'applied') {
    throw new Error(`Wingman could not apply it (${(result.reasons ?? []).join(', ')}). The suggestion is still listed.${result.error ? ` ${result.error}` : ''}`);
  }
  return learningView();
}
