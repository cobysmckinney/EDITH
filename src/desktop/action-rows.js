import { describeAction } from '../task-evidence.js';

// A display projection only. Do not send operation hashes, shell input,
// verification predicates, or the messages of another task to the renderer.
export function actionRows(evidence) {
  const rows = [];
  function visit(task) {
    if (!task) return;
    for (const action of [...(task.actions ?? []), ...(task.archived ?? [])]) {
      if (task.excludedActionIds?.includes(action.id)) continue;
      const verified = action.verifiedAt ?? action.verification?.observation?.observedAt;
      rows.push({ id: action.id, label: describeAction(action),
        state: action.unchanged ? 'unchanged' : action.verifiedAt ? 'verified' : action.state, at: verified ?? action.observedAt,
        ...(action.inspectedAt && { inspectedAt: action.inspectedAt }),
        ...(verified && { fileChecked: (action.predicate ?? action.verification?.predicate) === 'revision_equal' }) });
    }
    for (const helper of task.subrecords ?? []) visit(helper);
  }
  visit(evidence);
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 100);
}
