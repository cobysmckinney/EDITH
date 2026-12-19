// The potentially large walks, copies and checks run off the window thread.
// Only the desktop host chooses paths or starts this worker. No tokens,
// conversation text, file bodies or custom tools are loaded into the page.
import { parentPort, workerData } from 'node:worker_threads';
import { checkDesktopImport, exportForDesktop, finishDesktopImport, reviewDesktopImport } from '../data-transfer.js';

function transfer({ kind, folder, includeKeys, review, ownProcesses }) {
  switch (kind) {
    case 'export': return exportForDesktop(folder, includeKeys);
    case 'preview': return reviewDesktopImport(folder);
    case 'check': return checkDesktopImport({ folder, review });
    case 'import': return finishDesktopImport({ folder, review, ownProcesses });
    default: throw new Error('Unknown transfer action.');
  }
}

if (parentPort) {
  try { parentPort.postMessage({ result: transfer(workerData) }); }
  catch (error) { parentPort.postMessage({ error: error.message, incomplete: Boolean(error.incomplete), backup: error.backup }); }
}
