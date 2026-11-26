// Pure view helpers for learned skills on the Skills page (tested in Node).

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

// "Learned from C:\SOPs\refunds.docx" for a skill written by /learn, else ''.
export function skillSourceText(skill) {
  const source = typeof skill?.learned?.source === 'string' ? skill.learned.source.trim() : '';
  return source ? `Learned from ${source}` : '';
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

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
