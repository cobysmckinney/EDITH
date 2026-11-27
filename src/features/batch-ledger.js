// The CSV batch ledger: exact row accounting for one task, bound to an
// immutable source and revision (src/features/batch-accounting.js).
//
//   batch_begin/interpret/read/report  read-only ledger tools ("batch" group)
//   edit_file batch_link               applies one proposed row to its exact
//                                      output file, through the dispatch hooks
//   taskBatch                          the ledger, saved with the session
//
// Every handler either changes the ledger completely or reports a mismatch
// with nothing changed. The ledger belongs to the conversation's task: a new
// task starts without one and a resumed session keeps it only for its task.
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, dirname, parse } from "node:path";
import { resolveAbsPath, canonicalPath } from "../paths.js";
import { collectCsvBatch } from "../document-extraction.js";
import { createBatch, resumeBatch, interpretBatch, accountBatch, validateBatch, reconcileBatchEffect } from "./batch-accounting.js";

const INPUT_KEYS = ['path', 'id_column', 'method_version', 'parameters', 'revision', 'results', 'max_items', 'start'];

// Whether any existing component of a path is a symbolic link or junction.
// Comparing canonical and resolved strings instead would flag every Windows
// path, since canonical paths are case-folded and expand 8.3 short names.
export function pathHasSymlink(path) {
  const absolute = resolveAbsPath(path);
  const { root } = parse(absolute);
  for (let current = absolute; current !== root; current = dirname(current)) {
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    }
    if (dirname(current) === current) break;
  }
  return false;
}

// The exact ledger input for one call: task, method, bound parameters and
// the CSV rows as they are now.
function batchInput(args, { taskId, signal }) {
  if (!taskId) throw new Error('No active task for batch.');
  if (!args || Object.keys(args).some(key => !INPUT_KEYS.includes(key))) throw new Error('Invalid batch arguments.');
  if (typeof args.parameters !== 'string' || args.parameters.length > 12000) throw new Error('Invalid batch parameters.');
  let parameters;
  try { parameters = JSON.parse(args.parameters); } catch { throw new Error('Invalid batch parameters: not valid JSON.'); }
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
      ['source_sha256', 'source_path_sha256', 'id_column'].some(key => Object.hasOwn(parameters, key))) throw new Error('Invalid batch parameters.');
  const { source, sha } = collectCsvBatch(args, { signal });
  return { taskId, methodVersion: args.method_version,
    parameters: { ...parameters, source_sha256: sha,
      source_path_sha256: createHash('sha256').update(resolveAbsPath(args.path)).digest('hex'), id_column: args.id_column }, source };
}

const validDestination = (path) => typeof path === 'string' && isAbsolute(path) && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path);

