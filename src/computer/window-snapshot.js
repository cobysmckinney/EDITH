// Whether a typed SDK window state (WindowStateOutput) is one complete
// accessibility snapshot with its provenance: an id, every element returned,
// nothing truncated or degraded. Control lookup and table reading act only
// on such a snapshot.
export function isCompleteSnapshot(state) {
  return typeof state.snapshotId === 'string' && Boolean(state.snapshotId) && Array.isArray(state.elements)
    && state.elementsComplete === true && state.truncated === false && state.degraded === false
    && typeof state.totalElementCount === 'bigint' && typeof state.returnedElementCount === 'bigint'
    && state.totalElementCount === state.returnedElementCount
    && state.returnedElementCount === BigInt(state.elements.length);
}
