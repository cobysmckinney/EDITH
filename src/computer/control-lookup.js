// Strictly interpret the typed SDK WindowStateOutput. Never infer uniqueness
// from a partial accessibility snapshot or from markdown/screenshot content.
export function uniqueWindowControl(state, target, selector) {
  const refuse = (diagnostic, error, extra = {}) => ({ error, diagnostic, complete: false, ...extra });
  if (state?.pid !== target.pid || state?.windowId !== target.windowId) {
    return refuse('wrong_target', 'Window snapshot belongs to a different target.');
  }
  if (typeof state.snapshotId !== 'string' || !state.snapshotId || !Array.isArray(state.elements)
      || state.elementsComplete !== true || state.truncated !== false || state.degraded !== false
      || typeof state.totalElementCount !== 'bigint' || typeof state.returnedElementCount !== 'bigint'
      || state.totalElementCount !== state.returnedElementCount
      || state.returnedElementCount !== BigInt(state.elements.length)) {
    return refuse('incomplete_observation', 'Window accessibility observation is incomplete or lacks snapshot provenance.');
  }
  const matches = state.elements.filter(element => element?.role === selector.role && element?.label === selector.label);
  if (matches.length !== 1) return refuse('incomplete_observation', matches.length ? 'Multiple exact controls match.' : 'No exact control matches.', { match_count: matches.length });
  const match = matches[0];
  if (typeof match.elementToken !== 'string' || !match.elementToken || match.elementToken.length > 1024
      || typeof match.elementIndex !== 'bigint' || state.snapshotId.length > 200) {
    return refuse('incomplete_observation', 'Matching control lacks an SDK token or index.');
  }
  return { ok: true, complete: true, data: { window: target.handle, snapshot_id: state.snapshotId,
    role: match.role, label: match.label, element_token: match.elementToken, element_index: match.elementIndex.toString() } };
}

// Observation only: neither a fill lease nor an atomic compare-and-swap.
// Never echo pre-existing control contents back to the model.
export function prepareWindowFill(state, target, selector) {
  const found = uniqueWindowControl(state, target, selector);
  if (!found.ok) return found;
  if (selector.snapshot_id && selector.snapshot_id !== found.data.snapshot_id) {
    return { error: 'Window snapshot changed; observe again.', diagnostic: 'stale_reference', complete: false };
  }
  const tokenMatches = state.elements.filter(element => element?.elementToken === found.data.element_token);
  if (tokenMatches.length !== 1 || tokenMatches[0].elementIndex.toString() !== found.data.element_index) {
    return { error: 'Control token is ambiguous.', diagnostic: 'incomplete_observation', complete: false };
  }
  const match = tokenMatches[0];
  if (match?.value !== '' || match.enabled !== true) {
    return { error: 'Control is populated, disabled, or its value is unknown; no fill prepared.',
      diagnostic: 'incomplete_observation', complete: false };
  }
  return { ...found, data: { ...found.data, initial_value: '' },
    note: 'Read-only observation, not a fill lease. No mutation or verification occurred; a later token may be stale. Do not overwrite unsaved text.' };
}
