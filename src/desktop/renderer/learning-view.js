// Pure view helpers for learned skills on the Skills page (tested in Node).
import { filterByWords } from './search-view.js';
import { plural } from './text-format.js';

export const LEARNING_MODE_LABELS = {
  auto: 'Learn automatically (you can undo)',
  suggest: 'Suggest changes for my review',
  off: 'Off',
};

// The tag next to a skill's name: "Learned v3", "Updated v2", "Built in".
export function skillBadge(skill) {
  if (skill?.builtIn) return { label: 'Built in', tone: 'tag-sage' };
  if (!skill?.learned) return null;
  const version = Number.isSafeInteger(skill.learned.version) ? ` v${skill.learned.version}` : '';
  return skill.learned.origin === 'learned'
    ? { label: `Learned${version}`, tone: 'tag-brass' }
    : { label: `Updated${version}`, tone: 'tag-brass' };
}

// Personal skills can be edited in the app when the skill store can address
// them by name (a hand-written "meeting notes.md" cannot be). Main checks again.
const EDITABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function canEditSkill(skill) {
  return Boolean(skill) && !skill.builtIn && typeof skill.name === 'string' && EDITABLE_NAME.test(skill.name);
}

// A plain-text line diff ("- " removed, "+ " added, anything else unchanged)
// as lines to display. The text is shown as text, never as markup.
export function diffLines(diff) {
  if (!diff) return [];
  return String(diff).split('\n').map(text => ({ kind: text.startsWith('+ ') || text === '+' ? 'added' : text.startsWith('- ') || text === '-' ? 'removed' : 'same', text }));
}

// What a suggestion's details show: the diff against the current skill when
// there is one, otherwise the whole proposed text.
export function suggestionChanges(item) {
  if (!diffLines(item?.diff).length) return { text: item?.preview ?? '', isDiff: false, added: 0, removed: 0 };
  return { text: item.diff, isDiff: true, ...diffCounts(item.diff) };
}

// How many lines a diff adds and removes.
export function diffCounts(diff) {
  const lines = diffLines(diff);
  return { added: lines.filter(line => line.kind === 'added').length, removed: lines.filter(line => line.kind === 'removed').length };
}

// The reason main refused an edit, without the IPC wrapper around it
// ("Error invoking remote method 'edith:learning-edit': SkillEditError: ...").
export function editErrorText(error) {
  const text = typeof error === 'string' ? error : error?.message || String(error);
  return text.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');
}

// "Learned from C:\SOPs\refunds.docx" for a skill written by /learn, else ''.
export function skillSourceText(skill) {
  const source = typeof skill?.learned?.source === 'string' ? skill.learned.source.trim() : '';
  return source ? `Learned from ${source}` : '';
}


// "Used 4 times · 3 worked · 1 failed · last used May 2".
export function skillStatsText(skill, locale = undefined) {
  const stats = skill?.learned ?? skill?.stats;
  if (!stats || !Number.isFinite(stats.uses) || stats.uses < 1) return skill?.learned ? 'Not used yet' : '';
  const parts = [`Used ${plural(stats.uses, 'time', 'times')}`];
  if (stats.successes) parts.push(`${stats.successes} worked`);
  if (stats.failures) parts.push(`${stats.failures} failed`);
  const last = Date.parse(stats.lastUsed ?? stats.last_used ?? '');
  if (Number.isFinite(last)) parts.push(`last used ${new Date(last).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}`);
  return parts.join(' · ');
}

// The files in the skills folder that did not load, from the learning view's
// skillWarnings: [{ file, reason }], names and reasons only. [] when the
// field is absent or holds nothing usable.
export function skippedSkillFiles(view) {
  const warnings = Array.isArray(view?.skillWarnings) ? view.skillWarnings : [];
  return warnings.filter(warning => typeof warning?.file === 'string' && warning.file.trim() && typeof warning.reason === 'string')
    .map(({ file, reason }) => ({ file, reason }));
}

// The skills the Skills page's search keeps: by name, description, example and steps.
export function filterSkills(skills, query) {
  return filterByWords(skills, query, skill => [skill?.name, skill?.description, skill?.example, skill?.content]);
}
