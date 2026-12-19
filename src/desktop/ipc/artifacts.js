// window.orion.artifacts: the documents a chat created, for the Artifacts
// panel. One is named by its chat and id; a file's path is never sent from
// the window.
import { arg, artifact, chat, methodsFor, v } from './declare.js';

const artifacts = methodsFor('artifacts');

export default [
  // Loads one into the panel's page. Resolves { chatId, id, kind, version, note, problem }.
  artifacts('show', 'artifacts:show', {
    params: [chat(), artifact()],
    returns: '`ArtifactView`',
    notes: 'Loads the artifact into the panel\'s page. Rejects for an id the chat does not list.',
  }),
  // Reads the file of the artifact on display again.
  artifacts('reload', 'artifacts:reload', {
    returns: '`ArtifactView` or `null`',
    notes: 'Reads the shown artifact\'s file again.',
  }),
  // The panel closed: the page holds nothing.
  artifacts('clear', 'artifacts:clear', {
    returns: '`true`',
    notes: 'The panel closed: the page shows nothing.',
  }),
  // Where the panel shows the page, in window coordinates; null hides it.
  artifacts('setBounds', 'artifacts:bounds', {
    params: [arg('bounds', v.bounds(), { shape: ['bounds'] })],
    invalid: 'Invalid artifact bounds.',
    returns: '`true`',
    notes: 'As `browser.setBounds`: where the page is drawn, or `null` to hide it.',
  }),
  // A copy where the user chooses (main shows the save dialog). Resolves the saved file's name, or
  // null when cancelled.
  artifacts('saveAs', 'artifacts:save-as', {
    params: [chat(), artifact()],
    returns: 'file name or `null`',
    notes: 'The main process shows a save dialog and copies the file there; `null` when cancelled.',
  }),
  // The file in its own app, and in its folder.
  artifacts('open', 'artifacts:open', {
    params: [chat(), artifact()],
    returns: '`true`',
    notes: 'The file in its own app, or selected in its folder.',
  }),
  artifacts('reveal', 'artifacts:reveal', { params: [chat(), artifact()], joinPrevious: true }),
];
