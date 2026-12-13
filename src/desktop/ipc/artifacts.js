// window.wingman.artifacts: the documents a chat created, for the Artifacts
// panel. One is named by its chat and id; a file's path is never sent from
// the window.
import { arg, artifact, chat, method, v } from './declare.js';

export default [
  // Loads one into the panel's page. Resolves { chatId, id, kind, version, note, problem }.
  method('artifacts.show', 'artifacts:show', {
    params: [chat(), artifact()],
    doc: {
      table: 'artifacts',
      returns: '`ArtifactView`',
      notes: 'Loads the artifact into the panel\'s page. Rejects for an id the chat does not list.',
    },
  }),
  // Reads the file of the artifact on display again.
  method('artifacts.reload', 'artifacts:reload', {
    doc: {
      table: 'artifacts',
      returns: '`ArtifactView` or `null`',
      notes: 'Reads the shown artifact\'s file again.',
    },
  }),
  // The panel closed: the page holds nothing.
  method('artifacts.clear', 'artifacts:clear', {
    doc: { table: 'artifacts', returns: '`true`', notes: 'The panel closed: the page shows nothing.' },
  }),
  // Where the panel shows the page, in window coordinates; null hides it.
  method('artifacts.setBounds', 'artifacts:bounds', {
    params: [arg('bounds', v.bounds(), { shape: ['bounds'] })],
    invalid: 'Invalid artifact bounds.',
    doc: {
      table: 'artifacts',
      returns: '`true`',
      notes: 'As `browser.setBounds`: where the page is drawn, or `null` to hide it.',
    },
  }),
  // A copy where the user chooses (main shows the save dialog). Resolves the saved file's name, or
  // null when cancelled.
  method('artifacts.saveAs', 'artifacts:save-as', {
    params: [chat(), artifact()],
    doc: {
      table: 'artifacts',
      returns: 'file name or `null`',
      notes: 'The main process shows a save dialog and copies the file there; `null` when cancelled.',
    },
  }),
  // The file in its own app, and in its folder.
  method('artifacts.open', 'artifacts:open', {
    params: [chat(), artifact()],
    doc: {
      table: 'artifacts',
      returns: '`true`',
      notes: 'The file in its own app, or selected in its folder.',
    },
  }),
  method('artifacts.reveal', 'artifacts:reveal', {
    params: [chat(), artifact()],
    doc: { table: 'artifacts', joinPrevious: true },
  }),
];
