// The desktop Scripts page's data (the Windows admin pack's script
// library), kept apart from data.js so the desktop loads the library only
// where the pack is available (main.js imports this file on demand). Every
// write validates its input here; the renderer is never trusted. Names and
// versions are checked here; the core module validates again.
import { randomBytes } from 'node:crypto';
import {
  listScripts, showScript, deleteScript, exportScript, saveScript, inspectScriptFile, restoreScriptVersion, readScriptMeta,
  SCRIPT_NAME_PATTERN, SCRIPTS_DIR,
} from '../scripts.js';

const checkScriptName = name => {
  if (typeof name !== 'string' || !SCRIPT_NAME_PATTERN.test(name)) throw new Error('Invalid script name.');
  return name;
};

export function scriptsView() {
  const { scripts, total } = listScripts();
  return { scripts, total, folder: SCRIPTS_DIR };
}

export function scriptView(name, version) {
  checkScriptName(name);
  if (version !== undefined && version !== null && (!Number.isInteger(version) || version < 1)) throw new Error('Invalid version.');
  const detail = showScript({ name, version: version ?? undefined, diff: true });
  return { ...detail, has_tests: detail.tests.exists };
}

export function deleteScriptFromDesktop(name) {
  deleteScript({ name: checkScriptName(name) });
  return scriptsView();
}

// path comes from the main process's save dialog, never from the renderer.
export function exportScriptFromDesktop(name, path) {
  checkScriptName(name);
  if (typeof path !== 'string' || !path || path.length > 4096) throw new Error('Invalid export path.');
  return exportScript({ name, path, overwrite: true });
}

// ---------------------------------------------------------------------------
// Import. The file is chosen in the main process's open dialog. The renderer
// gets a description of it to show (with a one-time token) and sends back
// only that token with the name and description the user settled on: it
// never supplies a path. One import is pending at a time.

let pendingImport = null;

const scriptExists = name => { try { readScriptMeta(name); return true; } catch { return false; } };

// What the import form shows for the chosen file. A file that cannot be
// imported (not text, too large, Wingman's own files) throws; one with syntax
// errors is described with `errors` and no token, so it cannot be saved.
export async function previewScriptImport(path) {
  pendingImport = null;
  if (typeof path !== 'string' || !path || path.length > 4096) throw new Error('Invalid import path.');
  const { file, name, synopsis, errors, risks, admin } = await inspectScriptFile(path);
  const importable = errors.length === 0;
  if (importable) pendingImport = { token: randomBytes(16).toString('hex'), path: file.path, sha256: file.sha256 };
  return {
    token: importable ? pendingImport.token : null,
    path: file.path, file: file.file, bytes: file.bytes, lines: file.lines, encoding: file.encoding, text: file.text,
    name, exists: Boolean(name) && scriptExists(name), description: synopsis.slice(0, 2000),
    errors: errors.map(({ line, column, message }) => ({ line, column, message })),
    risks, admin: admin.required ? admin.reasons ?? [] : null,
  };
}

// Saves the previewed file under the name and description from the form.
// Resolves saveScript's result: { error, exists } when the name is taken and
// overwrite was not chosen (the pending import stays, so the form can ask).
export async function importScriptFromDesktop(token, fields) {
  if (typeof token !== 'string' || !pendingImport || token !== pendingImport.token) throw new Error('That import is no longer open. Choose the file again.');
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Invalid import.');
  const name = checkScriptName(fields.name);
  if (typeof fields.description !== 'string') throw new Error('Invalid description.');
  const { path, sha256 } = pendingImport;
  const result = await saveScript({ name, path, description: fields.description, origin: 'user', ...(fields.overwrite === true ? { overwrite: true } : {}) },
    { expectedFileSha256: sha256 });
  if (!result.exists) pendingImport = null;
  return result;
}

// "Restore this version": the stored text of an earlier version becomes the
// next version. Resolves the script's detail as it is afterwards.
export async function restoreScriptFromDesktop(name, version) {
  checkScriptName(name);
  if (!Number.isInteger(version) || version < 1) throw new Error('Invalid version.');
  const result = await restoreScriptVersion({ name, version });
  if (result.error) throw new Error(result.error);
  return scriptView(name);
}

// The welcome screen's and sidebar's script count.
export function scriptsOverview() {
  return { scripts: listScripts().total };
}
