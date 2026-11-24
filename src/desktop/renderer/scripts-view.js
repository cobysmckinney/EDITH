// Pure helpers for the Scripts page (kept apart from React so they can be
// tested directly).

const text = value => (typeof value === 'string' ? value : '');
const list = value => (Array.isArray(value) ? value : []);

// Scripts whose name, description, tags or parameters contain every word of
// the query, and that carry the tag when one is chosen.
export function filterScripts(scripts, query = '', tag = '') {
  const words = text(query).toLowerCase().split(/\s+/).filter(Boolean);
  return list(scripts).filter(script => {
    if (tag && !list(script.tags).includes(tag)) return false;
    const haystack = [script.name, script.description, ...list(script.tags), ...list(script.parameters)].map(text).join('\n').toLowerCase();
    return words.every(word => haystack.includes(word));
  });
}

export function allTags(scripts) {
  return [...new Set(list(scripts).flatMap(script => list(script.tags)))].sort();
}

// Short labels shown next to a script: admin needs, recorded risks, tests.
export function scriptBadges(script) {
  const badges = [];
  if (script?.admin) badges.push({ label: 'Admin', tone: 'warning', title: 'Needs administrator rights' });
  const risks = list(script?.risks).map(text).filter(Boolean);
  if (risks.length) badges.push({ label: `Risky: ${risks.slice(0, 2).join(', ')}${risks.length > 2 ? ` +${risks.length - 2}` : ''}`, tone: 'danger', title: risks.join('\n') });
  if (script?.has_tests) badges.push({ label: 'Tests', tone: 'note', title: 'Has Pester tests' });
  return badges;
}

// The composer text for "Ask EDITH to run": a request, not a run. EDITH
// asks for the values and the user approves the run as usual.
export function runRequestText(script) {
  const parameters = list(script?.parameters).filter(parameter => parameter && typeof parameter === 'object');
  const required = parameters.filter(parameter => parameter.mandatory).map(parameter => parameter.name);
  const optional = parameters.filter(parameter => !parameter.mandatory).map(parameter => parameter.name);
  const parts = [`Run my saved script ${text(script?.name)} with script_run`];
  if (required.length) parts.push(`using ${required.map(name => `${name} = `).join(', ')}`);
  if (optional.length) parts.push(`(optional: ${optional.join(', ')})`);
  return `${parts.join(' ')}`;
}

export function runStatsText(script, formatWhen = iso => iso) {
  const runs = Number(script?.runs) || 0;
  if (!runs) return 'Never run';
  const failures = Number(script?.failures) || 0;
  const last = script?.last_run;
  const lastText = last?.at ? `; last ${formatWhen(last.at)} ${last.ok ? 'succeeded' : `failed${typeof last.exit === 'number' ? ` (exit ${last.exit})` : ''}`}` : '';
  return `${runs} run${runs === 1 ? '' : 's'}${failures ? `, ${failures} failed` : ''}${lastText}`;
}

// How one line of a unified diff is styled.
export function diffLineKind(line) {
  const value = text(line);
  if (value.startsWith('+++') || value.startsWith('---')) return 'meta';
  if (value.startsWith('@@')) return 'hunk';
  if (value.startsWith('+')) return 'add';
  if (value.startsWith('-')) return 'remove';
  return 'context';
}
