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

// The composer text for "Ask Wingman to run": a request, not a run. Wingman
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

// The name field's pattern (the library's SCRIPT_NAME_PATTERN, for an input).
export const SCRIPT_NAME_INPUT_PATTERN = '[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}';

// Where an import comes from and what the file is, on one line.
export function importFileLine(preview) {
  const lines = Number(preview?.lines) || 0;
  return [text(preview?.path), `${lines} line${lines === 1 ? '' : 's'}`, `${Number(preview?.bytes) || 0} bytes`, text(preview?.encoding)].filter(Boolean).join(' · ');
}

// What the page says after an import (script_save's result).
export function importedNotice(result) {
  const name = text(result?.name);
  if (result?.unchanged) return `${name} already holds this text (version ${result.version}); nothing changed.`;
  return `Imported ${name} as version ${result?.version}${result?.help_generated ? '; help was added at the top, the code is as in the file' : ''}.`;
}

// What the page says after "Restore this version": before is the detail of
// the version that was shown, after the script's detail now.
export function restoredNotice(before, after) {
  return after?.current_version > before?.current_version
    ? `Version ${before.version} is current again, saved as version ${after.current_version}.`
    : `Version ${before?.version} has the same text as the current version; nothing changed.`;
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
