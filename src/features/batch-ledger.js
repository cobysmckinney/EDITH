// The CSV batch ledger: exact row accounting for one task, bound to an
// immutable source and revision (src/features/batch-accounting.js).
//
//   batch_begin/interpret/read/report  read-only ledger tools ("batch" group);
//                                      batch_begin stores the source binding,
//                                      so later calls need only revision
//   batch_export                       writes the rows' results as a CSV file
//   batch_link on edit_file            applies one proposed row to its exact
//                                      output file, through the dispatch hooks
//   batch_link on browser, graph_request  marks one proposed row with that
//                                      call's recorded outcome
//   taskBatch                          the ledger, saved with the session
//
// Every handler either changes the ledger completely or reports a mismatch
// with nothing changed. The ledger belongs to the conversation's task: a new
// task starts without one and a resumed session keeps it only for its task.
import { existsSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, dirname, extname, parse } from "node:path";
import { resolveAbsPath, canonicalPath, describeProtection } from "../paths.js";
import { destinationRefusal, rememberDestination, replaceableFile, writeDocumentBytes, writeFailureMessage } from "../file-destination.js";
import { collectCsvBatch } from "../document-extraction.js";
import { createBatch, resumeBatch, interpretBatch, accountBatch, validateBatch, reconcileBatchEffect, bindBatchSource, LINKED_TOOLS } from "./batch-accounting.js";

const INPUT_KEYS = ['path', 'id_column', 'method_version', 'parameters', 'revision', 'results', 'max_items', 'start'];
const SOURCE_KEYS = ['path', 'id_column', 'method_version', 'parameters'];

// The source a call names: its four source arguments, or the binding
// batch_begin stored when it names none. Throws on a partial set.
function sourceArgs(args, ledger) {
  const given = SOURCE_KEYS.filter(key => args?.[key] !== undefined);
  if (given.length === SOURCE_KEYS.length) return Object.fromEntries(SOURCE_KEYS.map(key => [key, args[key]]));
  if (given.length) throw new Error('Pass all of path, id_column, method_version and parameters, or none of them.');
  if (!ledger?.binding) throw new Error('This batch has no stored source: pass path, id_column, method_version and parameters, or call batch_begin again.');
  return { path: ledger.binding.path, id_column: ledger.binding.idColumn, method_version: ledger.methodVersion,
    parameters: JSON.stringify(ledger.binding.parameters) };
}

// A call's arguments with the stored source filled in.
const withSource = (args, ledger) => ({ ...args, ...sourceArgs(args, ledger) });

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

// A link is {revision, row_id} (the source is the binding batch_begin
// stored) or, for edit_file as before, the four source arguments as well.
const LINK_FORMS = ['revision,row_id', 'id_column,method_version,parameters,path,revision,row_id'];

// Checks a batch_link against the ledger and the CSV as it is now and returns
// { rowId, target }: the row it marks and, for edit_file, the exact canonical
// output path (null for the other tools, whose recorded target is null).
// Throws when the link, row, source or destination does not match.
function linkCall(tool, { state, taskId, signal }, actionId = null) {
  const ledger = state.ledger;
  if (!LINKED_TOOLS.includes(tool.name)) throw new Error('This tool cannot carry a batch link.');
  if (typeof tool.args.batch_link !== 'string' || tool.args.batch_link.length > 16000 || !ledger) throw new Error('Invalid batch link.');
  const link = JSON.parse(tool.args.batch_link);
  if (!link || typeof link !== 'object' || !LINK_FORMS.includes(Object.keys(link).sort().join(',')) || typeof link.row_id !== 'string' ||
      link.revision !== ledger.inputRevision || !ledger.batchId) throw new Error('Invalid batch link or revision.');
  const { row_id: rowId, revision: sourceRevision, ...given } = link;
  const source = sourceArgs(given, ledger);
  resumeBatch(ledger, batchInput(source, { taskId, signal }));
  const row = ledger.rows.find(item => item.id === rowId);
  if (row?.decision !== 'propose' || row.effect && row.effect.actionId !== actionId && row.effect.state !== 'not_executed') throw new Error('Batch row already acted upon or not proposed.');
  return tool.name === 'edit_file' ? fileLink(tool, row, source, signal) : { rowId: row.id, target: null };
}

