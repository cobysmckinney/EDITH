import { createHash, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const idValid = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(id);
const digestValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const frozen = value => Object.freeze(value);
const fingerprint = (ids, digests) => hash(JSON.stringify(ids.map((id, index) => [id, digests[index]])));
const parametersHash = parameters => {
  if (!object(parameters) || Object.keys(parameters).length > 20 ||
      Object.entries(parameters).some(([key, value]) => !/^[a-z][a-z0-9_]{0,39}$/.test(key) || typeof value !== 'string' || value.length > 500)) {
    throw new Error('Invalid batch parameters schema.');
  }
  return hash(JSON.stringify(Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b))));
};
// The tools whose recorded outcome may mark a row (a batch_link on the call).
export const LINKED_TOOLS = Object.freeze(['edit_file', 'browser', 'graph_request']);
// The source binding stored at batch_begin: the CSV's absolute path, its ID
// column and the method parameters as given (methodVersion is the ledger's
// own). It is only a convenience: every call still rereads the CSV and the
// ledger's revisions decide whether it is the same source.
const bindingValid = binding => keys(binding, ['path', 'idColumn', 'parameters']) &&
  typeof binding.path === 'string' && binding.path.length > 0 && binding.path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(binding.path) &&
  typeof binding.idColumn === 'string' && binding.idColumn.length > 0 && binding.idColumn.length <= 100 &&
  (() => { try { parametersHash(binding.parameters); return true; } catch { return false; } })();
const copyBinding = binding => frozen({ path: binding.path, idColumn: binding.idColumn, parameters: frozen({ ...binding.parameters }) });

export function createBatch({ taskId, methodVersion, parameters, source }) {
  if (!idValid(taskId) || !idValid(methodVersion) || !Array.isArray(source) || source.length > 100 ||
      source.some(row => !keys(row, ['id', 'content']) || !idValid(row.id) || typeof row.content !== 'string' || row.content.length > 8000)) {
    throw new Error('Invalid batch source schema.');
  }
  const sourceIds = source.map(row => row.id);
  if (new Set(sourceIds).size !== sourceIds.length) throw new Error('Duplicate batch source ID.');
  const sourceDigests = source.map(row => hash(row.content));
  return frozen({ version: 1, batchId: randomUUID(), taskId, methodVersion, parametersRevision: parametersHash(parameters),
    sourceIds: frozen(sourceIds), sourceDigests: frozen(sourceDigests), inputRevision: fingerprint(sourceIds, sourceDigests),
    cursor: 0, rows: frozen(sourceIds.map(id => frozen({ id, decision: 'untouched' }))) });
}

export function validateBatch(state) {
  if (!keys(state, ['version', 'batchId', 'taskId', 'methodVersion', 'parametersRevision', 'sourceIds', 'sourceDigests', 'inputRevision', 'cursor', 'rows', 'binding']) ||
      (state.binding !== undefined && !bindingValid(state.binding)) ||
      state.version !== 1 || (state.batchId !== undefined && !/^[a-f0-9-]{36}$/.test(state.batchId)) || !idValid(state.taskId) || !idValid(state.methodVersion) ||
      !digestValid(state.parametersRevision) || !Array.isArray(state.sourceIds) || state.sourceIds.length > 100 ||
      state.sourceIds.some(id => !idValid(id)) || new Set(state.sourceIds).size !== state.sourceIds.length ||
      !Array.isArray(state.sourceDigests) || state.sourceDigests.length !== state.sourceIds.length ||
      state.sourceDigests.some(digest => !digestValid(digest))) throw new Error('Invalid batch ledger schema.');
  if (state.inputRevision !== fingerprint(state.sourceIds, state.sourceDigests)) throw new Error('Batch input revision mismatch.');
  if (!Array.isArray(state.rows) || state.rows.length !== state.sourceIds.length) throw new Error('Batch rows disagree with source.');
  let interpreted = 0;
  const rows = state.rows.map((row, index) => {
    if (!keys(row, ['id', 'decision', 'label', 'effect']) || row.id !== state.sourceIds[index] ||
        !['untouched', 'defer', 'propose'].includes(row.decision) ||
        (row.decision === 'propose' ? typeof row.label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(row.label) : row.label !== undefined) ||
        (row.decision !== 'propose' && row.effect !== undefined)) throw new Error('Invalid batch rows schema.');
    if (row.effect !== undefined && (!keys(row.effect, ['actionId', 'state']) || !idValid(row.effect.actionId) ||
        !['not_executed', 'unknown', 'applied', 'verified'].includes(row.effect.state) || !row.effect.actionId.startsWith(`${state.taskId}:`))) {
      throw new Error('Invalid batch effect receipt.');
    }
    if (row.decision !== 'untouched') interpreted++;
    return frozen({ id: row.id, decision: row.decision, ...(row.label !== undefined ? { label: row.label } : {}),
      ...(row.effect !== undefined ? { effect: frozen({ ...row.effect }) } : {}) });
  });
  if (state.cursor !== interpreted) throw new Error('Batch cursor disagrees with interpreted rows.');
  const effects = rows.map(row => row.effect?.actionId).filter(Boolean);
  if (new Set(effects).size !== effects.length) throw new Error('Duplicate batch action receipt.');
  return frozen({ version: 1, ...(state.batchId ? { batchId: state.batchId } : {}), taskId: state.taskId, methodVersion: state.methodVersion,
    parametersRevision: state.parametersRevision, sourceIds: frozen([...state.sourceIds]),
    sourceDigests: frozen([...state.sourceDigests]), inputRevision: state.inputRevision,
    cursor: interpreted, rows: frozen(rows), ...(state.binding !== undefined ? { binding: copyBinding(state.binding) } : {}) });
}

