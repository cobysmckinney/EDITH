// The batch_* tools and edit_file batch links: exact CSV-row accounting for
// one task, bound to an immutable source and revision. Every handler either
// changes batch state completely or reports a mismatch with nothing changed.
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, dirname, parse } from "node:path";
import { resolveAbsPath, canonicalPath } from "../paths.js";
import { collectCsvBatch } from "../document-extraction.js";
import { createBatch, resumeBatch, interpretBatch, accountBatch } from "../features/batch-accounting.js";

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

export function installBatchTools(ctx) {
  const batchInput = (args, context) => {
    if (!ctx.activeTaskEvidence) throw new Error('No active task for batch.');
    if (!args || Object.keys(args).some(key => !['path', 'id_column', 'method_version', 'parameters', 'revision', 'results', 'max_items', 'start'].includes(key))) throw new Error('Invalid batch arguments.');
    if (typeof args.parameters !== 'string' || args.parameters.length > 12000) throw new Error('Invalid batch parameters.');
    const parameters = JSON.parse(args.parameters);
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
        ['source_sha256', 'source_path_sha256', 'id_column'].some(key => Object.hasOwn(parameters, key))) throw new Error('Invalid batch parameters.');
    const { source, sha } = collectCsvBatch(args, context);
    return { taskId: ctx.activeTaskEvidence.taskId, methodVersion: args.method_version,
      parameters: { ...parameters, source_sha256: sha,
        source_path_sha256: createHash('sha256').update(resolveAbsPath(args.path)).digest('hex'), id_column: args.id_column }, source };
  };

  const batchLink = (tool, context, actionId = null) => {
    if (tool.name !== 'edit_file' || tool.args.batch_link === undefined) return null;
    if (typeof tool.args.batch_link !== 'string' || tool.args.batch_link.length > 16000 || !ctx.taskBatch) throw new Error('Invalid batch link.');
    const link = JSON.parse(tool.args.batch_link);
    if (!link || Object.keys(link).sort().join(',') !== 'id_column,method_version,parameters,path,revision,row_id' ||
        link.revision !== ctx.taskBatch.inputRevision || !ctx.taskBatch.batchId) throw new Error('Invalid batch link or revision.');
    const parameters = JSON.parse(link.parameters);
    const column = parameters?.output_path_column;
    if (typeof column !== 'string' || !column || column === link.id_column) throw new Error('Batch output column is not fixed.');
    const { row_id, revision: sourceRevision, ...sourceArgs } = link;
    resumeBatch(ctx.taskBatch, batchInput(sourceArgs, context));
    const { header, source } = collectCsvBatch(sourceArgs, context);
    const index = header.indexOf(column);
    if (index < 0) throw new Error('Batch output column missing.');
    const destinations = source.map(item => JSON.parse(item.content)[index]);
    if (destinations.some(path => typeof path !== 'string' || !isAbsolute(path) || path.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(path)) || new Set(destinations.map(canonicalPath)).size !== destinations.length) {
      throw new Error('Batch output destinations must be absolute and unique.');
    }

    const row = ctx.taskBatch.rows.find(item => item.id === link.row_id);
    const cell = source.find(item => item.id === link.row_id);
    if (row?.decision !== 'propose' || row.effect && row.effect.actionId !== actionId && row.effect.state !== 'not_executed' || !cell) throw new Error('Batch row already acted upon or not proposed.');
    const destination = JSON.parse(cell.content)[index];
    if (typeof destination !== 'string' || !isAbsolute(destination) || destination.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(destination) || canonicalPath(destination) !== canonicalPath(resolveAbsPath(tool.args.path))) {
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
  };

  const batchStatus = state => ({ batch_id: state.batchId, revision: state.inputRevision, task_id: state.taskId,
    method_version: state.methodVersion, counts: accountBatch(state),
    next_ids: state.rows.filter(row => row.decision === 'untouched').slice(0, 20).map(row => row.id),
    rows: state.rows.slice(0, 20).map(row => ({ id: row.id, decision: row.decision, ...(row.label ? { label: row.label } : {}),
      ...(row.effect ? { effect_state: row.effect.state } : {}) })),
    rows_total: state.rows.length, rows_has_more: state.rows.length > 20 });

  const batchHandlers = {
    batch_begin(args, context) {
      try {
        if (args.revision !== undefined || args.results !== undefined || args.max_items !== undefined || args.start !== undefined) throw new Error('Invalid batch begin arguments.');
        const input = batchInput(args, context);
        const next = ctx.taskBatch ? resumeBatch(ctx.taskBatch, input) : createBatch(input);
        context.signal.throwIfAborted();
        ctx.taskBatch = next;
        return { action: 'batch_started', ...batchStatus(next) };
      } catch { return { error: 'Batch source or task mismatch; no state changed. Inspect the exact source and method.' }; }
    },
    batch_report(args, context) {
      try {
        if (args.results !== undefined || args.max_items !== undefined || args.start !== undefined || !ctx.taskBatch || args.revision !== ctx.taskBatch.inputRevision) throw new Error('Batch revision mismatch.');
        resumeBatch(ctx.taskBatch, batchInput(args, context));
        context.signal.throwIfAborted();
        return { action: 'batch_reported', ...batchStatus(ctx.taskBatch) };
      } catch { return { error: 'Batch source, revision, method or parameters mismatch; no state changed.' }; }
    },
    batch_read(args, context) {
      try {
        if (!ctx.taskBatch || args.revision !== ctx.taskBatch.inputRevision || !Number.isInteger(args.start) ||
            args.start < 1 || args.start > ctx.taskBatch.rows.length + 1 || args.results !== undefined || args.max_items !== undefined) throw new Error('Invalid batch read.');
        resumeBatch(ctx.taskBatch, batchInput(args, context));
        context.signal.throwIfAborted();
        return { action: 'batch_read_state', batch_id: ctx.taskBatch.batchId, revision: ctx.taskBatch.inputRevision,
          counts: accountBatch(ctx.taskBatch), start: args.start, total: ctx.taskBatch.rows.length,
          rows: ctx.taskBatch.rows.slice(args.start - 1, args.start - 1 + 20).map(row => ({ id: row.id, decision: row.decision,
            ...(row.label ? { label: row.label } : {}), ...(row.effect ? { effect_state: row.effect.state } : {}) })), has_more: args.start - 1 + 20 < ctx.taskBatch.rows.length };
      } catch { return { error: 'Batch source, revision, method, parameters or page mismatch; no state changed.' }; }
    },
    batch_interpret(args, context) {
      try {
        if (args.start !== undefined || !ctx.taskBatch || args.revision !== ctx.taskBatch.inputRevision) throw new Error('Batch revision mismatch.');
        resumeBatch(ctx.taskBatch, batchInput(args, context));
        if (!Number.isInteger(args.max_items) || args.max_items < 1 || args.max_items > 20) throw new Error('Invalid interpretation window.');
        const ids = ctx.taskBatch.rows.filter(row => row.decision === 'untouched').slice(0, args.max_items).map(row => row.id);
        const next = interpretBatch(ctx.taskBatch, ids, { results: args.results });
        context.signal.throwIfAborted();
        ctx.taskBatch = next;
        return { action: 'batch_interpreted', ...batchStatus(next) };
      } catch { return { error: 'Batch interpretation invalid or source/revision/method/parameters mismatch; no state changed.' }; }
    },
  };

  Object.assign(ctx, { batchInput, batchLink, batchStatus, batchHandlers });
}