// An edit_file link: the call must write the row's own destination from the
// CSV's output_path_column, and no row may share or alias a destination.
function fileLink(tool, row, sourceArgs, signal) {
  const parameters = JSON.parse(sourceArgs.parameters);
  const column = parameters?.output_path_column;
  if (typeof column !== 'string' || !column || column === sourceArgs.id_column) throw new Error('Batch output column is not fixed.');
  const { header, source } = collectCsvBatch(sourceArgs, { signal });
  const index = header.indexOf(column);
  if (index < 0) throw new Error('Batch output column missing.');
  const destinations = source.map(item => JSON.parse(item.content)[index]);
  if (destinations.some(path => !validDestination(path)) || new Set(destinations.map(canonicalPath)).size !== destinations.length) {
    throw new Error('Batch output destinations must be absolute and unique.');
  }

  const cell = source.find(item => item.id === row.id);
  if (!cell) throw new Error('Batch row already acted upon or not proposed.');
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
  return { rowId: row.id, target: canonicalPath(destination) };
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
      const started = state.ledger ? resumeBatch(state.ledger, input) : createBatch(input);
      // Later calls may name only the revision: the ledger keeps the source.
      const next = bindBatchSource(started, { path: resolveAbsPath(args.path), idColumn: args.id_column, parameters: JSON.parse(args.parameters) });
      context.signal.throwIfAborted();
      state.ledger = next;
      return { action: 'batch_started', ...batchStatus(next) };
    } catch (error) { return refusal(error, context, 'Batch not started'); }
  },
  batch_report(args, context) {
    try {
      const { ledger } = context.state;
      if (args.results !== undefined || args.max_items !== undefined || args.start !== undefined || !ledger || args.revision !== ledger.inputRevision) throw new Error('Batch revision mismatch.');
      resumeBatch(ledger, batchInput(withSource(args, ledger), context));
      context.signal.throwIfAborted();
      return { action: 'batch_reported', ...batchStatus(ledger) };
    } catch (error) { return refusal(error, context, 'Batch not reported'); }
  },
  batch_read(args, context) {
    try {
      const { ledger } = context.state;
      if (!ledger || args.revision !== ledger.inputRevision || !Number.isInteger(args.start) ||
          args.start < 1 || args.start > ledger.rows.length + 1 || args.results !== undefined || args.max_items !== undefined) throw new Error('Invalid batch read.');
      resumeBatch(ledger, batchInput(withSource(args, ledger), context));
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
      resumeBatch(state.ledger, batchInput(withSource(args, state.ledger), context));
      if (!Number.isInteger(args.max_items) || args.max_items < 1 || args.max_items > 20) throw new Error('Invalid interpretation window.');
      const ids = state.ledger.rows.filter(row => row.decision === 'untouched').slice(0, args.max_items).map(row => row.id);
      const next = interpretBatch(state.ledger, ids, { results: args.results });
      context.signal.throwIfAborted();
      state.ledger = next;
      return { action: 'batch_interpreted', ...batchStatus(next) };
    } catch (error) { return refusal(error, context, 'Batch interpretation invalid'); }
  },
  // Writes the rows' results to a CSV file under the normal approval. The
  // counts in its result are batch_report's, from the same ledger.
  async batch_export(args, context) {
    try {
      const { ledger } = context.state;
      const { source, target, existing } = exportPlan(args, ledger);
      resumeBatch(ledger, batchInput(source, context));
      const destination = exportDestination({ target, existing });
      const changed = destinationRefusal(args, destination);
      if (changed) throw new Error(changed);
      context.signal.throwIfAborted();
      try { await writeDocumentBytes(destination.writePath, resultsCsv(ledger), destination.previous, context.signal); }
      catch (error) {
        if (context.signal.aborted) throw error;
        const message = writeFailureMessage(error, { path: target, replacing: existing,
          busy: `Could not replace ${target}. Close it in the other program and try again.` });
        // An exclusive install can fail during cleanup after a new file was
        // linked. Avoid promising that nothing reached disk in that case.
        if (!existing && !['EEXIST', 'ENOENT'].includes(error.code)) {
          return { error: `${message} Check ${target} before trying again.`, outcome_unknown: true };
        }
        return { error: message, not_executed: true };
      }
      return { action: 'batch_exported', path: target, rows: ledger.rows.length, batch_id: ledger.batchId, revision: ledger.inputRevision,
        counts: accountBatch(ledger) };
    } catch (error) {
      return { ...refusal(error, context, 'Results not exported'), not_executed: true };
    }
  },
};

