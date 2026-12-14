// window.wingman.dictation: the speech model's one-time download (poll
// status() while its phase is 'downloading') and transcribing a recording
// of 16 kHz mono samples on this computer. Main re-checks the samples.
import { arg, method, v } from './declare.js';

export default [
  method('dictation.status', 'dictation-status', {
    doc: {
      table: 'dictation',
      returns: '`DictationView`',
      notes: 'Poll it (the page uses 500 ms) while `phase` is `downloading`.',
    },
  }),
  method('dictation.download', 'dictation-download', {
    doc: {
      table: 'dictation',
      returns: '`DictationView`',
      notes: 'Starts the one-time model download (files pinned by size and SHA-256 in `src/dictation/parakeet-model.json`, from the `model-<id>` GitHub release, or the website\'s `models/<id>/` where it lacks a file) and resolves at once.',
    },
  }),
  method('dictation.cancel', 'dictation-cancel', {
    doc: {
      table: 'dictation',
      returns: '`DictationView`',
      notes: 'Stops a download; files already verified are kept for the next try.',
    },
  }),
  method('dictation.remove', 'dictation-remove', {
    doc: {
      table: 'dictation',
      returns: '`DictationView`',
      notes: 'Deletes the model from `{dataDir}/models`. Refused while it downloads or transcribes.',
    },
  }),
  // A recording started: main loads the model while the user speaks.
  method('dictation.prepare', 'dictation-prepare', {
    doc: {
      table: 'dictation',
      returns: '`boolean`',
      notes: 'A recording started: loads the model while the user speaks. False when it is not installed.',
    },
  }),
  // options.draft: a live preview of words still being spoken (dictation decodes the utterance
  // again when it ends).
  method('dictation.transcribe', 'dictation-transcribe', {
    params: [arg('samples', v.samples()), arg('options', null, { shape: ['dictationOptions'] })],
    invalid: 'Invalid recording.',
    doc: {
      table: 'dictation',
      returns: '`string`',
      notes: '`samples`: a `Float32Array` of 16 kHz mono audio, 0.2 s to 5 min, values within ±1.5; checked by the preload and again in main. The text, trimmed (empty when nothing was heard). `draft: true` marks a live preview of an utterance still being spoken: it is not recorded in diagnostics.',
      signature: 'transcribe(samples, { draft })',
    },
  }),
];
