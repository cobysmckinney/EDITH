// The desktop Changes page's data (the Windows admin pack's recorded
// changes), kept apart from data.js so the desktop loads src/change-records.js only
// where the pack is available (main.js imports this file on demand). It only
// reads: the page never applies, verifies or rolls back a change itself. Its
// "Ask Wingman to ..." buttons put a change_verify / change_rollback request in
// the composer, and those calls go through the chat's approval as usual.
import { changesListView, changeDetailView, isChangeId, loadRecord, changesDir } from '../change-records.js';
import { join } from 'node:path';

const checkChangeId = id => {
  if (!isChangeId(id)) throw new Error('Invalid change id.');
  return id;
};

export function changesView() {
  return changesListView();
}

export function changeView(id) {
  return changeDetailView(checkChangeId(id));
}

// The folder of one existing record (loading it proves it is one).
export function changeFolder(id) {
  loadRecord(checkChangeId(id));
  return join(changesDir(), id);
}