const EXPORT_KEYS = ['revision', 'output_path', 'overwrite'];

function exportPlan(args, ledger) {
  if (!ledger || !args || Object.keys(args).some(key => !EXPORT_KEYS.includes(key)) || args.revision !== ledger.inputRevision) throw new Error('Batch revision mismatch.');
  const source = sourceArgs({}, ledger);
  return { source, ...exportTarget(args, source.path) };
}

// Where batch_export may write: a .csv path that is not the source, has no
// symbolic link on the way, and is a new file unless overwrite is given (and
// then a plain, unshared one).
function exportTarget({ output_path: value, overwrite }, sourcePath) {
  if (overwrite !== undefined && typeof overwrite !== 'boolean') throw new Error('Invalid overwrite.');
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value) ||
      extname(value).toLowerCase() !== '.csv') throw new Error('output_path must be a .csv file path.');
  const target = resolveAbsPath(value);
  const protection = describeProtection(target);
  if (protection) throw new Error(protection);
  if (sourcePath && canonicalPath(target) === canonicalPath(resolveAbsPath(sourcePath))) throw new Error('output_path must not be the source CSV.');
  if (pathHasSymlink(target)) throw new Error('output_path contains a symbolic link.');
  let stats = null;
  try { stats = lstatSync(target); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (stats && (!stats.isFile() || stats.nlink !== 1)) throw new Error('output_path is not a plain file.');
  if (stats && !overwrite) throw new Error('output_path exists; pass overwrite: true to replace it.');
  if (!stats && !existsSync(dirname(target))) throw new Error('The output folder does not exist.');
  return { target, existing: Boolean(stats) };
}

function exportDestination({ target, existing }) {
  if (!existing) return { writePath: target, previous: null };
  return replaceableFile(target, { protectionOf: describeProtection, isKind: path => extname(path).toLowerCase() === '.csv',
    extension: '.csv', refuse: message => { throw new Error(message); } });
}

// Check the bound source and target before asking, without reading the
// destination twice. Only an actual prompt needs to remember its revision.
function assessExport(args, context) {
  try { exportPlan(args, context.featureStates?.['batch-ledger']?.ledger); return null; }
  catch (error) { return { blocked: { ...refusal(error, context, 'Results not exported'), not_executed: true } }; }
}

function exportApproval(args) {
  rememberDestination(args, null);
  const plan = exportTarget(args);
  rememberDestination(args, exportDestination(plan));
  const action = plan.existing ? "Replace the existing file with the batch results" : "Save the batch results as a new CSV file";
  return { approval_text: `${action} at ${plan.target}.`,
    effect: { kind: plan.existing ? "replace_file" : "create_file", what: action, where: plan.target,
      undo: plan.existing ? "Orion cannot restore the previous contents" : "Delete the file to undo this",
      undoable: plan.existing ? "no" : "yes" } };
}

// A cell that a spreadsheet would read as a formula starts with a quote.
const csvCell = value => {
  const cell = /^[=+\-@\t]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
};