// Checks an edit_file batch_link against the ledger and the CSV as it is now
// and returns { rowId, target, source } (target: the exact canonical output
// path). Throws when the link, row, source or destination does not match.
function linkCall(tool, { state, taskId, signal }, actionId = null) {
  const ledger = state.ledger;
  if (typeof tool.args.batch_link !== 'string' || tool.args.batch_link.length > 16000 || !ledger) throw new Error('Invalid batch link.');
  const link = JSON.parse(tool.args.batch_link);
  if (!link || Object.keys(link).sort().join(',') !== 'id_column,method_version,parameters,path,revision,row_id' ||
      link.revision !== ledger.inputRevision || !ledger.batchId) throw new Error('Invalid batch link or revision.');
  const parameters = JSON.parse(link.parameters);
  const column = parameters?.output_path_column;
  if (typeof column !== 'string' || !column || column === link.id_column) throw new Error('Batch output column is not fixed.');
  const { row_id, revision: sourceRevision, ...sourceArgs } = link;
  resumeBatch(ledger, batchInput(sourceArgs, { taskId, signal }));
  const { header, source } = collectCsvBatch(sourceArgs, { signal });
  const index = header.indexOf(column);
  if (index < 0) throw new Error('Batch output column missing.');
  const destinations = source.map(item => JSON.parse(item.content)[index]);
  if (destinations.some(path => !validDestination(path)) || new Set(destinations.map(canonicalPath)).size !== destinations.length) {
    throw new Error('Batch output destinations must be absolute and unique.');
  }

  const row = ledger.rows.find(item => item.id === link.row_id);
  const cell = source.find(item => item.id === link.row_id);
  if (row?.decision !== 'propose' || row.effect && row.effect.actionId !== actionId && row.effect.state !== 'not_executed' || !cell) throw new Error('Batch row already acted upon or not proposed.');
  const destination = JSON.parse(cell.content)[index];
  if (!validDestination(destination) || canonicalPath(destination) !== canonicalPath(resolveAbsPath(tool.args.path))) {
    throw new Error('Batch destination does not match the immutable source row.');
  }
  // Reject aliases for this action before reserving its ID. Other rows may
  // have invalid destinations without blocking an independent valid row.
  if (pathHasSymlink(destination)) throw new Error('Batch destination contains a symlink.');
  try {
    const stats = lstatSync(destination);
    if (stats.isSymbolicLink() || stats.isFile() && stats.nlink !== 1) throw new Error('Batch destination is aliased.');
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  // Bind the exact canonical destination before an action ID is reserved.
  return { rowId: row.id, target: canonicalPath(destination), source: link };
}

const rowView = row => ({ id: row.id, decision: row.decision, ...(row.label ? { label: row.label } : {}),
  ...(row.effect ? { effect_state: row.effect.state } : {}) });

const batchStatus = ledger => ({ batch_id: ledger.batchId, revision: ledger.inputRevision, task_id: ledger.taskId,
  method_version: ledger.methodVersion, counts: accountBatch(ledger),
  next_ids: ledger.rows.filter(row => row.decision === 'untouched').slice(0, 20).map(row => row.id),
  rows: ledger.rows.slice(0, 20).map(rowView),
  rows_total: ledger.rows.length, rows_has_more: ledger.rows.length > 20 });

// Why a batch call was refused, in the words of the check that refused it.
// Those messages name a limit, a column or a line number, never row content.
// Cancellation is the dispatcher's to report.
function refusal(error, context, outcome) {
  if (context.signal?.aborted) throw error;
  const reason = error instanceof Error && error.message ? error.message.replace(/[.\s]*$/, '.') : 'Invalid batch call.';
  return { error: `${reason} ${outcome}; no state changed.` };
}

const handlers = {
  batch_begin(args, context) {
    try {
      if (args.revision !== undefined || args.results !== undefined || args.max_items !== undefined || args.start !== undefined) throw new Error('Invalid batch begin arguments.');
      const { state } = context;
      const input = batchInput(args, context);
      const next = state.ledger ? resumeBatch(state.ledger, input) : createBatch(input);
      context.signal.throwIfAborted();
      state.ledger = next;
      return { action: 'batch_started', ...batchStatus(next) };
    } catch (error) { return refusal(error, context, 'Batch not started'); }
  },
  batch_report(args, context) {
    try {
      const { ledger } = context.state;
      if (args.results !== undefined || args.max_items !== undefined || args.start !== undefined || !ledger || args.revision !== ledger.inputRevision) throw new Error('Batch revision mismatch.');
      resumeBatch(ledger, batchInput(args, context));
      context.signal.throwIfAborted();
      return { action: 'batch_reported', ...batchStatus(ledger) };
    } catch (error) { return refusal(error, context, 'Batch not reported'); }
  },
  batch_read(args, context) {
    try {
      const { ledger } = context.state;
      if (!ledger || args.revision !== ledger.inputRevision || !Number.isInteger(args.start) ||
          args.start < 1 || args.start > ledger.rows.length + 1 || args.results !== undefined || args.max_items !== undefined) throw new Error('Invalid batch read.');
      resumeBatch(ledger, batchInput(args, context));
      context.signal.throwIfAborted();
      return { action: 'batch_read_state', batch_id: ledger.batchId, revision: ledger.inputRevision,
        counts: accountBatch(ledger), start: args.start, total: ledger.rows.length,
        rows: ledger.rows.slice(args.start - 1, args.start - 1 + 20).map(rowView), has_more: args.start - 1 + 20 < ledger.rows.length };
    } catch (error) { return refusal(error, context, 'Batch page not read'); }
  },
  batch_interpret(args, context) {
    try {
      const { state } = context;
      if (args.start !== undefined || !state.ledger || args.revision !== state.ledger.inputRevision) throw new Error('Batch revision mismatch.');
      resumeBatch(state.ledger, batchInput(args, context));
      if (!Number.isInteger(args.max_items) || args.max_items < 1 || args.max_items > 20) throw new Error('Invalid interpretation window.');
      const ids = state.ledger.rows.filter(row => row.decision === 'untouched').slice(0, args.max_items).map(row => row.id);
      const next = interpretBatch(state.ledger, ids, { results: args.results });
      context.signal.throwIfAborted();
      state.ledger = next;
      return { action: 'batch_interpreted', ...batchStatus(next) };
    } catch (error) { return refusal(error, context, 'Batch interpretation invalid'); }
  },
};

const invalidRow = () => ({ error: 'Not executed: invalid batch row, changed source or destination; no action dispatched.',
  not_executed: true, blocked_by_batch: true });

// edit_file batch links. A link is checked before the call's task-evidence
// action begins, bound to that action (the target must not have drifted from
// the row), and checked again after approval, just before the write.
const dispatch = {
  prepare(tool, ctx) {
    if (tool.name !== 'edit_file' || tool.args?.batch_link === undefined) return null;
    try { return { claim: linkCall(tool, ctx) }; } catch { return { refuse: invalidRow() }; }
  },
  bind(tool, claim, action, ctx) {
    if (!claim || !action) return null;
    // A target that drifted from its batch row is refused like an invalid
    // row: nothing in this batch has been dispatched yet.
    if (action.target !== claim.target) return { refuse: invalidRow() };
    ctx.state.ledger = reconcileBatchEffect(ctx.state.ledger, claim.rowId, action);
    return null;
  },
  beforeRun(tool, claim, ctx) {
    if (tool.args?.batch_link === undefined) return null;
    try {
      const link = linkCall(tool, ctx, ctx.actionId);
      if (link.target !== claim?.target) throw new Error('Batch destination drift.');
      return null;
    } catch {
      return { refuse: { error: 'Not executed: batch source, row or destination changed during approval.', not_executed: true } };
    }
  },
  // Each row's effect follows its edit_file action's recorded outcome.
  afterEvidence(evidence, { state }) {
    if (!state.ledger) return;
    for (const row of state.ledger.rows) {
      const action = evidence.actions.find(item => item.id === row.effect?.actionId);
      if (action) state.ledger = reconcileBatchEffect(state.ledger, row.id, action);
    }
  },
};

const batchFields = {
  path: { type: 'string', description: 'Exact local CSV source file; reread on every call.' },
  id_column: { type: 'string', description: 'Unique CSV header containing stable row IDs.' },
  method_version: { type: 'string', description: 'Stable bounded method identifier, e.g. classify-v1.' },
  parameters: { type: 'string', description: 'JSON object of bounded string-valued method parameters (up to 20 keys); no secrets.' },
};
const batchRevision = { revision: { type: 'string', description: 'Host input revision returned by batch_begin.' } };

const definitions = [
  { name: 'batch_begin', description: 'Start or revalidate one read-only CSV interpretation ledger for the active task; no external action.',
    properties: batchFields, required: Object.keys(batchFields) },
  { name: 'batch_interpret', description: 'Interpret exactly the next max_items untouched CSV IDs; one defer or propose with a short label per ID. No application or verification is performed.',
    properties: { ...batchFields, ...batchRevision,
      max_items: { type: 'integer', minimum: 1, maximum: 20 },
      results: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: {
        id: { type: 'string' }, decision: { type: 'string', enum: ['defer', 'propose'] }, label: { type: 'string' },
      }, required: ['id', 'decision'], additionalProperties: false } } },
    required: [...Object.keys(batchFields), 'revision', 'max_items', 'results'] },
  { name: 'batch_read', description: 'Read up to 20 saved interpretation states from 1-based start after checking the exact source/revision/method/parameters. No external effects.',
    properties: { ...batchFields, ...batchRevision, start: { type: 'integer', minimum: 1, maximum: 101 } },
    required: [...Object.keys(batchFields), 'revision', 'start'] },
  { name: 'batch_report', description: 'Re-read the exact CSV and report host-derived counts and next IDs. Reject changed source/method/parameters.',
    properties: { ...batchFields, ...batchRevision }, required: [...Object.keys(batchFields), 'revision'] },
].map(({ name, description, properties, required }) => ({ type: 'function', function: {
  name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
} }));