// The ledger with its source binding stored (batch_begin), so later calls
// can name only the revision.
export function bindBatchSource(state, binding) {
  return validateBatch({ ...validateBatch(state), binding });
}

export function resumeBatch(saved, input) {
  const prior = validateBatch(saved);
  const current = createBatch(input);
  if (prior.taskId !== current.taskId || prior.methodVersion !== current.methodVersion ||
      prior.parametersRevision !== current.parametersRevision || prior.inputRevision !== current.inputRevision ||
      JSON.stringify(prior.sourceIds) !== JSON.stringify(current.sourceIds)) throw new Error('Batch resume mismatch: preserve earlier output and start a separate batch.');
  return prior;
}

export function interpretBatch(state, requestedIds, response) {
  const prior = validateBatch(state);
  if (!Array.isArray(requestedIds) || requestedIds.length < 1 || requestedIds.length > 20 ||
      new Set(requestedIds).size !== requestedIds.length || requestedIds.some(id => !prior.sourceIds.includes(id) ||
        prior.rows[prior.sourceIds.indexOf(id)].decision !== 'untouched')) throw new Error('Invalid batch request: IDs must be uninterpreted source IDs.');
  if (!keys(response, ['results']) || !Array.isArray(response.results) || response.results.length !== requestedIds.length) {
    throw new Error('Invalid batch coverage or response schema.');
  }
  const seen = new Set();
  for (const result of response.results) {
    if (!keys(result, ['id', 'decision', 'label']) || !requestedIds.includes(result.id) || seen.has(result.id) ||
        !['propose', 'defer'].includes(result.decision) ||
        (result.decision === 'propose' ? typeof result.label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/.test(result.label) : result.label !== undefined)) {
      throw new Error('Invalid batch coverage or result schema.');
    }
    seen.add(result.id);
  }
  const byId = new Map(response.results.map(row => [row.id, row]));
  return validateBatch({ ...prior, cursor: prior.cursor + requestedIds.length,
    rows: prior.rows.map(row => byId.has(row.id) ? { ...byId.get(row.id) } : row) });
}

export function recordBatchEffect(state, id, receipt) {
  const prior = validateBatch(state);
  const index = prior.sourceIds.indexOf(id);
  if (index < 0 || prior.rows[index].decision !== 'propose') throw new Error('Only proposed source IDs accept host effects.');
  const old = prior.rows[index].effect;
  if (old?.state === 'unknown') throw new Error('Unknown effect: inspect target; never replay automatically.');
  if (!old && receipt?.state === 'verified') throw new Error('Verification requires an applied host receipt first.');
  if (old && (old.actionId !== receipt?.actionId || old.state !== 'applied' || receipt?.state !== 'verified')) {
    throw new Error('Cannot replace a host effect receipt.');
  }
  return validateBatch({ ...prior, rows: prior.rows.map((row, i) => i === index ? { ...row, effect: receipt } : row) });
}

// Only the host dispatch/evidence boundary may call this with an action receipt.
export function reconcileBatchEffect(state, id, action) {
  const prior = validateBatch(state);
  const row = prior.rows.find(item => item.id === id);
  if (!row || row.decision !== 'propose' || !action?.id?.startsWith(`${prior.taskId}:`) ||
      !LINKED_TOOLS.includes(action.name) || row.effect && row.effect.actionId !== action.id && row.effect.state !== 'not_executed') {
    throw new Error('Batch row/action receipt mismatch.');
  }
  const next = action.state === 'verified' ? 'verified' : action.state === 'submitted' ? 'applied' : action.state === 'not_executed' ? 'not_executed' : 'unknown';
  if (row.effect?.state === 'verified' && next !== 'verified' || row.effect?.state === 'applied' && !['applied', 'verified'].includes(next)) {
    throw new Error('Batch action receipt cannot regress.');
  }
  return validateBatch({ ...prior, rows: prior.rows.map(item => item.id === id
    ? { ...item, effect: { actionId: action.id, state: next } } : item) });
}

export function accountBatch(state) {
  const { rows } = validateBatch(state);
  return { collected: rows.length, interpreted: rows.filter(row => row.decision !== 'untouched').length,
    proposed: rows.filter(row => row.decision === 'propose').length,
    applied: rows.filter(row => ['applied', 'verified'].includes(row.effect?.state)).length,
    verified: rows.filter(row => row.effect?.state === 'verified').length,
    deferred: rows.filter(row => row.decision === 'defer').length,
    untouched: rows.filter(row => row.decision === 'untouched').length };
}
