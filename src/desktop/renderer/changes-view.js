// Pure helpers for the Changes page (kept apart from React so they can be
// tested directly). The page shows Wingman's recorded changes; it never applies,
// verifies or rolls one back itself.

const text = value => (typeof value === 'string' ? value : '');
const list = value => (Array.isArray(value) ? value : []);

export const STATUS_LABELS = {
  planned: 'Planned', applying: 'Applying', applied: 'Applied', verify_failed: 'Verify failed', failed: 'Failed',
  rolling_back: 'Rolling back', rolled_back: 'Rolled back', rollback_failed: 'Rollback failed',
};

// Statuses someone should look at: a check failed, or the change stopped
// part way (applying / rolling_back that nothing is still running).
export const ATTENTION_STATUSES = ['verify_failed', 'failed', 'rollback_failed', 'applying', 'rolling_back'];

export const statusLabel = status => STATUS_LABELS[status] ?? text(status);

export function statusTone(status) {
  if (['verify_failed', 'failed', 'rollback_failed'].includes(status)) return 'danger';
  if (['applying', 'rolling_back'].includes(status)) return 'warning';
  return 'note';
}

const needsAttention = change => ATTENTION_STATUSES.includes(change?.status);
const activity = change => text(change?.updated_at) || text(change?.created_at);

// Changes that need attention first, then the most recently active.
export function sortChanges(changes) {
  return [...list(changes)].sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || activity(b).localeCompare(activity(a)));
}

export function hostsOf(changes) {
  return [...new Set(list(changes).map(change => text(change.host) || 'localhost'))].sort();
}

export function statusesOf(changes) {
  const present = new Set(list(changes).map(change => change.status));
  return Object.keys(STATUS_LABELS).filter(status => present.has(status));
}

// status: a status, 'attention' or ''. query: words to find in the id,
// title or target labels.
export function filterChanges(changes, { host = '', status = '', query = '' } = {}) {
  const words = text(query).toLowerCase().split(/\s+/).filter(Boolean);
  return sortChanges(changes).filter(change => {
    if (host && (text(change.host) || 'localhost') !== host) return false;
    if (status === 'attention' ? !needsAttention(change) : status && change.status !== status) return false;
    const haystack = [change.id, change.title, ...list(change.targets)].map(text).join('\n').toLowerCase();
    return words.every(word => haystack.includes(word));
  });
}

const CHANGE_ID = /^CHG-\d{8}-\d{3,}$/;
const checkedId = change => (CHANGE_ID.test(text(change?.id)) ? change.id : '');
const where = change => (text(change?.host) && change.host !== 'localhost' ? ` on ${change.host}` : '');

// The composer text for "Ask Wingman to roll back": a request, not a rollback.
// change_rollback always asks the user before it changes anything.
export function rollbackRequestText(change) {
  const id = checkedId(change);
  return id ? `Roll back recorded change ${id}${where(change)} with change_rollback, then tell me whether the restored state matches the before snapshot.` : '';
}

export function verifyRequestText(change) {
  const id = checkedId(change);
  return id ? `Check recorded change ${id}${where(change)} again with change_verify and tell me whether its desired state still holds.` : '';
}

// The before -> after diff as plain-text lines: { kind, text }, kind being
// 'hunk' (a target), 'remove', 'add' or 'context'.
export function diffLines(diff) {
  const lines = [];
  for (const target of list(diff?.targets)) {
    const count = Number(target.changes) || 0;
    lines.push({ kind: 'hunk', text: `${text(target.label)}: ${target.comparable === false ? 'not comparable (a snapshot is missing)' : `${count} change${count === 1 ? '' : 's'}`}` });
    for (const change of list(target.details)) {
      const field = text(change.field);
      if (Array.isArray(change.removed) || Array.isArray(change.added)) {
        lines.push({ kind: 'context', text: `  ${field}: ${text(change.before)} -> ${text(change.after)}` });
        for (const line of list(change.removed)) lines.push({ kind: 'remove', text: `- ${text(line)}` });
        for (const line of list(change.added)) lines.push({ kind: 'add', text: `+ ${text(line)}` });
        continue;
      }
      lines.push({ kind: 'remove', text: `- ${field}: ${change.before === null ? '(absent)' : text(change.before)}` });
      lines.push({ kind: 'add', text: `+ ${field}: ${change.after === null ? '(absent)' : text(change.after)}` });
    }
    const hidden = count - list(target.details).length;
    if (hidden > 0) lines.push({ kind: 'context', text: `  ... ${hidden} more (see diff.json in the record folder)` });
  }
  return lines;
}

// One line per history event: when, what, and the status it left.
export function historyLines(history, formatWhen = iso => iso) {
  return list(history).map(event => `${formatWhen(text(event?.at))}  ${text(event?.event).replace(/_/g, ' ')}${event?.status ? ` (${statusLabel(event.status)})` : ''}`);
}

// The snapshots, preview, apply, verify and rollback outcome in a few words.
export function outcomeLines(change) {
  const lines = [];
  for (const [phase, snap] of Object.entries(change?.snapshots ?? {})) {
    lines.push(`Snapshot ${phase}: ${text(snap?.at)}${snap?.complete === false ? ' (incomplete)' : ''}`);
  }
  if (change?.previewable === false) lines.push('Preview: the apply script cannot be dry-run');
  if (change?.preview) lines.push(`Preview: ${change.preview.executed ? `dry run, exit code ${change.preview.exit_code ?? 'none'}` : 'not run'} (${text(change.preview.at)})`);
  if (change?.apply) lines.push(`Apply: exit code ${change.apply.exit_code ?? 'none'}${change.apply.error ? `, ${text(change.apply.error)}` : ''} (${text(change.apply.at)})`);
  if (change?.verify) lines.push(`Verify: ${change.verify.passed ? 'passed' : `failed, exit code ${change.verify.exit_code ?? 'none'}`} (${text(change.verify.at)})`);
  if (change?.rollback) {
    const remaining = change.rollback.remaining_differences;
    lines.push(`Rollback: ${change.rollback.method === 'script' ? 'rollback script' : 'from the before snapshot'}, ${change.rollback.ok ? 'ran' : 'did not finish'}${typeof remaining === 'number' ? `, ${remaining} difference${remaining === 1 ? '' : 's'} from before remain` : ''} (${text(change.rollback.at)})`);
  }
  return lines;
}