// One line per source row, in source order: its ID (under the source's ID
// column name), decision, label and the recorded effect of its linked call.
export function resultsCsv(ledger) {
  const lines = [[ledger.binding.idColumn, 'decision', 'label', 'effect'],
    ...ledger.rows.map(row => [row.id, row.decision, row.label ?? '', row.effect?.state ?? ''])];
  return `${lines.map(cells => cells.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

const invalidRow = () => ({ error: 'Not executed: invalid batch row, changed source or destination; no action dispatched.',
  not_executed: true, blocked_by_batch: true });

// Batch links (edit_file, browser, graph_request). A link is checked before
// the call's task-evidence action begins, bound to that action (an edit_file
// target must not have drifted from the row), and checked again after
// approval, just before the call runs. Only a call that changes something
// can carry one: a read-only call has no action for the row to follow.
const dispatch = {
  prepare(tool, ctx) {
    if (!LINKED_TOOLS.includes(tool.name) || tool.args?.batch_link === undefined) return null;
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
    if (claim && !ctx.actionId) {
      return { refuse: { error: 'Not executed: batch_link only goes on a call that changes something; this call only looks. Call it again without batch_link.', not_executed: true } };
    }
    try {
      const link = linkCall(tool, ctx, ctx.actionId);
      if (link.target !== claim?.target) throw new Error('Batch destination drift.');
      return null;
    } catch {
      return { refuse: { error: 'Not executed: batch source, row or destination changed during approval.', not_executed: true } };
    }
  },
  // Each row's effect follows its linked action's recorded outcome.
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
// After batch_begin the ledger keeps the source: the other tools take the
// four source fields only optionally (all or none), checked when given.
const storedFields = Object.fromEntries(Object.entries(batchFields).map(([key, schema]) =>
  [key, { ...schema, description: `${schema.description} Optional after batch_begin, which stored it (give all four source fields or none).` }]));
const batchRevision = { revision: { type: 'string', description: 'Host input revision returned by batch_begin.' } };

const definitions = [
  { name: 'batch_begin', description: 'Start or revalidate one read-only CSV interpretation ledger for the active task and store its source, so later batch calls need only revision; no external action.',
    properties: batchFields, required: Object.keys(batchFields) },
  { name: 'batch_interpret', description: 'Interpret exactly the next max_items untouched CSV IDs; one defer or propose with a short label per ID. No application or verification is performed.',
    properties: { ...storedFields, ...batchRevision,
      max_items: { type: 'integer', minimum: 1, maximum: 20 },
      results: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: {
        id: { type: 'string' }, decision: { type: 'string', enum: ['defer', 'propose'] }, label: { type: 'string' },
      }, required: ['id', 'decision'], additionalProperties: false } } },
    required: ['revision', 'max_items', 'results'] },
  { name: 'batch_read', description: 'Read up to 20 saved interpretation states from 1-based start after checking the exact source/revision/method/parameters. No external effects.',
    properties: { ...storedFields, ...batchRevision, start: { type: 'integer', minimum: 1, maximum: 101 } },
    required: ['revision', 'start'] },
  { name: 'batch_report', description: 'Re-read the exact CSV and report host-derived counts and next IDs. Reject changed source/method/parameters.',
    properties: { ...storedFields, ...batchRevision }, required: ['revision'] },
  { name: 'batch_export', description: 'Write the ledger as a results CSV the user can open: one line per source ID with its decision, label and the recorded effect ' +
      '(not_executed, unknown, applied, verified; empty when no linked call ran). Rereads the source first; its counts match batch_report. Writes a new file unless overwrite is true.',
    properties: { ...batchRevision,
      output_path: { type: 'string', description: 'Where to write the .csv file; never the source CSV.' },
      overwrite: { type: 'boolean', description: 'Replace an existing file at output_path.' } },
    required: ['revision', 'output_path'] },
// The ledger belongs to the conversation's task: subagents never get it
// (subagents: false, src/features/index.js).
].map(({ name, description, properties, required }) => ({ type: 'function', function: {
  name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
}, subagents: false }));

definitions.find(definition => definition.function.name === "batch_export").approvalDetail = exportApproval;

// The batch_link a browser or Microsoft 365 call may carry.
const actionLink = (what) => ({ type: "string", description: `Optional JSON {"revision","row_id"} naming one proposed batch row this ${what} carries out; its recorded outcome (applied, or unknown when it may not have happened) marks the row. Only on calls that change something. Does not grant approval.` });

export default {
  name: "batch-ledger",
  // How its steps read (src/tool-presentation.js).
  present: {
    batch_begin: { label: "Starting batch ledger" }, batch_interpret: { label: "Interpreting batch rows" },
    batch_read: { label: "Reading batch ledger" }, batch_report: { label: "Reporting batch progress" },
    batch_export: { label: "Exporting batch results" },
  },
  definitions,
  readOnly: ['batch_begin', 'batch_interpret', 'batch_read', 'batch_report'],
  assess: { batch_export: assessExport },
  handlers,
  // Read by the dispatch hooks only: the tool's own code never sees them.
  parameters: {
    edit_file: {
      batch_link: { type: "string", description: "Optional JSON {revision,row_id} of a batch row (or batch_begin arguments plus both); host revalidates the CSV output_path_column and exact destination. Does not grant approval." },
    },
    browser: { batch_link: actionLink("browser action (a form submission)") },
    graph_request: { batch_link: actionLink("Microsoft 365 request") },
  },
  dispatch,
  group: {
    id: "batch",
    title: "CSV batch ledger",
    summary: "Load to work through the rows of a CSV file one by one with an auditable ledger " +
      "(at most 100 rows; batch_link ties file, browser or Microsoft 365 work to a row).",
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
