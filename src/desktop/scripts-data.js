// The desktop Scripts page's data (the Windows admin pack's script
// library), kept apart from data.js so the desktop loads the library only
// where the pack is available (main.js imports this file on demand). Every
// write validates its input here; the renderer is never trusted. Names and
// versions are checked here; the core module validates again.
import { listScripts, showScript, deleteScript, exportScript, SCRIPT_NAME_PATTERN, SCRIPTS_DIR } from '../scripts.js';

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

// The welcome screen's and sidebar's script count.
export function scriptsOverview() {
  return { scripts: listScripts().total };
}
