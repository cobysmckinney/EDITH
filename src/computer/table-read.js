// Read only an exact, complete typed SDK accessibility snapshot. No
// markdown parsing or cross-snapshot row mixing is permitted.
export function pageWindowTable(state, target, request) {
  const refuse = (diagnostic, error) => ({ error, diagnostic, complete: false });
  if (state?.pid !== target.pid || state?.windowId !== target.windowId)
    return refuse('wrong_target', 'Window snapshot belongs to a different target.');
  if (!Array.isArray(state.elements) || state.elements.length > 500 || state.elementsComplete !== true
      || state.truncated !== false || state.degraded !== false || typeof state.snapshotId !== 'string'
      || !state.snapshotId || state.snapshotId.length > 200 || typeof state.totalElementCount !== 'bigint'
      || typeof state.returnedElementCount !== 'bigint' || state.totalElementCount !== state.returnedElementCount
      || state.returnedElementCount !== BigInt(state.elements.length))
    return refuse('incomplete_observation', 'Window table snapshot is incomplete or lacks provenance.');
  if (request.snapshot_id && request.snapshot_id !== state.snapshotId)
    return refuse('stale_reference', 'Table snapshot changed; restart from offset zero.');
  const indices = new Set();
  for (const element of state.elements) {
    if (typeof element?.elementIndex !== 'bigint' || indices.has(element.elementIndex))
      return refuse('incomplete_observation', 'Window element indices are ambiguous.');
    indices.add(element.elementIndex);
  }
  const tables = state.elements.filter(e => e.role === 'table' && e.label === request.label);
  if (tables.length !== 1) return refuse('incomplete_observation', 'Expected exactly one matching table.');
  const rows = state.elements.filter(e => e.role === 'row' && e.parentIndex === tables[0].elementIndex);
  if (rows.length > 500) return refuse('incomplete_observation', 'Table exceeds snapshot limit.');
  const data = [];
  for (const row of rows) {
    const cells = state.elements.filter(e => ['cell', 'columnheader', 'rowheader'].includes(e.role) && e.parentIndex === row.elementIndex);
    if (!cells.length || cells.length > 20 || cells.some(e => typeof (e.value ?? e.label) !== 'string'
        || (e.value ?? e.label).length > 500))
      return refuse('incomplete_observation', 'Table row has incomplete or oversized cells.');
    data.push({ cells: cells.map(e => e.value ?? e.label) });
  }
  const offset = request.offset ?? 0;
  if (offset > data.length) return refuse('stale_reference', 'Table offset exceeds observed row count.');
  const page = data.slice(offset, offset + (request.page_size ?? 20));
  if (JSON.stringify(page).length > 35_000)
    return refuse('incomplete_observation', 'Table page exceeds result limit; request fewer rows.');
  return { ok: true, complete: true, data: { window: target.handle, snapshot_id: state.snapshotId,
    label: request.label, total_rows: data.length, offset, rows: page,
    next_offset: offset + page.length < data.length ? offset + page.length : null } };
}
