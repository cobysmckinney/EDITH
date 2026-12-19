import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';

// A transfer can involve many saved conversations and entire libraries.
// Keep the main thread responsive even while the import checks other hosts.
export function runTransferWorker(request) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./transfer-worker.js', import.meta.url), { workerData: request });
    worker.once('message', ({ result, error, incomplete, backup }) => {
      if (error) reject(Object.assign(new Error(error), { incomplete, backup }));
      else resolve(result);
    });
    const failed = () => reject(Object.assign(new Error('Orion could not finish the transfer. Check the data folder before trying again.'),
      { incomplete: request.kind === 'import' }));
    worker.once('error', failed);
    worker.once('exit', failed);
  });
}

function importWarning(view) {
  const replace = view.categories.filter(category => category.conflict).map(category => category.label);
  const detail = [
    view.folder,
    'Only import an export you trust. Its custom tools can run code, its permission rules can change access, and scheduled tasks may start automatically.',
    replace.length ? 'Orion will back up and replace these items on this computer.\n' + replace.join(', ') : '',
    'Orion will close your chats, import the reviewed files and restart.',
  ].filter(Boolean).join('\n\n');
  return { type: 'warning', title: 'Import Orion setup', message: 'Import this setup and restart Orion?', detail,
    buttons: ['Cancel', 'Import and restart'], cancelId: 0, defaultId: 0, noLink: true };
}

// An import is a one-use capability. Only a locally selected export can be
// reviewed. The window receives neither the fingerprint nor any setter for
// the folder or replacement decision. Recheck activity after the native prompt.
export function createDesktopTransfers({ choose, confirm, checkReady, restart, run = runTransferWorker }) {
  let current = null, pending = null, active = null, applying = false;
  async function exclusive(action) {
    if (active || pending || applying) throw new Error('Another transfer is in progress.');
    // An ordinary quit waits through the worker's final copy or cleanup.
    // The wait always resolves, including when the operation itself fails.
    let release;
    active = new Promise(resolve => { release = resolve; });
    try { return await action(); } finally { active = null; release(); }
  }
  const save = includeKeys => exclusive(async () => {
    const folder = await choose('export');
    if (!folder) return null;
    if (includeKeys && !await confirm({
      type: 'warning', title: 'Export API keys', message: 'Save your API keys in plain text?',
      detail: folder + '\n\nAnyone who can read the export can use those keys. Keep it private and remove it after the move.',
      buttons: ['Cancel', 'Include API keys'], defaultId: 0, cancelId: 0, noLink: true,
    })) return null;
    const result = await run({ kind: 'export', folder, includeKeys });
    current = null;
    return result;
  });

  const preview = () => exclusive(async () => {
    const folder = await choose('preview');
    if (!folder) return null;
    const { view, review } = await run({ kind: 'preview', folder });
    const id = randomUUID();
    current = { view, review, id };
    return { ...view, id };
  });

  const apply = id => exclusive(async () => {
    if (!current || current.id !== id) throw new Error('Review the export again.');
    checkReady();
    await run({ kind: 'check', folder: current.view.folder, review: current.review });
    checkReady();
    if (!await confirm(importWarning(current.view))) return false;
    checkReady();
    pending = { folder: current.view.folder, review: current.review };
    current = null;
    try { restart(); } catch (error) { pending = null; throw error; }
    return true;
  });

  // Called exactly once at shutdown, with the single-instance lock still held.
  async function finish(ready, ownProcesses) {
    const request = pending;
    if (!request || applying) return null;
    pending = null;
    if (!ready) throw new Error('Orion was still busy. Nothing was imported. Review the export again.');
    applying = true;
    try {
      const { backup, redo } = await run({ ...request, kind: 'import', ownProcesses });
      return { type: 'info', title: 'Import complete', message: 'Your setup is ready.',
        detail: [backup && 'Previous data saved in ' + backup, ...redo].filter(Boolean).join('\n\n'), buttons: ['Restart Orion'] };
    } finally { applying = false; }
  }
  return { save, preview, apply, finish,
    whenIdle: () => active ?? Promise.resolve(),
    get busy() { return Boolean(active); },
    get pending() { return Boolean(pending || applying); } };
}
