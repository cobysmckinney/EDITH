// Pure helpers for showing one run ("turn") of EDITH's work in the desktop
// conversation: which entries belong to the run, which of them are work
// (reasoning, tool steps and the interim text between them) and which are
// the answer, and the labels for the rows.

// Roles that belong to the run they arrive in. Everything else (the user's
// message, errors, system notices) stays a standalone conversation message.
export const TURN_ROLES = new Set(['EDITH', 'THINKING', 'STEP']);
const WORK_ROLES = new Set(['THINKING', 'STEP']);

// Consecutive entries of the same run render as one turn.
export function groupByTurn(entries) {
  const groups = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (entry.turnId && last?.turnId === entry.turnId) last.entries.push(entry);
    else if (entry.turnId) groups.push({ turnId: entry.turnId, entries: [entry] });
    else groups.push({ entry });
  }
  return groups;
}

// Everything up to the last reasoning block or step is work; what follows it
// is the answer. Interim text such as "Let me check the files" is work.
export function splitTurn(entries) {
  let lastWork = -1;
  entries.forEach((entry, index) => { if (WORK_ROLES.has(entry.role)) lastWork = index; });
  return { work: entries.slice(0, lastWork + 1), answer: entries.slice(lastWork + 1) };
}

export function formatElapsed(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatStepDuration(ms) {
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)}s`;
}

// A reasoning block lasts until the next entry of its run arrives, or until
// `endAt` (the run's end, or now while it is still the latest entry).
export function thinkingDuration(entries, index, endAt) {
  const next = entries[index + 1];
  return (next ? next.at : endAt) - entries[index].at;
}

// The one-line label for a finished run's folded work.
export function workSummary(entries, turn, now) {
  const { work } = splitTurn(entries);
  const steps = work.filter((entry) => entry.role === 'STEP');
  const endAt = turn.finishedAt ?? now;
  if (!steps.length) {
    const thought = work.reduce((total, entry) => total + (entry.role === 'THINKING'
      ? thinkingDuration(entries, entries.indexOf(entry), endAt) : 0), 0);
    return `${turn.outcome && turn.outcome !== 'Finished' ? `${turn.outcome} · ` : ''}Thought for ${formatElapsed(thought)}${turn.usage ? ` · ${turn.usage}` : ''}`;
  }
  const failed = steps.filter((step) => step.status === 'failed').length;
  const lead = turn.outcome === 'Stopped' ? 'Stopped after ' : turn.outcome && turn.outcome !== 'Finished' ? `${turn.outcome} · ` : 'Worked for ';
  return `${lead}${formatElapsed(endAt - turn.startedAt)} · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` +
    (failed ? ` · ${failed} failed` : '') + (turn.usage ? ` · ${turn.usage}` : '');
}

// While a run is active, a status row names what EDITH is doing whenever
// nothing else on screen is visibly moving: no step is running, no reasoning
// is streaming, and no answer text is streaming.
export function liveStatus(entries, phase) {
  if (entries.some((entry) => entry.role === 'STEP' && entry.status === 'running')) return null;
  if (entries.at(-1)?.role === 'THINKING') return null;
  if (!phase || phase === 'Streaming' || phase === 'Ready') return null;
  return phase;
}