export default {
  name: "batch-ledger",
  // How its steps read (src/tool-presentation.js).
  present: {
    batch_begin: { label: "Starting batch ledger" }, batch_interpret: { label: "Interpreting batch rows" },
    batch_read: { label: "Reading batch ledger" }, batch_report: { label: "Reporting batch progress" },
  },
  definitions,
  readOnly: definitions.map(definition => definition.function.name),
  handlers,
  parameters: {
    edit_file: {
      batch_link: { type: "string", description: "Optional JSON of batch_begin arguments plus revision and row_id; host revalidates the CSV output_path_column and exact destination before dispatch. Does not grant approval." },
    },
  },
  dispatch,
  group: {
    id: "batch",
    title: "CSV batch ledger",
    summary: "Load to work through the rows of a CSV file one by one with an auditable interpretation ledger " +
      "(at most 100 rows; edit_file batch_link applies results to files).",
  },
  // Saved as the session's taskBatch field, as before this was a feature.
  session: {
    field: "taskBatch",
    validate(value, { taskId }) {
      const ledger = validateBatch(value);
      if (ledger.taskId !== taskId) throw new Error('Batch task ID does not match task evidence.');
      return ledger;
    },
    save: state => state?.ledger ?? null,
    restore(state, value, { taskId }) {
      if (state) state.ledger = value != null && value.taskId === taskId ? value : null;
    },
  },
  createState: () => ({ ledger: null }),
  resetState(state) { state.ledger = null; },
};
